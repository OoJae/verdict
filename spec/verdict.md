# Verdict protocol specification

Verdict is a settlement layer for binary event markets built as **conditional tokens** on Cardano, composed from [ContractsLibrary](https://github.com/input-output-hk/contracts-library) primitives. It implements the conditional-token design that ContractsLibrary explores in issues #7 and #26.

> **Status:** not audited. ContractsLibrary is a 0.x preview and is also not audited. Preprod and devnet only.

## 1. Mechanism

| Action | Effect |
|---|---|
| Mint a set | Lock `unit` of collateral (plus a mint fee). Receive 1 YES and 1 NO |
| Burn a set | Burn 1 YES and 1 NO, at any time before the claim deadline. Receive `unit` |
| Redeem after resolution | A winning token pays `unit` and a losing token pays 0. If the market is Void or timed out, every token pays `unit / 2` |
| Pure burn | Anyone may destroy their own tokens at any time. No value moves |

`unit` is always even, so the half payout is exact. Price discovery is external: YES and NO are ordinary native tokens that any venue or DEX can trade.

## 2. Actors

| Actor | Powers | Bound |
|---|---|---|
| Creator | Opens a market and chooses its terms within the governed config. Receives the creator share of the residual. Retires the beacon after the claim deadline | Terms are immutable after creation |
| Resolver | Any `Credential`: a key, a native multisig, the `committee` script, or a DAO effect. Proposes the outcome inside `[resolve_after, resolution_timeout]` | Public challenge window. The guardian can veto. If no proposal arrives, the market times out |
| Guardian | Native-script M-of-N, snapshotted per market. Can Veto a live proposal, which makes the market Disputed, then Arbitrate before `decide_by` | Acts only on a proposal and only inside its windows. Inaction after a veto leads to Void |
| Committee | M-of-N credential (`committee`) that governs the market config (S_M) | CF1–CF11 bounds, the Settings `apply_delay`, and the fact that live markets use snapshots |
| Holders | Mint, burn, redeem, merge | Can always exit without admin, resolver or Settings cooperation (I7) |

## 3. Scripts

| Script | Purposes | Parameters |
|---|---|---|
| `verdict_settings` (S_M) | mint, spend | seed UTxO, propose auth, apply auth, `apply_delay`, token name, `ConfigBounds` |
| `committee` | withdraw, publish | S_C policy, S_C token name, nonce |
| `outcome` | mint (beacon), spend (market UTxO) | S_M policy, S_M token name |
| `pool` | mint (YES/NO), spend (vault), withdraw (accountant), publish | outcome policy, S_M policy, S_M token name |
| `test_usd` | mint | `max_per_tx` |
| `reference_vault` | always fails | none |
| `order` (L1 venue) | spend | `nonce` |
| `resolve_effect` (L2) | withdraw, publish | DAO proposal policy, outcome policy, market id, side (`Outcome`) |
| `bls_attestor` (L3) | withdraw, publish | outcome policy, group public key (96-byte compressed G2), network tag |

The hash order has no cycles: native scripts, then S_C (the library's Settings), then `committee`, then S_M, then `outcome`, then `pool`. `order` depends on nothing, and adding it changed no other script. `resolve_effect` depends on `outcome` and on a ContractsLibrary DAO's proposal validator, and `bls_attestor` on `outcome` alone; nothing depends on either, so adding them changed no other script.

## 4. State

**Market UTxO.** It sits at the `outcome` address and holds lovelace plus one beacon, which is named `market_id = blake2b_256(serialise(seed))`. Its datum is a `MarketDatum`: immutable terms plus `status`.

**Question.** `question_hash` is the SHA-256 of the question's text. For a question document (title, description, sources, void rule), that text is the document's canonical JSON: those four keys in that order, without whitespace (`questionText` in the SDK). The sources and the void rule are therefore fixed when the market opens, and anyone can check a proposal against them. The chain stores only the hash; the texts are published in `deployments/<network>.questions.json`.

**Pool UTxO.** It sits at the `pool` address with no stake credential. It holds lovelace plus the exact collateral asset, and its datum is the `PoolDatum` snapshot of the market terms. A market may have several pools, and their collateral is summed.

**Position tokens.** They are issued under the `pool` policy:
- `yes_name(m) = 0x01 ‖ m[0..31]`
- `no_name(m) = 0x00 ‖ m[0..31]`

**Status machine:**

```
Open ──Propose(resolver)──▶ Proposed{o, f = hi + cw}
Proposed ──Veto(guardian), hi < f──▶ Disputed{o, d = hi + cw}
Disputed ──Arbitrate(guardian, o'), hi < d──▶ Decided{o'}
```

Finality comes from time alone; no transaction is needed.

**Effective resolution** (`phase.effective`). Status is evaluated before time:

| Status | Lower bound `lo` | Effective |
|---|---|---|
| Open | `lo > resolution_timeout` | TimedOut |
| Open | otherwise | Pending |
| Proposed{o, f} | `lo ≥ f` | Final(o) |
| Proposed{o, f} | otherwise | Pending |
| Disputed{_, d} | `lo ≥ d` | Final(Void) |
| Disputed{_, d} | otherwise | Pending |
| Decided{o} | any | Final(o) |

## 5. Transactions and rules

### outcome

**CreateMarket{seed, out_ix}:**
- **C1** The seed UTxO is spent.
- **C2** Exactly one beacon `token_name_from_ref(seed)` is minted.
- **C3** The market output is at the outcome address. It holds only lovelace plus the beacon, has an inline datum, and has no reference script.
- **C4** `market_id` matches the beacon, `status` is Open, and `question_hash` is 32 bytes.
- **C5** The S_M config is read and must not be paused.
- **C6** The collateral is allowed, `unit ≥ min_unit`, and `unit` is even.
- **C7** The fee, creator share, fee address, guardian and challenge window equal the config (snapshots).
- **C8** Timing, with a finite upper bound `hi`:
  - `cutoff ≥ hi + min_trading_window`;
  - `resolve_after ≥ cutoff`;
  - `resolution_timeout ≥ resolve_after + min_resolution_window`;
  - `claim_deadline ≥ resolution_timeout + 2·cw + min_claim_window`.
- **C9** Resolvers ≠ guardian, and neither is the outcome script.
- **C10** The creator and resolvers are well-formed.
- **C11** Every resolver key signs.
- **C12** A creation fee output to `fee_address` is tagged `CreationFee{m}`.

**ProposeResolution{o, out_ix}** (PR1–PR4):
- The status is Open.
- `lo ≥ resolve_after` and `hi ≤ resolution_timeout`.
- The resolver credential for `o` authorizes.
- The continuation keeps the address and beacon, has no less lovelace, and changes only the status, to `Proposed{o, hi + cw}`.

**Veto{out_ix}** (VT1–VT3): the status is Proposed, `hi < f`, and the guardian authorizes. The status becomes `Disputed{o, hi + cw}`.

**Arbitrate{o', out_ix}** (AR1–AR3): the status is Disputed, `hi < d`, and the guardian authorizes. The status becomes `Decided{o'}`.

**Retire** (RT1–RT3): `lo > claim_deadline`, the beacon is burnt, and the creator authorizes.

**RetireBeacon:** burns exactly one beacon whose market UTxO is spent in the same transaction.

### pool

The `mint` and `spend` handlers only require the pool's own withdrawal. The `withdraw` handler (the accountant) runs once per transaction, with `Account([m])` (one market per transaction in v1).

**W1–W3:**
- Every pool input carries a `PoolDatum` for `m`.
- Only `yes_name(m)` and `no_name(m)` are minted or burnt under the policy.

**Modes**, checked in order:
1. **PURE_BURN** (K17): no pool inputs or outputs, and only burns. Accepted.
2. **SWEEP** (K13): the pool inputs have identical datums, and `lo > claim_deadline`.
   - There is no pool output and no mint.
   - Residual `R`, creator cut `cc = ⌊R·creator_share_bps/10000⌋`, protocol cut `pc = R − cc`.
   - Each non-zero cut is paid to its address by outputs tagged `SweepTag{m, role}`.
   - The beacon and Settings are not read.
3. **ACCOUNT**: the market datum is read from a reference input that holds the beacon at the outcome address (AC1).
   - **AC2** Pool inputs carry `canonical(md)`.
   - **AC3** At most one pool output, which is clean: the exact address, the canonical datum, no reference script, and only lovelace plus the exact collateral.
   - **AC4** `Δ` = collateral out − collateral in.

### Accountant case table (ACCOUNT mode)

| Label | Shape | Requirement |
|---|---|---|
| K12 after_deadline | `hi` missing or `> claim_deadline` | reject |
| K3 mixed | one side minted, the other burnt | reject |
| K2 mint_unequal | `Y ≠ N`, at least one positive | reject |
| K1 mint | `Y = N = k > 0`, Open, `hi ≤ cutoff` | S_M not paused, K16 holds, and `Δ ≥ k·unit + ⌈k·unit·bps/10⁴⌉` |
| K11 mint_late | `Y = N > 0`, not Open or `hi > cutoff` | reject |
| K4 burn_set | `Y = N = −k` | `Δ ≥ −k·unit` |
| K5–K8 redeem | unpaired burn, effective resolution final | `Δ ≥ −payout` |
| K9 unpaired_pending | unpaired burn, effective resolution pending | reject |
| K10 merge | no mint, ≥ 2 pools in, 1 out | `Δ ≥ 0` |
| K10x touch | no mint, any other shape | reject |

**K16** (poisoned roles, checked on mint): the pool credential must not be:
- a resolver;
- the guardian;
- the creator's or fee address's payment credential.

The outcome credential must not be the creator's or fee address's payment credential either. Anyone can satisfy the pool credential (any pure burn invokes it), so it must never hold a role in a market with positions.

### verdict_settings

This is the ContractsLibrary `settings/reference` body (one-shot NFT, timelocked Propose/Apply, Close). The datum predicate is `validate_market_config`, which checks CF1–CF11:
- the collateral list is non-empty, has at most 8 entries, is unique, and contains no ADA;
- `min_unit` is even and within bounds;
- creation fee ≤ 100 ADA;
- mint fee ≤ 200 bps;
- creator share ≤ 5000 bps;
- the windows are between deployment floors and their ceilings;
- the fee address is a key address;
- the guardian is well-formed.

### committee

- **withdraw:** `signed_m_of_n` over the members in its own Settings instance (S_C).
- **publish:** registration only.

### order (L1 venue)

A limit order for any two native assets, used to trade YES and NO against the collateral. It reads no market, pool or Settings state.

`OrderDatum{owner: Credential, offer, ask: AssetClass, price_num, price_den, min_fill, valid_until: Option<Int>, prev_input: Option<OutputReference>}`. The price of one `offer` unit is `price_num / price_den` units of `ask`.

**Fill{out_ix}** (anyone):
- **F1** Output `out_ix` is at the same full address, has no reference script, and its inline datum is the input's with `prev_input := Some(own_ref)`. Two order inputs can therefore never share one continuation.
- **F2** Only `offer` decreases and only `ask` increases (exact asset classes, both native, different). Lovelace does not decrease; every other asset is carried over unchanged.
- **F3** `price_num > 0`, `price_den > 0`, `taken > 0`, and `given · price_den ≥ taken · price_num`. A positive price makes `given` positive, so a fill can never take the proceeds of earlier fills.
- **F4** `taken ≥ min_fill`, or nothing of `offer` is left.
- **F5** If `valid_until = Some(t)`, the transaction's upper bound is finite and at most `t`.

**Cancel** (owner): **F6** `is_authorized(owner)`.

No fee is taken. Proceeds accumulate in the continuation until the owner cancels. An order UTxO without a well-formed inline `OrderDatum` can be spent by nobody, so the SDK only places orders it built itself.

### resolve_effect (L2, DAO-resolved markets)

Lets a ContractsLibrary DAO poll resolve one market. A DAO-resolved market's resolver is `PerOutcome { yes, no, void }`, where each credential is `Script(resolve_effect(proposal_policy, outcome_policy, market_id, side))` for its side. A poll lists the three hashes as its `results`, one option per outcome. When the poll ends, the DAO's proposal validator declares the winner (the single top option, with at least the `execute` threshold) in `EndProposal { winner }` and requires the winner's withdrawal. That withdrawal is also the resolver credential `outcome` checks in PR3, so ending the poll and proposing the market happen in one transaction.

**withdraw** (anyone may submit):
- **RE1** `am_i_the_winner(proposal_policy, own_hash)`: exactly one input at the proposal validator's address holding a proposal token is spent, with `EndProposal { winner: Some(own_hash) }`. The proposal validator has already checked that declaration against the tally.
- **RE2a** The market (the input at the outcome address holding the `(outcome_policy, market_id)` beacon) is spent with `ProposeResolution { outcome: side }`. `outcome` checks the status, the window and the continuation.
- **RE2b** Or the market is a reference input that can no longer take a proposal: its status is not `Open`, or it is `Open` and the transaction's lower bound is after `resolution_timeout`. This only lets the poll close (the DAO requires the winner's withdrawal to end it); it changes no market.
- The handler accepts RE1 and (RE2a or RE2b).

**publish:** **RE3** registration only.

Each instance is bound to one market and one side by its parameters, so a winning poll can authorize exactly one action: proposing that side on that market. A poll that names the effects of a different market, or a transaction that proposes the other side, fails. Being a resolver changes nothing else: the challenge window, the guardian's veto and the timeout apply as for any resolver.

### bls_attestor (L3, attestor-resolved markets)

A resolver credential held by a group of attestors. The group holds Shamir shares of one BLS12-381 secret key. Any `t` of its `n` attestors sign a market's outcome; their partial signatures combine off-chain (with Lagrange coefficients) into one signature under the group's public key. An attestor-resolved market's resolver is `Single(Script(bls_attestor))`. One instance serves every market the group resolves, because each signature names its market and outcome.

Signatures use the minimal-signature-size variant: a 48-byte compressed G1 signature and a 96-byte compressed G2 public key. The message is hashed to G1 with the basic scheme's tag, `BLS_SIG_BLS12381G1_XMD:SHA-256_SSWU_RO_NUL_`. The signed message is

`blake2b_256(network_tag ‖ outcome_policy ‖ market_id ‖ tag(outcome))`, where `tag` is one byte: `00` Yes, `01` No, `02` Void.

**withdraw** (anyone may submit; the redeemer is the signature):
- **BA1** The transaction proposes exactly one market: exactly one input at the outcome address is spent with `ProposeResolution`, and that input holds the beacon of the `market_id` its datum names.
- **BA2** `e(signature, g2) = e(H(message), group_key)` for that market's id and proposed outcome. A malformed point fails.
- The handler accepts BA1 and BA2.

**publish:** **BA3** registration only.

A signature authorizes one proposal: that outcome, on that market, for this deployment (the outcome policy) and this network (the tag). Anyone may submit it, as for any attested answer. Once the market is proposed it is no longer `Open`, so the same signature cannot be used again. Being a resolver changes nothing else: the challenge window, the guardian's veto and the timeout apply as for any resolver. The chain checks one signature against one key whatever `t` and `n` are, so the cost does not grow with the group: about 1.15 billion CPU steps and 163,000 memory units, under an eighth of the 10 billion steps a transaction may use.

## 6. Invariants

- **I1 Solvency.** `C(m) ≥ L(m)` in every reachable state, where `L` is `unit·max(S_Y, S_N)` while pending and the payout liability once final.
- **I4 Authentic positions.** Tokens are minted only through K1, on an authentic, open market, before the cutoff.
- **I5 Unique markets.** There is one beacon per `market_id`, ever.
- **I6 Immutable terms.** Only `status` changes, and only along the three arcs above. A final effective resolution never changes.
- **I7 Honest exit.** Before the claim deadline any holder can exit through K4, and through K5–K8 once the market is final. Neither path reads Settings.
- **I8 Settings reads.** S_M is read only by CreateMarket and K1.
- **I10 Clean pools.** Collateral is counted only by its exact asset class.
- **I11 No double satisfaction:**
  - one equation per market per transaction;
  - tagged fee and sweep outputs;
  - one beacon per market continuation.
- **I12 Time partition.** Cutoff, timeout, `f`, `d` and the claim deadline are strict boundaries.
- **I13 Sweep independence.** Sweep reads only `PoolDatum` snapshots.
- **I17 Pool credential.** It is satisfiable by anyone (K17), and it never holds a role in a market with positions (K16).
- **I18 Venue.** A fill pays the owner at least the order's price for what it takes, into the order's own continuation (F1–F3); only the owner removes an order's value (F6).

## 7. Known limitations and inherited trust

- **Not audited.** Neither Verdict nor ContractsLibrary has been audited.
- **Resolution trust.**
  - Markets trust their resolver, bounded by the challenge window, the guardian and the timeout.
  - A guardian majority can misdecide a disputed market.
  - A resolver colluding with the guardian can decide a market arbitrarily.
  - A DAO-resolved market is decided by the stake that wins its poll. Anyone with the DAO's `create` threshold can open a poll on it, and `EndProposal` is permissionless. If no poll ends inside the resolution window, the market times out to Void.
  - An attestor-resolved market trusts any `t` of the group's `n` attestors. `t` colluding attestors can sign any outcome, and the first proposal submitted stands unless the guardian vetoes it. Fewer than `t` learn nothing about the key. How the shares were dealt is outside the protocol (a dealer, or a distributed key generation).
  - A poll whose winner is the effect of a market that has since been retired can no longer end, because RE2 needs that market as an input or a reference input. Its proposal deposit stays at the proposal address. Retiring comes after the claim deadline, long after the market's resolution window.
- **Single operator on preprod.** The preprod guardian, committee and S_C admin keys, and the five attestor shares, are held by one operator. The M-of-N and t-of-n structures are real; the independence is not.
- **Unrecoverable deposits.** Pool, committee, `bls_attestor` and `resolve_effect` stake deposits are never refunded (three registrations per DAO-resolved market). Reference scripts in `reference_vault` are locked permanently.
- **Transaction scope.**
  - One market per transaction.
  - The accountant cannot share a transaction with a status change of the same market, because the market UTxO must be a reference input.
- **Stray UTxOs.** A UTxO sent directly to the pool address without an inline `PoolDatum` can never be spent: the accountant rejects every transaction that includes it. Funds sent there by mistake are lost.
- **Griefing.** Touching pools and planting dust pools cost the attacker fees and affect liveness only. Off-chain readers filter non-canonical pools.
- **Collateral.** `tUSD` is a test asset. A real stablecoin issuer can freeze assets held by pools.
- **Regulation.** Any mainnet deployment is the deployer's regulatory responsibility.

## 8. Resolution as a service (off-chain procedure)

The validators bound *who* may resolve and *when*. This section states *how* the preprod resolver and guardian decide, so anyone can repeat their work.

**Question documents.** A market's `question_hash` commits to its question document (§4): title, description, sources and void rule. The documents are published in `deployments/<network>.questions.json`. An ADA/USD document is a function of its threshold and observation minute, so a market need not be listed there: its CreateMarket carries a CIP-20 message (label 674) with the market id, the question hash, the threshold and the minute, and a proposal or a guardian's decision carries the same terms in its evidence. A reader or keeper rebuilds the document from the message of the transaction that last wrote the market UTxO, and uses it only if its canonical text hashes to `question_hash`. The message carries no authority: a wrong one rebuilds a text whose hash does not match. Preprod markets ask ADA/USD threshold questions:

| Field | Content |
|---|---|
| Title | `Will ADA/USD be at or above <threshold> USD at <YYYY-MM-DD HH:MM> UTC?` |
| Sources | Kraken `ADAUSD` 1-minute OHLC; Coinbase Exchange `ADA-USD` 1-minute candles |
| Price | The mean of the two sources' closes of their latest 1-minute candle that opens before the observation time and at most 10 minutes before it |
| Void rule | Void if either source has no such candle, or the two closes differ by more than 0.5% of the lower one |

**Resolver** (`off-chain/src/keepers/watch.ts`, `resolverRound`):
1. Waits until `resolve_after` and one minute past the observation time.
2. Reads both sources and applies the price rule and the void rule.
3. Proposes the answer.

If a source has not answered after 10 minutes, the void rule applies. Each proposal carries its evidence as a CIP-20 message (label 674): market id, question hash, both closes, threshold and observation time.

**Attestor group** (`off-chain/src/attestor-node.ts`, `attestorRound`), for markets whose resolver is `bls_attestor`:
1. Waits as the resolver does.
2. Each attestor reads both sources itself and applies the same rules. It would sign only its own answer.
3. When `t` attestors have the same answer, their partial signatures combine into the group's signature, and the group proposes that answer with the same CIP-20 evidence plus the attestors' numbers. If no `t` agree, nothing is proposed, and the market times out to Void if that lasts past its resolution window.

**Guardian watch** (`guardianRound`):
1. For every market in `Proposed`, independently reads the same sources and computes its own answer.
2. If its answer differs from the proposal, vetoes inside the challenge window. The veto carries the guardian's evidence.
3. If asked to arbitrate, decides a `Disputed` market with its own answer. Otherwise the market lapses to Void at `decide_by`.

**Checks anyone can run.** Both sources answer cross-origin requests, so a browser can recompute any ADA/USD market's answer from its published document and compare it with the proposal on chain. Kraken serves 1-minute candles for only about the last 12 hours, so a later check can re-fetch only the Coinbase close and compare it with the evidence the proposal carries.

**Limits.**
- Both keepers trust the two exchanges' public data.
- On preprod one operator runs the resolver, holds all three guardian keys and all five attestor shares, so these roles are not independent there (§7).
