//// `pool`: collateral vault, YES/NO position policy and the withdraw-0
//// accountant. Spending a pool UTxO or minting positions only delegates to
//// the accountant, which runs exactly once per transaction and checks one
//// conservation equation for the market. See `pool` and the
//// accountant case table in spec/verdict.md §5.

use aiken/collection/dict
use aiken/collection/list
use aiken/collection/pairs
use cardano/address.{Address, Credential, Script}
use cardano/assets.{AssetName, PolicyId, flatten, has_nft_strict, quantity_of}
use cardano/certificate.{Certificate}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, find_input,
}
use contracts_library/settings/utils.{get_settings_datum}
use contracts_library/withdraw_zero.{accept_registration}
use verdict/accountant.{Observation, account_ok, sweep_split}
use verdict/phase.{holds, lower, upper}
use verdict/tokens.{is_resolver_credential, no_name, yes_name}
use verdict/types.{
  Account, AccountRedeemer, AssetClass, Creator, MarketConfig, MarketDatum,
  PoolDatum, Protocol, SweepTag,
}

/// The snapshot of `md` that every pool UTxO carries.
pub fn canonical(md: MarketDatum) -> PoolDatum {
  PoolDatum {
    market_id: md.market_id,
    collateral: md.collateral,
    claim_deadline: md.claim_deadline,
    fee_address: md.fee_address,
    creator: md.creator,
    creator_share_bps: md.creator_share_bps,
  }
}

fn collateral_of(o: Output, c: AssetClass) -> Int {
  quantity_of(o.value, c.policy, c.name)
}

fn sum_collateral(outputs: List<Output>, c: AssetClass) -> Int {
  list.foldl(outputs, 0, fn(o, acc) { acc + collateral_of(o, c) })
}

/// A pool output is clean: the exact pool address, the canonical datum, no
/// reference script, and only lovelace plus the exact collateral asset.
fn clean(o: Output, pool_addr: Address, pd: PoolDatum) -> Bool {
  let pd_data: Data = pd
  and {
    o.address == pool_addr,
    o.datum == InlineDatum(pd_data),
    o.reference_script == None,
    when flatten(o.value) is {
      [(p, _, _)] -> p == ""
      [(p, _, _), (cp, cn, q)] ->
        p == "" && cp == pd.collateral.policy && cn == pd.collateral.name && q > 0
      _ -> False
    },
  }
}

/// Collateral paid to `addr` by outputs carrying exactly the inline `tag`.
fn tagged_collateral(
  outputs: List<Output>,
  addr: Address,
  tag: Data,
  c: AssetClass,
) -> Int {
  list.foldl(
    outputs,
    0,
    fn(o, acc) {
      if o.address == addr && o.datum == InlineDatum(tag) {
        acc + collateral_of(o, c)
      } else {
        acc
      }
    },
  )
}

fn pool_datum(i: Input) -> PoolDatum {
  expect InlineDatum(raw) = i.output.datum
  expect pd: PoolDatum = raw
  pd
}

validator pool(
  market_policy: PolicyId,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
) {
  /// PM1: positions move only with the accountant.
  mint(_redeemer: Data, own: PolicyId, self: Transaction) {
    pairs.has_key(self.withdrawals, Script(own))
  }

  /// PS1: pool UTxOs move only with the accountant.
  spend(
    _datum: Option<Data>,
    _redeemer: Data,
    own_ref: OutputReference,
    self: Transaction,
  ) {
    expect Some(own_input) = find_input(self.inputs, own_ref)
    expect Script(h) = own_input.output.address.payment_credential
    pairs.has_key(self.withdrawals, Script(h))
  }

  withdraw(redeemer: AccountRedeemer, account: Credential, self: Transaction) {
    // W1
    expect Script(own) = account
    let Account { markets } = redeemer
    expect [m] = markets
    let pool_addr = address.from_script(own)
    // W2: pool inputs, all of market m.
    let p_in = list.filter(
      self.inputs,
      fn(i) { i.output.address.payment_credential == Script(own) },
    )
    let p_datums = list.map(p_in, pool_datum)
    expect list.all(p_datums, fn(pd) { pd.market_id == m })
    // W3: only this market's YES/NO names under the policy.
    let yes = yes_name(m)
    let no = no_name(m)
    let minted = dict.to_pairs(assets.tokens(self.mint, own))
    expect list.all(minted, fn(Pair(name, _)) { name == yes || name == no })
    let y_q = quantity_of(self.mint, own, yes)
    let n_q = quantity_of(self.mint, own, no)
    let outs = list.filter(
      self.outputs,
      fn(o) { o.address.payment_credential == Script(own) },
    )
    let lo = lower(self.validity_range)
    let hi = upper(self.validity_range)
    let pure_burn = p_datums == [] && outs == [] && y_q <= 0 && n_q <= 0 && (
      y_q != 0 || n_q != 0
    )
    let sweep_datum = when p_datums is {
      [d, ..rest] ->
        if list.all(rest, fn(x) { x == d }) && holds(
          lo,
          fn(l) { l > d.claim_deadline },
        ) {
          Some(d)
        } else {
          None
        }
      [] -> None
    }
    if pure_burn {
      // K17 PURE_BURN: no pool touched, only burns. Anyone may destroy
      // positions at any time.
      True
    } else {
      when sweep_datum is {
        Some(d) -> {
          // SWEEP (S1-S5): after the claim deadline, the residual is split by
          // the PoolDatum snapshot. No beacon or Settings read.
          let residual = list.foldl(
            p_in,
            0,
            fn(i, acc) { acc + collateral_of(i.output, d.collateral) },
          )
          let (protocol_cut, creator_cut) = sweep_split(
            residual,
            d.creator_share_bps,
          )
          and {
            outs == [],
            y_q <= 0,
            n_q <= 0,
            protocol_cut == 0 || tagged_collateral(
              self.outputs,
              d.fee_address,
              SweepTag { market_id: m, role: Protocol },
              d.collateral,
            ) >= protocol_cut,
            creator_cut == 0 || tagged_collateral(
              self.outputs,
              d.creator,
              SweepTag { market_id: m, role: Creator },
              d.collateral,
            ) >= creator_cut,
          }
        }
        None -> {
          // ACCOUNT. AC1: the market terms from its beacon UTxO.
          expect Some(market_input) = list.find(
            self.reference_inputs,
            fn(i) {
              i.output.address.payment_credential == Script(market_policy) && has_nft_strict(
                i.output.value,
                market_policy,
                m,
              )
            },
          )
          expect InlineDatum(raw) = market_input.output.datum
          expect md: MarketDatum = raw
          let pd = canonical(md)
          // AC2, AC3
          expect list.all(p_datums, fn(x) { x == pd })
          expect list.length(outs) <= 1
          expect list.all(outs, fn(o) { clean(o, pool_addr, pd) })
          // AC4
          let delta = sum_collateral(outs, md.collateral) - sum_collateral(
            list.map(p_in, fn(i) { i.output }),
            md.collateral,
          )
          let ob = Observation {
            yes_minted: y_q,
            no_minted: n_q,
            pools_in: list.length(p_in),
            pools_out: list.length(outs),
            delta,
            lo,
            hi,
          }
          // AC5, AC6: Settings and K16 are read only when minting.
          account_ok(
            md,
            ob,
            fn() {
              let cfg_datum = get_settings_datum(
                self,
                settings_policy,
                settings_token_name,
              )
              expect cfg: MarketConfig = cfg_datum.current
              let own_cred = Script(own)
              let market_cred = Script(market_policy)
              and {
                !cfg.paused,
                // K16: the pool credential never holds a market role.
                !is_resolver_credential(md.resolver, own_cred),
                md.guardian != own_cred,
                md.creator.payment_credential != own_cred,
                md.creator.payment_credential != market_cred,
                md.fee_address.payment_credential != own_cred,
                md.fee_address.payment_credential != market_cred,
              }
            },
          )
        }
      }
    }
  }

  publish(_redeemer: Data, certificate: Certificate, _self: Transaction) {
    accept_registration(certificate)
  }

  else(_) {
    fail
  }
}
