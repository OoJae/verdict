//// The accounting of `wrapped_ada`: what a transaction locks in the vault and
//// what it takes out. See `wrapped_ada` in spec/verdict.md §5.

use aiken/collection/list
use cardano/address.{Address, Script}
use cardano/assets.{PolicyId, lovelace_of, without_lovelace}
use cardano/transaction.{Input, NoDatum, Output}

/// The one asset name the policy mints: "wADA", one unit per lovelace.
pub const wrapped_name: ByteArray = "wADA"

/// The vault's own address: the script's payment credential, no stake part.
pub fn vault_address(own: PolicyId) -> Address {
  Address { payment_credential: Script(own), stake_credential: None }
}

/// WA2: an output that counts as locked. It sits at the vault address itself,
/// holds nothing but lovelace and has no datum and no reference script, so
/// anyone who burns wADA can spend it later.
pub fn is_vault_output(o: Output, own: PolicyId) -> Bool {
  and {
    o.address == vault_address(own),
    o.datum == NoDatum,
    o.reference_script == None,
    without_lovelace(o.value) == assets.zero,
  }
}

/// Lovelace locked by this transaction's outputs (WA2).
pub fn locked(outputs: List<Output>, own: PolicyId) -> Int {
  list.foldl(
    outputs,
    0,
    fn(o, sum) {
      if is_vault_output(o, own) {
        sum + lovelace_of(o.value)
      } else {
        sum
      }
    },
  )
}

/// Lovelace taken out of the vault: every input whose payment credential is
/// the vault's, whatever its stake part or datum (WA2).
pub fn unlocked(inputs: List<Input>, own: PolicyId) -> Int {
  list.foldl(
    inputs,
    0,
    fn(i, sum) {
      if i.output.address.payment_credential == Script(own) {
        sum + lovelace_of(i.output.value)
      } else {
        sum
      }
    },
  )
}
