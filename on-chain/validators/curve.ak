//// `curve`: a market that always has a price. One UTxO holds a maker's YES
//// and NO of one market and trades them at every size along a constant
//// product with a fee: anyone may take YES for NO or NO for YES, and the
//// price moves with each trade. Collateral enters or leaves through the
//// market's own complete sets in the same transaction, so the curve never
//// holds collateral and needs no batcher.
////
//// Trading stops at the market's cutoff, read from the market itself, so the
//// curve cannot be picked off once the answer is known. Only the owner may
//// close it (withdraw, or re-price by opening a new one in the same
//// transaction). Two curve inputs can never share one continuation: each
//// continuation names the input it continues. See `curve` in
//// spec/verdict.md §5.

use aiken/collection/list
use cardano/address.{Script}
use cardano/assets.{PolicyId, quantity_of}
use cardano/transaction.{InlineDatum, OutputReference, Transaction, find_input}
use contracts_library/authorization.{is_authorized}
use verdict/curve.{Close, CurveDatum, CurveRedeemer, Trade, trade_ok} as c
use verdict/phase.{holds, upper}
use verdict/types.{MarketDatum}

validator curve(outcome_policy: PolicyId, pool_policy: PolicyId) {
  spend(
    datum: Option<CurveDatum>,
    redeemer: CurveRedeemer,
    own_ref: OutputReference,
    self: Transaction,
  ) {
    expect Some(d) = datum
    when redeemer is {
      // CV1
      Close -> is_authorized(d.owner, self.extra_signatories, self.withdrawals)
      Trade { out_ix } -> {
        expect Some(own) = find_input(self.inputs, own_ref)
        expect Some(cont) = list.at(self.outputs, out_ix)
        // CV4: the market, read as a reference input, holds its beacon at
        // the outcome address; the transaction ends by its cutoff.
        expect Some(market) =
          list.find(
            self.reference_inputs,
            fn(i) {
              i.output.address.payment_credential == Script(outcome_policy) && quantity_of(
                i.output.value,
                outcome_policy,
                d.market_id,
              ) == 1
            },
          )
        expect InlineDatum(raw) = market.output.datum
        expect md: MarketDatum = raw
        and {
          md.market_id == d.market_id,
          holds(upper(self.validity_range), fn(h) { h <= md.cutoff }),
          trade_ok(d, own_ref, own.output, cont, pool_policy),
        }
      }
    }
  }

  else(_) {
    fail
  }
}
