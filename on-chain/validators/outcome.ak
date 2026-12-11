//// `outcome`: the market registry. Mints one beacon per market (one-shot,
//// seeded by a spent UTxO), holds the immutable terms and the resolution
//// status, and guards the only status transitions:
////   Open -> Proposed (resolver, inside [resolve_after, resolution_timeout])
////   Proposed -> Disputed (guardian, before finalize_after)
////   Disputed -> Decided (guardian, before decide_by)
//// Finality is reached by time alone. See `outcome` in spec/verdict.md §5.

use aiken/builtin
use aiken/collection/dict
use aiken/collection/list
use cardano/address.{Address, Credential, Script, VerificationKey}
use cardano/assets.{AssetName, PolicyId, has_nft_strict, lovelace_of}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, find_input,
}
use contracts_library/authorization.{is_authorized}
use contracts_library/dao/utils.{token_name_from_ref} as dao_utils
use contracts_library/settings/utils.{get_settings_datum}
use verdict/phase.{lower, upper}
use verdict/tokens.{resolver_credentials, wf_addr, wf_cred}
use verdict/types.{
  Arbitrate, CreateMarket, CreationFee, Decided, Disputed, MarketConfig,
  MarketDatum, No, Open, Outcome, OutcomeMint, OutcomeSpend, PerOutcome,
  ProposeResolution, Proposed, Resolver, Retire, RetireBeacon, Single, Status,
  Veto, VoidOutcome, Yes,
}

/// The credential that must authorize proposing outcome `o`.
fn resolver_for(r: Resolver, o: Outcome) -> Credential {
  when r is {
    Single { credential } -> credential
    PerOutcome { yes, no, void } ->
      when o is {
        Yes -> yes
        No -> no
        VoidOutcome -> void
      }
  }
}

/// Value holds exactly lovelace plus one beacon `(policy, name)`.
fn beacon_only(output: Output, policy: PolicyId, name: AssetName) -> Bool {
  has_nft_strict(output.value, policy, name)
}

fn authorized(c: Credential, self: Transaction) -> Bool {
  is_authorized(c, self.extra_signatories, self.withdrawals)
}

fn signed_by_key(c: Credential, self: Transaction) -> Bool {
  when c is {
    VerificationKey(h) -> list.has(self.extra_signatories, h)
    Script(_) -> True
  }
}

/// Lovelace paid to `addr` by outputs carrying exactly the inline `tag`.
fn tagged_lovelace(outputs: List<Output>, addr: Address, tag: Data) -> Int {
  list.foldl(
    outputs,
    0,
    fn(o, acc) {
      if o.address == addr && o.datum == InlineDatum(tag) {
        acc + lovelace_of(o.value)
      } else {
        acc
      }
    },
  )
}

/// The continuation of a market UTxO: same address, no reference script,
/// exactly the beacon plus at least as much lovelace, and the datum equal to
/// the input datum with only `status` replaced.
fn continues(
  own: Output,
  out: Output,
  policy: PolicyId,
  md: MarketDatum,
  status: Status,
) -> Bool {
  let next: Data = MarketDatum { ..md, status: status }
  and {
    out.address == own.address,
    out.reference_script == None,
    beacon_only(out, policy, md.market_id),
    lovelace_of(out.value) >= lovelace_of(own.value),
    out.datum == InlineDatum(next),
  }
}

validator outcome(settings_policy: PolicyId, settings_token_name: AssetName) {
  mint(redeemer: OutcomeMint, own: PolicyId, self: Transaction) {
    let minted = dict.to_pairs(assets.tokens(self.mint, own))
    when redeemer is {
      CreateMarket { seed, out_ix } -> {
        let m = token_name_from_ref(seed)
        // C1, C2: one-shot beacon named after a spent seed.
        expect Some(_) = find_input(self.inputs, seed)
        expect [Pair(name, 1)] = minted
        expect name == m
        // C3: the market UTxO.
        expect Some(out) = list.at(self.outputs, out_ix)
        expect InlineDatum(raw) = out.datum
        expect md: MarketDatum = raw
        let cfg_datum =
          get_settings_datum(self, settings_policy, settings_token_name)
        // C5: current config, not paused.
        expect cfg: MarketConfig = cfg_datum.current
        expect Some(hi) = upper(self.validity_range)
        let resolvers = resolver_credentials(md.resolver)
        and {
          out.address == address.from_script(own),
          out.reference_script == None,
          beacon_only(out, own, m),
          // C4
          md.market_id == m,
          md.status == Open,
          builtin.length_of_bytearray(md.question_hash) == 32,
          !cfg.paused,
          // C6
          list.has(cfg.allowed_collateral, md.collateral),
          md.unit >= cfg.min_unit,
          md.unit % 2 == 0,
          // C7: snapshots of the governed terms.
          md.mint_fee_bps == cfg.mint_fee_bps,
          md.creator_share_bps == cfg.creator_share_bps,
          md.fee_address == cfg.fee_address,
          md.guardian == cfg.guardian,
          md.challenge_window == cfg.challenge_window,
          // C8: timing.
          md.cutoff >= hi + cfg.min_trading_window,
          md.resolve_after >= md.cutoff,
          md.resolution_timeout >= md.resolve_after + cfg.min_resolution_window,
          md.claim_deadline >= md.resolution_timeout + 2 * md.challenge_window + cfg.min_claim_window,
          // C9: roles are separated and never this script.
          md.guardian != Script(own),
          list.all(
            resolvers,
            fn(c) { c != md.guardian && c != Script(own) },
          ),
          // C10: well-formed parties.
          wf_addr(md.creator),
          list.all(resolvers, wf_cred),
          // C11: every resolver key consents to this market.
          list.all(resolvers, fn(c) { signed_by_key(c, self) }),
          // C12: creation fee, tagged with this market.
          cfg.creation_fee_lovelace == 0 || tagged_lovelace(
            self.outputs,
            cfg.fee_address,
            CreationFee { market_id: m },
          ) >= cfg.creation_fee_lovelace,
        }
      }
      RetireBeacon -> {
        // RB1, RB2: burn one beacon whose UTxO is spent here, which runs
        // the spend handler, where only `Retire` can succeed.
        expect [Pair(name, -1)] = minted
        list.any(
          self.inputs,
          fn(i) {
            i.output.address.payment_credential == Script(own) && assets.quantity_of(
              i.output.value,
              own,
              name,
            ) == 1
          },
        )
      }
    }
  }

  spend(
    datum: Option<MarketDatum>,
    redeemer: OutcomeSpend,
    own_ref: OutputReference,
    self: Transaction,
  ) {
    expect Some(md) = datum
    expect Some(own_input) = find_input(self.inputs, own_ref)
    let own_out = own_input.output
    expect Script(own) = own_out.address.payment_credential
    // Every market UTxO carries its own beacon; nothing else can be spent.
    expect beacon_only(own_out, own, md.market_id)
    let lo = lower(self.validity_range)
    let hi = upper(self.validity_range)
    when redeemer is {
      ProposeResolution { outcome, out_ix } -> {
        expect Some(l) = lo
        expect Some(h) = hi
        expect Some(out) = list.at(self.outputs, out_ix)
        and {
          // PR1
          md.status == Open,
          // PR2
          l >= md.resolve_after,
          h <= md.resolution_timeout,
          // PR3
          authorized(resolver_for(md.resolver, outcome), self),
          // PR4
          continues(
            own_out,
            out,
            own,
            md,
            Proposed { outcome, finalize_after: h + md.challenge_window },
          ),
        }
      }
      Veto { out_ix } -> {
        expect Proposed { outcome, finalize_after } = md.status
        expect Some(h) = hi
        expect Some(out) = list.at(self.outputs, out_ix)
        and {
          // VT1
          h < finalize_after,
          // VT2
          authorized(md.guardian, self),
          // VT3
          continues(
            own_out,
            out,
            own,
            md,
            Disputed { proposed: outcome, decide_by: h + md.challenge_window },
          ),
        }
      }
      Arbitrate { outcome, out_ix } -> {
        expect Disputed { decide_by, .. } = md.status
        expect Some(h) = hi
        expect Some(out) = list.at(self.outputs, out_ix)
        and {
          // AR1
          h < decide_by,
          // AR2
          authorized(md.guardian, self),
          // AR3
          continues(own_out, out, own, md, Decided { outcome }),
        }
      }
      Retire -> {
        expect Some(l) = lo
        and {
          // RT1
          l > md.claim_deadline,
          // RT2
          dict.to_pairs(assets.tokens(self.mint, own)) == [
            Pair(md.market_id, -1),
          ],
          // RT3
          authorized(md.creator.payment_credential, self),
        }
      }
    }
  }

  else(_) {
    fail
  }
}
