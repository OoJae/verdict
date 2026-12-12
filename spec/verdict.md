# Verdict protocol specification

Verdict is a settlement layer for binary event markets built as **conditional tokens** on Cardano, composed from [ContractsLibrary](https://github.com/input-output-hk/contracts-library) primitives. It implements the conditional-token design that ContractsLibrary explores in issues #7 and #26. Range events split one question into several outcomes and settle from linked binary markets (§5, `event`).

> **Status:** not audited. ContractsLibrary is a 0.x preview and is also not audited. Preprod and devnet only.

## 1. Mechanism

| Action | Effect |
|---|---|
| Mint a set | Lock `unit` of collateral (plus a mint fee). Receive 1 YES and 1 NO |
| Burn a set | Burn 1 YES and 1 NO, at any time before the claim deadline. Receive `unit` |
| Redeem after resolution | A winning token pays `unit` and a losing token pays 0. If the market is Void or timed out, every token pays `unit / 2` |
| Pure burn | Anyone may destroy their own tokens at any time. No value moves |

`unit` is always even, so the half payout is exact. Price discovery is external: YES and NO are ordinary native tokens that any venue or DEX can trade.

**Range events.** An event splits one question into N outcomes (2 to 8): ranges of a price split by thresholds, or a list of options. It works like a market with N sides:

| Action | Effect |
|---|---|
| Mint a set | Lock `unit` of collateral (plus a mint fee). Receive one token of each outcome |
| Burn a set | Burn one token of each outcome, at any time before the claim deadline. Receive `unit` |
| Redeem after resolution | A winning token pays `unit` and the others pay 0. If the event is Void, every token pays a floor of `unit / N` |
| Pure burn | Anyone may destroy their own tokens at any time. No value moves |

An event has no resolver of its own. Its result is read from ordinary binary markets linked to it, one per threshold or per option.

Three additions build on a market's actions without changing them. A **curve** (`curve`, §5) is one UTxO of a maker's YES and NO that quotes both sides at every size until the cutoff; collateral enters and leaves through the mint and burn above. **Wrapped ADA** (`wrapped_ada`, §5) is ADA as a native token, one for one, so a market can take ADA as its collateral. A **collect order** (§5, under `order`) is a resting sell order just under the unit that a keeper fills after the result is final and redeems in the same transaction.

## 2. Actors

| Actor | Powers | Bound |
|---|---|---|
| Creator | Opens a market and chooses its terms within the governed config. Receives the creator share of the residual. Retires the beacon after the claim deadline | Terms are immutable after creation |
| Resolver | Any `Credential`: a key, a native multisig, the `committee` script, a DAO effect (L2), an attestor group's `bls_attestor` (L3), or a `derived` instance, which only other markets' final results satisfy. Proposes the outcome inside `[resolve_after, resolution_timeout]` | Public challenge window. The guardian can veto. If no proposal arrives, the market times out |
| Guardian | Native-script M-of-N, or the `dispute` script with an arbiter (anyone may then veto with a bond); snapshotted per market. Can Veto a live proposal, which makes the market Disputed, then Arbitrate before `decide_by` | Acts only on a proposal and only inside its windows. Inaction after a veto leads to Void |
| Committee | M-of-N credential (`committee`) that governs the market config (S_M) | CF1–CF11 bounds, the Settings `apply_delay`, and the fact that live markets use snapshots |
| Holders | Mint, burn, redeem, merge | Can always exit without admin, resolver or Settings cooperation (I7) |
| Hosted keeper | Off-chain. Its own key (account 0 of `KEEPER_MNEMONIC`, not of the deployment's mnemonic) pays fees for steps anyone may take (DG3, DB3–DB5, the DAO's permissionless steps, K13). It is also the one signer of the hosted resolver, a native script `sig(keeper key hash)` that a market may name as its resolver credential: it proposes on those markets only (§8) | Holds no guardian, arbiter, committee, admin, attestor or deployer key. Its proposals face the public challenge window, the guardian and open disputes like any resolver's. If it stops, its markets time out (§4) |
| Event creator | Opens a range event over markets that already exist, choosing the outcomes, unit and windows within the governed config. Receives the creator share of the event's residual | Terms are immutable after creation. Cannot resolve the event: its linked markets' resolvers do (ER1–ER5) |
| Combo maker | Quotes a combo ticket (`combo`): its legs, both stakes and its times, with its own stake locked. Cancels the quote until someone takes it | Cannot change or withdraw a taken ticket (CB6) |
| Combo taker | Takes a whole quote with its own stake and one signature, naming the address it is paid at | Cannot change the quote's terms (CB5) |
| Settler | Anyone. Submits a combo settlement or refund and pays its fee | Can only pay each party what the legs decide, at the ticket's own addresses (CB9, CB10) |
| Curve maker | Opens a curve with YES and NO of one market and a fee; closes or re-prices it at any time | Anyone may trade the curve, but only along its product (CV5) and only until the cutoff (CV4) |
| Collect keeper | Fills collect orders once a market is final and redeems their tokens in the same transaction, keeping the difference | Pays at least each order's price into the order (F1–F3); cannot redeem before the result is final (K9) |
| Build server (off-chain, §11) | Builds an unsigned transaction for a caller's intent | Not trusted: the caller's `checkIntent` refuses anything beyond the intent before signing (CI1–CI7) |
| Cover writer and cover buyer (off-chain roles, §13) | The writer mints sets and rests an ask for their NO; the buyer buys NO as price cover | Holders and order owners like any other: no new script, asset or power |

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
| `derived` (markets resolved by other markets) | withdraw, publish | outcome policy, `Formula` (the legs and the rule) |
| `event` (range events) | mint (beacon, positions), spend (vault) | outcome policy, S_M policy, S_M token name |
| `combo` (combo tickets) | spend | outcome policy, `settle_window` (ms) |
| `curve` | spend | outcome policy, pool policy |
| `wrapped_ada` | mint (wADA), spend (vault) | none |

The hash order has no cycles: native scripts, then S_C (the library's Settings), then `committee`, then S_M, then `outcome`, then `pool`. `order` depends on nothing, and adding it changed no other script. `resolve_effect` depends on `outcome` and on a ContractsLibrary DAO's proposal validator, and `bls_attestor` on `outcome` alone; nothing depends on either, so adding them changed no other script. `dispute`, `when_verdict`, `derived` and `combo` also depend on `outcome` alone. `event` depends on `outcome` and S_M, and nothing depends on it; it has no withdraw or publish purpose, so it needs no registration, and adding it changed no other script. `curve` depends on `outcome` and `pool`, and `wrapped_ada` on nothing; nothing depends on either, neither has a withdraw or publish purpose, and adding them changed no other script. A market names its guardian as a plain credential snapshotted from S_M, so `dispute` becomes the guardian of new markets through a committee config change, with no other script rebuilt.

## 4. State

**Market UTxO.** It sits at the `outcome` address and holds lovelace plus one beacon, which is named `market_id = blake2b_256(serialise(seed))`. Its datum is a `MarketDatum`: immutable terms plus `status`.

**Question.** `question_hash` is the SHA-256 of the question's text. For a question document (title, description, sources, void rule), that text is the document's canonical JSON: those four keys in that order, without whitespace (`questionText` in the SDK). The sources and the void rule are therefore fixed when the market opens, and anyone can check a proposal against them. The chain stores only the hash; the texts are published in `deployments/<network>.questions.json`.

**Pool UTxO.** It sits at the `pool` address with no stake credential. It holds lovelace plus the exact collateral asset, and its datum is the `PoolDatum` snapshot of the market terms. A market may have several pools, and their collateral is summed.

**Position tokens.** They are issued under the `pool` policy:
- `yes_name(m) = 0x01 ‖ m[0..31]`
- `no_name(m) = 0x00 ‖ m[0..31]`

**Event vault.** One UTxO per event at the `event` address, with no stake credential. It holds lovelace, the event's beacon and the exact collateral, and its inline datum is the `EventDatum`: the event's immutable terms, including the ordered list of linked market ids. The beacon is named `event_id(seed)` (§5, `event`).

**Event positions.** They are issued under the `event` policy, one name per outcome `k < N`:
- `outcome_name(e, k) = k ‖ e[0..30]`, 31 bytes, so a position is never a 32-byte beacon name.

**Combo quote and ticket.** A quote sits at the `combo` address with an inline `ComboDatum` whose `taken` is `None`, holding exactly the maker's deposit in lovelace and the maker's stake. A take spends it into a ticket at the same address: the same datum with `taken = Some(Taken { taker, quote })`, holding exactly two deposits and the pot (both stakes). A settlement or refund spends the ticket into two outputs, one per party, each tagged with an inline `ComboPaid { ticket, party }`. No token marks a quote or a ticket; the validator checks the value a quote holds when it is taken (CB2), and anyone can pay a ticket-shaped output to the address without a take (§7).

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

**Collect orders** (off-chain use of `order`, unchanged). A holder who will not be around when a market resolves can leave a collect order: an ask of their YES or NO for the market's collateral at `unit · (10000 − tip_bps) / 10000` per token (default tip 1%, so 0.99 of the unit), valid until the claim deadline.
- **CO1** The SDK places it (`collectOrderParts`) as any other order, except that its expiry is the claim deadline rather than the cutoff, since it is meant to be filled after trading closes. The owner rules of `placeOrderParts` apply.
- **CO2** The collect keeper (`collectRound`) fills an ask of a market's position only when the market's effective resolution is final at the transaction's lower bound and the ask's price is below what the token redeems for (K5–K8). It takes the whole ask and burns the tokens in the same transaction (F1–F5 with K5–K8), paying the order its price out of the payout and keeping the difference.
- **CO3** The order validator keeps every fill's proceeds in the order's own continuation (F1, F2), so the holder still cancels once (F6) to receive them. What the keeper does is move the winnings out of the pools before the claim deadline into an order only the holder controls, which has no deadline. Without it, a holder who misses the claim deadline loses the payout to the sweep (K13).

A collect order is an ordinary ask: anyone may fill it at its price before the result is known, and it is not filled on a market that ends Void, where a token redeems for half the unit. The holder then cancels it and redeems the tokens.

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

A guardian credential that opens the veto to everyone. A market whose guardian is `Script(dispute)` can be disputed by anyone who locks a bond in ADA; an `arbiter`, the credential that would otherwise be the guardian, then decides. One instance serves every market that names it. Nothing in `outcome` or `pool` knows about bonds: the market moves through the same Veto and Arbitrate arcs as with any guardian.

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

### derived (markets resolved by other markets)

A resolver credential whose only input is other markets' final results. A derived market names `Single(Script(derived(outcome_policy, formula)))` as its resolver. Once the markets the formula names (its **legs**) decide it, anyone may propose the outcome it gives; no key, vote or oracle takes part. Each instance is bound by its parameters to one formula over markets of this deployment, so its hash commits to the legs and the rule. The SDK registers it in the transaction that creates the market, unless an earlier market with the same formula already registered it. The proposal then has the challenge window, the guardian and open disputes like any other.

`Formula`:
- `AllOf { legs }`, a **combo**. Each `Leg { market_id, side }` asks one market to end on `side`, Yes or No. A **range** is a combo of two threshold markets on the same observation: "ADA/USD at or above 0.11 and below 0.13" is `AllOf [Leg(above 0.11, Yes), Leg(above 0.13, No)]`.
- `Given { condition, market }`, a **conditional**: if `condition` ends on its side, the outcome is `market`'s; otherwise Void.

A leg's **result** at the transaction's lower bound `lo` is its effective resolution (§4): `Final(o)` gives `o`; `TimedOut` gives Void, because a timed-out market's tokens pay as Void's do (K7, K8); `Pending` gives none. A leg the transaction does not read has none either.

| Formula | Legs' results at `lo` | Outcome |
|---|---|---|
| AllOf | some leg's result is the other side from its `side` | No |
| AllOf | every leg's result is its `side` | Yes |
| AllOf | every leg has a result, none is the other side, at least one is Void | Void |
| AllOf | otherwise | none: nothing can be proposed |
| Given | `condition`'s result is its side | `market`'s result (none while it has none) |
| Given | `condition`'s result is the other side, or Void | Void |
| Given | `condition` has no result | none |

This is three-valued logic with "none" as unknown, and it is monotone: learning a leg's result never changes an outcome the table has already given. A proposer therefore cannot pick an outcome by leaving legs out or by choosing `lo`, and two proposals with different outcomes can never both be valid (`prop_dv3_decided_outcomes_never_change`). A combo can be proposed No as soon as one leg ends on the other side, and a conditional Void as soon as its condition fails, before the other legs end.

**withdraw** (anyone may submit; the redeemer is unused):
- **DV1** The transaction proposes exactly one market: exactly one input at the outcome address is spent with `ProposeResolution`, and that input holds the beacon of the market its datum names.
- **DV2** Each leg is read as `when_verdict` reads a market (WV1): a reference input at the outcome address holding exactly one beacon `market_id`, with an inline `MarketDatum` naming that market. The right datum without the beacon, a beacon at another address or under another policy, and a market of another deployment (another outcome policy) are not legs, so they give no result. A leg's result is taken at `lo` as above.
- **DV3** The proposed outcome is the one the table gives.
- **DV4** The formula is well formed: a combo has 1 to 8 legs, every side is Yes or No, every market id is 32 bytes, and no market is named twice. A malformed instance never authorizes; an empty combo, which would otherwise be Yes at once, is one.
- The handler accepts DV1–DV4.

**publish:** **DV5** registration only.

A derived market's CreateMarket carries its formula in a CIP-20 message (label 674; `formulaLines`), so anyone can rebuild the formula and check it against the hash the market names as its resolver. Its question document (`derivedQuestion`) states the legs by market id and title, the rule and the void rule. The SDK (`createDerivedMarketParts`, `derivedTimeline`) refuses a leg it cannot read in this deployment, a formula DV4 refuses, a market named as its own leg, and legs that already decide the formula, since there would be nothing to trade. Trading closes at or before the earliest leg's cutoff, by default at it: once a leg closes its answer may be known (an ADA/USD leg's cutoff is its observation minute), and a market still trading then could be traded on that answer. So the SDK refuses a cutoff after the earliest leg's, a leg that has already closed, and legs that close sooner than the market could under `min_trading_window`; a shorter trading window is allowed. The chain does not check this, as CreateMarket knows nothing of legs, so a market created otherwise may trade past a leg's cutoff; the app flags such a market as serious. The CLI's `--range` takes two ADA/USD threshold markets on the same minute, the lower threshold's market before the higher one, and refuses anything else: in the other order the two legs could end Yes and No together only if their resolvers contradicted each other. It sets the resolution timeout no earlier than every leg's `resolution_timeout + 2·challenge_window` (by then every leg has a result) plus a resolution window. It also refuses a timeline whose resolution timeout falls after a leg's claim deadline, since a leg retired before the derived market is proposed can no longer be read. `derivedProposeParts` reads only the legs that decide the outcome, with a lower bound no earlier than the moment the last of them has its result, and the keeper's proposal carries a CIP-20 message naming the outcome and the legs it read (`derivedProposalLines`).

### event (range events)

A range event splits one question into N outcomes and prices them as one market: below 0.12, 0.12 to 0.125, 0.125 to 0.13, and at or above 0.13, say. One unit of collateral mints one token of each outcome, a complete set burns back for the unit until the claim deadline, the winning outcome pays the unit, and a Void event pays a floor of 1/N of the unit per token.

**Design.** An event has no resolver of its own. Its result is read from **linked markets**: ordinary Verdict markets, one per threshold (Ranges) or one per option (Options), read as reference inputs the way `when_verdict` reads one market. Three designs were weighed:
- *Its own resolver and challenge window.* An N-way status machine would need its own resolvers, and none of Verdict's could serve it: `resolve_effect`, `bls_attestor` and `dispute` each act only on a market at the `outcome` address spent with `ProposeResolution`, `Veto` or `Arbitrate`. Events would be limited to keys and native scripts, with a second copy of the resolution rules to keep in step with `outcome`.
- *Grouped binary markets with conversion*, as Polymarket does for multi-outcome questions (its NegRisk adapter): one binary market per outcome, and a contract that converts a NO of one outcome into a YES of every other. Conversion mints YES without its NO, which the accountant refuses (K2), and moves several markets in one transaction, which it also refuses (W1). It would need its own collateral and a second copy of the pool rules, and it trusts the oracle to answer Yes on exactly one market.
- *Linked markets* (chosen). Each linked market keeps its own resolver, challenge window, guardian and timeout, so any resolver Verdict has (a key, the committee, a DAO poll, an attestor group) and the open-dispute guardian decide events too, unchanged. The event adds one vault, one case table and a pure result rule. What it gives up: linked answers can contradict each other, and then the event is Void (ER4, ER5), where a single N-way resolver could not contradict itself.

**Script.** `event(outcome_policy, settings_policy, settings_token_name)` is the policy of each event's beacon and positions (mint) and the address of its vault (spend). It has no withdraw or publish purpose, so it needs no registration. Each event has exactly one vault UTxO.

**CreateEvent{seed, out_ix}** (mint):
- **EC1** The seed UTxO is spent.
- **EC2** Exactly one token is minted under the policy: the beacon `event_id(seed)`.
- **EC3** Output `out_ix` is the vault: at the event address with no stake credential, no reference script, only lovelace plus the beacon, and an inline `EventDatum`.
- **EC4** The datum names this event, `question_hash` is 32 bytes, `2 ≤ N ≤ 8`, and no market is linked twice.
- **EC5** The S_M config is read and must not be paused.
- **EC6** The collateral is allowed, `unit ≥ min_unit` and `unit ≥ N`.
- **EC7** The mint fee, creator share and fee address equal the config (snapshots).
- **EC8** `cutoff ≥ hi + min_trading_window`, with a finite upper bound `hi`.
- **EC9** Every linked market is read as in ER1, is Open, and fits the event's timeline: `cutoff ≤` the market's cutoff, so the event stops minting no later than any linked market stops trading, and so before any can take a proposal (C8: `resolve_after ≥ cutoff`); `claim_deadline ≤` the market's claim deadline, so the market cannot be retired while the event can still pay; and `claim_deadline ≥ resolution_timeout + 2·challenge_window + min_claim_window`, so holders keep the claim window after the latest a linked market can become final (C8's rule, for each market).
- **EC10** The creator is well-formed and is not the event script.
- **EC11** When the config's creation fee is non-zero, the outputs at exactly `fee_address` whose inline datum is `CreationFee{e}` hold at least that many lovelace in total.

**Positions{event_id}** (mint):
- **EM1** A mint of burns only is always accepted, so anyone may destroy their own positions at any time (K17's twin).
- **EM2** Anything else needs this event's vault, the input at the event address holding the beacon `event_id`, spent in the same transaction. Its spend handler accounts for the mint.

**The vault** (spend). In both modes:
- **EV1** The spent UTxO holds its beacon. A UTxO at the event address without one can never be spent.
- **EV2** It is the only input at the event address in the transaction.

**EventAccount{out_ix}:**
- **EV3** Only this event's positions, `outcome_name(e, k)` for `k < N`, are minted or burnt under the policy.
- **EV4** Output `out_ix` continues the vault: the same address, no reference script, the same inline datum, only lovelace plus the beacon plus the exact collateral, and no less lovelace than before.
- **EV5** With `Δ` = collateral out − collateral in, and `q_k` the signed quantity of outcome `k` minted, the event case table holds.

**The result.** The vault reads its linked markets only for an unpaired burn (EK7, EK8):
- **ER1** Each linked market is a reference input at the outcome address holding exactly one beacon `market_id`, with an inline `MarketDatum` naming that market (WV1's read). A market missing, under another policy, at another address or naming another market fails the transaction.
- **ER2** The result is Pending while any linked market's effective resolution at the transaction's lower bound is Pending (§4).
- **ER3** Otherwise it is Void if any linked market is `Final(Void)` or `TimedOut`.
- **ER4** Ranges, over markets ordered by ascending threshold: if markets `1..k` answer Yes and the rest No, outcome `k` won (`0 ≤ k ≤ N − 1`). Any other pattern is Void.
- **ER5** Options: if exactly one market answers Yes, its outcome won. None or several is Void.

**Event case table** (EventAccount):

| Label | Shape | Requirement |
|---|---|---|
| EK1 after_deadline | `hi` missing or `> claim_deadline` | reject |
| EK2 mixed | one outcome minted, another burnt | reject |
| EK3 mint_unequal | some outcome minted, but not every outcome by the same `k` | reject |
| EK4 mint | every outcome minted by `k > 0`, `hi ≤ cutoff` | S_M not paused, and `Δ ≥ k·unit + ⌈k·unit·bps/10⁴⌉` |
| EK5 mint_late | every outcome minted by `k > 0`, `hi > cutoff` | reject |
| EK6 burn_set | every outcome burnt by `k > 0` | `Δ ≥ −k·unit` |
| EK7 redeem | unpaired burn, result final | `Δ ≥ −payout` |
| EK8 unpaired_pending | unpaired burn, result pending | reject |
| EK9 touch | no mint and no burn | reject |

The redeem row pays by the result, for `b_k` of outcome `k` burnt: a winner `w` pays `b_w·unit`, so the other outcomes pay nothing; Void pays `⌊(Σ b_k)·unit / N⌋`. Void rounds down in the vault's favour, so a holder who redeems one token at a time leaves at most `N − 1` base units per transaction in the vault, swept after the claim deadline. Minting needs no linked market: EC9 makes the cutoff no later than any linked market's cutoff, and so before any can take a proposal.

**EventSweep:**
- **ES1** `lo > claim_deadline`.
- **ES2** The beacon is burnt, nothing else is minted under the policy except burns of this event's positions, and no output goes to the event address.
- **ES3** With the residual `R` split as in SWEEP (`cc = ⌊R·creator_share_bps/10000⌋`, `pc = R − cc`), outputs at exactly `fee_address` tagged `SweepTag{e, Protocol}` hold at least `pc`, and outputs at exactly `creator` tagged `SweepTag{e, Creator}` hold at least `cc` and at least the vault's lovelace, the deposit the creator paid at creation.

The snapshot is the vault's own datum, which EC7 checked, so a sweep cannot be pointed at a planted split (contrast the pool's SWEEP, §7). Anyone may sweep.

**Event id and tags.** `event_id(seed) = blake2b_256("verdict/event" ‖ token_name_from_ref(seed))`. A market made from the same seed is named `token_name_from_ref(seed)`, so an event and a market never share an id, and one `CreationFee` or `SweepTag` output can never pay both.

### combo (combo tickets)

A two-party contract that settles on Verdict results. A **maker** quotes "every one of these legs ends on its side" with its own stake locked in full; a **taker** takes the whole quote with one signature, locking its stake; once the legs are final, anyone settles, and the pot goes to the taker if every leg hit and to the maker if any leg missed. The stakes fix the price: 50 tUSD from the maker against 10 from the taker pays 5 to 1, and taking it breaks even if every leg hits one time in six. Each leg is a market read by reference exactly as `when_verdict` reads one, so nothing in `outcome` or `pool` knows about combos, and a leg changes nothing in its market.

`ComboDatum { maker: Address, legs: List<Leg { market_id, side }>, on_void: RefundAll | DropLeg, stake: AssetClass, maker_stake, taker_stake, deposit, take_until, settle_by, taken: Option<Taken { taker: Address, quote: OutputReference }> }`. Both stakes are in `stake`, a native asset; `deposit` is lovelace each party leaves with the ticket so that every output of its life holds the ledger's minimum, and each gets its own deposit back in every case. The instance's parameters are the outcome policy and `settle_window`: the least time a ticket can still be settled by its legs after every leg is final.

**Take{out_ix, taker}** (anyone; the quote must have `taken = None`):
- **CB1** The terms: the maker is a well-formed address; `stake` is a native asset (not lovelace; CB2 also rules that out, as a value without its lovelace holds none); `maker_stake`, `taker_stake` and `deposit` are positive; there are 1 to 8 legs, each on Yes or No, and no market appears twice.
- **CB2** The quote holds exactly `deposit` lovelace and `maker_stake` of `stake`, nothing else. A quote of another shape can never be taken.
- **CB3** The transaction's upper bound is finite and at most `take_until`.
- **CB4** Every leg is a reference input at the outcome address holding its beacon, with an inline `MarketDatum` naming it, and that market is `Open`, with `take_until ≤ cutoff` and `resolution_timeout + 2·challenge_window + settle_window ≤ settle_by ≤ claim_deadline`. With CB3, no take is valid after any leg's cutoff: a quote is taken only while trading on every leg is open, before any leg's answer can be known (`resolve_after ≥ cutoff`, C8), and no leg can have been proposed or timed out by then. It also puts `take_until` before `settle_by`. Every market is final by `resolution_timeout + 2·challenge_window` whatever its resolver and guardian do (a proposal by the timeout, a veto inside its window, a decision before `decide_by`, or Void), and none can be retired before its claim deadline, so every leg reads final, and can still be read, for at least `settle_window` before `settle_by`.
- **CB5** Output `out_ix` is the ticket: at the quote's own full address, with no reference script, its inline datum the quote's with `taken := Some(Taken { taker, quote: own_ref })`, where `taker` is a well-formed address, holding exactly `2·deposit` lovelace and `maker_stake + taker_stake` of `stake`, nothing else. Because the ticket names its quote, two quotes can never be taken into one ticket.

**Cancel** (the maker): **CB6** `taken = None` and `is_authorized(maker.payment_credential)`: a signature, or the maker script's own withdrawal. A taken ticket can never be cancelled.

**Settle{maker_ix, taker_ix}** (anyone; the input must be a ticket):
- **CB7** The transaction's upper bound is finite and at most `settle_by`.
- **CB8** Each leg reads its market's effective resolution at the transaction's lower bound (§4): a reference input at the outcome address holding the leg's beacon, read as in CB4. `Final` on the leg's side is a hit, on the other side a miss, `Final(Void)` or `TimedOut` is Void (as the pool pays it), and a market that is still `Pending`, or not among the reference inputs, is unknown. A settlement with no finite lower bound reads every proposal as pending.
- **CB9** The legs decide, by the case table below. While they do not, the ticket cannot be settled.
- **CB10** Output `maker_ix` pays the datum's `maker` and output `taker_ix` pays the ticket's `taker`, each at exactly that full address, each with an inline `ComboPaid { ticket: own_ref, party }` naming this ticket and that party, each with at least `deposit` lovelace and at least the party's share of `stake`: the whole pot to the winner, or each its own stake on a refund. The settler may add to either output.

**Expire{maker_ix, taker_ix}** (anyone; the input must be a ticket): **CB11** The transaction's lower bound is after `settle_by`, and both parties are paid as CB10 states for a refund. It reads no market.

| Legs at the lower bound | `RefundAll` | `DropLeg` |
|---|---|---|
| Any leg missed | the maker wins the pot | the maker wins the pot |
| No miss, a leg unknown | not decided | not decided |
| Every leg hit | the taker wins the pot | the taker wins the pot |
| No miss or unknown, at least one Void and one hit | both stakes go back | the taker wins the pot |
| Every leg Void | both stakes go back | both stakes go back |

A miss decides at once, whatever the other legs read, and a final result never changes (I6), so a settlement made as soon as one leg misses can never be contradicted by a later one. Every leg read final stays final, so a decision, once reached, stands for every later lower bound until `settle_by`.

**Choices.**
- *Whole quotes only.* A take takes the whole quote; there are no partial takes. A maker who wants to offer more posts several quotes.
- *No fee.* Like the order venue, `combo` takes no fee and reads no Settings (I8 holds). The settler pays the transaction fee and is paid nothing; a party's keeper settles because that party wants its pot.
- *Void legs.* `RefundAll` treats a Void leg as cancelling the ticket. With `DropLeg` the price stays as quoted with fewer legs, which favours the taker, so a maker quotes it knowingly.
- *Timeout.* A ticket nobody settles by `settle_by` goes back to both parties (CB11). Settling and refunding never overlap, because settling needs `hi ≤ settle_by` and refunding `lo > settle_by`.

**How combos differ from derived markets.** A derived market is a pooled market whose resolver reads other markets: its positions are tokens anyone can mint, trade and redeem, and its result passes through the proposal, the challenge window and the guardian like any market's. A combo ticket is a fixed bilateral contract: two parties, one price, no tokens and no pool. It has no resolution step of its own, because it reads the legs' final results directly, and nobody claims, because the settlement pays both parties at their own addresses. The maker's whole liability is locked when it quotes, so a ticket is collateralized from the moment it exists.

**Off-chain.** The SDK (`off-chain/src/verdict/combo.ts`) lists only quotes and tickets at the instance's exact address whose datum decodes, whose terms pass CB1 and that hold exactly what their datum states (`asCombo`); anyone can pay something else to the address. `quoteComboParts` refuses legs that are not `Open`, a `take_until` after a leg's cutoff, and legs that leave no `settle_by` between their latest final time plus the settle window and their earliest claim deadline, and sizes `deposit` so that the quote, the ticket and both settlement outputs, paid to the longest address a taker can give, hold the ledger's minimum. By default `take_until` is the earliest leg cutoff and `settle_by` the latest time the legs allow. `takeComboParts` refuses a quote whose deposit is below that size. `settleComboParts` reads only the legs the decision needs: the earliest-known miss alone, or every leg. Neither it nor `expireComboParts` adds lovelace to a payout whose deposit is below the ledger's minimum; they refuse instead, unless the caller passes `topUp` (for a party settling its own ticket after the minimum rises). The CLI's `combo-settle` keeper settles the decided tickets that name its payer as maker or taker, and refunds those past their `settle_by`; with `--all` it acts on anyone's tickets, at most `--max` (default 10) transactions a round.

### curve (always-on quotes)

A market that always has a price, with no batcher. One UTxO at the `curve` address holds a maker's YES and NO of one market and quotes both at every size. Anyone may take YES for NO or NO for YES as long as the product of the two reserves, after a fee on what comes in, does not fall; the price moves with each trade. The curve never holds collateral: a trader who pays collateral mints complete sets (K1) and sends the curve the side they do not want, and a trader who sells burns complete sets (K4) after taking the other side from the curve, all in one transaction.

`CurveDatum{owner: Credential, market_id, fee_bps, prev_input: Option<OutputReference>}`. With `x` YES and `y` NO in the curve, the marginal price of YES is `y / (x + y)` of the unit and that of NO is `x / (x + y)`, so the two always add up to the unit. A maker opens a curve at a price `p` for YES by depositing YES and NO in the ratio `(1 − p) : p`, and keeps the rest of the sets they minted.

**Trade{out_ix}** (anyone):
- **CV2** Output `out_ix` is at the same full address, has no reference script, and its inline datum is the input's with `prev_input := Some(own_ref)`. Two curve inputs can therefore never share one continuation.
- **CV3** Only `yes_name(m)` and `no_name(m)` under the pool policy change, where `m` is the datum's market; every other asset is carried over unchanged, and lovelace does not decrease.
- **CV4** A reference input at the outcome address holds the beacon `m`, its inline `MarketDatum` names `m`, and the transaction's upper bound is finite and at most that market's `cutoff`. A proposal needs `lo ≥ resolve_after ≥ cutoff` (PR2, C8), so a transaction that ends by the cutoff always finds the market `Open`: a curve cannot be traded once a result is proposed.
- **CV5** With `x`, `y` the input's reserves, `x'`, `y'` the continuation's, and `in_x = max(x' − x, 0)`, `in_y = max(y' − y, 0)`: `0 ≤ fee_bps ≤ 1000`, all four reserves are positive, and `(10⁴·x' − fee_bps·in_x) · (10⁴·y' − fee_bps·in_y) ≥ 10⁸·x·y`.

**Close** (owner): **CV1** `is_authorized(owner)`. The owner takes everything back; re-pricing is a Close and a new curve in the same transaction.

**Rounding.** CV5 is exact integer arithmetic with no division, so the chain never rounds: a trade either keeps the fee-adjusted product or is refused. Quotes round in the maker's favour: the SDK pays the curve the least amount that passes CV5 and takes the most that passes, each found by bisection on CV5 itself. Because the fee stays in the reserves, the product grows with every trade, and a trade split into several never gets more than the same trade made at once (the Aiken property tests check both).

**CR1** (off-chain) The SDK lists a curve (`listCurves`) only if it sits at this deployment's curve address with no reference script, its datum decodes, its fee is within CV5's bound, and it holds nothing but lovelace and positive amounts of that market's exact YES and NO. The router (`buyParts`, `sellParts`) takes curves as one more source: route `curve` buys by minting `k` sets and selling the `k` unwanted tokens to the curve for the rest, and sells by giving the curve part of the tokens for the other side and burning the sets. Without curves the router behaves as before.

### wrapped_ada (ADA as a native token)

ADA as a native token, one for one, so that markets can be priced and paid in ADA: the market config lists native tokens only (CF2), and `wADA` is one. One script is both the minting policy of `wADA` (asset name `wADA`, one unit per lovelace) and the vault that holds the ADA behind it. It takes no parameters, has no admin key and charges no fee.

A **vault output** is an output at the script's own address with no stake part, no datum, no reference script and nothing but lovelace. Anyone holding wADA can spend one.

**mint**:
- **WA1** Only `wADA` is minted or burnt under the policy, in one net quantity `q` (negative for a burn).
- **WA2** With `locked` the lovelace of the transaction's vault outputs and `unlocked` the lovelace of every input whose payment credential is this script (whatever its stake part): `locked − unlocked ≥ q`. Lock `N` to mint `N`; burn `N` to take at most `N` out, leaving the rest in a new vault output.

**spend**: **WA3** A UTxO at the script is spent only in a transaction that mints or burns `wADA`, so WA1 and WA2 run once for the whole transaction, whatever the number of vault inputs and outputs.

An output at the script with a datum, a stake part, a token or a reference script is not counted as locked: one with a datum hash can be spent only by whoever knows the datum, and one with a stake part would give its staking rewards to whoever named it. Such an output backs no new wADA. It is a gift to the vault: WA2 counts every input at the script as unlocked, so whoever takes it out burns as much wADA, as for any vault UTxO.

The committee adds `wADA` to the collateral list as it added USDCx (`collateral-allow wada`). **WR1** (off-chain) For a market whose collateral is `wADA`, the SDK wraps what a mint or a buy pays and unwraps what a burn, a redeem or a sell receives, in the same transaction (`wrapParts`, `unwrapParts`, `inAda`), so a holder of ADA alone can trade. The command line and the app also wrap what a bid locks; the command line wraps what `mm-quote` and `curve-open` pay for the sets they mint, and unwraps the wADA a cancel returns when the vault can pay it out. A sweep pays the protocol and the creator in wADA, and a collect fill leaves the keeper's profit in wADA. An unwrap leaves either nothing or at least the ledger's minimum in its new vault output, so it picks vault UTxOs that allow that.

## 6. Invariants

- **I1 Solvency.** Until the claim deadline, `C(m) ≥ L(m)` in every reachable state, where `L` is `unit·max(S_Y, S_N)` while pending and the payout liability once final.
- **I4 Authentic positions.** Tokens are minted only through K1, on an authentic, open market, before the cutoff.
- **I5 Unique markets.** There is one beacon per `market_id`, ever.
- **I6 Immutable terms.** Only `status` changes, and only along the three arcs above. A final effective resolution never changes.
- **I7 Honest exit.** Before the claim deadline any holder can exit through K4, and through K5–K8 once the market is final. Neither path reads Settings. An event holder exits through EK6 at any time and through EK7 once the event's result is final; neither reads Settings.
- **I8 Settings reads.** S_M is read only by CreateMarket, K1, CreateEvent and EK4.
- **I10 Clean pools.** Collateral is counted only by its exact asset class.
- **I11 No double satisfaction:**
  - one equation per market per transaction;
  - tagged fee and sweep outputs;
  - one beacon per market continuation;
  - one event vault per transaction (I22), and event ids that never equal a market id.
  - combo settlement outputs tagged with their ticket and party (CB10), and a ticket that names its quote (CB5).
  - one continuation per curve input, which names the input it continues (`prev_input`, CV2).
  - one wADA balance per transaction, however many vault inputs and outputs it holds (WA2, WA3).
- **I12 Time partition.** `lo` and `hi` are the finite bounds of a transaction's validity range; the ledger treats `hi` as exclusive. Minting needs `hi ≤ cutoff`; proposing needs `lo ≥ resolve_after` and `hi ≤ resolution_timeout`; a veto needs `hi < f` and a decision `hi < d`; exits need `hi ≤ claim_deadline`, and sweeping and retiring `lo > claim_deadline`. Where `resolve_after = cutoff`, the last mint ends before any proposal can start, because `hi` is exclusive. Events follow the same partition with their own cutoff and claim deadline, and EC9 puts an event's cutoff no later than any linked market's cutoff.
- **I13 Sweep independence.** Sweep reads only `PoolDatum` snapshots.
- **I17 Pool credential.** It is satisfiable by anyone (K17), and it never holds a role in a market with positions (K16).
- **I18 Venue.** A fill pays the owner at least the order's price for what it takes, into the order's own continuation (F1–F3); only the owner removes an order's value (F6).
- **I19 Derived results.** A market whose resolver is a `derived` instance is proposed only with the outcome its formula gives from its legs' final results (DV2, DV3), and no two outcomes can both be given.
- **I20 Event solvency.** Until an event's claim deadline its vault holds at least `unit·max_k S_k` of collateral, where `S_k` is the supply of outcome `k`; once the result is final, at least what the remaining tokens can redeem.
- **I21 Authentic event positions.** Event positions are minted only through EK4: with the event's vault spent, at its terms, before its cutoff, one of each outcome per unit.
- **I22 One event per transaction.** At most one event vault is spent in a transaction (EV2), so one burn is never counted by two events.
- **I23 Combo conservation.** A quote's stake leaves it only to its maker (CB6) or into one ticket holding both stakes and both deposits (CB5). A ticket's pot leaves it only in the two outputs CB10 names: to the winner, or each party its own stake, and each party its own deposit in every case.
- **I24 Combo finality.** A ticket is made only while every leg is still trading (`hi ≤ take_until ≤ cutoff`, CB3, CB4), settled only on results that are final (CB8, CB9), only while `hi ≤ settle_by`, and refunded only once `lo > settle_by` (CB7, CB11), so settling and refunding never overlap. Each leg reads final, and can still be read, for at least `settle_window` before `settle_by` (CB4).

- **I25 Curve product.** A curve trade moves only the curve's own YES and NO under the pool policy and never lowers the fee-adjusted product of the reserves (CV2, CV3, CV5), so `x·y` never decreases over any sequence of trades, and no trade empties a reserve. Only the owner removes a curve's value (CV1).
- **I26 Wrapped ADA backing.** Every transaction that mints or burns `q` wADA moves at least `q` lovelace into vault outputs, net (WA2), and vault lovelace moves only in such a transaction (WA3). So the lovelace in vault outputs is never less than the wADA in circulation, and anyone who burns wADA can spend those outputs.
- **I27 Curve window.** A curve trades only in a transaction that ends by its market's cutoff, read from the market's own UTxO by its beacon (CV4). Since a proposal starts at `resolve_after ≥ cutoff`, no curve trade sees a proposed, disputed or final market.

I1, I4, I6, I12 and the arithmetic of I7 are also proved by z3 for all integers, on a model of the code that moves numbers (§9).

## 7. Known limitations and inherited trust

- **Not audited.** Verdict is not audited, and ContractsLibrary is not audited either.
- **Resolution trust.**
  - Markets trust their resolver, bounded by the challenge window, the guardian and the timeout.
  - A guardian majority can misdecide a disputed market. Once any proposal exists, the guardian alone can veto it and then arbitrate any outcome, so it can overturn a correct proposal without the resolver. A market that never receives a proposal times out (every token pays half a unit, as for Void), and the guardian cannot act on it.
  - A DAO-resolved market is decided by the stake that wins its poll. Anyone with the DAO's `create` threshold can open a poll on it, and `EndProposal` is permissionless. Several polls may run on one market at once; the qualifying poll ended earliest proposes, and one stake position may vote in each of them (the library locks a position per poll). If no poll ends inside the resolution window, the market times out. Markets created before RE4 (see "Earlier build" under resolve_effect) accept any poll that names their effects, including one voted on before the event or one with a single option.
  - A poll's opener (and any cosigner) cannot vote in it until its draft lock is pruned. The library records that lock when the poll is opened, and its stake validator refuses a vote while any lock names the poll, even an expired one. The lock expires when the draft ends; a Deposit of nothing then prunes it (`pruneLocksParts`), and `dao-vote` does this before voting.
  - A market resolved by the `committee` script trusts whoever the S_C admin has made a member when the proposal is submitted, within the S_C apply delay. The members are read live, not snapshotted per market. It is not the only governed value that can change who resolves a live market: the DAO's Settings authority can change the DAO's thresholds, timings or validators, or close it, and so change who decides every live DAO-resolved market.
  - An attestor-resolved market trusts any `t` of the group's `n` attestors. `t` colluding attestors can sign any outcome, and the proposal submitted before any other stands unless the guardian vetoes it. Fewer than `t` learn nothing about the key. How the shares were dealt is outside the protocol (a dealer, or a distributed key generation). The chain does not check the group key itself: with the G2 identity as the key, every message verifies. The SDK refuses such a key (`assertGroupKey`, called by `attestorScripts`).
  - A market from another deployment may name this deployment's attestor instance as its resolver. BA1 counts only proposals at its own outcome address, so a transaction carrying this group's real attestation for one of its markets can also propose that foreign market. Only creators who name a foreign instance are exposed; the SDK derives the instance from its own deployment.
  - Whoever submits an attestation or a winning poll chooses the transaction's upper bound `h`, and with it `finalize_after = h + challenge_window`. A front-runner can delay finality by up to `resolution_timeout + challenge_window`; the guardian always keeps at least a full challenge window.
- **Open disputes.** On a market whose guardian is `dispute`, the arbiter decides every dispute and can veto any proposal itself (DG1), so the arbiter is trusted as a guardian is. What changes is who can start a dispute: anyone with the bond. A challenger the arbiter ignores gets the bond back only if the proposal is let stand (DG3) or the market expires (DB5); if nobody lets it stand, the market lapses to Void and the bond is donated (DB4). Bond size is fixed per instance, and a large holder may find it cheap.
- **Results as credentials.** `when_verdict` can only prove a result while the market UTxO exists. A contract that waits on it should allow for the market being retired after its claim deadline (the vesting example does: the locker recovers after the recovery time). A market that times out has no result, so neither side's credential ever authorizes.
- **Derived markets.** A derived market inherits its legs' trust: a leg resolved wrongly resolves the derived market wrongly too. Its own guardian can still veto a derived proposal, although the chain has already checked it against the legs, so a veto there needs a reason outside the formula, such as a leg the guardian believes is wrong. Under open disputes anyone with the bond can dispute a correct derived proposal; the guardian keeper, as arbiter, confirms it from the legs (§8), so the bond goes to the treasury (DB3). An arbiter that stayed silent would let the challenger have the bond back through DG3 or, if nobody let the proposal stand, the market lapse to Void (DB4). A leg retired before anyone proposes the derived market can no longer be read, and the derived market may then time out to Void; the SDK keeps the resolution timeout before every leg's claim deadline, and the keeper proposes as soon as the legs decide. A leg that times out counts as Void. As with `bls_attestor`, a market of another deployment may name this deployment's `derived` instance as its resolver; a transaction that proposes the derived market here can then also propose that foreign market with any outcome. Only creators who name a foreign instance are exposed; the SDK derives the instance from its own deployment.
- **Combo tickets.**
  - A quote is takeable at its price until `take_until` or until its maker cancels it. A price that has gone stale can be taken in the meantime, while the legs are still trading: news can move a leg's chances before its cutoff. The maker chooses `take_until` (at most the earliest leg cutoff, CB4) and should cancel a quote it no longer wants.
  - Anyone can pay a ticket-shaped output to the `combo` address without a take: nothing on chain marks a ticket as made by one. The validator pays such an output only from what it holds and what the settler adds, so it costs the settler its fee and anything it adds. The SDK never adds lovelace to a payout unless told to (`topUp`), and its keeper settles only the tickets that name its payer unless run with `--all`, which caps each round. A Settle or Refund button should follow the same rule: no top-up unless the connected wallet is a party.
  - A ticket's legs must overlap in time: `settle_by` must lie after every leg's latest final time plus the settle window and before every leg's claim deadline, so a leg that closes long before another may leave no valid `settle_by`, and the SDK refuses such a quote.
  - The taker always holds "every leg ends on its side" and the maker "some leg does not". A quote cannot offer the taker the maker's side.
  - Each party leaves a deposit in lovelace for the life of the ticket. The settler pays the fee, so a ticket whose parties never settle it waits for anyone willing to, and is refunded only by a transaction after `settle_by`.
  - The payouts go to the addresses in the ticket with a `ComboPaid` datum. A script address that cannot spend an output with that datum keeps the payout locked; the taker chooses its own address, and the SDK refuses a script maker unless told its withdrawal can cancel (`allowScriptMaker`).
  - Anyone can post a quote naming any address as its maker. Only that address can cancel it, and it can only gain from it, so such a quote risks the poster's stake alone.
  - Nothing ties a combo to this deployment's markets beyond the outcome policy it is instantiated with: the SDK derives the instance from its own deployment.
- **Consent.** CreateMarket requires the signatures of resolver keys only (C11). A script resolver (committee, `bls_attestor`, `resolve_effect`, `derived`, the hosted resolver) is named without its consent, and the creator need not sign. This affects attribution and the right to Retire, not funds.
- **Hosted keeper.** The hosted resolver's one key is held by a scheduled job on a hosted runner (GitHub Actions), so a market that names it trusts that host as well as the operator. Whoever holds the key can propose any outcome on those markets while they are open and inside their resolution window, bounded like any resolver by the challenge window, the guardian and disputes. They can also spend the keeper's own balance. Nothing else: the key is no protocol role. Anyone may name the hosted resolver in a market (Consent), so a creator can make the keeper spend fees; the creation fee prices each market, the keeper serves the operator's recorded markets ahead of others and looks at no more than a few strangers' markets per pass, and its funded balance bounds the total. Because such a market was opened without the keeper's consent, the keeper does not answer one whose question is observed before its trading cutoff or at or after its resolution timeout. Its reward address needs a registration (2 tADA) before its proposals can withdraw, and only the keeper's key can deregister it.
- **Term ceilings.** Market windows have floors (C8) but no ceilings. A creator can set a resolution timeout or claim deadline centuries away. Complete sets still burn at any time, but unpaired positions wait for that timeout, and the protocol's share of that market's mint fees cannot be swept before its claim deadline.
  - A poll whose winner is the effect of a market that has since been retired can no longer end, because RE2 needs that market as an input or a reference input. Its proposal deposit stays at the proposal address. Retiring comes after the claim deadline, long after the market's resolution window.
- **Single operator on preprod.** The preprod guardian, committee and S_C admin keys, the five attestor shares, and every VGOV stake position that votes in DAO polls are held by one operator (only the deployer key mints VGOV). The M-of-N and t-of-n structures are real; the independence is not.
- **Attestor dealer.** The CLI deals a group from the deployer key's CIP-8 signature over a label (`dealerLabel` in `off-chain/src/attestor-node.ts`), so no secret is stored. Anyone who gets that key to sign the same payload, for example through a wallet's signData request, learns the dealer seed and so every share. The live preprod group was dealt with version 1, one fixed label. Its group secret depends on neither `t` nor `n`, so dealing again at another threshold or size, or on preview, which shares network id 0, gives the same group key. New deals use version 2, whose label names the network, `t` and `n`, and the record states it (`dealerVersion`). A record without it keeps version 1, so the preprod group's shares do not change.
- **Unrecoverable deposits.** Pool, committee, `bls_attestor`, `resolve_effect`, `dispute`, `when_verdict` and `derived` stake deposits are never refunded (three registrations per DAO-resolved market, one per `when_verdict` instance, one per derived market). Reference scripts in `reference_vault` are locked permanently.
- **Transaction scope.**
  - One market per accountant transaction.
  - The accountant cannot share a transaction with a status change of the same market, because the market UTxO must be a reference input.
  - One event vault per transaction (EV2), so one transaction cannot pay out of two events.
  - A `bls_attestor` or `resolve_effect` withdrawal needs the transaction to propose exactly one market (BA1, RE2a), or for `resolve_effect` none (RE2b). A `dispute` withdrawal needs exactly one market input (DG1–DG3), and a bond is spent only alone (DB2–DB5). Each of these withdrawals authorizes anything that names its script, so without the rule a second market could ride on it.
- **Stray UTxOs.** A UTxO sent directly to the pool or outcome address without the datum and tokens those scripts expect can never be spent: the accountant rejects every transaction that includes it. Funds sent there by mistake are lost.
- **Pool lovelace.** The accountant counts collateral only (AC4). Any accountant transaction that recreates a pool may return it with the ledger minimum and keep the rest, and a merge or sweep frees the pools' deposits. Only the min-ADA deposits of whoever opened each pool are exposed; no collateral is.
- **Sweep snapshots.** SWEEP takes its split from the pools' own `PoolDatum`, and anyone can pay a UTxO to the pool address with any datum. The chain does not bound `creator_share_bps` there, so a planted snapshot with a share outside `[0, 10000]` asks for more than its pools hold, and the difference must come from the sweeper's other inputs. The planted pool cannot be mixed with canonical ones (identical datums), so only the sweeper's own wallet is exposed. The SDK's `sweepParts` refuses a share outside `[0, 5000]`, mixed snapshots, or a split that does not add up, and for a retired market (no `MarketDatum` left to compare against) sweeps only a group of clean pools whose snapshot pays this deployment's fee address (`retiredPoolGroups`).
- **Market id length.** The accountant does not check that the redeemer's `market_id` is 32 bytes. Position names use its leading 31 bytes, so a shorter id, or a longer one that shares the 31-byte prefix, aliases a real market's names. Nothing is gained: such an id has no beacon, so it can never mint (ACCOUNT mode), and burns are already permissionless (K17).
- **Order owners.** Whoever can satisfy an order's owner can cancel it and take its offer and proceeds (F6). Several scripts can be satisfied by anyone:
  - the pool credential (I17);
  - an attestor group's `bls_attestor`, by whoever submits a proposal the group has signed, for any of its markets, including a copy of one taken from a pending transaction;
  - a market's `resolve_effect` instances, by whoever ends a poll that the instance won (RE1);
  - a `dispute` guardian, by anyone who locks a bond (DG2);
  - a `derived` instance, by whoever proposes a market that names it once its legs decide it (DV1–DV3).

  A `when_verdict` credential is as open as its `then` once its market resolves its side, and never authorizes otherwise, so such an order may never be cancelled. The SDK refuses such an owner where it can name it, and scripts that can never authorize a withdrawal: the deployment's own scripts, the scripts that resolve or guard the order's market (other than the committee and the native multisigs), and any hashes the caller lists (`refusedOrderOwners`). It places an order for any other script only with `allowScriptOwner`. A hand-built order with an open owner is exposed.
- **Unspendable roles.** K16 keeps the pool credential out of every role and the outcome credential out of the creator and fee address, but not other scripts that can never authorize (the order script, `reference_vault`, `test_usd`). A market whose creator is one of them sends its creator share to an address nobody can spend and can never be retired. Only that creator's share and deposit are lost.
- **Griefing.** Touching pools and planting dust pools cost the attacker fees and affect liveness only. Off-chain readers filter non-canonical pools.
- **Curves.** A curve sells to whoever knows more than its price: until the cutoff, informed traders take the side that will win, and the fee is the maker's only pay for that. Trading stops at the cutoff (CV4), so nobody trades it once a result is proposed, but news that arrives before the cutoff is the maker's risk, as for any resting order. After the cutoff the owner closes the curve and redeems what it holds. Whoever can satisfy a curve's owner can close it and take everything (CV1); the SDK refuses the same owners for a curve as for an order (`refusedOrderOwners`). A curve opened by hand with a malformed datum can be spent by nobody.
- **Wrapped ADA.**
  - The vault's ADA is not delegated: vault outputs have no stake part, so nobody earns their staking rewards.
  - Vault UTxOs are shared. Two unwraps that pick the same UTxO conflict, and the later one must be built again. The SDK spends from the largest down, so unwraps built at the same moment usually pick the same UTxO.
  - A new vault output needs the ledger's minimum (about 0.9 ADA). Wrapping less tops up an existing vault UTxO, and an unwrap that would leave less behind must take more UTxOs or the whole of one.
  - ADA sent to the vault address by hand with a datum, a stake part or a token backs no new wADA (WA2). It adds to the vault: whoever takes it out burns as much wADA.
  - `wADA` is one fixed policy with no parameter, so every deployment that compiles the same code shares it, and its hash is the same on every network.
- **Collect orders.** A collect order's proceeds stay in the order until the holder cancels it (CO3): the keeper saves the payout from the claim deadline, not the holder's last transaction. A collect order is filled before the result is known if anyone will pay its price, and never on a Void market, where a token redeems for less than the order asks.
- **Collateral.** `tUSD` is a test asset. The committee can allow others (USDCx on preprod since 2026-12-12); removing one stops new markets and changes nothing for existing ones, which carry their own. A real stablecoin issuer can freeze assets held by pools. Off-chain, an order belongs to a market's book only if it is priced in that market's collateral.
- **Range events.**
  - An event trusts its linked markets: each one's resolver, guardian and timeout, with every limit above. Its creator chooses which markets to link, and the chain checks only that they are genuine, Open and inside the event's windows (EC9). It does not check that their questions are the thresholds or options the event's question names, or that the thresholds ascend. The SDK checks that thresholds it is given ascend. When the linked markets are published ADA/USD questions observed at one minute, the command line takes the thresholds from those markets' own question documents and refuses them if they do not ascend; for any other markets the caller must give the event's question. A reader can compare the linked markets' question documents with the event's.
  - Linked answers can contradict each other: Yes above a threshold and No below it, or two options both Yes. The event is then Void, so a resolver error on one linked market voids the whole event even when the others are right.
  - One vault per event: transactions on the same event contend for one UTxO, and two of them in one block conflict. Each event's vault is separate. Anyone can keep a busy vault occupied for the cost of a transaction fee, for example by minting and burning one set in turn. No funds can be locked by it: claims stay valid until the claim deadline and the sweep always works. The creator, who gets `creator_share_bps` of what is left at the sweep, has a weak reason to do this near the claim deadline. Binary markets avoid the contention with many pool UTxOs and a merge; sharding the vault the same way would need several vaults per event, each with a marker minted at creation, and a merge.
  - The SDK gives an event the latest windows EC9 accepts: the earliest cutoff and the earliest claim deadline of its linked markets. A linked market that stops trading before it takes proposals (C8 allows `resolve_after > cutoff`) therefore stops the event's minting when it stops trading.
  - Exits wait for every linked market. An unpaired token redeems only when all linked markets are final, so the latest of them sets the time; complete sets burn at any time.
  - Void rounds down. A Void event pays `⌊(Σ b_k)·unit / N⌋` per transaction, so a holder who redeems in small pieces leaves up to `N − 1` base units behind each time; they go to the sweep.
  - The order book (`order`) does not list event positions; they trade as plain native tokens.
  - A UTxO sent to the event address without its beacon can never be spent (EV1).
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
3. When `t` attestors have the same answer, their partial signatures combine into the group's signature, and the group proposes that answer with the same CIP-20 evidence plus the attestors' numbers. If no `t` agree, nothing is proposed, and the market times out if that lasts past its resolution window.

**Guardian watch** (`guardianRound`):
1. For every market in `Proposed`, independently reads the same sources and computes its own answer.
2. If its answer differs from the proposal, vetoes inside the challenge window. The veto carries the guardian's evidence. A source that does not answer leaves the proposal unchecked, reported as an alert, and never vetoed. Past Kraken's 12 hours of 1-minute candles it applies the rules to the Kraken close the proposal's evidence states and the Coinbase close it fetches; a proposal without such evidence it cannot check, and reports so.
3. If asked to arbitrate, decides a `Disputed` market with its own answer. Otherwise the market lapses to Void at `decide_by`. Past Kraken's 12 hours it takes Kraken's close from its own veto's evidence or, without one, the proposal's, reading back through at most four of the market's transactions. A dispute's message is not read: anyone can open a dispute.
4. Raises an alert only where it is expected to check: an ADA/USD question, or a question it could not look up because the provider did not answer. A market whose question is of another kind, or whose transactions name no question, is reported without one.
5. A derived market (its formula found as the derived keeper finds it, below) is checked against its formula, not its question: the guardian applies the table under `derived` in §5 to the legs as the chain holds them, fetching nothing off chain. It reports a proposal the legs give as agreed, vetoes (if asked) one they contradict, and as arbiter decides a disputed derived market with the outcome the legs give, which confirms a correct proposal so its bond goes to the treasury (DB3). When the legs give nothing (a leg retired, say) it raises an alert and does not act. A disputed market whose question it does not evaluate, and which the provider will not say is derived or not, raises an alert too, since left undecided it lapses to Void.

**Derived markets** (`off-chain/src/keepers/derived.ts`, `derivedRound`), run by `resolver-run` after the resolver's own round:
1. Finds every `Open` market whose resolver is a `derived` instance with a known formula: recorded in `deployments/<network>.derived.json` when the market was created, or rebuilt from its CreateMarket's CIP-20 message and kept only if it hashes to the market's resolver.
2. Once `resolve_after` has passed, reads the legs from the chain and applies the table under `derived` in §5.
3. Proposes the outcome as soon as the table gives one, reading only the legs it needs. It fetches nothing off chain and holds no key the protocol trusts: any wallet can run it.

**Hosted keeper** (`off-chain/src/keepers/hosted.ts`, `runPass`; jobs in `keepers/jobs.ts`; procedure in `docs/keeper.md`). A job scheduled every 10 minutes (GitHub starts scheduled runs late, or skips them, when busy; a pass can also be started by hand) runs one bounded pass as account 0 of its own mnemonic:
1. Checks that the keeper's balance is at least its minimum; below it, a live pass does nothing and fails.
2. Runs its jobs in order: let disputes stand (DG3); register the hosted resolver's reward address once a market names it; propose on markets whose resolver is the hosted resolver, by the resolver's procedure above, except a market whose question is observed before its cutoff or at or after its timeout; advance DAO polls; settle bonds (DB3–DB5); sweep pools after the claim deadline (K13). Each job acts only when its step is due, so a pass right after another does nothing. The operator's recorded markets come ahead of others, and each job looks at no more than a few markets the operator did not record. A recorded market whose answer has not come 30 minutes after its observation time, or that times out unproposed, raises an alert.
3. Signs only as its own key, and refuses any transaction that needs another signature. It stops at a cap on transactions and on lovelace spent per pass, starts no transaction after 10 minutes, and stops when another pass with the same key is spending its UTxOs. Each transaction carries the pass's id, so two passes never make the same transaction and the ledger refuses one of two that spend the same UTxO.

It holds no guardian, arbiter, committee, admin, attestor or deployer key. It refuses to start with the deployment's mnemonic alone, and refuses words of which any of accounts 0–15 is a role key of the deployment, so the deployment's mnemonic given as its own is refused from the records alone. If it stops, a market that names the hosted resolver and has no proposal times out at `resolution_timeout`. A proposal it made becomes final after the challenge window with no further transaction, and every permissionless step stays open to anyone.

**Checks anyone can run.** Both sources answer cross-origin requests, so a browser can recompute any ADA/USD market's answer from its published document and compare it with the proposal on chain. Kraken serves 1-minute candles for only about the last 12 hours, so a later check can re-fetch only the Coinbase close and compare it with the evidence the proposal carries.

**Limits.**
- Both keepers trust the two exchanges' public data.
- On preprod one operator runs the resolver, holds all three guardian keys and all five attestor shares, so these roles are not independent there (§7).
- The hosted keeper is run by the same operator. Its key is separate from the protocol roles, but it is not an independent party.

## 9. Solvency as a theorem (`formal/`)

[`formal/model.smt2`](../formal/model.smt2) restates in SMT-LIB the code that decides how much collateral enters or leaves one market: `phase.effective`, `phase.fee`, `phase.payout`, `accountant.classify`, `accountant.account_ok` and `accountant.sweep_split`; the three modes of the pool's withdraw handler, with W2, AC2–AC4 (including AC3's check that the pool output carries `canonical(md)`); and the status arcs of `outcome` with their time guards. Every definition cites the lines it mirrors. `just prove` has z3 check the queries in `formal/queries/` over unbounded integers, and CI runs it on every push.

It is a model of the arithmetic, not of Plutus: it does not cover script evaluation, the encoding of datums and values, hashes, signatures, or who may act. The resolver and the guardian are left free, so every result holds whatever they decide.

**State and steps.** One market: its terms, its status, the time `t`, its collateral `C` (the exact collateral asset in UTxOs at the pool credential that carry `canonical(md)`) and the supplies `S_Y` and `S_N`. A step is time passing, a payment into the pools, ProposeResolution, Veto, Arbitrate, or one transaction the accountant accepts. A pool input or output is the market's own, or planted: at the pool address with another datum for the same market. Collateral in a planted pool is not part of `C`, since a sweep pays it out by its own datum.

**Assumptions.**
- The ledger: a transaction valid at `t` has `lo ≤ t < hi` for the bounds it sets (L1); a supply never goes below zero (L2); spent pool collateral was in the pools (L3); time never goes backwards (L4); only an accountant transaction for the market spends its pools or mints and burns its positions, and anyone may pay into its pools (L5, from K15 and W1–W3).
- The terms: `unit > 0` and even (C6, CF3), `0 ≤ mint_fee_bps ≤ 200` (CF5), `0 ≤ creator_share_bps ≤ 5000` (CF6), and they never change (I6). No timing term is assumed.
- The accountant reads the market's current status (I5); distinct markets have distinct position names (§7, market id length); the collateral's issuer does not freeze or take back pool funds (§7, collateral).

**Liability.** `L` is written from §1, not from `payout`: `unit·max(S_Y, S_N)` while the effective resolution at `t` is pending; `unit·S_Y` once final Yes; `unit·S_N` once final No; `(S_Y + S_N)·unit/2` once Void or timed out. So I1 shows that `payout` never pays more than §1 says; with P4 and U1–U3 it pays exactly that.

**Theorems.** z3 must find no counterexample to any of these.

| Id | Statement |
|---|---|
| I1.0–I1.6 | I1 holds by induction: a new market is solvent, and each step keeps a solvent market solvent. The accountant step covers every row it accepts: mint, set burn, redemption under Yes, No, Void and a timeout, merge, pure burn and sweep |
| I4.1 | Positions are created only by a K1 mint: equal YES and NO, on an Open market, strictly before the cutoff, with the mint-only checks passing, and `C` growing by `k·unit` plus the fee |
| I6.1–I6.3 | A final effective resolution stays the same as time passes; a transaction valid at `t` sees either Pending or the market's resolution at `t`, whatever lower bound it picks; no status arc can run once the market is final |
| I7.1–I7.3 | Before the claim deadline, `k` complete sets can always be burnt for `k·unit`, and once final any unpaired tokens redeemed for what they are owed: the accountant accepts it with the mint-only checks failing, and the pools hold enough. Only a mint depends on Settings and K16 |
| I12.1 | Where `resolve_after ≥ cutoff`, every mint happens strictly before any proposal can, because `hi` is exclusive |
| P4, P7, P8, P12 | The kernel properties of Appendix A, for all integers rather than random samples |
| U1 | Redeemed separately, `k` YES and `k` NO get exactly `k·unit` under every final resolution |
| U2 | Under Void or a timeout, `y` YES and `n` NO get exactly `(y + n)·unit/2`, with nothing rounded away |
| U3 | Once final, redeeming in two parts pays exactly what redeeming at once pays |
| T1 | `classify` gives every observation the row the case table in §5 gives it, read top to bottom |
| L1 | `unit % 2 == 0` holds exactly when `unit = 2h` for an integer `h`, the form the model uses |

Two witnesses, **N1** (each path the theorems cover can be taken from a solvent market) and **N2** (a whole market, from a mint to redemptions after a dispute lapses to Void), must be satisfiable, so that no theorem holds only because the model contradicts itself.

**Controls.** [`formal/controls.json`](../formal/controls.json) drops or loosens one rule at a time in a copy of the model, and z3 must then find a counterexample to the theorems named:

| Id | Broken rule | Refutes |
|---|---|---|
| X1 | The mint fee may be negative (CF5) | I1.6 |
| X2 | A mint may pay one base unit less than `k·unit` plus the fee (K1) | I1.6, I4.1 |
| X3 | Any burn counts as a set burn (K4) | I1.6, T1 |
| X4 | An unpaired burn is paid while pending (K9) | I1.6 |
| X5 | Void pays a whole unit per token (K7) | I1.6, U2 |
| X6 | A proposal inside its challenge window counts as timed out past the resolution timeout (A38) | I1.1, I6.1 |
| X7 | A veto after `finalize_after` (VT1) | I1.4, I6.3 |
| X8 | A decision after `decide_by` (AR1) | I1.5, I6.3 |
| X9 | A proposal after the resolution timeout (PR2) | I1.3, I6.3 |
| X10 | A merge keeps one base unit (K10) | I1.6 |
| X11 | A sweep mixes a planted pool with the market's own, by the planted pool's deadline (K13, A28) | I1.6 |
| X12 | A pure burn spends pool inputs (K17) | I1.6 |
| X13 | An odd unit (C6) | U2, U3 |
| X14 | The mint fee rounds down (P7) | P7 |
| X15 | No cap on the creator share (CF6) | P8 |
| X16 | A set burn needs the mint-only checks (I7) | I7.1, I7.3 |
| X17 | A set burn pays strictly less than `k·unit` (K4) | I7.1 |
| X18 | A mint accepted one instant after the cutoff (K1) | T1, I4.1, I12.1 |
| X19 | Time goes backwards (L4) | I1.1 |
| X20 | A pool output may carry another `PoolDatum` for the market, such as an earlier claim deadline or the attacker as payee (AC3, attack A69) | I1.6, I4.1 |
| X21 | A mint accepted on a market that is not Open (K1) | I4.1, T1 |
| X22 | A validity range includes its upper bound (L1) | I12.1 |

`just prove` fails if any theorem gets a counterexample, any witness is missing, any control survives, or an Aiken file the model cites has changed since it was last compared with the model.

**Vectors and sources.** The model's pure functions are also run against the Aiken they mirror: z3 evaluates `classify`, `account_ok`, `effective`, `payout`, `fee` and `sweep_split` on 775 inputs around every boundary of one market, and the tests in `on-chain/lib/verdict/formal_vectors.ak` run the Aiken functions on the same inputs and expect the model's answers. If one of these functions drifts from the code, `aiken check` fails. The withdraw modes, the pool-input and pool-output rules and the status arcs are tied to the code by line citations only. [`formal/sources.json`](../formal/sources.json) pins the sha256 of every Aiken file the model cites, so an edit to one fails `just prove` until the model has been compared with the new code.

**Result.** Every theorem holds and every control is refuted. The model found no counterexample in the validators as shipped.

## 10. Practice mode and live attack checks (off-chain)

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

**Practice keeper** (`frontend/src/data/practice/keeper.ts`). The hosted keeper's pass (docs/keeper.md), run in the tab against the practice ledger. It is not a second keeper: the pass, its guard and its jobs are the hosted keeper's own modules, which need no Node (`off-chain/src/keepers/pass.ts`, `job-set.ts`, `resolver.ts`, `disputes.ts`). Practice supplies only what a host holds differently: the records the app bundles in place of the files under `deployments/`, a throwaway wallet in place of `KEEPER_MNEMONIC`, and the practice ledger in place of a provider. It keeps these rules:
- **PM8 Same pass.** A practice pass runs the hosted keeper's jobs in their order: let a disputed proposal stand (DG3), register the hosted resolver, propose on markets that name it, settle bonds (DB3–DB5), sweep (K13). It has the hosted caps (6 transactions, 10 tADA, a 20 tADA floor, 2 markets per job that nobody recorded) and the hosted pass deadline of 10 minutes. It pays and signs with a throwaway practice wallet of its own, funded with 1,000 test ADA and holding no protocol role, and the guard refuses a send as any other role. The markets opened in the session for the keeper are served ahead of others, as the operator's recorded markets are on preprod, along with those `deployments/preprod.keeper.json` records. The DAO job does not apply, since the snapshot does not carry the DAO's state. The hosted keeper has no combo job, and neither does practice.
- **PM9 Clock.** While the keeper's switch is on (the default), each move of the clock runs a pass at every moment on the way at which one of its steps may fall due, then one at the time reached. Those moments are: the millisecond after a market's, a pool's or a bond's claim deadline; the moment from which DG3 lets a disputed market's proposal stand, and its `decide_by`; and, on an open market that names the keeper, its `resolve_after` and one and ten minutes after its observation minute. A pass is also due for work that waits, as the next scheduled pass would be on preprod: at the session's start, for the steps already due then, and 10 minutes after a pass that sent a transaction and left a due step for later (a cap, markets beyond its share). One that falls due while the switch is off runs at the start of the next move. One move runs at most 48 passes on the way. Practice takes each step at the moment it falls due. On preprod a pass starts every 10 minutes, so a step is taken up to 10 minutes after it falls due, and a window shorter than that can pass between two runs: DG3 opens for the last 5 minutes of a 15-minute decision window. "Run the keeper" runs one pass at the clock's time, whether the switch is on or off.
- **PM10 Sources.** The keeper asks Kraken and Coinbase for a minute's closes, as the app's resolution check does, only when they serve it now, in real time, whatever the practice clock says: the minute ended at least 10 minutes ago, and Kraken still serves it (`krakenCovers`: it keeps about 12 hours of 1-minute candles). For any other minute it proposes nothing and says why ("the sources have no price for that minute yet", or that Kraken no longer serves it). So practice never invents a price, and never reads a close Kraken has dropped as the void rule's missing candle. A market opened in practice may name the keeper's resolver only when the keeper can answer its observation minute now, with an hour left before Kraken drops it. The market form offers the keeper only then; otherwise it names the minutes the keeper can answer.
- **PM11 Switch.** With the switch off, a move of the clock runs no pass and the keeper sends nothing. The keeper's wallet is listed among the practice wallets but cannot be chosen to act: it signs only the keeper's passes. Its transactions go to the practice ledger like any other, and the practice activity lists each action with its transaction, in the words of the hosted keeper's run summary. As in PM7, it submits nothing anywhere else; the only requests it makes are the price reads of PM10.

**What practice mode does not show.**
- Nothing expires unless the clock is moved.
- The snapshot is of one moment: transactions on the chain after it are not in it.
- Only the hosted keeper's pass runs (PM8–PM11). The guardian and attestor keepers and the DAO do not. A market opened in practice names the wallet's own key as its resolver, so the wallet proposes its result, unless it names the practice keeper's (PM10). The dispute script's arbiter stays silent. The app labels a market resolved by the practice keeper as it labels the hosted keeper's markets ("the hosted keeper, from the ADA/USD terms"), since the pass is the same.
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

## 11. Build for me (off-chain service)

A wallet or an agent that cannot build Verdict transactions states an *intent* and gets back an unsigned transaction to sign. There is no new script, asset or transaction type: the server builds the transactions of §5 (mint, burn, redeem, Fill, Cancel, order placement) with the SDK's own builders (`buildIntent` in `off-chain/src/verdict/intent.ts`). The hosted app runs one at `POST /api/build` (`docs/api.md`).

**Actors.** The *caller* holds a key address: it states the intent, checks the answer, signs it and submits it itself. The *build server* is anyone running `buildIntent`, and it is not trusted. A wallet's signature authorizes the whole transaction, so a server could return one that does more than the intent, and the wallet's own screen may not show it plainly.

**Intents.** Quantities are whole tokens, or complete sets for mint and burn. Prices are collateral base units per token (on the wire, a decimal with 6 places). For each action, the least net change of the caller's holdings `checkIntent` accepts, and the only mint:

| Action | Fields | The caller's net change, at least | Mint and burn |
|---|---|---|---|
| buy | side S, quantity q, limit p, route (optional) | +q S, nothing of the other side, −q·p collateral | none, or +q YES and +q NO (mint route) |
| sell | S, q, p, route (optional) | −q S, nothing of the other side, +q·p collateral | none, or −q YES and −q NO (burn route) |
| mint | q | +q YES, +q NO, −(q·unit + fee) collateral | +q of each |
| burn | q | −q of each, +q·unit collateral | −q of each |
| redeem | S, q | −q S, + the payout K5–K8 give at the transaction's lower bound | −q S only |
| order-place, ask | S, q, price, minFill, validUntil | −q S, no collateral | none |
| order-place, bid | S, q, price, minFill, validUntil | −q·price collateral, no tokens | none |
| order-cancel | the orders (optional: all of the caller's in the book) | nothing but the fee | none |

**checkIntent(tx, intent, address).** The caller runs it on its own reads, never on anything the server sent: the market datum, every spent UTxO (from its wallet, or its own provider through `resolveTxInputs`), and the network's slot clock. It refuses unless every rule holds, and lists every reason:

- **CI1** Scope. The address is paid by a key, on the deployment's network. The intent names that address and the market the caller read. The bytes decode as a transaction for that network, and the caller resolved every input and collateral input.
- **CI2** Nothing but value moves. No certificate, vote, governance proposal, treasury donation, protocol update or auxiliary data (metadata). No required signer but the caller's key. Withdrawals only from the pool's accountant, and only when the intent touches pools. The transaction has an upper bound, at most `maxTtlMs` (one hour) after the caller's clock: a signed transaction without one could be held and submitted when the price has moved.
- **CI3** Mint. Only this market's YES and NO, in exactly the amounts of the table above. A buy or sell that names its route is held to it: the book route mints or burns nothing, the mint route mints and the burn route burns.
- **CI4** Inputs. Only UTxOs at the caller's exact address, canonical pools of the market (only when the intent touches pools), and well-formed orders of this market's book (OB1), each on a route the intent takes. A buy fills asks of S, or bids of the other side together with a mint; a sell fills bids of S, or asks of the other side together with a burn; a cancel spends only the caller's own orders in the book, and only those the intent names. A UTxO of the caller's key at another address is refused: the intent pays from one address. A curve (§5, `curve`) is not among the inputs: no intent names one, so a trade through a curve is refused, and an honest server builds from the book and the pools only. Reference inputs, which the scripts read, are only the market itself (its beacon at the outcome address), S_M (its NFT at the settings address) and the deployment's reference scripts, each resolved by the caller: anything else could change what a script sees.
- **CI5** Outputs. Only: the caller's exact address, with no datum and no reference script; at most one pool output, with this market's canonical datum, holding only collateral and no more lovelace than the fullest pool spent or its minimum; one continuation per order spent (F1), with the same terms and no more lovelace than the input or its minimum; and, for order-place, exactly one new order, owned by the caller's key, with no previous input, the intent's assets, price and amount, its minimum fill, a `valid_until` of exactly the earlier of the intent's and the market's cutoff (an order that lapses sooner than asked is refused too), and no more lovelace than its fullest state needs. An output to the caller's payment key under another stake credential is refused: it would move the caller's stake.
- **CI6** Value. The caller's net change is at least the table's, and no other asset of the caller's decreases. Each fill takes something from its order and pays exactly the order's price for it: overpaying an order inside the limit, or paying into an order while taking nothing from it, would pass the difference to that order's owner, who may be the server. The pools move exactly what the accountant owes (q·unit plus the fee into them for a mint, q·unit out for a burn, the payout out for a redemption), so nothing is left behind for the sweep.
- **CI7** Costs. The transaction is not marked `is_valid = false`: submitted so, its scripts are not run and only the collateral is taken. Collateral inputs are the caller's. The collateral return pays the caller, with no datum or script, and keeps every token. At most `maxCollateral` (5 ADA) of collateral is at stake, the fee is at most `maxFee` (2 ADA), at most `maxLocked` (5 ADA) is placed net in script outputs, and the caller's lovelace falls by no more than the two together. Each bound is a parameter (`IntentLimits`).

`buildIntent` runs `checkIntent` on its own result before answering, so an honest server never hands out a transaction its caller would refuse, and every transaction it builds expires 10 minutes after the chain's tip.

**Hosted endpoint.** `POST /api/build` takes a body of at most 4096 bytes that arrives within 10 seconds, and 10 builds per client address per minute and 60 per instance, at most 4 at a time. A client is its socket address; `X-Forwarded-For` counts only where a trusted proxy sets it (on Vercel, and behind `server.mjs` with `TRUST_PROXY`). It reads the market, its pools, its book and S_M through the deployment's provider, keeping those reads for 5 seconds; the caller's UTxOs are read fresh, at most 3 pages of 100 (an address holding 300 or more is refused: build from it locally with the SDK), and the reference scripts once per instance. It answers with the unsigned transaction, its hash, fee and expiry, the quote and its own summary; no answer carries the provider's address. It has no submit: the caller submits the signed transaction itself. The Vercel build packs it as a function (`scripts/vercel-api.mjs`); `server.mjs` serves it after `npm run build:api`, with `DEMETER_URL` or `BLOCKFROST_URL` naming the provider.

**Limits.**
- The limit bounds what a buy pays, or a sell receives, on average. Within it the server chooses the route and the orders, and may fill its own order at the limit while a cheaper one rests. A caller who wants the best price compares the quote with its own read of the book.
- The server builds from the UTxOs at the one address given; a wallet's funds at its other addresses are not used.
- `checkIntent` is as good as the caller's reads. A caller that resolves inputs or reads the market through the server's own provider trusts that provider.
- Key addresses only: a wallet paid by a script cannot use it.
- No route goes through a curve, even where a curve quotes less than the book. A caller who wants a curve's price builds the buy locally with the SDK (`buyParts` with the market's curves).

## 12. Trade tape (off-chain reader)

A market's history, read from the chain with no indexer: every order fill, mint, burn and redemption, and every proposal, dispute, decision and retirement, each with its time and transaction, and a fill with its price as a percentage of the unit. `readTape` in `off-chain/src/verdict/tape.ts`; the app's market page reads it through the data layer (`tape()`). Nothing new on chain.

**Sources.** The provider's transaction list of each of the market's three tokens (its beacon, YES and NO: Blockfrost's `assets/{unit}/transactions`, Koios's `asset_txs`), newest to oldest, and each listed transaction's inputs and outputs with their inline datums. A transaction can sit on two or three lists; it is read once. Finality that time reaches, with no transaction, comes from the market's own datum: a proposal whose challenge window passed (`final` at `finalize_after`), a dispute nobody decided (`final` Void at `decide_by`), an Open market past its resolution timeout (`timeout`).

**Rules.** An event is on the tape only if it holds:

- **TP1** Fills. A fill is the spend of an order input that is in the market's book (OB1: one side this market's exact YES or NO, the other its exact collateral), with its continuation (F1) among the outputs. The tokens and collateral that moved are the difference between the two; the price is the order's own (from its `price_num` and `price_den`), as collateral per token rounded to the nearest base unit, not what moved: F3 lets a taker overpay, and an overpaid fill does not move the price on the tape. An ask filled is a taker's buy of that side, a bid filled a taker's sell. A fill whose order trades a look-alike token or another collateral is not on the tape, whatever real tokens it moved.
- **TP2** Results. A proposal, dispute, decision or retirement is read only from the transaction that spends the market's beacon UTxO (the beacon under the outcome policy, at the outcome address), from the status its continuation carries. A market datum paid to the outcome address without the beacon says nothing.
- **TP3** Supply. Mints, burns and redemptions are the transaction's mint of this market's YES and NO under the pool policy: equal amounts minted are a mint of sets, equal amounts burnt with collateral leaving the pools a burn, the rest a redemption. Collateral counted is the change of this market's canonical pools only: a pool output whose datum is not the one the market's terms give (another creator or fee address, say) is not counted.
- **TP4** Budget. A page reads at most 3 lists of 20 entries and 12 transactions, and older pages only when asked for, with the previous page's cursor. Transactions are kept for the session (the app keeps the last 500), lists for 20 seconds. The app's `tape()` reads a second page at once when the one before holds no event, so one call reads at most 6 lists and 24 transactions; on Blockfrost each transaction is one request, on Koios a `tx_info` request carries several.

**Limits.**
- A trade between two wallets of one owner is a real fill, and is on the tape.
- A curve trade (§5, `curve`) is not a fill of the book, and its price is not on the tape. A buy or sell through a curve that mints or burns sets shows as that mint or burn (TP3); a swap of one side for the other with no mint shows nothing. A collect order (§5) is an ask of the book: a keeper's fill of it is a fill like any other, at the order's own price, close to the whole unit.
- A wallet transfer of a market's tokens is on the provider's lists but is not an event: a page can read 12 transactions and show nothing, and the next page goes on from there.
- The tape is as good as the provider's answers. A provider that leaves a transaction out of a list leaves it off the tape; one that invents a transaction can put an event on it. The app reads through the deployment's provider.
- Anyone can fill their own orders at whatever price those orders ask, so a fill shows a price someone paid, not a fair one. The tape names each fill's order, so a reader can see who keeps trading with whom.
- The tape reads the inputs and outputs the provider gives, not a transaction's `is_valid` flag. A transaction submitted with `is_valid = false` only takes its collateral; a provider that listed its ordinary inputs and outputs anyway would put events on the tape that did not happen.

## 13. Price cover (off-chain)

An ADA holder worried that ADA ends below a price on a date buys NO on a market asking "Will ADA/USD be at or above X USD at T?" (`adaUsdQuestion`). Each NO pays one unit of collateral if ADA ends below X, nothing at or above X, and half a unit if the market voids. What it costs now is the *premium*. Nobody promises the payout: it is the collateral the pools hold for every NO (I1), locked when the sets were minted. `off-chain/src/verdict/protect.ts`; the data layer's `findCover`, `quoteCover`, `previewWriteCover` and `writeCover`. Nothing new on chain: the buyer's transaction is the one-signature buy of §5's venue (`buyParts`, side NO), the writer's a mint of sets (K1, K2) and one order placement in one transaction.

**Rules.**

- **PC1** Only a market whose question document hashes to its question hash, reads as exactly the ADA/USD threshold question (`adaUsdTerms`: the title, description, sources and void rule as written, a threshold of at most 12 decimals), and has no serious warning from the app's checks of its terms is offered as cover.
- **PC2** Only a market that still trades (Open, before its cutoff) and whose collateral is a US dollar token the deployment names (its tUSD, Circle's USDCx) is offered. Markets are ranked: same threshold and same UTC day ahead, then the nearest observation time, then the nearest threshold, within 3 days and 10% of what was asked.
- **PC3** Cover is bought from the market's own book (OB1) or by the mint route (mint sets, sell the YES into YES bids), whichever costs less, for whole tokens: a payout rounds up to `ceil(payout / unit)` NO. The quote's cap (`maxPrice`) refuses the buy if the book moved above the premium shown. An order of another market handed in with the book refuses the quote.
- **PC4** The writer's transaction mints `k` sets (paying `k·unit` plus the mint fee) and places one ask of all `k` NO at premium `p` per token, owned by the writer's key, expiring at the market's cutoff at the latest; the writer keeps the `k` YES. `0 < p < unit`: at a premium of a unit or more a buyer would pay more than the cover can pay.

**Payoffs.** For a holding of `h` lovelace and `q` NO bought for premium `P`, at ADA/USD price `x` the holding is worth `h·x`; the cover pays `q·unit` below the threshold and nothing at or above it; void pays `q·unit/2`, and so does a timeout with no proposal (K7, K8). The writer of `k` sets at premium `p`, all filled: `k·p − fee` at or above the threshold, `k·p − k·unit − fee` below it, `k·p − k·unit/2 − fee` if void or timed out; unfilled and then cancelled and burnt, `−fee`. Buyer and writer together, with no premium and no fee, net zero in every case: the tables follow the redemption (`payoutOf`). The app's cover page (`#/cover`) shows the buyer's table at prices around the threshold, the worry price included, and the writer's per case, before either signs.

**Limits.**
- The cover pays a fixed amount, not the holding's loss: a fall far below the threshold pays the same as one just below it.
- A market observes one minute. ADA can fall below X and recover before T, and the cover pays nothing.
- The resolution is the market's own: its resolver, guardian and void rule (§7). An unresolved market times out and pays half a unit per token.
- Collateral is counted as US dollars 1:1. tUSD is a test token; USDCx is Circle's.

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
| A47 | Propose a derived market with a forged leg: the leg's datum without its beacon, or the beacon at another address | DV2 |
| A48 | Propose a derived market while a leg is pending: proposed but still in its challenge window, or still open | DV2, I19 |
| A49 | Propose a derived market with an outcome its formula does not give from its legs | DV3, I19 |
| A50 | Propose a derived market with a leg read from another deployment | DV2 |
| A51 | Propose two derived markets with one run of the credential | DV1 |
| A52 | Propose a derived market through another `derived` instance, registered by the attacker, whose own legs decide its formula | PR3 |
| A69 | Pay a market's collateral, by a merge, a mint or a burn's change, into a pool output carrying another `PoolDatum` for the market (an earlier claim deadline, the attacker as creator and fee address), so that a sweep can pay it out at once. Its control shows that such a pool is swept to the attacker | AC3, I1 |
| A70 | Redeem more than the result pays: a losing outcome at the winner's unit, more than a floor of 1/N per token on a Void event, one base unit over either, or an option paid as the winner when two options answered Yes | EK7, ER5, I20 |
| A71 | Burn unpaired positions while a linked market is pending: inside its challenge window, before its timeout, or with no lower bound | EK8, ER2 |
| A72 | Redeem against a forged boundary market: a look-alike beacon under another policy, the real beacon at another address, a datum naming another market, or no market at all | ER1 |
| A73 | Spend two event vaults in one transaction so one burn is paid twice, or burn another event's positions against this event's vault | EV2, EV3, I22 |
| A74 | Create an event in a collateral the config does not allow (ADA, a sibling or a look-alike of an allowed asset), or pay a sibling or a look-alike of the collateral into the vault | EC6, EV4 |
| A75 | Sweep an event at its claim deadline or with no lower bound, keep its beacon, mint while sweeping, or pay a cut short, untagged, tagged for another event, to another address, or without the vault's lovelace | ES1, ES2, ES3 |
| A76 | Dust and min-ADA tricks on the vault: strip its lovelace, add a junk token, a stake credential or a reference script to its continuation, or change its terms | EV4 |
| A77 | Mint unequal counts, mint one outcome while burning another, mint after the cutoff, or mint without paying the unit plus the fee | EK2, EK3, EK4, EK5 |
| A78 | Create an event without spending its seed, mint a second token at creation, or name the beacon freely | EC1, EC2, EC4 |
| A79 | Create an event over a market that is not Open, linked twice, missing, or whose windows do not fit the event's: a cutoff after the market stops trading (even an hour before it takes proposals), or a claim deadline after its own or too close to its timeout | EC4, EC9 |
| A80 | Mint event positions without the vault, or through a UTxO planted at the event address without the beacon | EM2, EV1, I21 |
| A81 | *Control:* complete sets still burn while S_M is paused and while the linked markets are pending, and a pure burn needs no vault | EK6, EM1, I7, I8 |
| A82 | Take a combo quote after its `take_until`, or with no upper bound | CB3 |
| A83 | Take a combo quote with a forged leg (no beacon, the beacon at another address or under a look-alike policy, a datum naming another market), a leg missing or spent instead of referenced, or a leg no longer `Open` | CB4 |
| A84 | Take a combo quote into a ticket that rewrites it: another maker, other stakes, another `settle_by`, a dropped leg, another taker than the redeemer names, short of the taker's stake or deposit, a junk token, a stake variant of the address, or paid to the taker | CB5 |
| A85 | Take two combo quotes into one ticket | CB5, I11 |
| A86 | Take a combo quote whose `settle_by` falls inside the settle window after a leg is surely final, or after a leg's claim deadline | CB4, I24 |
| A87 | Cancel a combo ticket after it was taken | CB6 |
| A88 | Settle a combo ticket with a leg in its challenge window, open before its timeout, disputed before `decide_by`, left out, or with no lower bound | CB8, CB9, I24 |
| A89 | Pay a combo pot to the wrong side: every leg hit paid to the maker, a miss paid to the taker, a refund when the legs decide, a Void leg paid to the taker under `RefundAll` | CB9, CB10 |
| A90 | Settle a combo ticket on a forged leg result: a look-alike without the beacon, a beacon under a look-alike policy, or the beacon at another address | CB8 |
| A91 | Settle two combo tickets with one pair of payments, pay both parties in one output, or tag a payment for another ticket, for the other party, or not at all | CB10, I11 |
| A92 | Pay a combo's winnings or a deposit to another address, or without the taker's stake credential | CB10 |
| A93 | Settle a combo ticket after `settle_by` or with no upper bound; refund it at or before `settle_by`, with no lower bound, paying the pot to one side, or to another address | CB7, CB11, I24 |
| A94 | Take a combo quote whose `take_until` runs past a leg's cutoff: after trading closes, after a leg has timed out (with `DropLeg`, to be paid on fewer legs), after `settle_by`, or even by a take that ends before the cutoff | CB4, I24 |
| A95 | Drain a curve by rounding: take one token more than its exact product allows, or trade one token for one at an even price | CV5, I25 |
| A96 | Trade a curve after its market's cutoff, or with no upper bound | CV4, I27 |
| A97 | Close a curve without its owner (another key, or a script owner that did not run), or trade it into a continuation that names a new owner | CV1, CV2, I25 |
| A98 | Pay a curve another market's tokens, YES under a look-alike policy, or a junk token; empty one of its reserves; trade a curve with an empty reserve | CV3, CV5, I25 |
| A99 | Route a buyer through a counterfeit curve: positions under another policy, a curve of another market, or a UTxO outside the curve address | CR1 |
| A100 | Pay two curve inputs into one continuation | CV2, I11 |
| A101 | Mint wADA without locking ADA at the vault, or more than it locks | WA2, I26 |
| A102 | Spend a vault UTxO without burning wADA, or beside another policy's mint only | WA3, I26 |
| A103 | Burn wADA and take more lovelace than it burns: the remainder a vault UTxO should keep, or a vault UTxO with a stake part | WA2, I26 |
| A104 | Count two wraps against one lock, or a vault UTxO spent and paid back as a fresh lock | WA2, I11 |
| A105 | Count as locked an output nobody could spend or that pays someone else's staking: a datum hash or an inline datum, a stake part, a token or a reference script | WA2, I26 |
| A106 | Fill a collect order and pay the holder less than its price, or pay the proceeds anywhere but the order's continuation | F1, F2, F3, CO3 |
| A107 | Redeem a collect order's tokens before the market's result is final | K9, CO2 |
| A108 | Pay a curve one more of each side and take the ADA it holds | CV3, I25 |
| A109 | Trade a curve at the fee cap (1000 basis points) as if it charged no fee, or one token past what the fee allows | CV5, I25 |
| A110 | Trade two curves in one transaction, each pointed at the continuation that names the other | CV2, I11 |
| A111 | Unwrap wADA and pay the vault's change back under the attacker's stake part | WA2, I26 |
| A112 | Fill an order and trade a curve in one transaction, with the curve pointed at the order's continuation | CV2, F1, I11 |
| A113 | Lure the collect keeper with asks whose tokens redeem for no more than they cost: at the whole unit, or on the losing side | CO2 |
| A120 | A build server drains the caller: an extra output pays the caller's ADA, or its tokens, to another address | CI5, CI6 |
| A121 | A build server swaps the market: it fills another market's book, or mints another market's sets, inside the intent | CI3, CI4, CI6 |
| A122 | A build server adds an order of its own, funded by the caller, to a buy | CI5 |
| A123 | A build server changes the price: it places the caller's order at another price, size or owner, or overpays an order above the limit, or inside the limit above the order's own price | CI5, CI6 |
| A124 | A build server adds a mint: a token under another policy, or more sets than the intent | CI3 |
| A125 | A build server moves the caller's stake: change paid to the caller's key under another stake credential, or a delegation certificate | CI2, CI5 |
| A126 | A build server adds a withdrawal from the caller's reward account | CI2 |
| A127 | A build server sends the collateral return elsewhere, or puts up a collateral input that is not the caller's | CI7 |
| A128 | A build server leaves value in a pool: a mint that deposits more than the rule, a burn that pays less, a buy by the mint route that pays the pool extra | CI6 |
| A129 | A build server puts more of the caller's tokens into the order it places | CI5, CI6 |
| A130 | A build server inflates the fee, or locks extra lovelace in the caller's order | CI5, CI7 |
| A131 | A build server spends an input the caller did not resolve, fills an order outside the market's book, or routes the trade through a curve of its own | CI1, CI4 |
| A132 | A build server cancels the caller's resting order inside another intent | CI4, CI5 |
| A133 | A build server adds a signer, metadata, a reference script, or a datum on the caller's change | CI2, CI5 |
| A134 | A build server makes the transaction valid for days, or never expire, to hold it as an option | CI2 |
| A135 | A transaction checked against another market, or another address, than the intent's | CI1 |
| A136 | A fill of an order priced in counterfeit collateral, which moves real NO at a made-up price, shown as a trade | TP1 |
| A137 | A forged result: a market datum saying Decided, paid to the outcome address without the beacon | TP2 |
| A138 | A market whose question only looks like the ADA/USD question (a reworded void rule or description, one source, an unverified document, terms the app warns about) offered as cover | PC1 |
| A139 | A market paying in a token named like tUSD under another policy, or in ADA, offered as cover | PC2 |
| A140 | A cheap ask selling another market's NO, handed in with the book to be bought as cover | PC3 |
| A141 | A writer asks a premium of a unit or more for each NO, or nothing | PC4 |
| A142 | A build server marks the transaction `is_valid = false`, so that submitting it only takes the caller's collateral | CI7 |
| A143 | A build server adds a reference input that is not the market, S_M or a reference script: another market's beacon UTxO, or a UTxO of its own | CI4 |
| A144 | A build server pays an order of its own for nothing: a continuation that takes none of the order's offer but adds collateral to it | CI6 |
| A145 | A build server takes another route than the intent names: mints for a buy from the book, or fills the book for a buy by the mint route | CI3 |
| A146 | A build server places the caller's order with an earlier expiry than the intent's, so that it lapses before the caller expects | CI5 |
| A147 | A build server pays a mint's deposit into a pool output under a planted datum (another creator), out of the market's canonical pools | CI5 |
| A148 | A taker overpays an ask (F3 allows it) to print a price the order never asked on the tape | TP1 |
| A149 | A fill of an order selling a look-alike YES (the same name under another policy) for real tUSD, in a transaction that also moves the real YES, shown as a trade | TP1 |

A21, A25, A26, A34, A35, A43, A53–A68 and A114–A119 are unused, and the numbering ends at A149. A70–A81 are range-event attacks (`off-chain/src/verdict/event.test.ts`), A82–A94 combo-ticket attacks (`off-chain/src/verdict/combo.test.ts`), and A95–A113 attacks on curves, wrapped ADA and collect orders (`curve_test.ak`, `wrapped_ada_test.ak`, and `curve.test.ts`, `wrap.test.ts` and `collect.test.ts` under `off-chain/src/verdict/`). A120–A135 and A142–A147 are refused before signing by the SDK's `checkIntent` (§11), A136–A137 and A148–A149 kept off the tape, or shown at the order's own price, by its `readTape` (§12), and A138–A141 refused by its price cover functions (§13), not by a validator: the report names the SDK function as the one that refused them.

**Kernel properties.** The tests in `on-chain/lib/verdict/props.ak`, `on-chain/lib/verdict/event_props.ak` and `on-chain/lib/verdict/combo_props.ak` named `p<n>_…` check properties of the pure accountant, phase, event and combo functions, most with random inputs; P25–P28, in `on-chain/validators/tests/curve_test.ak` and `wrapped_ada_test.ak`, check the curve's trade rule (CV5) and the `wrapped_ada` minting policy on random trades and locks:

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
| P16 | A redeem never pays more than the vault backs for what it burns, and a Void event pays the floor of 1/N per token | EK7, I20 |
| P17 | An event is Pending while any linked market is, Void on any Void or timeout, and otherwise as the answers' pattern says | ER2, ER3, ER4, ER5 |
| P18 | Every event observation falls into exactly one row of the event case table, only the mint, burn and redeem rows are ever accepted, and Settings is read only to mint | EK1–EK9, I8 |
| P19 | Event position names are 31 bytes, differ per outcome, and differ across events | EV3, I21 |
| P20 | Complete sets pay `unit` each whatever the result, and unpaired burns wait for it | EK6, EK8, I7 |
| P21 | An event mint is accepted exactly when it pays `k·unit` plus the fee | EK4 |
| P22 | A combo's two shares add up to the pot under every decision: all to the winner, or each its own stake | CB10, I23 |
| P23 | A combo decision stands as more legs are read; a miss decides for the maker at once; nothing is decided while a leg is unknown and none missed; a leg reads as the pool pays its market | CB8, CB9, I24 |
| P24 | The order of a combo's legs does not change its decision | CB9 |
| P25 | A curve trade the validator accepts never lowers the product of the reserves | CV5, I25 |
| P26 | A curve trade split in two never takes more than the same trade made at once | CV5, I25 |
| P27 | A wADA mint or burn is accepted exactly when the lovelace it locks at the vault, net, covers it | WA2, I26 |
| P28 | The curve validator accepts the most YES that an amount of NO buys under CV5, refuses one YES more, and accepts the same trade at every lower fee | CV5, I25 |

P1, P3, P6 and P14 are unused.

**Other ids in test names.** E1–E13 number the end-to-end scenarios on the TxEmulator (`off-chain/src/verdict/lifecycle.test.ts`), and Y1, Y2, Y3 and Y5 the parts of them the devnet test runs (`lifecycle.integration.test.ts`). Each is an honest path, not an entry of this catalogue; the refusals some of them check along the way are listed in `reports/attacks/lifecycle.json` with the rules they break. The proof tests of the 2026-12-11 review (`reports/review/`) are named after that review's own findings, not after this table.
