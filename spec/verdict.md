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
| Guardian | Native-script M-of-N, or the `dispute` script with an arbiter (any holder may then veto with a bond); snapshotted per market. Can Veto a live proposal, which makes the market Disputed, then Arbitrate before `decide_by` | Acts only on a proposal and only inside its windows. Inaction after a veto leads to Void |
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
| `dispute` (open disputes) | withdraw (guardian), mint (bond token), spend (bonds), publish | outcome policy, arbiter `Credential`, bond (lovelace) |
| `when_verdict` | withdraw, publish | outcome policy, market id, side (`Outcome`), `then` (`Credential`) |

The hash order has no cycles: native scripts, then S_C (the library's Settings), then `committee`, then S_M, then `outcome`, then `pool`. `order` depends on nothing, and adding it changed no other script. `resolve_effect` depends on `outcome` and on a ContractsLibrary DAO's proposal validator, and `bls_attestor` on `outcome` alone; nothing depends on either, so adding them changed no other script. `dispute` and `when_verdict` also depend on `outcome` alone. A market names its guardian as a plain credential snapshotted from S_M, so `dispute` becomes the guardian of new markets through a committee config change, with no other script rebuilt.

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
- **C3** The market output is at the outcome address, with no stake credential. It holds only lovelace plus the beacon, has an inline datum, and has no reference script.
- **C4** `market_id` matches the beacon, `status` is Open, and `question_hash` is 32 bytes.
- **C5** The S_M config is read and must not be paused.
- **C6** The collateral is allowed, `unit ≥ min_unit`, and `unit` is even.
- **C7** The mint fee, creator share, fee address, guardian and challenge window equal the config (snapshots).
- **C8** Timing, with a finite upper bound `hi`:
  - `cutoff ≥ hi + min_trading_window`;
  - `resolve_after ≥ cutoff`;
  - `resolution_timeout ≥ resolve_after + min_resolution_window`;
  - `claim_deadline ≥ resolution_timeout + 2·cw + min_claim_window`.
- **C9** Resolvers ≠ guardian, and neither is the outcome script.
- **C10** The creator and resolvers are well-formed.
- **C11** Every resolver key signs.
- **C12** When the config's creation fee is non-zero, the outputs at exactly `fee_address` whose inline datum is `CreationFee{m}` hold at least that many lovelace in total.

**ProposeResolution{o, out_ix}:**
- **PR1** The status is Open.
- **PR2** `lo ≥ resolve_after` and `hi ≤ resolution_timeout`, both bounds finite.
- **PR3** The resolver credential for `o` authorizes.
- **PR4** The continuation keeps the address and beacon, has no less lovelace, and changes only the status, to `Proposed{o, hi + cw}`.

**Veto{out_ix}:** the status is Proposed. **VT1** `hi < f`; **VT2** the guardian authorizes; **VT3** the continuation is as in PR4 with the status `Disputed{o, hi + cw}`.

**Arbitrate{o', out_ix}:** the status is Disputed. **AR1** `hi < d`; **AR2** the guardian authorizes; **AR3** the continuation is as in PR4 with the status `Decided{o'}`.

**Retire:** **RT1** `lo > claim_deadline`; **RT2** this market's beacon is burnt, and nothing else under the policy; **RT3** the creator authorizes.

**RetireBeacon:** **RB1** exactly one beacon is burnt, and nothing else is minted under the policy; **RB2** that beacon's market UTxO is spent in the same transaction, so the spend handler runs, where only Retire can succeed.

### pool

The `mint` (**PM1**) and `spend` (**PS1**) handlers only require the pool's own withdrawal. The `withdraw` handler (the accountant) runs once per transaction, with `Account([m])` (one market per transaction in v1). The `publish` handler (**PP1**) accepts only the credential's registration: it can never be deregistered or delegated.

- **K15** A pool UTxO is spent, or positions are minted or burnt, only in a transaction that runs the accountant: the pool credential's withdrawal (PM1, PS1).
- **W1** The accountant runs as the pool's own script credential, for any withdrawal amount, and its redeemer names exactly one market.
- **W2** Every pool input carries an inline `PoolDatum` for `m`.
- **W3** Only `yes_name(m)` and `no_name(m)` are minted or burnt under the policy.

**Modes**, checked in order:
1. **PURE_BURN** (**K17**): no pool inputs or outputs, and only burns. Accepted.
2. **SWEEP** (**K13**): the pool inputs have identical datums, and `lo > claim_deadline`.
   - There is no pool output and no mint.
   - Residual `R`, creator cut `cc = ⌊R·creator_share_bps/10000⌋`, protocol cut `pc = R − cc`.
   - Each non-zero cut is paid to its address by outputs tagged `SweepTag{m, role}`.
   - The beacon and Settings are not read.
3. **ACCOUNT**: **AC1** the market datum is read from a reference input that holds the beacon at the outcome address.
   - **AC2** Pool inputs carry `canonical(md)`.
   - **AC3** At most one pool output, which is clean: the exact address, the canonical datum, no reference script, and only lovelace plus the exact collateral.
   - **AC4** `Δ` = collateral out − collateral in.

### Accountant case table (ACCOUNT mode)

Ten rows; with SWEEP (K13), PURE_BURN (K17) and K15 above and the role rule K16 below they make up rules K1–K17. K14 is unused. K15 is enforced by the pool's mint and spend handlers, not by the accountant.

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
| K10 merge | `Y = N = 0` (no mint and no burn), ≥ 2 pools in, 1 out | `Δ ≥ 0` |
| K10x touch | no mint, any other shape | reject |

The redeem row pays by the effective resolution, for `y` YES and `n` NO burnt (`y ≠ n`): **K5** `Final(Yes)` pays `y·unit`; **K6** `Final(No)` pays `n·unit`; **K7** `Final(Void)` pays `(y + n)·unit/2`; **K8** `TimedOut` pays `(y + n)·unit/2`.

**K16** (poisoned roles, checked on mint): the pool credential must not be:
- a resolver;
- the guardian;
- the creator's or fee address's payment credential.

The outcome credential must not be the creator's or fee address's payment credential either. Anyone can satisfy the pool credential (any pure burn invokes it), so it must never hold a role in a market with positions.

### verdict_settings

This is the ContractsLibrary `settings/reference` body (one-shot NFT, timelocked Propose/Apply, Close). The datum predicate is `validate_market_config`, which checks CF1–CF11:
- **CF1** the datum is a `MarketConfig`; a value of another shape fails;
- **CF2** the collateral list is non-empty, has at most 8 entries, is unique, and contains no ADA;
- **CF3** `min_unit` is even and within bounds;
- **CF4** creation fee ≤ 100 ADA;
- **CF5** mint fee ≤ 200 bps;
- **CF6** creator share ≤ 5000 bps;
- **CF7** the challenge window, **CF8** the claim window and **CF9** the trading and resolution windows are between deployment floors and their ceilings;
- **CF10** the fee address is a key address;
- **CF11** the guardian is well-formed.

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

**OB1** (off-chain) The validator fills any order as its datum states (F2). The SDK's book holds an order only if one asset is a market's exact YES or NO under this deployment's pool policy and the other is that market's exact collateral, and `buyParts` and `sellParts` refuse to fill any other order.

### resolve_effect (L2, DAO-resolved markets)

Lets a ContractsLibrary DAO poll resolve one market. A DAO-resolved market's resolver is `PerOutcome { yes, no, void }`, where each credential is `Script(resolve_effect(proposal_policy, outcome_policy, market_id, side))` for its side. A poll lists the three hashes as its `results`, one option per outcome. When the poll ends, the DAO's proposal validator declares the winner (the single top option, with at least the `execute` threshold) in `EndProposal { winner }` and requires the winner's withdrawal. That withdrawal is also the resolver credential `outcome` checks in PR3, so ending the poll and proposing the market happen in one transaction.

**withdraw** (anyone may submit):
- **RE1** `am_i_the_winner(proposal_policy, own_hash)`: exactly one input whose payment credential is the proposal validator's (with any stake part) holding a proposal token is spent, with `EndProposal { winner: Some(own_hash) }`. RE1 relies on the proposal validator, which runs in the same transaction and refuses a winner the tally does not give; the end-to-end suite shows a forged winner refused there.
- **RE2a** The transaction proposes exactly one market, and it is this one on `side`: exactly one input at the outcome address is spent with `ProposeResolution`, its inline `MarketDatum` names `market_id`, it holds that beacon, and the proposed outcome is `side`. `outcome` checks the status, the window and the continuation.
- **RE4** (with RE2a) The poll is this market's poll. Its inline `ProposalDatum` must satisfy both:
  - `results == [y, n, v]`, where the market's resolver is `PerOutcome { Script(y), Script(n), Script(v) }` and this script is the one for `side`. A poll with one option, options out of order, or a fourth option cannot propose.
  - `start_time + draft_length ≥ resolve_after`: the draft ends no earlier than the event, so the library's `EndVotingStage` (which needs `lower ≥ start_time + draft_length + voting_length`) cannot close voting until at least `voting_length` after it. The library takes ballots from the moment a draft is accepted, so ballots cast before the event count; what RE4 guarantees is that every staker has the whole voting stage once the event is known.
- **RE2b** Or the transaction proposes no market, and this market is a reference input that can no longer take a proposal: its status is not `Open`, or it is `Open` and the transaction's lower bound is after `resolution_timeout`. This only lets the poll close (the DAO requires the winner's withdrawal to end it); it changes no market.
- The handler accepts RE1 and (RE2a with RE4, or RE2b).

**publish:** **RE3** registration only.

Each instance is bound to one market and one side by its parameters, and a transaction that runs it may propose no other market, so a winning poll can authorize exactly one action: proposing that side on that market. A poll that names the effects of a different market, a transaction that proposes the other side, and a market that names another market's effects as its own resolver all fail. Being a resolver changes nothing else: the challenge window, the guardian's veto and the timeout apply as for any resolver.

The SDK opens a poll only when its draft would end at or after the market's `resolve_after` (`createPollParts`), and lists only polls whose options are the market's three effects (`pollsForMarket`). RE1 and the library check only the payment credential of a poll or a ballot, and the library only that of a stake position, so any of them may sit at its script with any stake part attached: a stake key, a stake script or a stake pointer. The SDK therefore lists polls, ballots and stake positions by payment credential, not by address (`listPolls`, `listVotes`, `listPositions`), and the app and the CLI mark a poll at such an address (`atStakeVariant`).

**Earlier build.** RE2a's single-market rule, RE2b's no-proposal rule and RE4 were added after the original preprod deployment (review of 2026-12-11, `reports/review/2026-12-11.md`). Markets created before then name the original build of `resolve_effect` (hash `b6549f52…`), whose RE2a only checked that the market was spent with `ProposeResolution { side }`. Their terms are immutable, so they keep those rules: a winning poll that names their effects proposes whatever its options or timing, and the guardian's veto is the check. The SDK (`EFFECT_VERSIONS`, `daoVersionOf`) and the app still recognise them and label them as original-build markets.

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

### dispute (open disputes)

A guardian credential that opens the veto to everyone. A market whose guardian is `Script(dispute)` can be disputed by any holder who locks a bond in ADA; an `arbiter`, the credential that would otherwise be the guardian, then decides. One instance serves every market that names it. Nothing in `outcome` or `pool` knows about bonds: the market moves through the same Veto and Arbitrate arcs as with any guardian.

A **bond** is a UTxO at the script's own address (no stake part, no reference script) holding at least `bond` lovelace and one bond token named after the market (`policy = dispute`), with an inline `Bond { market_id, challenger, proposed, claim_deadline }`.

**withdraw** (the guardian acting). In every case exactly one input sits at the outcome address; it holds its beacon, its guardian is this script, and it is spent with `Veto` or `Arbitrate`. This script's withdrawal authorizes anything that names `Script(dispute)`, so a second market in the same transaction could otherwise be proposed or retired under it.
- **DG1 Rule.** The arbiter authorizes. No bond token is minted or burned, and no bond is spent. With it the arbiter vetoes any proposal or arbitrates a disputed market, as a guardian would.
- **DG2 Challenge.** Anyone vetoes a `Proposed` market by locking a bond: exactly one bond token for that market is minted, the indexed output is a well-formed bond whose `proposed` is the proposal's outcome and whose `claim_deadline` is the market's, holding at least `bond` lovelace; no bond is spent.
- **DG3 Stand.** If the arbiter has not decided by the last `1/3` of the decision window (`lo ≥ decide_by − challenge_window/3`), anyone arbitrates the disputed market to the outcome that was proposed, spends its one bond, burns its token, and returns the whole bond to the challenger. A market the arbiter vetoed itself has no bond and cannot be let stand.

**mint.** **DB1** One bond token at a time: `+1` only with this script's withdrawal (which checks DG2), `−1` always (each spend checks its own burn).

**spend** (a bond). One bond per transaction, and its token is burned.
- **DB2 Stood.** Only with this script's withdrawal, which only DG3 passes with a bond spent.
- **DB3 Settle, decided.** With the market read by reference: decided as proposed, the bond, less a 2 ADA tip for the settler, is donated to the Cardano treasury (`treasury_donation`); decided otherwise, including Void, the whole bond goes back to the challenger in an output tagged with the bond's reference.
- **DB4 Settle, lapsed.** The market is still `Disputed` at `lo ≥ decide_by`, so it is effectively Void: the bond is donated as in DB3. Disputing therefore cannot be used to turn a loss into a Void for free.
- **DB5 Expire.** After the market's claim deadline any bond goes back to its challenger, so no bond outlives its market (a retired market can no longer be read to settle it).

**publish:** **DG4** registration only.

Nobody in the protocol earns from turning a dispute down: a confirmed bond goes to the treasury. The arbiter is trusted to decide (§7); the bond only prices a frivolous challenge.

### when_verdict (results as credentials)

A credential that authorizes only after a market has resolved a chosen side, so another contract can wait on a Verdict result without knowing anything about Verdict. Each instance is bound by its parameters to one market, one side and one `then` credential, so it can be written into a datum before the market resolves. The example the tests run is a ContractsLibrary linear vesting grant whose beneficiary is `when_verdict(m, Yes, holder)`: it vests to the holder only once market `m` is finally Yes, and whatever never vests goes back to the locker after the grant's recovery time.

**withdraw** (anyone may submit):
- **WV1** A reference input at the outcome address holds exactly one beacon `market_id`, and its inline datum is a `MarketDatum` naming that market.
- **WV2** Its effective resolution at the transaction's lower bound is `Final(side)` (the same `effective` the pool uses for payouts): decided as `side`; or proposed as `side` with the challenge window over; or, for `side = Void`, disputed past `decide_by`.
- **WV3** `then` authorizes (a signature, or its own withdraw-0).

**publish:** **WV4** registration only.

It holds nothing and changes nothing. A result can be proven while the market UTxO exists, which is until its creator retires it after the claim deadline; a market that times out `Open` has no result here.

## 6. Invariants

- **I1 Solvency.** Until the claim deadline, `C(m) ≥ L(m)` in every reachable state, where `L` is `unit·max(S_Y, S_N)` while pending and the payout liability once final.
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
- **I12 Time partition.** `lo` and `hi` are the finite bounds of a transaction's validity range; the ledger treats `hi` as exclusive. Minting needs `hi ≤ cutoff`; proposing needs `lo ≥ resolve_after` and `hi ≤ resolution_timeout`; a veto needs `hi < f` and a decision `hi < d`; exits need `hi ≤ claim_deadline`, and sweeping and retiring `lo > claim_deadline`. Where `resolve_after = cutoff`, the last mint ends before any proposal can start, because `hi` is exclusive.
- **I13 Sweep independence.** Sweep reads only `PoolDatum` snapshots.
- **I17 Pool credential.** It is satisfiable by anyone (K17), and it never holds a role in a market with positions (K16).
- **I18 Venue.** A fill pays the owner at least the order's price for what it takes, into the order's own continuation (F1–F3); only the owner removes an order's value (F6).

## 7. Known limitations and inherited trust

- **Not audited.** Neither Verdict nor ContractsLibrary has been audited.
- **Resolution trust.**
  - Markets trust their resolver, bounded by the challenge window, the guardian and the timeout.
  - A guardian majority can misdecide a disputed market. Once any proposal exists, the guardian alone can veto it and then arbitrate any outcome, so it can overturn a correct proposal without the resolver. A market that never receives a proposal times out to Void, and the guardian cannot act on it.
  - A DAO-resolved market is decided by the stake that wins its poll. Anyone with the DAO's `create` threshold can open a poll on it, and `EndProposal` is permissionless. Several polls may run on one market at once; the qualifying poll ended earliest proposes, and one stake position may vote in each of them (the library locks a position per poll). If no poll ends inside the resolution window, the market times out to Void. Markets created before RE4 (see "Earlier build" under resolve_effect) accept any poll that names their effects, including one voted on before the event or one with a single option.
  - A poll's opener (and any cosigner) cannot vote in it until its draft lock is pruned. The library records that lock when the poll is opened, and its stake validator refuses a vote while any lock names the poll, even an expired one. The lock expires when the draft ends; a Deposit of nothing then prunes it (`pruneLocksParts`), and `dao-vote` does this before voting.
  - A market resolved by the `committee` script trusts whoever the S_C admin has made a member when the proposal is submitted, within the S_C apply delay. The members are read live, not snapshotted per market. It is not the only governed value that can change who resolves a live market: the DAO's Settings authority can change the DAO's thresholds, timings or validators, or close it, and so change who decides every live DAO-resolved market.
  - An attestor-resolved market trusts any `t` of the group's `n` attestors. `t` colluding attestors can sign any outcome, and the proposal submitted before any other stands unless the guardian vetoes it. Fewer than `t` learn nothing about the key. How the shares were dealt is outside the protocol (a dealer, or a distributed key generation). The chain does not check the group key itself: with the G2 identity as the key, every message verifies. The SDK refuses such a key (`assertGroupKey`, called by `attestorScripts`).
  - A market from another deployment may name this deployment's attestor instance as its resolver. BA1 counts only proposals at its own outcome address, so a transaction carrying this group's real attestation for one of its markets can also propose that foreign market. Only creators who name a foreign instance are exposed; the SDK derives the instance from its own deployment.
  - Whoever submits an attestation or a winning poll chooses the transaction's upper bound `h`, and with it `finalize_after = h + challenge_window`. A front-runner can delay finality by up to `resolution_timeout + challenge_window`; the guardian always keeps at least a full challenge window.
- **Open disputes.** On a market whose guardian is `dispute`, the arbiter decides every dispute and can veto any proposal itself (DG1), so the arbiter is trusted as a guardian is. What changes is who can start a dispute: any holder with the bond. A challenger the arbiter ignores gets the bond back only if the proposal is let stand (DG3) or the market expires (DB5); if nobody lets it stand, the market lapses to Void and the bond is donated (DB4). Bond size is fixed per instance, and a large holder may find it cheap.
- **Results as credentials.** `when_verdict` can only prove a result while the market UTxO exists. A contract that waits on it should allow for the market being retired after its claim deadline (the vesting example does: the locker recovers after the recovery time). A market that times out has no result, so neither side's credential ever authorizes.
- **Consent.** CreateMarket requires the signatures of resolver keys only (C11). A script resolver (committee, `bls_attestor`, `resolve_effect`) is named without its consent, and the creator need not sign. This affects attribution and the right to Retire, not funds.
- **Term ceilings.** Market windows have floors (C8) but no ceilings. A creator can set a resolution timeout or claim deadline centuries away. Complete sets still burn at any time, but unpaired positions wait for that timeout, and the protocol's share of that market's mint fees cannot be swept before its claim deadline.
  - A poll whose winner is the effect of a market that has since been retired can no longer end, because RE2 needs that market as an input or a reference input. Its proposal deposit stays at the proposal address. Retiring comes after the claim deadline, long after the market's resolution window.
- **Single operator on preprod.** The preprod guardian, committee and S_C admin keys, and the five attestor shares, are held by one operator. The M-of-N and t-of-n structures are real; the independence is not.
- **Attestor dealer.** The CLI deals a group from the deployer key's CIP-8 signature over a label (`dealerLabel` in `off-chain/src/attestor-node.ts`), so no secret is stored. Anyone who gets that key to sign the same payload, for example through a wallet's signData request, learns the dealer seed and so every share. The live preprod group was dealt with version 1, one fixed label. Its group secret depends on neither `t` nor `n`, so dealing again at another threshold or size, or on preview, which shares network id 0, gives the same group key. New deals use version 2, whose label names the network, `t` and `n`, and the record states it (`dealerVersion`). A record without it keeps version 1, so the preprod group's shares do not change.
- **Unrecoverable deposits.** Pool, committee, `bls_attestor` and `resolve_effect` stake deposits are never refunded (three registrations per DAO-resolved market). Reference scripts in `reference_vault` are locked permanently.
- **Transaction scope.**
  - One market per accountant transaction.
  - The accountant cannot share a transaction with a status change of the same market, because the market UTxO must be a reference input.
- **Stray UTxOs.** A UTxO sent directly to the pool or outcome address without the datum and tokens those scripts expect can never be spent: the accountant rejects every transaction that includes it. Funds sent there by mistake are lost.
- **Pool lovelace.** The accountant counts collateral only (AC4). Any accountant transaction that recreates a pool may return it with the ledger minimum and keep the rest, and a merge or sweep frees the pools' deposits. Only the min-ADA deposits of whoever opened each pool are exposed; no collateral is.
- **Sweep snapshots.** SWEEP takes its split from the pools' own `PoolDatum`, and anyone can pay a UTxO to the pool address with any datum. The chain does not bound `creator_share_bps` there, so a planted snapshot with a share outside `[0, 10000]` asks for more than its pools hold, and the difference must come from the sweeper's other inputs. The planted pool cannot be mixed with canonical ones (identical datums), so only the sweeper's own wallet is exposed. The SDK's `sweepParts` refuses a share outside `[0, 5000]`, mixed snapshots, or a split that does not add up, and for a retired market (no `MarketDatum` left to compare against) sweeps only a group of clean pools whose snapshot pays this deployment's fee address (`retiredPoolGroups`).
- **Market id length.** The accountant does not check that the redeemer's `market_id` is 32 bytes. Position names use its leading 31 bytes, so a shorter id, or a longer one that shares the 31-byte prefix, aliases a real market's names. Nothing is gained: such an id has no beacon, so it can never mint (ACCOUNT mode), and burns are already permissionless (K17).
- **Order owners.** Whoever can satisfy an order's owner can cancel it and take its offer and proceeds (F6). Several scripts can be satisfied by anyone:
  - the pool credential (I17);
  - an attestor group's `bls_attestor`, by whoever submits a proposal the group has signed, for any of its markets, including a copy of one taken from a pending transaction;
  - a market's `resolve_effect` instances, by whoever ends a poll that the instance won (RE1);
  - a `dispute` guardian, by anyone who locks a bond (DG2).

  A `when_verdict` credential is as open as its `then` once its market resolves its side, and never authorizes otherwise, so such an order may never be cancelled. The SDK refuses such an owner where it can name it, and scripts that can never authorize a withdrawal: the deployment's own scripts, the scripts that resolve or guard the order's market (other than the committee and the native multisigs), and any hashes the caller lists (`refusedOrderOwners`). It places an order for any other script only with `allowScriptOwner`. A hand-built order with an open owner is exposed.
- **Unspendable roles.** K16 keeps the pool credential out of every role and the outcome credential out of the creator and fee address, but not other scripts that can never authorize (the order script, `reference_vault`, `test_usd`). A market whose creator is one of them sends its creator share to an address nobody can spend and can never be retired. Only that creator's share and deposit are lost.
- **Griefing.** Touching pools and planting dust pools cost the attacker fees and affect liveness only. Off-chain readers filter non-canonical pools.
- **Collateral.** `tUSD` is a test asset. The committee can allow others (USDCx on preprod since 2026-12-12); removing one stops new markets and changes nothing for existing ones, which carry their own. A real stablecoin issuer can freeze assets held by pools. Off-chain, an order belongs to a market's book only if it is priced in that market's collateral.
- **Regulation.** Any mainnet deployment is the deployer's regulatory responsibility.

## 8. Resolution as a service (off-chain procedure)

The validators bound *who* may resolve and *when*. This section states *how* the preprod resolver and guardian decide, so anyone can repeat their work.

**Question documents.** A market's `question_hash` commits to its question document (§4): title, description, sources and void rule. The documents are published in `deployments/<network>.questions.json`. An ADA/USD document is a function of its threshold and observation minute, so a market need not be listed there: its CreateMarket carries a CIP-20 message (label 674) with the market id, the question hash, the threshold and the minute, and a proposal or a guardian's decision carries the same terms in its evidence. A reader or keeper rebuilds the document from the message of the transaction that last wrote the market UTxO or, when that one carries none, of the transaction that minted the market's beacon (its CreateMarket), and uses it only if its canonical text hashes to `question_hash`. A keeper keeps a document it has found for later rounds. The message carries no authority: a wrong one rebuilds a text whose hash does not match. Preprod markets ask ADA/USD threshold questions:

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

If a source still answers with no such candle 10 minutes after the observation time, the void rule applies. A source that does not answer at all (an HTTP error, a refusal such as a rate limit, a timeout) has not said it has no candle: the resolver asks again each round for as long as it can still propose, and never proposes on it. Kraken past its 12 hours of 1-minute candles is missing data in the same way, so a resolver that comes back later than that does not propose on Kraken's want of a candle. Each proposal carries its evidence as a CIP-20 message (label 674): market id, question hash, both closes, threshold and observation time.

**Attestor group** (`off-chain/src/attestor-node.ts`, `attestorRound`), for markets whose resolver is `bls_attestor`:
1. Waits as the resolver does.
2. Each attestor reads both sources itself and applies the same rules. It would sign only its own answer, and abstains when its sources did not answer.
3. When `t` attestors have the same answer, their partial signatures combine into the group's signature, and the group proposes that answer with the same CIP-20 evidence plus the attestors' numbers. If no `t` agree, nothing is proposed, and the market times out to Void if that lasts past its resolution window.

**Guardian watch** (`guardianRound`):
1. For every market in `Proposed`, independently reads the same sources and computes its own answer.
2. If its answer differs from the proposal, vetoes inside the challenge window. The veto carries the guardian's evidence. A source that does not answer leaves the proposal unchecked, reported as an alert, and never vetoed. Past Kraken's 12 hours of 1-minute candles it applies the rules to the Kraken close the proposal's evidence states and the Coinbase close it fetches; a proposal without such evidence it cannot check, and reports so.
3. If asked to arbitrate, decides a `Disputed` market with its own answer. Otherwise the market lapses to Void at `decide_by`. Past Kraken's 12 hours it takes Kraken's close from its own veto's evidence or, without one, the proposal's, reading back through at most four of the market's transactions. A dispute's message is not read: anyone can open a dispute.
4. Raises an alert only where it is expected to check: an ADA/USD question, or a question it could not look up because the provider did not answer. A market whose question is of another kind, or whose transactions name no question, is reported without one.

**Checks anyone can run.** Both sources answer cross-origin requests, so a browser can recompute any ADA/USD market's answer from its published document and compare it with the proposal on chain. Kraken serves 1-minute candles for only about the last 12 hours, so a later check can re-fetch only the Coinbase close and compare it with the evidence the proposal carries.

**Limits.**
- Both keepers trust the two exchanges' public data.
- On preprod one operator runs the resolver, holds all three guardian keys and all five attestor shares, so these roles are not independent there (§7).

## 9. Practice mode and live attack checks (off-chain)

Neither changes a validator. Practice mode lets anyone try the protocol on a private copy of preprod. The live attack checks put the attack report's attacks to the live deployment, so the report can be compared with what the chain refuses.

**Practice ledger** (`off-chain/src/verdict/practice.ts`, `PracticeLedger`). A copy of a network held in memory, on Scalus's ledger emulator. It opens from a snapshot, `deployments/practice/<network>.json`, which `just practice-snapshot` writes from public Koios without a key (`off-chain/src/practice-node.ts`). The snapshot holds:
- the chain tip (slot, time, block) and the epoch's protocol parameters;
- the reward accounts registered on chain that the deployment's scripts withdraw from (the accountant's, the dispute guardian's);
- the UTxOs of the settings (S_C, S_M) and of every reference script the deployment record names;
- up to twelve markets with their pools, order books and bonds, chosen for an order book and then for how recently their trading closes. Markets resolved by a DAO poll (one effect per outcome) are left out: the snapshot does not carry the DAO's state;
- each market's positions supply, the transaction that minted its beacon, and the times and CIP-20 messages of the transactions that wrote it, from which the app finds a market's question (§8).

The app's practice mode (`frontend/src/data/practice/`) opens the snapshot in the browser tab. It funds a throwaway wallet with test ADA, mints the wallet's tUSD through the faucet policy, and runs the app's chain client on the ledger. Every transaction is built by the same SDK and checked by the same compiled validators, by Plutus evaluation. Nothing reaches a network.

The practice ledger keeps these rules. A refusal names the rule as cardano-ledger does; Scalus's own name for it, where that differs (`MissingKeyHashes`, `UtxoNotAvailable`, `TransactionExpired`), is kept beside it. The `practice` suite of the attack report records the refusals of PM1–PM4:
- **PM1 Signatures.** A transaction is applied only when every key it needs has signed it (`MissingVKeyWitnessesUTXOW`).
- **PM2 One spend.** An input that is no longer unspent is refused (`BadInputsUTxO`): of two transactions that spend one UTxO, only the one applied earlier lands.
- **PM3 Validity.** A transaction is applied only inside its validity interval, read at the practice clock. One whose upper bound has passed is refused (`OutsideValidityIntervalUTxO`). A transaction that runs a Plutus script and whose validity ends more than the stability window past the clock (3k/f: 129,600 slots, 36 hours, on preprod) is refused too (`OutsideForecast`), as a node refuses one whose bound lies past its forecast horizon. The node's horizon runs at least that far, so practice never accepts what a node refuses there, though it may refuse a bound a node would still place later in the same epoch. The practice ledger's evaluator, like a node's, gives no verdict on a transaction with a bound past it.
- **PM4 Scripts.** Every script of a transaction runs, within the budgets of the snapshot's protocol parameters, before the transaction is applied. A refusal names the failing redeemer and its script hash. They are the ones the TxEmulator names for the same transaction: an unequal mint (K2) is refused by the pool's accountant on both. Nothing a script refused is applied.
- **PM5 Clock.** The clock moves only forward, and only when asked, to the earliest slot that starts at or after the time asked. The app names four moments of a market: trading closes (the millisecond after `cutoff`), proposal (`resolve_after`), final (a proposal's `finalize_after`; for a disputed market, the moment from which DG3 lets the proposal stand) and claim deadline (the millisecond after `claim_deadline`). A moment that has come and still holds leaves the clock where it is.
- **PM6 Snapshot.** A snapshot opens as a deployment only when it holds that deployment's S_M NFT and every reference script its record names, each with the script hash the record states.
- **PM7 Isolation.** Practice mode signs only with its own throwaway wallets. The client refuses an action whose context carries any other wallet, such as a connected CIP-30 wallet, before asking that wallet for anything; while practice is on, the app acts as the session's wallet whether or not a wallet is connected. A transaction the practice ledger did not apply is never sent anywhere else.

**What practice mode does not show.**
- Nothing expires unless the clock is moved.
- The snapshot is of one moment: transactions on the chain after it are not in it.
- The keepers (resolver, guardian, attestors) do not run. A market opened in practice names the wallet's own key as its resolver, so the wallet proposes its result. The dispute script's arbiter stays silent.
- Fees and budgets come from the snapshot's protocol parameters.

**Live attack checks** (`off-chain/src/verdict/live-attacks.ts`). Each attack in the table below is built against a real market as it is now, read from the chain. Each is a mutation of an honest transaction the SDK builds in the same state, its twin: the attack changes only the parts it declares (the column "Changes"), and the runner refuses to build one that changes anything else. Every script's budget is stated, so nothing evaluates either transaction locally. Both go to an evaluator, the twin before the attack, and nothing is signed or submitted. The evaluator is one of:
- the chain's, through Ogmios `evaluateTransaction` on public Koios;
- the chain's, through a Blockfrost-compatible `POST /utils/txs/evaluate/utxos` (the app's `/chain` proxy forwards it);
- a practice ledger's.

The attacker's fee and tUSD come from UTxOs made up for the evaluation (transaction `a77ac4e2…`), handed to the evaluator with the transaction. An evaluation checks scripts, not signatures, so a twin that needs a key's consent (an order's owner, a resolver) names that key as a required signer without its signature.

An attack's refusal counts only when its twin was accepted in the same state; otherwise the result is inconclusive, and the attack is not evaluated. The result then names the scripts that refused the attack, as the attack report names them, and matches the report only when they are exactly the scripts the report recorded: no other, none missing. The deployed scripts carry no traces, so an evaluator names the script and redeemer that refused an attack, not the check inside it; the accepted twin shows that the refusal came from what the attack changed. `just live-attacks` writes `reports/live-attacks/<network>.json`. With `--proof` it writes `<network>.proof.json`: a few attacks and their twins built on the practice ledger, each evaluated unchanged by the practice ledger and by the chain.

An attack is skipped where it or its twin does not apply to a market (phase, collateral, status, a pool holding collateral) and where a validity bound of either lies more than 24 hours ahead. Ogmios cannot place a slot beyond its forecast horizon of about 36 hours.

| Key | Attack | Its honest twin | Changes | Rule | Report recorded |
|---|---|---|---|---|---|
| A9 | Mint 10 YES with 9 NO for the deposit of 10 sets | Mint 10 sets into a fresh pool | positions | K2 | pool · withdraw (accountant) |
| A3-K12 | Mint a set with no upper time bound | Mint a set, valid for ten minutes | window | K12 | pool · withdraw (accountant) |
| A3-K11 | Mint a set in a window that ends one slot after the cutoff | Mint a set in a window that ends at the cutoff | window | K11 | pool · withdraw (accountant) |
| A11-noop | Run the pool's accountant on the market and change nothing | Mint a set into a fresh pool | positions, pool | K10x | pool · withdraw (accountant) |
| A11-touch | Spend one of the market's pools and put it back as it was | Mint a set into that pool | positions, pool | K10x | pool · withdraw (accountant) |
| A23 | Spend a pool without the accountant and keep its collateral | Mint a set into that pool | accountant, positions, pool | K15 | pool · spend |
| A15-short | Sweep after the claim deadline, paying the protocol one base unit short | The sweep | sweepProtocol | K13 | pool · withdraw (accountant) |
| A15-untagged | Sweep after the claim deadline, paying the protocol's share without its tag | The sweep | sweepProtocol | K13 | pool · withdraw (accountant) |
| A15-early | Sweep at the claim deadline, before it has passed | The sweep from the slot after the deadline | window | K13 | pool · withdraw (accountant) |
| A31-F3 | Take an ask from the book, paying one base unit below its price | The fill at its price | orderNext | F3 | order · spend |
| A31c-F5 | Take an ask that expires, in a window with no end | The fill, valid for ten minutes | window | F5 | order · spend |
| A31-F6 | Cancel someone else's order, signed by the attacker's key | The cancel, naming the owner's key | signer | F6 | order · spend |
| E1-C11 | Open a market naming a resolver key that did not consent | The create, naming the resolver's key | resolverConsent | C11 | outcome · mint |
| DG2 | Dispute a proposed result with a bond one lovelace short | The dispute with the full bond | bond | DG2 | dispute · withdraw |
| DG3 | Let a disputed proposal stand while the arbiter still has time | Let it stand from the moment DG3 allows | window | DG3 | dispute · withdraw |

The other attacks of Appendix A are not built live. They need something an attacker of a live deployment does not have: positions in the market (redeems and burns), the key or script of a role (the resolver's proposals, the guardian's vetoes and decisions, the committee's config changes, the attestor group's signature, the DAO's effects), a paused protocol, or a market made for the attack.

## Appendix A. Attack catalogue

Test names and the attack report (`reports/attacks/`) use the ids below. A validator test named `a16_…`, or an end-to-end case named `A16 (…)`, builds attack A16. A test named after a rule (`k13_…`, `pr3_…`, `ba2_…`) checks that rule. Each attack is a mutation of an honest transaction, which the same test shows is accepted. A row marked *control* is an accepted transaction: it shows that an exit or a mode the attack targets still works. The Rule column names the invariant or case-table row each attack breaks; every id there is defined above. `frontend/src/data/attacks.test.ts` fails if a test or report cites an id this appendix or the spec does not define.

| Id | Attack | Rule |
|---|---|---|
| A1 | Mint against a market read from a look-alike: a beacon under another policy, or the real beacon held at another address | AC1 |
| A2 | Two pool inputs each pay one redeem | K5, I11 |
| A3 | Mint one slot after the cutoff, or with no upper bound | K11, K12, I12 |
| A4 | Propose before `resolve_after`, after `resolution_timeout`, or with no lower bound | PR2 |
| A5 | Create a market with an odd unit, a unit below `min_unit`, ADA as collateral, or a sibling of an allowed collateral | C6 |
| A6 | Put a junk token, or a token under a look-alike policy, in a pool output | AC3, I10 |
| A6b | Count a sibling of the collateral (same policy, another name) as collateral: in a pool output, or from a pool input toward a payout | AC3, AC4, I10 |
| A7 | Pay a pool output to the pool address with a stake credential | AC3 |
| A8 | Put a reference script on a pool output | AC3 |
| A9 | Mint 10 YES with 9 NO | K2 |
| A10 | Mint YES and burn NO in one transaction | K3 |
| A11 | Run the accountant on nothing, or deposit into a fresh pool without minting | K10x |
| A12 | Burn a single side during the challenge window | K9 |
| A13 | Redeem single sides with a window that straddles the resolution timeout, or with no lower bound | K9, I12 |
| A14 | Redeem with a window that straddles or follows the claim deadline, or with no upper bound | K12, K13, I12 |
| A15 | Sweep at the claim deadline, or before it without the beacon; or pay a cut short, untagged, tagged for another market, to another address, or both cuts in one output | K13 |
| A16 | Create a market without spending its seed, mint a second beacon or name, or name the beacon freely | C1, C2, I5 |
| A17 | Propose with a continuation that edits a term, extends the claim deadline, strips lovelace, burns the beacon, moves elsewhere, or carries a junk token or a reference script | PR4, I6 |
| A18 | Veto without the guardian, at `finalize_after`, or on a market that is not Proposed | VT1, VT2, I6 |
| A19 | Propose again on a Proposed or Decided market | PR1, I6 |
| A20 | Create or mint while S_M is paused, or create with terms that differ from the config's snapshot | C5, C7, K1 |
| A22 | Read S_M from a look-alike Settings NFT under another policy | C5, K1, I8 |
| A23 | Spend a pool or mint positions without the accountant, or name two markets in its redeemer | K15, W1 |
| A24 | Retire at the claim deadline, without a lower bound, or without the creator | RT1, RT3 |
| A27 | Bring a pool input with a non-canonical datum, or a pool of another market, into a market's equation | AC2, W2 |
| A28 | Sweep pools whose snapshots differ, one of them planted to pay the attacker | K13 |
| A29 | Deregister or delegate the pool credential | PP1 |
| A30 | *Control:* burning sets and redeeming still work while S_M is paused | I7, I8 |
| A31 | Fill two orders into one continuation, fill below the price, drop or add a third asset, or cancel without the owner (a key that did not sign, a script that did not run) | F1, F2, F3, F6, I18 |
| A31b | List a counterfeit order, whose tokens sit under another policy and are named like a market's YES and its collateral, for a buyer to fill | OB1 |
| A31c | Fill after `valid_until`, or with no upper bound when the order has one | F5 |
| A32 | *Control:* a sweep after the creator retired the market needs no beacon | K13, I13 |
| A33 | Mint on a market in which the pool credential holds a role (resolver, guardian, creator or fee address), or the outcome credential is the creator or fee address. Its control shows that a pure burn satisfies a `Script(pool)` resolver | K16, K17, I17 |
| A36 | Create with a malformed party: a 29-byte creator or resolver hash, or a pointer stake credential | C10 |
| A36b | Create without a resolver key's signature, single or per outcome | C11 |
| A37 | Name the outcome script as resolver or guardian | C9 |
| A38 | Claim the timeout's half payout on a market proposed before its timeout whose challenge window runs past it | K9, P10 |
| A39 | Spend one pool and recreate it as it was | K10x |
| A40 | Merge pools and keep some collateral | K10 |
| A41 | Write a `finalize_after` or `decide_by` other than `hi + challenge_window` | PR4, VT3 |
| A42 | Arbitrate without the guardian, at `decide_by`, or on a market that is not Disputed | AR1, AR2, I6 |
| A44 | Pay two pool outputs in one accountant transaction | AC3 |
| A45 | *Control:* a pure burn after the claim deadline is accepted | K17 |
| A46 | *Control:* rewards credited to the pool's reward account do not block minting, since the accountant runs whatever the withdrawal amount | W1, I7 |

A21, A25, A26, A34, A35 and A43 are unused, and the numbering ends at A46.

**Kernel properties.** The tests in `on-chain/lib/verdict/props.ak` named `p<n>_…` check properties of the pure accountant and phase functions, most with random inputs:

| Id | Property | Rule |
|---|---|---|
| P2 | An unequal or mixed mint is refused, whatever it pays | K2, K3 |
| P4 | A burn of `y` YES and `n` NO frees at most `unit·max(y, n)` of backing | I1 |
| P5 | A mint is accepted exactly when it pays `k·unit` plus the fee | K1 |
| P7 | The mint fee rounds up, by less than one base unit | K1 |
| P8 | The sweep's two cuts add up to the residual, and the creator's is not the larger | K13 |
| P9 | A config is accepted exactly when it is within its bounds | CF2–CF11 |
| P10 | Status is evaluated before time, and a final resolution stays final as time passes | I6 |
| P11 | Position names are 32 bytes, YES and NO differ, and different markets never share one | W3, I4 |
| P12 | Complete sets always pay `unit` each, whatever the resolution | K4, I7 |
| P13 | Every accountant observation falls into exactly one row of the case table | K1–K12 |
| P15 | Credentials are exactly 28 bytes, and only well-formed addresses pass | C10, CF10, CF11 |

P1, P3, P6 and P14 are unused.

**Other ids in test names.** E1–E13 number the honest end-to-end scenarios on the TxEmulator (`off-chain/src/verdict/lifecycle.test.ts`), and Y1, Y2, Y3 and Y5 the parts of them the devnet test runs (`lifecycle.integration.test.ts`). They are not attacks. The proof tests of the 2026-12-11 review (`reports/review/`) are named after that review's own findings, not after this table.
