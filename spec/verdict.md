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
| Resolver | Any `Credential`: a key, a native multisig, the `committee` script, a DAO effect (L2) or an attestor group's `bls_attestor` (L3). Proposes the outcome inside `[resolve_after, resolution_timeout]` | Public challenge window. The guardian can veto. If no proposal arrives, the market times out |
| Guardian | Native-script M-of-N, or the `dispute` script with an arbiter (anyone may then veto with a bond); snapshotted per market. Can Veto a live proposal, which makes the market Disputed, then Arbitrate before `decide_by` | Acts only on a proposal and only inside its windows. Inaction after a veto leads to Void |
| Committee | M-of-N credential (`committee`) that governs the market config (S_M) | CF1–CF11 bounds, the Settings `apply_delay`, and the fact that live markets use snapshots |
| Holders | Mint, burn, redeem, merge | Can always exit without admin, resolver or Settings cooperation (I7) |
| Combo maker | Quotes a combo ticket (`combo`): its legs, both stakes and its times, with its own stake locked. Cancels the quote until someone takes it | Cannot change or withdraw a taken ticket (CB6) |
| Combo taker | Takes a whole quote with its own stake and one signature, naming the address it is paid at | Cannot change the quote's terms (CB5) |
| Settler | Anyone. Submits a combo settlement or refund and pays its fee | Can only pay each party what the legs decide, at the ticket's own addresses (CB9, CB10) |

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
| `combo` (combo tickets) | spend | outcome policy, `settle_window` (ms) |

The hash order has no cycles: native scripts, then S_C (the library's Settings), then `committee`, then S_M, then `outcome`, then `pool`. `order` depends on nothing, and adding it changed no other script. `resolve_effect` depends on `outcome` and on a ContractsLibrary DAO's proposal validator, and `bls_attestor` on `outcome` alone; nothing depends on either, so adding them changed no other script. `dispute`, `when_verdict` and `combo` also depend on `outcome` alone, and nothing depends on them. A market names its guardian as a plain credential snapshotted from S_M, so `dispute` becomes the guardian of new markets through a committee config change, with no other script rebuilt.

## 4. State

**Market UTxO.** It sits at the `outcome` address and holds lovelace plus one beacon, which is named `market_id = blake2b_256(serialise(seed))`. Its datum is a `MarketDatum`: immutable terms plus `status`.

**Question.** `question_hash` is the SHA-256 of the question's text. For a question document (title, description, sources, void rule), that text is the document's canonical JSON: those four keys in that order, without whitespace (`questionText` in the SDK). The sources and the void rule are therefore fixed when the market opens, and anyone can check a proposal against them. The chain stores only the hash; the texts are published in `deployments/<network>.questions.json`.

**Pool UTxO.** It sits at the `pool` address with no stake credential. It holds lovelace plus the exact collateral asset, and its datum is the `PoolDatum` snapshot of the market terms. A market may have several pools, and their collateral is summed.

**Position tokens.** They are issued under the `pool` policy:
- `yes_name(m) = 0x01 ‖ m[0..31]`
- `no_name(m) = 0x00 ‖ m[0..31]`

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
  - one beacon per market continuation;
  - combo settlement outputs tagged with their ticket and party (CB10), and a ticket that names its quote (CB5).
- **I12 Time partition.** `lo` and `hi` are the finite bounds of a transaction's validity range; the ledger treats `hi` as exclusive. Minting needs `hi ≤ cutoff`; proposing needs `lo ≥ resolve_after` and `hi ≤ resolution_timeout`; a veto needs `hi < f` and a decision `hi < d`; exits need `hi ≤ claim_deadline`, and sweeping and retiring `lo > claim_deadline`. Where `resolve_after = cutoff`, the last mint ends before any proposal can start, because `hi` is exclusive.
- **I13 Sweep independence.** Sweep reads only `PoolDatum` snapshots.
- **I17 Pool credential.** It is satisfiable by anyone (K17), and it never holds a role in a market with positions (K16).
- **I18 Venue.** A fill pays the owner at least the order's price for what it takes, into the order's own continuation (F1–F3); only the owner removes an order's value (F6).
- **I23 Combo conservation.** A quote's stake leaves it only to its maker (CB6) or into one ticket holding both stakes and both deposits (CB5). A ticket's pot leaves it only in the two outputs CB10 names: to the winner, or each party its own stake, and each party its own deposit in every case.
- **I24 Combo finality.** A ticket is made only while every leg is still trading (`hi ≤ take_until ≤ cutoff`, CB3, CB4), settled only on results that are final (CB8, CB9), only while `hi ≤ settle_by`, and refunded only once `lo > settle_by` (CB7, CB11), so settling and refunding never overlap. Each leg reads final, and can still be read, for at least `settle_window` before `settle_by` (CB4).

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
- **Combo tickets.**
  - A quote is takeable at its price until `take_until` or until its maker cancels it. A price that has gone stale can be taken in the meantime, while the legs are still trading: news can move a leg's chances before its cutoff. The maker chooses `take_until` (at most the earliest leg cutoff, CB4) and should cancel a quote it no longer wants.
  - Anyone can pay a ticket-shaped output to the `combo` address without a take: nothing on chain marks a ticket as made by one. The validator pays such an output only from what it holds and what the settler adds, so it costs the settler its fee and anything it adds. The SDK never adds lovelace to a payout unless told to (`topUp`), and its keeper settles only the tickets that name its payer unless run with `--all`, which caps each round. A Settle or Refund button should follow the same rule: no top-up unless the connected wallet is a party.
  - A ticket's legs must overlap in time: `settle_by` must lie after every leg's latest final time plus the settle window and before every leg's claim deadline, so a leg that closes long before another may leave no valid `settle_by`, and the SDK refuses such a quote.
  - The taker always holds "every leg ends on its side" and the maker "some leg does not". A quote cannot offer the taker the maker's side.
  - Each party leaves a deposit in lovelace for the life of the ticket. The settler pays the fee, so a ticket whose parties never settle it waits for anyone willing to, and is refunded only by a transaction after `settle_by`.
  - The payouts go to the addresses in the ticket with a `ComboPaid` datum. A script address that cannot spend an output with that datum keeps the payout locked; the taker chooses its own address, and the SDK refuses a script maker unless told its withdrawal can cancel (`allowScriptMaker`).
  - Anyone can post a quote naming any address as its maker. Only that address can cancel it, and it can only gain from it, so such a quote risks the poster's stake alone.
  - Nothing ties a combo to this deployment's markets beyond the outcome policy it is instantiated with: the SDK derives the instance from its own deployment.
- **Consent.** CreateMarket requires the signatures of resolver keys only (C11). A script resolver (committee, `bls_attestor`, `resolve_effect`) is named without its consent, and the creator need not sign. This affects attribution and the right to Retire, not funds.
- **Term ceilings.** Market windows have floors (C8) but no ceilings. A creator can set a resolution timeout or claim deadline centuries away. Complete sets still burn at any time, but unpaired positions wait for that timeout, and the protocol's share of that market's mint fees cannot be swept before its claim deadline.
  - A poll whose winner is the effect of a market that has since been retired can no longer end, because RE2 needs that market as an input or a reference input. Its proposal deposit stays at the proposal address. Retiring comes after the claim deadline, long after the market's resolution window.
- **Single operator on preprod.** The preprod guardian, committee and S_C admin keys, the five attestor shares, and every VGOV stake position that votes in DAO polls are held by one operator (only the deployer key mints VGOV). The M-of-N and t-of-n structures are real; the independence is not.
- **Attestor dealer.** The CLI deals a group from the deployer key's CIP-8 signature over a label (`dealerLabel` in `off-chain/src/attestor-node.ts`), so no secret is stored. Anyone who gets that key to sign the same payload, for example through a wallet's signData request, learns the dealer seed and so every share. The live preprod group was dealt with version 1, one fixed label. Its group secret depends on neither `t` nor `n`, so dealing again at another threshold or size, or on preview, which shares network id 0, gives the same group key. New deals use version 2, whose label names the network, `t` and `n`, and the record states it (`dealerVersion`). A record without it keeps version 1, so the preprod group's shares do not change.
- **Unrecoverable deposits.** Pool, committee, `bls_attestor`, `resolve_effect`, `dispute` and `when_verdict` stake deposits are never refunded (three registrations per DAO-resolved market, one per `when_verdict` instance). Reference scripts in `reference_vault` are locked permanently.
- **Transaction scope.**
  - One market per accountant transaction.
  - The accountant cannot share a transaction with a status change of the same market, because the market UTxO must be a reference input.
  - A `bls_attestor` or `resolve_effect` withdrawal needs the transaction to propose exactly one market (BA1, RE2a), or for `resolve_effect` none (RE2b). A `dispute` withdrawal needs exactly one market input (DG1–DG3), and a bond is spent only alone (DB2–DB5). Each of these withdrawals authorizes anything that names its script, so without the rule a second market could ride on it.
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
3. When `t` attestors have the same answer, their partial signatures combine into the group's signature, and the group proposes that answer with the same CIP-20 evidence plus the attestors' numbers. If no `t` agree, nothing is proposed, and the market times out if that lasts past its resolution window.

**Guardian watch** (`guardianRound`):
1. For every market in `Proposed`, independently reads the same sources and computes its own answer.
2. If its answer differs from the proposal, vetoes inside the challenge window. The veto carries the guardian's evidence. A source that does not answer leaves the proposal unchecked, reported as an alert, and never vetoed. Past Kraken's 12 hours of 1-minute candles it applies the rules to the Kraken close the proposal's evidence states and the Coinbase close it fetches; a proposal without such evidence it cannot check, and reports so.
3. If asked to arbitrate, decides a `Disputed` market with its own answer. Otherwise the market lapses to Void at `decide_by`. Past Kraken's 12 hours it takes Kraken's close from its own veto's evidence or, without one, the proposal's, reading back through at most four of the market's transactions. A dispute's message is not read: anyone can open a dispute.
4. Raises an alert only where it is expected to check: an ADA/USD question, or a question it could not look up because the provider did not answer. A market whose question is of another kind, or whose transactions name no question, is reported without one.

**Checks anyone can run.** Both sources answer cross-origin requests, so a browser can recompute any ADA/USD market's answer from its published document and compare it with the proposal on chain. Kraken serves 1-minute candles for only about the last 12 hours, so a later check can re-fetch only the Coinbase close and compare it with the evidence the proposal carries.

**Limits.**
- Both keepers trust the two exchanges' public data.
- On preprod one operator runs the resolver, holds all three guardian keys and all five attestor shares, so these roles are not independent there (§7).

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

A21, A25, A26, A34, A35 and A43 are unused, and the numbering ends at A94.

**Kernel properties.** The tests in `on-chain/lib/verdict/props.ak` and `on-chain/lib/verdict/combo_props.ak` named `p<n>_…` check properties of the pure accountant, phase and combo functions, most with random inputs:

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
| P22 | A combo's two shares add up to the pot under every decision: all to the winner, or each its own stake | CB10, I23 |
| P23 | A combo decision stands as more legs are read; a miss decides for the maker at once; nothing is decided while a leg is unknown and none missed; a leg reads as the pool pays its market | CB8, CB9, I24 |
| P24 | The order of a combo's legs does not change its decision | CB9 |

P1, P3, P6 and P14 are unused.

**Other ids in test names.** E1–E13 number the end-to-end scenarios on the TxEmulator (`off-chain/src/verdict/lifecycle.test.ts`), and Y1, Y2, Y3 and Y5 the parts of them the devnet test runs (`lifecycle.integration.test.ts`). Each is an honest path, not an entry of this catalogue; the refusals some of them check along the way are listed in `reports/attacks/lifecycle.json` with the rules they break. The proof tests of the 2026-12-11 review (`reports/review/`) are named after that review's own findings, not after this table.
