//// `dispute`: a guardian credential that opens the challenge window to
//// everyone.
////
//// A market's guardian is a plain `Credential`. With `Script(dispute)` there,
//// any holder can veto a wrong proposal by locking a bond in ADA, and an
//// `arbiter` (the credential that would otherwise be the guardian) decides:
////
//// - it overturns the proposal: the challenger gets the bond back;
//// - it confirms the proposal: the bond goes to the Cardano treasury, so
////   nobody here earns by turning a dispute down;
//// - it stays silent: in the last third of the window anyone can let the
////   proposal stand, and the bond goes back. So a dispute nobody answers
////   leaves the market as it was, and cannot turn a loss into a Void.
////
//// One instance serves every market that names it. Nothing in `outcome` or
//// `pool` knows about bonds. See `dispute` in spec/verdict.md §5.

use aiken/collection/dict
use aiken/collection/list
use aiken/collection/pairs
use cardano/address.{Address, Credential, Script}
use cardano/assets.{PolicyId, has_nft_strict, lovelace_of, quantity_of, tokens}
use cardano/certificate.{Certificate}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, find_input,
}
use contracts_library/authorization.{is_authorized}
use contracts_library/dao/utils.{spend_redeemer}
use contracts_library/withdraw_zero.{accept_registration}
use verdict/dispute.{
  Bond, BondReturn, BondSpend, Challenge, DisputeAction, Expire, Rule, Settle,
  Stand, Stood, settle_tip, silent_share,
} as d
use verdict/phase.{lower}
use verdict/tokens.{wf_addr}
use verdict/types.{
  Arbitrate, Decided, Disputed, MarketDatum, OutcomeSpend, Proposed, Veto,
}

/// The one market this guardian acts on here, and how. It must be the only
/// input at the outcome address: this script's withdrawal is what authorizes
/// anything that names `Script(dispute)`, so with a second market spent here
/// it could also authorize a proposal or retirement there (a market can name
/// any script as resolver or creator). That input is spent with `Veto` or
/// `Arbitrate`, and its guardian is this script.
fn guarded(
  outcome_policy: PolicyId,
  me: Credential,
  self: Transaction,
) -> (MarketDatum, OutcomeSpend) {
  expect [i] =
    list.filter(
      self.inputs,
      fn(i) { i.output.address.payment_credential == Script(outcome_policy) },
    )
  expect r: OutcomeSpend = spend_redeemer(self, i.output_reference)
  expect
    when r is {
      Veto { .. } | Arbitrate { .. } -> True
      _ -> False
    }
  let md = market_at(i.output, outcome_policy)
  expect md.guardian == me
  (md, r)
}

/// The datum of a genuine market UTxO: it holds its own beacon.
fn market_at(o: Output, outcome_policy: PolicyId) -> MarketDatum {
  expect o.address.payment_credential == Script(outcome_policy)
  expect InlineDatum(raw) = o.datum
  expect md: MarketDatum = raw
  expect quantity_of(o.value, outcome_policy, md.market_id) == 1
  md
}

/// Every bond spent here.
fn bonds(me: Credential, self: Transaction) -> List<Input> {
  list.filter(self.inputs, fn(i) { i.output.address.payment_credential == me })
}

/// Output `ix` returns the whole bond to its challenger.
fn returned(self: Transaction, ix: Int, bond: Bond, spent: Input) -> Bool {
  expect Some(out) = list.at(self.outputs, ix)
  and {
    out.address == bond.challenger,
    lovelace_of(out.value) >= lovelace_of(spent.output.value),
    out.datum == InlineDatum(BondReturn { bond: spent.output_reference }),
  }
}

/// The bond, less the settler's tip, is donated to the treasury.
fn donated(self: Transaction, spent: Input) -> Bool {
  when self.treasury_donation is {
    Some(given) -> given >= lovelace_of(spent.output.value) - settle_tip
    None -> False
  }
}

fn minted(self: Transaction, own: PolicyId) -> List<Pair<ByteArray, Int>> {
  dict.to_pairs(tokens(self.mint, own))
}

validator dispute(outcome_policy: PolicyId, arbiter: Credential, bond: Int) {
  withdraw(action: DisputeAction, me: Credential, self: Transaction) {
    expect Script(own) = me
    let (md, spent_with) = guarded(outcome_policy, me, self)
    when action is {
      // DG1: the arbiter acts as the guardian. No bond moves.
      Rule -> and {
          is_authorized(arbiter, self.extra_signatories, self.withdrawals),
          minted(self, own) == [],
          bonds(me, self) == [],
        }
      // DG2: anyone vetoes, with a genuine bond for this market.
      Challenge { bond_ix } -> {
        expect Veto { .. } = spent_with
        expect Proposed { outcome, .. } = md.status
        expect Some(out) = list.at(self.outputs, bond_ix)
        expect InlineDatum(raw) = out.datum
        expect b: Bond = raw
        and {
          minted(self, own) == [Pair(md.market_id, 1)],
          bonds(me, self) == [],
          out.address == Address {
            payment_credential: me,
            stake_credential: None,
          },
          out.reference_script == None,
          has_nft_strict(out.value, own, md.market_id),
          lovelace_of(out.value) >= bond,
          b.market_id == md.market_id,
          b.proposed == outcome,
          b.claim_deadline == md.claim_deadline,
          wf_addr(b.challenger),
        }
      }
      // DG3: late in the window, anyone confirms the proposal and returns
      // the bond. A market the arbiter vetoed has no bond, so cannot Stand.
      Stand { return_ix } -> {
        expect Arbitrate { outcome, .. } = spent_with
        expect Disputed { proposed, decide_by } = md.status
        expect Some(l) = lower(self.validity_range)
        expect [spent] = bonds(me, self)
        expect InlineDatum(raw) = spent.output.datum
        expect b: Bond = raw
        and {
          outcome == proposed,
          l >= decide_by - md.challenge_window / silent_share,
          quantity_of(spent.output.value, own, md.market_id) == 1,
          minted(self, own) == [Pair(md.market_id, -1)],
          returned(self, return_ix, b, spent),
        }
      }
    }
  }

  /// DB1: a bond token is minted only by a Challenge, which the withdrawal
  /// checks, and burned only with its bond, which the spend checks.
  mint(_redeemer: Data, own: PolicyId, self: Transaction) {
    expect [Pair(_, q)] = minted(self, own)
    q == -1 || q == 1 && pairs.has_key(self.withdrawals, Script(own))
  }

  spend(
    datum: Option<Bond>,
    redeemer: BondSpend,
    own_ref: OutputReference,
    self: Transaction,
  ) {
    expect Some(b) = datum
    expect Some(spent) = find_input(self.inputs, own_ref)
    let me = spent.output.address.payment_credential
    expect Script(own) = me
    // One bond at a time, and its token goes with it.
    expect [_] = bonds(me, self)
    expect minted(self, own) == [Pair(b.market_id, -1)]
    when redeemer is {
      // DB2: the withdrawal checks everything, and with a bond spent here
      // only `Stand` passes it.
      Stood -> pairs.has_key(self.withdrawals, me)
      Settle { market_ix, return_ix } -> {
        expect Some(ref) = list.at(self.reference_inputs, market_ix)
        let md = market_at(ref.output, outcome_policy)
        expect md.market_id == b.market_id
        when md.status is {
          // DB3: overturned, the challenger was right. Confirmed: wrong.
          Decided { outcome } ->
            if outcome == b.proposed {
              donated(self, spent)
            } else {
              returned(self, return_ix, b, spent)
            }
          // DB4: nobody answered or let it stand: the market is Void, which
          // is what the challenger's bond bought.
          Disputed { decide_by, .. } -> {
            expect Some(l) = lower(self.validity_range)
            l >= decide_by && donated(self, spent)
          }
          _ -> False
        }
      }
      // DB5: no bond outlives its market.
      Expire { return_ix } -> {
        expect Some(l) = lower(self.validity_range)
        l > b.claim_deadline && returned(self, return_ix, b, spent)
      }
    }
  }

  /// DG4: registration only; the credential can never be deregistered.
  publish(_redeemer: Data, certificate: Certificate, _self: Transaction) {
    accept_registration(certificate)
  }

  else(_) {
    fail
  }
}
