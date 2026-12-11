//// `test_usd`: preprod and devnet test collateral ("tUSD"). Anyone may mint
//// up to `max_per_tx` per transaction, and anyone may burn. Never deployed to
//// mainnet. See spec/verdict.md §B.7.

use aiken/collection/dict
use cardano/assets.{PolicyId}
use cardano/transaction.{Transaction}

validator test_usd(max_per_tx: Int) {
  mint(_redeemer: Data, own: PolicyId, self: Transaction) {
    expect [Pair(name, q)] = dict.to_pairs(assets.tokens(self.mint, own))
    name == "tUSD" && q <= max_per_tx
  }

  else(_) {
    fail
  }
}
