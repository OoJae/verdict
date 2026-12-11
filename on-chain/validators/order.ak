//// `order` (L1 venue): a limit order. Anyone may fill it at its price or
//// better into a continuation at the same address whose datum names the
//// spent input (`prev_input`), so one output can never serve two fills.
//// Only the owner may cancel. It reads no market, pool or Settings state:
//// it is a plain venue for any two native assets. See spec/verdict.md §5.

use aiken/collection/list
use cardano/transaction.{OutputReference, Transaction, find_input}
use contracts_library/authorization.{is_authorized}
use verdict/phase.{upper}
use verdict/venue.{Cancel, Fill, OrderDatum, OrderRedeemer, fill_ok}

validator order(_nonce: ByteArray) {
  spend(
    datum: Option<OrderDatum>,
    redeemer: OrderRedeemer,
    own_ref: OutputReference,
    self: Transaction,
  ) {
    expect Some(d) = datum
    when redeemer is {
      // F6
      Cancel -> is_authorized(d.owner, self.extra_signatories, self.withdrawals)
      Fill { out_ix } -> {
        expect Some(own) = find_input(self.inputs, own_ref)
        expect Some(cont) = list.at(self.outputs, out_ix)
        fill_ok(d, own_ref, own.output, cont, upper(self.validity_range))
      }
    }
  }

  else(_) {
    fail
  }
}
