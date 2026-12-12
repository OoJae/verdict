//// Position token names and well-formedness predicates for addresses and
//// credentials. Pure; see spec/verdict.md §4.

use aiken/builtin
use aiken/collection/list
use aiken/primitive/bytearray
use cardano/address.{Address, Credential, Inline, Pointer, Script, VerificationKey}
use verdict/types.{PerOutcome, Resolver, Single}

/// YES token name for market `m`: one tag byte (1) followed by the leading 31
/// bytes of the market id. Always 32 bytes for a 32-byte market id.
pub fn yes_name(market_id: ByteArray) -> ByteArray {
  bytearray.push(bytearray.take(market_id, 31), 1)
}

/// NO token name for market `m`: tag byte 0 followed by the leading 31 bytes.
pub fn no_name(market_id: ByteArray) -> ByteArray {
  bytearray.push(bytearray.take(market_id, 31), 0)
}

/// A credential hash is exactly 28 bytes.
pub fn wf_cred(c: Credential) -> Bool {
  when c is {
    VerificationKey(h) -> builtin.length_of_bytearray(h) == 28
    Script(h) -> builtin.length_of_bytearray(h) == 28
  }
}

/// A well-formed address: well-formed payment credential, and either no stake
/// credential or an inline well-formed one. Pointer stake credentials fail.
pub fn wf_addr(a: Address) -> Bool {
  wf_cred(a.payment_credential) && when a.stake_credential is {
    None -> True
    Some(Inline(c)) -> wf_cred(c)
    Some(Pointer { .. }) -> False
  }
}

/// Every credential a resolver may authorize with.
pub fn resolver_credentials(r: Resolver) -> List<Credential> {
  when r is {
    Single { credential } -> [credential]
    PerOutcome { yes, no, void } -> [yes, no, void]
  }
}

/// True when `c` is one of the resolver's credentials.
pub fn is_resolver_credential(r: Resolver, c: Credential) -> Bool {
  list.has(resolver_credentials(r), c)
}
