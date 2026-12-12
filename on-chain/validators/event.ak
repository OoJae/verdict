//// `event`: range events. One question split into N outcomes (ranges or
//// options), priced as one market and settled from linked binary markets.
////
//// One unit of collateral mints one token per outcome; a complete set burns
//// back for the unit at any time before the claim deadline. The event has no
//// resolver of its own: its result is read from its linked Verdict markets,
//// each with its own resolver, challenge window, guardian and timeout. The
//// winning outcome pays the unit; Void pays a floor of 1/N per token.
////
//// One validator, three roles: the policy of the event's beacon and of its
//// position tokens (mint), and the vault that holds the event's collateral
//// next to its beacon (spend). Each event has exactly one vault UTxO. See
//// `event` in spec/verdict.md §5.

use aiken/builtin
use aiken/collection/dict
use aiken/collection/list
use cardano/address.{Address, Script}
use cardano/assets.{AssetName, PolicyId, has_nft_strict, lovelace_of, quantity_of}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, find_input,
}
use contracts_library/settings/utils.{get_settings_datum}
use verdict/accountant.{sweep_split}
use verdict/events.{
  CreateEvent, EventAccount, EventDatum, EventMint, EventObservation,
  EventSpend, EventSweep, Positions, account_ok, distinct, event_id_of,
  max_outcomes, outcome_count, outcome_names, result_of,
}
use verdict/phase.{effective, lower, upper}
use verdict/tokens.{wf_addr}
use verdict/types.{
  AssetClass, CreationFee, Creator, MarketConfig, MarketDatum, Open, Protocol,
  SweepTag,
}

/// ER1: a linked market, read as a reference input that holds its beacon at
/// the outcome address, with an inline datum naming it. Fails otherwise.
fn read_market(
  refs: List<Input>,
  outcome_policy: PolicyId,
  market_id: ByteArray,
) -> MarketDatum {
  expect Some(i) =
    list.find(
      refs,
      fn(i) {
        i.output.address.payment_credential == Script(outcome_policy) && quantity_of(
          i.output.value,
          outcome_policy,
          market_id,
        ) == 1
      },
    )
  expect InlineDatum(raw) = i.output.datum
  expect md: MarketDatum = raw
  expect md.market_id == market_id
  md
}

/// The governed config, read from S_M.
fn config(
  self: Transaction,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
) -> MarketConfig {
  let cfg_datum = get_settings_datum(self, settings_policy, settings_token_name)
  expect cfg: MarketConfig = cfg_datum.current
  cfg
}

/// The quantity of `asset` paid to `addr` by outputs carrying exactly the inline `tag`.
fn tagged(outputs: List<Output>, addr: Address, tag: Data, asset: AssetClass) -> Int {
  list.foldl(
    outputs,
    0,
    fn(o, acc) {
      if o.address == addr && o.datum == InlineDatum(tag) {
        acc + quantity_of(o.value, asset.policy, asset.name)
      } else {
        acc
      }
    },
  )
}

const ada: AssetClass = AssetClass { policy: "", name: "" }

validator event(
  outcome_policy: PolicyId,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
) {
  mint(redeemer: EventMint, own: PolicyId, self: Transaction) {
    let minted = dict.to_pairs(assets.tokens(self.mint, own))
    when redeemer is {
      CreateEvent { seed, out_ix } -> {
        let e = event_id_of(seed)
        // EC1, EC2: a one-shot beacon named after a spent seed.
        expect Some(_) = find_input(self.inputs, seed)
        expect [Pair(name, 1)] = minted
        expect name == e
        // EC3: the vault.
        expect Some(out) = list.at(self.outputs, out_ix)
        expect InlineDatum(raw) = out.datum
        expect ed: EventDatum = raw
        // EC5
        let cfg = config(self, settings_policy, settings_token_name)
        expect Some(hi) = upper(self.validity_range)
        let n = outcome_count(ed)
        and {
          out.address == address.from_script(own),
          out.reference_script == None,
          has_nft_strict(out.value, own, e),
          // EC4
          ed.event_id == e,
          builtin.length_of_bytearray(ed.question_hash) == 32,
          n >= 2,
          n <= max_outcomes,
          distinct(ed.markets),
          !cfg.paused,
          // EC6
          list.has(cfg.allowed_collateral, ed.collateral),
          ed.unit >= cfg.min_unit,
          ed.unit >= n,
          // EC7: snapshots of the governed terms.
          ed.mint_fee_bps == cfg.mint_fee_bps,
          ed.creator_share_bps == cfg.creator_share_bps,
          ed.fee_address == cfg.fee_address,
          // EC8
          ed.cutoff >= hi + cfg.min_trading_window,
          // EC9: every linked market is genuine, trades at least until the
          // cutoff (and so takes no proposal before it, C8), outlives the
          // claim deadline, and is final with the claim window to spare.
          list.all(
            ed.markets,
            fn(m) {
              let md = read_market(self.reference_inputs, outcome_policy, m)
              and {
                md.status == Open,
                ed.cutoff <= md.cutoff,
                ed.claim_deadline <= md.claim_deadline,
                ed.claim_deadline >= md.resolution_timeout + 2 * md.challenge_window + cfg.min_claim_window,
              }
            },
          ),
          // EC10
          wf_addr(ed.creator),
          ed.creator.payment_credential != Script(own),
          // EC11: creation fee, tagged with this event.
          cfg.creation_fee_lovelace == 0 || tagged(
            self.outputs,
            cfg.fee_address,
            CreationFee { market_id: e },
            ada,
          ) >= cfg.creation_fee_lovelace,
        }
      }
      Positions { event_id } ->
        // EM1: burning only is always accepted (pure burn). EM2: anything
        // else needs the event's vault spent; its spend handler accounts.
        list.all(minted, fn(Pair(_, q)) { q < 0 }) || list.any(
          self.inputs,
          fn(i) {
            i.output.address.payment_credential == Script(own) && quantity_of(
              i.output.value,
              own,
              event_id,
            ) == 1
          },
        )
    }
  }

  spend(
    datum: Option<EventDatum>,
    redeemer: EventSpend,
    own_ref: OutputReference,
    self: Transaction,
  ) {
    expect Some(ed) = datum
    expect Some(own_input) = find_input(self.inputs, own_ref)
    let own_out = own_input.output
    expect Script(own) = own_out.address.payment_credential
    let e = ed.event_id
    // EV1: only the vault that holds its beacon can be spent.
    expect quantity_of(own_out.value, own, e) == 1
    // EV2: one event's vault per transaction.
    expect
      list.count(
        self.inputs,
        fn(i) { i.output.address.payment_credential == Script(own) },
      ) == 1
    let n = outcome_count(ed)
    let names = outcome_names(e, n)
    let minted = dict.to_pairs(assets.tokens(self.mint, own))
    let c = ed.collateral
    let coll_in = quantity_of(own_out.value, c.policy, c.name)
    let lo = lower(self.validity_range)
    when redeemer is {
      EventAccount { out_ix } -> {
        // EV3: only this event's positions are minted or burnt.
        expect list.all(minted, fn(Pair(name, _)) { list.has(names, name) })
        expect Some(out) = list.at(self.outputs, out_ix)
        let coll_out = quantity_of(out.value, c.policy, c.name)
        let expected: Data =
          assets.from_asset(own, e, 1) |> assets.add(c.policy, c.name, coll_out)
        let in_lovelace = lovelace_of(own_out.value)
        let ed_data: Data = ed
        let ob =
          EventObservation {
            minted: list.map(names, fn(name) { quantity_of(self.mint, own, name) }),
            delta: coll_out - coll_in,
            lo,
            hi: upper(self.validity_range),
          }
        and {
          // EV4: the continuation.
          out.address == own_out.address,
          out.reference_script == None,
          out.datum == InlineDatum(ed_data),
          assets.match(out.value, expected, fn(l, _) { l >= in_lovelace }),
          // EV5: the event case table.
          account_ok(
            ed,
            ob,
            fn() {
              result_of(
                ed.kind,
                list.map(
                  ed.markets,
                  fn(m) {
                    let md = read_market(self.reference_inputs, outcome_policy, m)
                    effective(md.status, md.resolution_timeout, lo)
                  },
                ),
              )
            },
            fn() { !config(self, settings_policy, settings_token_name).paused },
          ),
        }
      }
      EventSweep -> {
        expect Some(l) = lo
        let (protocol_cut, creator_cut) = sweep_split(coll_in, ed.creator_share_bps)
        let creator_tag: Data = SweepTag { market_id: e, role: Creator }
        and {
          // ES1
          l > ed.claim_deadline,
          // ES2: the beacon is burnt, besides burns of this event's positions,
          // and nothing goes back to the event address.
          quantity_of(self.mint, own, e) == -1,
          list.all(
            minted,
            fn(Pair(name, q)) { name == e || q < 0 && list.has(names, name) },
          ),
          !list.any(
            self.outputs,
            fn(o) { o.address.payment_credential == Script(own) },
          ),
          // ES3: each cut to its address, tagged; the vault's lovelace goes
          // back to the creator with the creator's cut.
          protocol_cut == 0 || tagged(
            self.outputs,
            ed.fee_address,
            SweepTag { market_id: e, role: Protocol },
            c,
          ) >= protocol_cut,
          tagged(self.outputs, ed.creator, creator_tag, c) >= creator_cut,
          tagged(self.outputs, ed.creator, creator_tag, ada) >= lovelace_of(
            own_out.value,
          ),
        }
      }
    }
  }

  else(_) {
    fail
  }
}
