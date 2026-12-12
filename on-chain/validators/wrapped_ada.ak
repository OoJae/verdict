//// `wrapped_ada`: ADA as a native token, one for one, so markets can be
//// priced and paid in ADA (the market config lists only native tokens as
//// collateral).
////
//// One script is both the policy of "wADA" and the vault that holds the ADA
//// behind it. Lock N lovelace at the vault to mint N wADA; burn N wADA to
//// take N lovelace out, at any time. Nothing else is possible: there is no
//// admin key, no parameter and no fee, and a vault UTxO moves only in a
//// transaction that mints or burns, where the whole transaction's vault
//// balance is checked once. See `wrapped_ada` in spec/verdict.md §5.

use aiken/collection/dict
use cardano/address.{Script}
use cardano/assets.{PolicyId, tokens}
use cardano/transaction.{OutputReference, Transaction, find_input}
use verdict/wrap.{locked, unlocked, wrapped_name}

validator wrapped_ada {
  /// WA1: only wADA, in one net quantity `q` (negative for a burn).
  /// WA2: what the transaction locks at the vault, less what it takes out,
  /// is at least `q`.
  mint(_redeemer: Data, own: PolicyId, self: Transaction) {
    expect [Pair(name, q)] = dict.to_pairs(tokens(self.mint, own))
    and {
      name == wrapped_name,
      locked(self.outputs, own) - unlocked(self.inputs, own) >= q,
    }
  }

  /// WA3: a vault UTxO is spent only where this policy mints or burns, so
  /// the mint handler checks the balance.
  spend(
    _datum: Option<Data>,
    _redeemer: Data,
    own_ref: OutputReference,
    self: Transaction,
  ) {
    expect Some(i) = find_input(self.inputs, own_ref)
    expect Script(own) = i.output.address.payment_credential
    !dict.is_empty(tokens(self.mint, own))
  }

  else(_) {
    fail
  }
}
