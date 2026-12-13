# Verdict

**Conditional-token markets for Cardano, built on ContractsLibrary.** Lock collateral and receive one YES and one NO token; a complete set redeems for its collateral at any time until the claim deadline, and after resolution the winning side redeems for the full unit. Resolution is any Cardano `Credential` behind a public challenge window, with a guardian veto and a timeout. **Try it on preprod at [verdict-cardano.vercel.app](https://verdict-cardano.vercel.app)**, or go straight to [the markets](https://verdict-cardano.vercel.app/app/#/): nothing to install; connect a CIP-30 wallet set to preprod and trade one of the [markets open now](docs/preprod-evidence.md#markets-to-trade-now).

> **Status:** not audited. ContractsLibrary is a 0.x preview and is not audited either. Verdict runs on preprod and on a local devnet only. `tUSD` is a test token.

**Demo:** [a 2½-minute film of the live app (YouTube)](https://youtu.be/kp-ywo6uD5o) · **Pitch:** [the deck (PDF)](docs/verdict-pitch.pdf) · **Evidence:** [preprod transactions](docs/preprod-evidence.md) · [command line](docs/cli.md) · [tests](docs/tests.md) · [specification](spec/verdict.md) · [attack report](reports/attacks) · [solvency proof](formal/README.md) · the author's reviews of [11 December](reports/review/2026-12-11.md) and [12 December](reports/review/2026-12-12.md)

## Team

Team **Verdict**, one member:

- **OoJae** ([github.com/OoJae](https://github.com/OoJae)): design, on-chain, off-chain, frontend.

## Overview

Prediction and event markets need two things that are hard to get right on a UTxO chain: collateral that is always solvent, and resolution that one party cannot quietly capture. Verdict provides both as a settlement layer that other applications can build on. Terms are defined in the [Glossary](#glossary).

- **Positions.** One `unit` of collateral mints 1 YES + 1 NO, and a complete set burns back for `unit` until the claim deadline. After resolution the winning token pays `unit` and the losing token nothing; a Void market or a timeout pays `unit / 2` per token. YES and NO are ordinary native tokens, so any wallet, DEX or order book can trade them. Price discovery happens outside the protocol.
- **One conservation equation.** Every position mint, burn, redemption, merge and sweep runs through one withdraw-0 accountant in `pool`, which checks one collateral equation per market per transaction, following a 10-row case table plus separate sweep and pure-burn modes (rules K1–K17 in [`spec/verdict.md`](spec/verdict.md)).
- **Resolution.** The resolver is any `Credential`. A proposal becomes final by time alone after a public challenge window; no finalize transaction is needed. A guardian, snapshotted into each market at creation, can veto a proposal and then decide; if it does not decide in time, the market resolves Void. If nobody proposes before the timeout, every token pays `unit / 2`.
- **Honest exit.** Burning complete sets and redeeming never read the governed configuration. Pausing the protocol can stop new markets and new mints, but never an exit.
- **Fees.** Mint fees and unclaimed collateral accrue in the pools. After the claim deadline they are swept, split between the protocol and the market creator by an on-chain rule.

```
CreateMarket ──▶ Trading ──cutoff──▶ Closed ──Propose(resolver)──▶ Challenge window
                                        │                              │ no veto: final by time
                                        │ no proposal by timeout       │ Veto(guardian) ──▶ Dispute
                                        ▼                              ▼                     │ Arbitrate, or Void by time
                                    TimedOut (½ each)               Final ◀──────────────────┘
                                                                       │ claim deadline
                                                                       ▼
                                                              Sweep (protocol / creator) · Retire beacon
```

**On preprod** ([scripts](#preprod-deployment), [transactions](docs/preprod-evidence.md)):
- the core protocol and Verdict's on-chain order book (the L1 venue; L1 is the project's label, not Cardano's layer 1), with three markets open for trading (one for each kind of resolver, each with a market maker's quotes) and a fourth in USDCx, a second collateral the committee allowed;
- one staged market in each phase of the lifecycle, and exits while the protocol was paused;
- markets resolved through to the winners' redemption by a resolver key with keepers, by a ContractsLibrary DAO poll (L2), and by a 3-of-5 attestor group signing with shares of one BLS12-381 key (L3), including a market opened through the app's Create page code;
- since 2026-12-13, a range event, a combo ticket and a derived market run together over the same three markets from creation to payout, and curves, markets settled in ADA through wADA, and collect orders ([transactions](docs/preprod-evidence.md#range-events-combos-and-derived-markets-end-to-end)).

**Added last:** [open disputes](#open-disputes), which let anyone veto a proposal by locking a bond, on markets whose guardian is `dispute`; [results as credentials](#results-as-credentials), which turn a market's final result into a `Credential` that other contracts can require; and [range events](#range-events), which split one question into up to eight ranges or options, settled by linked binary markets. All three are built and tested; their sections say what of each is on preprod. After them, [combo tickets](#combo-tickets): a maker's quote on several markets at once that anyone can take whole, settled by the legs' results with no claim step; on preprod since 2026-12-13. After those, [curves](#curves-always-on-quotes), one UTxO of a maker's YES and NO that quotes both sides at every size, [ADA-settled markets](#ada-settled-markets) through wADA, ADA wrapped one for one, and [collect orders](#collect-orders), which let a keeper collect a holder's winnings before the claim deadline; all three on preprod since 2026-12-13. Last, three off-chain features that need no new script: [build for me, a trade tape and price cover](#build-for-me-trade-tape-and-price-cover).

Verdict implements the conditional-token design that ContractsLibrary explored and planned to build (issues #7 and #26; the library team's `26-implement-conditional-token-settlement-prediction-market` branch holds validators whose bodies return `True`). It uses the library's Settings, authorization, withdraw-zero, smart-wallet M-of-N and DAO utilities; [How ContractsLibrary is used](#how-contractslibrary-is-used) lists where.

## Glossary

| Term | Meaning |
|---|---|
| unit | The collateral one complete set locks, fixed per market. Always even, so half a unit is exact |
| complete set | 1 YES + 1 NO of one market. It burns back for one unit until the claim deadline |
| pure burn | Destroying your own YES or NO tokens with no collateral moving; anyone may, at any time (K17) |
| canonical pool | A pool UTxO at the exact pool address whose datum is the market's own snapshot (AC2, AC3) |
| `Credential` | A key hash or a script hash. A script credential authorizes when its script passes |
| withdraw-0 | A withdrawal of 0 ADA from a script's reward address, so the script runs once for the whole transaction. The accountant and Verdict's script credentials work this way |
| beacon | The one-shot token that marks a market's UTxO. Its name is the market id |
| curve | One UTxO of a maker's YES and NO of one market, traded along a constant product with a fee until the market's cutoff |
| wADA | ADA as a native token: lock N lovelace at the `wrapped_ada` vault to mint N wADA, burn N to take N back |
| collect order | An ask of a winning side at just under the unit, valid until the claim deadline, for a keeper to fill and redeem |
| resolver | The credential that proposes Yes, No or Void inside the resolution window: a key, a native multisig, the `committee` script, a DAO poll (L2) or an attestor group (L3) |
| guardian | The credential, snapshotted into each market at creation, that can veto a live proposal and then decide: a native script such as `G_ns`, or the `dispute` script |
| arbiter | The credential that decides disputes when a market's guardian is the `dispute` script |
| attestor | A member of a t-of-n group holding a share of one BLS key. Any `t` partial signatures combine into the group's one signature |
| challenge window | The time after a proposal in which the guardian can veto it (15 minutes in the preprod config) |
| cutoff, resolution timeout, claim deadline | Trading ends at the cutoff. With no proposal by the resolution timeout, the market times out. After the claim deadline, the pools are swept and the creator may retire the market |
| Void | The outcome in which every token pays half a unit |
| keeper | An off-chain process that submits a transaction when one is due: the resolver, the guardian watch, the DAO and attestor keepers, bond settling, the staging run |
| S_M | `verdict_settings`: the market config (collateral list, fees, windows, guardian) in ContractsLibrary's reference Settings, governed by the committee |
| S_C | The ContractsLibrary Settings instance that holds the committee's members, governed by `A_ns` |
| committee | The M-of-N script credential (2-of-3 on preprod) that governs S_M |
| `G_ns`, `gNs` | The guardian native script (2-of-3 on preprod), and its reward address |
| `A_ns`, `aNs` | The S_C admin native script (2-of-3 on preprod), which also governs the DAO's Settings, and its reward address |
| L1, L2, L3 | The project's labels for three extensions of the core protocol, in build order: the order venue, DAO-resolved markets, attestor-resolved markets. Not Cardano's layers |
| tUSD, VGOV | The preprod test collateral, which anyone can mint; the DAO's stake token, minted by the deployer's key |
| CIP-30, CIP-20, CIP-8 | The browser wallet API; transaction messages (label 674), which carry market terms and resolution evidence; signed messages (a wallet's signData), from which the CLI deals the attestor shares |
| TxEmulator | Mesh's in-memory ledger, which runs the real validators. Most end-to-end tests use it |
| K1, RE4, DG1, … | Rule ids in [`spec/verdict.md`](spec/verdict.md) |

## What it answers from the exploration

ContractsLibrary's [conditional-token exploration](https://github.com/input-output-hk/contracts-library/blob/main/docs/prediction-market-conditional-token/exploration.md) lists four risks and five open questions. This is where Verdict stands on each.

| Item in the exploration | In Verdict | Status |
|---|---|---|
| Double satisfaction on the payout path (High) | Every fee and sweep output carries a `(market, role)` tag; an order's continuation names the input it continues (`prev_input`); a returned dispute bond names its bond | Settled, with must-reject tests |
| Position fabrication (High) | Positions mint only against the market's authentic beacon, while it is Open and before the cutoff (K1, K11) | Settled |
| Stuck funds when no resolution comes | Timeout pays half a unit per token; the residual is swept after the claim deadline. Pools snapshot the market's terms, so retiring the market can never lock a pool | Settled |
| Composability: assert only your own UTxOs | Validators check their own UTxOs, with stated exceptions in four scripts: one market per accountant transaction; exactly one proposal per `bls_attestor` or `resolve_effect` transaction; and exactly one market, and one bond at a time, per `dispute` transaction (each keeps one authorization from serving two markets; spec §5 BA1, RE2a, DG1–DG3, DB2, and §7) | Mostly; exceptions stated |
| Q-SCOPE-1: binary or categorical | Both. Markets are binary; a [range event](#range-events) splits one question into 2 to 8 ranges or options, one token each, and takes its result from linked binary markets, as the exploration suggests | Answered |
| Q-ORACLE-1: what makes the resolver honest and on time | Resolvers are pluggable credentials (a key with published evidence, a DAO poll, a 3-of-5 attestor group), with a public challenge window and a timeout. The `dispute` guardian lets anyone challenge a proposal by locking a bond, decided by an arbiter, with a forfeited bond going to the Cardano treasury. No bond or slashing on the resolver itself | Partly answered |
| Q-DISPUTE-1: an optimistic resolution window | Yes: a proposal becomes final by time alone after the challenge window, unless vetoed; a vetoed market is decided by the guardian or lapses to Void | Settled |
| Q-LIFECYCLE-1: cancelling a market with no positions | Not built. A market with no positions simply times out; its creator retires it after the claim deadline | Open |
| Q-FEES-1: fees, and the resolver's incentive | A mint fee and a creation fee, and a creator/protocol split of the residual, all governed within on-chain bounds. Resolvers are not paid by the protocol | Fees settled; resolver pay open |

YES and NO are plain native tokens rather than CIP-113 programmable tokens, so any wallet, DEX or order book can hold and trade them without the CIP-113 machinery.

## Quick start

Requirements: [just](https://just.systems), Node 22 or later, [Aiken](https://aiken-lang.org) v1.1.24, and for the devnet tests [Yaci DevKit](https://devkit.yaci.xyz) 0.12.0 (`npm i -g @bloxbean/yaci-devkit@0.12.0`; Linux x64 or macOS arm64) with ports 8080, 10000 and 3001 free.

```bash
just build   # on-chain (writes blueprint/plutus.json), then off-chain and the frontend
just test    # Aiken tests, off-chain unit + emulator tests, frontend tests, devnet integration
just prove   # z3 checks the solvency model (needs z3: apt install z3, brew install z3)
```

With `CARDANO_INIT_REQUIRE_DEVNET=1`, `just test` fails instead of skipping when no devnet can start; CI runs it that way. On its initial run the devnet downloads Yaci DevKit's components, about 1.5 GB (see [`FRICTION.md`](FRICTION.md)).

### Frontend against preprod

```bash
cp frontend/.env.example frontend/.env   # optional: put a provider URL or key here
just frontend                            # the app, on http://localhost:5173
just landing                             # the landing page and the brand sheet
```

On a fresh clone `just frontend` first installs the off-chain dependencies, since the app compiles the SDK from `off-chain/src`, and builds `blueprint/plutus.json` with Aiken, since curve and wADA transactions carry their scripts whole. Without Aiken the app still runs, but curves and wADA markets do not work in it.

The app works without a key through a local Koios proxy, but keyless Koios allows about 5,000 requests a day from one IP address. The app batches and shares its reads, refreshes every 20 s, backs off when the provider fails and stops reading while its tab is hidden, but a long session can still reach that limit. For a long session, paste a Demeter Blockfrost-compatible URL (`https://<key>.cardano-preprod.blockfrost-m1.dmtr.host/api/v0`), a Blockfrost preprod project id or a Koios token into **Settings** in the app, or set `VITE_BLOCKFROST_URL`, `VITE_BLOCKFROST_PROJECT_ID` or `VITE_KOIOS_TOKEN` in `frontend/.env`. Then connect a CIP-30 wallet (Lace, Eternl, …) on preprod, take tUSD from the faucet on the Protocol page, and mint, burn and redeem. The wallet needs no collateral setting: when it has none, the app puts up one of its UTxOs as collateral. The **Create** page opens your own ADA/USD market, resolved by the attestor group, in one transaction signed by you alone. The hosted site serves a landing page at `/`, the [brand sheet](https://verdict-cardano.vercel.app/brand) at `/brand` and the app at [`/app/`](https://verdict-cardano.vercel.app/app/#/), whose pages keep their hash routes (`/app/#/market/<id>`, `/app/#/protocol`); an old link of the form `/#/…` is sent on to `/app/#/…`. The app there is the same build behind a same-origin proxy ([`chain-proxy.mjs`](frontend/chain-proxy.mjs)) that forwards only the endpoints the app uses and keeps the provider key on the server. The host may share identical reads between visitors for 3 seconds, and scripts, which never change, for a day. [`vercel-output.mjs`](frontend/scripts/vercel-output.mjs) packs it for Vercel, and `npm start` in `frontend/` serves it anywhere Node runs; both follow the routes in [`hosting.mjs`](frontend/hosting.mjs).

### Command line (preprod)

Put `MNEMONIC` (a throwaway test wallet) and a provider (`DEMETER_URL`, `KOIOS_TOKEN` or `BLOCKFROST_PROJECT_ID`) in `off-chain/.env.local` (see [`off-chain/.env.example`](off-chain/.env.example)). Then `just markets`, run in `off-chain/`, lists every preprod market and its phase. The commands that only read (`markets`, `stats`, `orders`, `dao-polls`, `bonds`, `grants`, `smoke` without `--tx`, `guardian-watch` without `--veto` or `--arbitrate`, and `attestor-run` and `bond-settle` with `--dry-run`) run without `MNEMONIC`. `just help` lists every command; [docs/cli.md](docs/cli.md) lists them too, with each one's default role, and marks which ones need the deployment operator's keys.

## Preprod deployment

Generated from [`deployments/preprod.json`](deployments/preprod.json) by `node scripts/gen-readme.mjs`; CI fails if these tables differ from the record.

<!-- deployments:begin -->
| Script | Hash / policy id | Address |
|---|---|---|
| `outcome` (market registry, beacon policy) | `5c16061190d6494c25abe32813905289da671cdbd3c3caaee2063f01` | [`addr_test1wpwpvps3jrtyjnp9403jsyus22ya5ecum0fu8j4wugrr7qgqtfyhu`](https://preprod.cardanoscan.io/address/addr_test1wpwpvps3jrtyjnp9403jsyus22ya5ecum0fu8j4wugrr7qgqtfyhu) |
| `pool` (vault, YES/NO policy, accountant) | `7abfe4c43345d2630c4511f494297047998c3774a76ed64bbf8e5a40` | [`addr_test1wpatlexyxdzayccvg5glf9pfwprenrphwjnka4jth7895sq3tyhuj`](https://preprod.cardanoscan.io/address/addr_test1wpatlexyxdzayccvg5glf9pfwprenrphwjnka4jth7895sq3tyhuj) |
| `verdict_settings` (S_M) | `a52b0b7bce678b84287786ed510a49510736945e3826feedd32d58e0` | [`addr_test1wzjjkzmmeenchppgw7rw65g2f9gswd55tcuzdlhd6vk43cqdvvlsr`](https://preprod.cardanoscan.io/address/addr_test1wzjjkzmmeenchppgw7rw65g2f9gswd55tcuzdlhd6vk43cqdvvlsr) |
| ContractsLibrary Settings (S_C, committee members) | `d1dab9dc14088404095448cb93ef85ccbd594aef5e92f3a2721caa9f` | [`addr_test1wrga4wwuzsyggpqf23yvhyl0shxt6k22aa0f9uazwgw248ch6h4mj`](https://preprod.cardanoscan.io/address/addr_test1wrga4wwuzsyggpqf23yvhyl0shxt6k22aa0f9uazwgw248ch6h4mj) |
| `committee` (M-of-N credential) | `8327516aac67780d408defc42ae2f17431cece52046c0e585b1fb799` | — |
| `test_usd` (tUSD test collateral) | `7bb291faf6a207de90df3b1eee07873d22e0000c11ab747d8b50e70c` | — |
| `reference_vault` | `22c9a103ed3f2fa97c982d76d6e2af50c5d54ac306983b196c8fcdab` | [`addr_test1wq3vnggra5ljl2tunqkhd4hz4agvt422cvrfswcedj8um2cwsu3l3`](https://preprod.cardanoscan.io/address/addr_test1wq3vnggra5ljl2tunqkhd4hz4agvt422cvrfswcedj8um2cwsu3l3) |
| `order` (L1 venue: limit orders) | `214383f237b79f5ae60b8e7f34cc4bd2b420ee90acf11efe86ce6d8f` | [`addr_test1wqs58qljx7me7khxpw887dxvf0ftgg8wjzk0z8h7sm8xmrc0j99mq`](https://preprod.cardanoscan.io/address/addr_test1wqs58qljx7me7khxpw887dxvf0ftgg8wjzk0z8h7sm8xmrc0j99mq) |
| Guardian native script `G_ns` (2-of-3) | `09d55433a09fbcfda2920b20f75cba1511708dd7f354c45db4ae2862` | — |
| S_C admin native script `A_ns` (2-of-3) | `db763e589a497a140c398ce161e5cc4620eab90a02e2138c00352cd2` | — |

| Item | Value |
|---|---|
| Market config NFT (S_M) | `a52b0b7bce678b84287786ed510a49510736945e3826feedd32d58e073657474696e6773` |
| Committee config NFT (S_C) | `d1dab9dc14088404095448cb93ef85ccbd594aef5e92f3a2721caa9f73657474696e6773` |
| tUSD unit | `7bb291faf6a207de90df3b1eee07873d22e0000c11ab747d8b50e70c74555344` |
| Reward address `aNs` (registered) | `stake_test17rdhv0jcnfyh59qv8xxwzc09e3rzp64epgpwyyuvqq6je5s7ed646` |
| Reward address `gNs` (registered) | `stake_test17qya24pn5z0meldzjg9jpa6uhg23zuyd6le4f3zakjhzscsw7shnn` |
| Reward address `committee` (registered) | `stake_test17zpjw5t243nhsr2q3hhug2hz796rrnkw2gzxcrjctv0m0xg22lmvf` |
| Reward address `pool` (registered) | `stake_test17patlexyxdzayccvg5glf9pfwprenrphwjnka4jth7895sq3r60tc` |
| Reference script `outcome` | [`7f1bb3b8bf…`](https://preprod.cardanoscan.io/transaction/7f1bb3b8bf7714b79d6aa7e74f55a58b0801092dfe8d03e6462e0c0a49b6097f)#0 |
| Reference script `pool` | [`e506977f8a…`](https://preprod.cardanoscan.io/transaction/e506977f8a3fd4fc82b3fff488df438272a91ab3cfafa91665901316165a52f2)#0 |
| Reference script `sm` | [`47c60f0fce…`](https://preprod.cardanoscan.io/transaction/47c60f0fceb9348aa0dc804b49dd8bde0af833b22cdeb4f1b9960c34b1483809)#0 |
| Reference script `committee` | [`11742870c9…`](https://preprod.cardanoscan.io/transaction/11742870c90e059b7ba58ef8b22eb5de5aa5eace71bfab4ff8109285b8046588)#0 |
| Reference script `testUsd` | [`e911b70c8a…`](https://preprod.cardanoscan.io/transaction/e911b70c8aa4158b69f3fda867197f8dbbd80b7661b9b62050313fca42973d0f)#0 |
| Reference script `order` | [`d7ca3dc9e3…`](https://preprod.cardanoscan.io/transaction/d7ca3dc9e33b6463c70598faee7279d46d530a9272609c44b6b4a7971eaeabd3)#0 |

| Deploy step | Transaction |
|---|---|
| seeds | [`9e4c985d9d…`](https://preprod.cardanoscan.io/transaction/9e4c985d9dac29bd12ca30186327350efd0492251505cd0f46c9ec946aae4914) |
| refs:outcome | [`7f1bb3b8bf…`](https://preprod.cardanoscan.io/transaction/7f1bb3b8bf7714b79d6aa7e74f55a58b0801092dfe8d03e6462e0c0a49b6097f) |
| refs:pool | [`e506977f8a…`](https://preprod.cardanoscan.io/transaction/e506977f8a3fd4fc82b3fff488df438272a91ab3cfafa91665901316165a52f2) |
| refs:sm | [`47c60f0fce…`](https://preprod.cardanoscan.io/transaction/47c60f0fceb9348aa0dc804b49dd8bde0af833b22cdeb4f1b9960c34b1483809) |
| refs:committee | [`11742870c9…`](https://preprod.cardanoscan.io/transaction/11742870c90e059b7ba58ef8b22eb5de5aa5eace71bfab4ff8109285b8046588) |
| refs:testUsd | [`e911b70c8a…`](https://preprod.cardanoscan.io/transaction/e911b70c8aa4158b69f3fda867197f8dbbd80b7661b9b62050313fca42973d0f) |
| register | [`7d967abb63…`](https://preprod.cardanoscan.io/transaction/7d967abb633ecb86bdaa230ed6b08b0a1104777e37689c6f750662600ed07847) |
| launch-sc | [`770b1fd4cf…`](https://preprod.cardanoscan.io/transaction/770b1fd4cf438d47b82476e3f82df6884c70384364b5566315526197b4c40b74) |
| launch-sm | [`fd18e45e62…`](https://preprod.cardanoscan.io/transaction/fd18e45e6219eff5052224583c0e28f46d3086c6b155d0959ef32237807ede73) |
| faucet | [`7f7b13dd3b…`](https://preprod.cardanoscan.io/transaction/7f7b13dd3b20eabbfa913751d83f699872bd1dd39f45dfe295a423e9fc8e9b00) |
| refs:order | [`d7ca3dc9e3…`](https://preprod.cardanoscan.io/transaction/d7ca3dc9e33b6463c70598faee7279d46d530a9272609c44b6b4a7971eaeabd3) |
<!-- deployments:end -->

The extensions' scripts, from their records in [`deployments/`](deployments):

<!-- extensions:begin -->
| Script | Hash / policy id | Address |
|---|---|---|
| `bls_attestor` (L3: the 3-of-5 attestor group's credential, withdraw-0) | `3142879605381c067707e109baed88caefa422014c6033bd0989fe9b` | [`stake_test17qc59pukq5upcpnhqlssnwhd3r9wlfpzq9xxqvaapxylaxck4j3h0`](https://preprod.cardanoscan.io/stakekey/stake_test17qc59pukq5upcpnhqlssnwhd3r9wlfpzq9xxqvaapxylaxck4j3h0) |
| ContractsLibrary DAO `proposal` (L2: polls; every DAO market's effects are bound to it) | `39694e22dc732276f808767a5030ae28698dc67e451e7c4f40120852` | [`addr_test1wqukjn3zm3ejyahcppm855ps4c5xnrwx0ez3ulz0gqfqs5st2yax9`](https://preprod.cardanoscan.io/address/addr_test1wqukjn3zm3ejyahcppm855ps4c5xnrwx0ez3ulz0gqfqs5st2yax9) |
| ContractsLibrary DAO `stake` | `3a779109275ad93db03613df248780e2354032758fe7a57a544439b9` | [`addr_test1wqa80ygfyaddj0dsxcfa7fy8sr3r2spjwk870ft623zrnwgf4jyn7`](https://preprod.cardanoscan.io/address/addr_test1wqa80ygfyaddj0dsxcfa7fy8sr3r2spjwk870ft623zrnwgf4jyn7) |
| ContractsLibrary DAO `vote` | `f7c77a3843723f07e443767c82449af3117d2e6bf28745ad9b7f74aa` | [`addr_test1wrmuw73cgder7plygdm8eqjynte3zlfwd0egw3ddndlhf2sm23ys8`](https://preprod.cardanoscan.io/address/addr_test1wrmuw73cgder7plygdm8eqjynte3zlfwd0egw3ddndlhf2sm23ys8) |
| ContractsLibrary DAO Settings (governed by `A_ns`) | `41ef28116500c85f6eace66e1c927ef1fb8ed94dee967c91a95c4f4f` | [`addr_test1wpq772q3v5qvshmw4nnxu8yj0mclhrkefhhfvly349wy7ncwdm40r`](https://preprod.cardanoscan.io/address/addr_test1wpq772q3v5qvshmw4nnxu8yj0mclhrkefhhfvly349wy7ncwdm40r) |
| `dispute` (open disputes: guardian credential and bond token policy; the bond address) | `2298c080be20a5d46b103d367327b400c9c5b4d100a24ee11f779be8` | [`addr_test1wq3f3syqhcs2t4rtzq7nvue8ksqvn3d56yq2ynhprameh6qdn2w8y`](https://preprod.cardanoscan.io/address/addr_test1wq3f3syqhcs2t4rtzq7nvue8ksqvn3d56yq2ynhprameh6qdn2w8y) |
| `when_verdict` instance (market `a42638fd48…`, Yes; withdraw-0) | `3c200920bbe49784f6822346557bf98cf6128296fa372c5f31715aa1` | [`stake_test17q7zqzfqh0jf0p8ksg35v4tmlxx0vy5zjmarwtzlx9c44ggngutep`](https://preprod.cardanoscan.io/stakekey/stake_test17q7zqzfqh0jf0p8ksg35v4tmlxx0vy5zjmarwtzlx9c44ggngutep) |
| `derived` instance (a combo of 2 legs; resolves `3b160db46a…`; withdraw-0) | `d65145abc11bf17157b6ab8168a19966394e21cc4cf0ca3618210518` | [`stake_test17rt9z3dtcydlzu2hk64cz69pn9nrjn3pe3x0pj3krqss2xqxqu5ln`](https://preprod.cardanoscan.io/stakekey/stake_test17rt9z3dtcydlzu2hk64cz69pn9nrjn3pe3x0pj3krqss2xqxqu5ln) |
| `event` (range events: event vaults, beacon and position policy) | `745900046af6f5a7ae2d383e3e3b67a336bd703786ba3a6223267a6e` | [`addr_test1wp69jqqydtm0tfaw95uru03mv73nd0tsx7rt5wnzyvn85ms43rtqe`](https://preprod.cardanoscan.io/address/addr_test1wp69jqqydtm0tfaw95uru03mv73nd0tsx7rt5wnzyvn85ms43rtqe) |
| `combo` (combo tickets: quotes and tickets sit at its address; settle window 3 days) | `734cdd0471212638afdf7e91782a135e7e290e7b6df72c77024891d5` | [`addr_test1wpe5ehgywysjvw90malfz7p2zd08u2gw0dklwtrhqfyfr4gtj95fp`](https://preprod.cardanoscan.io/address/addr_test1wpe5ehgywysjvw90malfz7p2zd08u2gw0dklwtrhqfyfr4gtj95fp) |
<!-- extensions:end -->

Two more scripts go whole into every transaction that uses them, so they have no reference script and no record in `deployments/`:

| Script | Hash / policy id | Address |
|---|---|---|
| `curve` instance, `curve(outcome, pool)` (always-on quotes; every market's curves sit at its address) | `5d7a2c96f9b49c0c40a37b42ceef5513e508fa2f946380be8d348f32` | [`addr_test1wpwh5tyklx6fcrzq5da59nh025f72z86972x8q97356g7vsrkkaqe`](https://preprod.cardanoscan.io/address/addr_test1wpwh5tyklx6fcrzq5da59nh025f72z86972x8q97356g7vsrkkaqe) |
| `wrapped_ada` (the wADA minting policy and its vault; no parameters) | `06413c6a5588b9b88d0871a8ea069b014af3804f865b08dd1303631f` | [`addr_test1wqryz0r22kytnwydppc636sxnvq54uuqf7r9kzxazvpkx8c9r8jyq`](https://preprod.cardanoscan.io/address/addr_test1wqryz0r22kytnwydppc636sxnvq54uuqf7r9kzxazvpkx8c9r8jyq) |

The wADA unit is `06413c6a5588b9b88d0871a8ea069b014af3804f865b08dd1303631f77414441`.

`resolve_effect` has one instance per side of each DAO-resolved market, registered in that market's creation transaction, so it has no single address. The full records of the [DAO](docs/preprod-evidence.md#resolution-by-a-dao-poll), the [attestor group](docs/preprod-evidence.md#resolution-by-an-attestor-group), [open disputes](docs/preprod-evidence.md#open-disputes) and [results as credentials](docs/preprod-evidence.md#results-as-credentials), and the transactions of the live runs, are in [docs/preprod-evidence.md](docs/preprod-evidence.md).

Preprod parameters:

| Parameter | Value |
|---|---|
| Guardian native script `G_ns` | 2-of-3 |
| Committee | 2-of-3 |
| S_C admin | 2-of-3 |
| Mint fee | 50 bps |
| Creator share of the residual | 30% |
| Creation fee | 2 tADA |
| Challenge window | 15 min |
| Settings `apply_delay` | 5 min |
| Minimum claim window | 7 days, set when the committee made `dispute` the guardian of new markets on 12 December (15 min before) |
| Window floors (fixed at deployment) | 5 min challenge, 15 min claim, 5 min trading/resolution |

On preprod, all guardian, committee and admin keys are held by one operator, and so is every VGOV stake position that votes in DAO polls. The M-of-N structure is real; the independence of the signers is not.

Every reference script sits at `reference_vault`, a script that always fails, so no key (ours included) can remove or replace one.

## Trading: the L1 order venue

[`order.ak`](on-chain/validators/order.ak) is a ratio-fill limit order for any two native assets ([spec](spec/verdict.md#order-l1-venue)). A fill may take part of the offer. Its continuation must stay at the same address, hold exactly the order's assets minus what was taken plus what was paid, and name the spent order in `prev_input`, so two orders can never be satisfied by one output. The payment must meet a positive price, so a fill can never take the proceeds of earlier fills. Cancelling needs the owner's authorization through ContractsLibrary's `is_authorized`, so a key, a native multisig or a script can own an order.

The validator knows nothing about markets, so the SDK reads only orders whose tokens are the exact pool policy and market id and whose collateral is the exact asset class. The must-reject suite shows a look-alike order that fills on chain but never reaches the book. When placing an order, the SDK also refuses an owner whose cancel anyone could authorize (the pool, the attestor group, DAO effects or dispute guardian of the order's market, or a script the caller names in `openScripts`) or nobody could, needs `allowScriptOwner` for any other script, and caps a position order's expiry at the market's cutoff. "Buy YES" is one signature: `buyParts` in [`parts.ts`](off-chain/src/verdict/parts.ts) compares filling the asks with minting complete sets and selling the NO into the bids, the mint fee and the ADA left in outputs included, and builds the cheaper route as one transaction. `sellParts` does the reverse. On preprod: [the venue, live](docs/preprod-evidence.md#the-venue-and-the-keepers-live).

## Resolution

A market's `question_hash` is the SHA-256 of its question: plain text, or a document `{title, description, sources, voidRule}` as canonical JSON. So the rules a resolver must follow are committed on chain when the market is created, and the app shows a document only if it reproduces the hash. Whatever the resolver, a proposal is final after the challenge window unless the guardian vetoes it.

### Resolution as a service

A resolver key with keepers ([`watch.ts`](off-chain/src/keepers/watch.ts)). The preprod markets resolved this way ask whether ADA/USD is at or above a threshold at a given minute, answered from the Kraken and Coinbase 1-minute closes, with a stated void rule ([`resolution.ts`](off-chain/src/verdict/resolution.ts)). `just resolver-run` proposes once the observation time has passed and attaches its evidence as a CIP-20 message. `just guardian-watch` fetches the sources itself; with `--veto` it vetoes a proposal that differs and with `--arbitrate` it decides a disputed market, on markets whose guardian is `G_ns` and, as their arbiter, on markets whose guardian is the `dispute` script. Neither keeper trusts the other. In the app, **Check the resolution** re-fetches both sources in the browser and compares them with the proposal and its evidence. Kraken serves 1-minute candles for only about 12 hours, so for older markets the check compares the Coinbase close and the stated evidence. Procedure: [spec §8](spec/verdict.md#8-resolution-as-a-service-off-chain-procedure). On preprod: the [staged markets](docs/preprod-evidence.md#staged-markets-on-preprod) and [the keepers, live](docs/preprod-evidence.md#the-venue-and-the-keepers-live).

### The hosted keeper

A [workflow](.github/workflows/keeper.yml) scheduled every 10 minutes runs `just keeper`: one bounded pass, then exit. GitHub starts scheduled runs late, or skips them, when busy, so the operator also starts passes by hand. It signs with its own key, held in the `KEEPER_MNEMONIC` secret. That key holds no protocol role, and the deployment's mnemonic never goes on the host. A pass takes the steps anyone may take (letting a dispute stand, settling bonds, moving DAO polls along, sweeping after the claim deadline). It also proposes on ADA/USD markets created with `--resolver keeper`, whose resolver is a native script of the keeper's key. Each such proposal faces the same challenge window, guardian and disputes as any other. Each pass is capped in transactions and tADA spent, serves the operator's recorded markets ahead of strangers', and lists every action with its transaction in the run's summary. Without the secret, each run does nothing. What its key can and cannot do, how to run or rotate it, and what happens if it stops: [docs/keeper.md](docs/keeper.md).

### Resolution by a DAO poll

A poll of a ContractsLibrary DAO, used unchanged, can resolve a market with no resolver key. Verdict adds [`resolve_effect`](on-chain/validators/resolve_effect.ak) (L2). The market's resolver is three instances of it, each bound to this DAO, this market and one side, and a poll on the market lists the three as its options. After the tally window, one transaction ends the poll, runs the winning instance as a withdraw-0, and proposes that side on the market. `resolve_effect` requires that the transaction ends exactly one poll, which declared it the winner (RE1), and proposes exactly this market, on its side (RE2a). The poll must also be this market's (RE4): its options are the market's three effects in order, and its draft ends no earlier than the event. So that a poll can close once its market can no longer take a proposal, the transaction may instead propose nothing (RE2b); a poll whose market was retired cannot end (spec §7). A poll can therefore only ever propose its winning side on its own market, and only once stakers have had the whole voting stage after the event.

RE4 and the single-market rule came out of the [2026-12-11 review](reports/review/2026-12-11.md) (R-1, R-6). Markets created before it name the original build (`b6549f52…`) and keep its rules; the app labels them. On preprod, M-DAO (original build) and M-DAO2 (with RE4) were each resolved by a poll and redeemed: [transactions](docs/preprod-evidence.md#resolution-by-a-dao-poll).

### Resolution by an attestor group

A group of `n` attestors, any `t` of whom must agree, can resolve a market through [`bls_attestor`](on-chain/validators/bls_attestor.ak) (L3), a withdraw-0 credential. Each attestor signs the market's id and outcome with its Shamir share of one BLS12-381 key, and any `t` partial signatures combine off-chain into the group's signature. The validator checks that the transaction proposes exactly one market and that the signature is the group's over that market and outcome, for this deployment and network: one pairing, about 1.15 billion CPU steps, whatever `t` and `n` are. The keeper, `just attestor-run`, has each attestor fetch the sources and compute the answer itself; when `t` agree, their partial signatures combine and the group proposes. When no `t` agree, nothing is proposed, and if that lasts past the resolution timeout, the market times out. The app's market page checks the signature in the browser, and anyone can open such a market from the **Create** page, signing alone. On preprod one operator deals the shares. Two markets on preprod have been resolved by the 3-of-5 group, one of them opened through the Create page's code: [transactions](docs/preprod-evidence.md#resolution-by-an-attestor-group).

### Resolution by other markets

<!-- derived-status:begin -->
Built and tested. On preprod: 1 derived market, 1 proposed from its legs ([transactions](docs/preprod-evidence.md#resolution-by-other-markets)).
<!-- derived-status:end -->

[`derived`](on-chain/validators/derived.ak)`(outcome_policy, formula)` is a resolver credential whose only input is other markets' final results. Once the markets its formula names (its legs) decide a market that names it as resolver, anyone may propose that market, and only with the outcome the legs give (DV1–DV4). A formula is a combo or a conditional. A combo has up to 8 legs, each on Yes or No: it is No as soon as one leg ends on the other side, Yes when every leg ends on its side, and Void when all have ended, none on the other side, and one ended Void. A range such as "ADA/USD at or above 0.11 and below 0.13" is a combo of the 0.11 threshold market on Yes and the 0.13 one on No. A conditional, "if A ends Yes, as B ends; otherwise Void", takes B's outcome only when A ends on its side. A leg that times out counts as Void. Legs are read exactly as `when_verdict` reads a market: a reference input at the outcome address holding the market's beacon, final at the transaction's lower bound. A copied datum, a market of another deployment and a proposal still in its challenge window give no result. The derived proposal then has its own challenge window and guardian, like any other.

`just market-create` with `--combo <id>:yes,<id>:yes`, `--range <low>,<high>` or `--given <id> --then <id>` creates one. It writes the question from the legs, registers the instance in the same transaction, and puts the formula in the creation's CIP-20 message, so a keeper anywhere can rebuild the formula and check it against the market's resolver. Trading closes at the earliest leg's cutoff, or sooner, so the market never trades once a leg's answer may be known. `just resolver-run` proposes every derived market whose legs decide it, and `just derived-propose <id>` proposes one; any wallet can pay. `just guardian-watch` checks a derived proposal against the legs too, and as arbiter confirms one that was disputed, so the bond goes to the treasury. A derived market inherits its legs' trust: a leg resolved wrongly resolves it wrongly too.

Spec: [`derived`](spec/verdict.md#derived-markets-resolved-by-other-markets). Tests: 55 Aiken tests, one of them a property (an outcome the formula has given never changes as more legs end), 13 scenarios on the TxEmulator ([`derived.test.ts`](off-chain/src/verdict/derived.test.ts)) and the commands on the TxEmulator ([`derived-cli.test.ts`](off-chain/src/derived-cli.test.ts)). SDK: [`derived.ts`](off-chain/src/verdict/derived.ts).

## Open disputes

<!-- dispute-status:begin -->
Built and tested. On preprod the committee has made `dispute` the guardian of new markets, with a 50 tADA bond ([record](docs/preprod-evidence.md#open-disputes)); markets created before keep the guardian they were created with. Staged disputes ran there end to end: 1 overturned, with the bond returned, and 1 confirmed, with the bond donated to the Cardano treasury.
<!-- dispute-status:end -->

[`dispute`](on-chain/validators/dispute.ak) is a guardian credential that lets anyone veto a proposal by locking a bond in ADA. An arbiter, the credential that would otherwise be the guardian, then decides. Overturned: the whole bond goes back to the challenger. Confirmed: the bond, less a 2 ADA tip for whoever settles it, is donated to the Cardano treasury, so nobody in the protocol earns from turning a dispute down. Silent: in the last third of the decision window anyone can let the proposal stand, and the bond goes back; if nobody does, the market lapses to Void and the bond is donated, so disputing cannot turn a loss into a Void for free. After the market's claim deadline any bond goes back to its challenger.

Nothing in `outcome` or `pool` knows about bonds: the market moves through the usual Veto and Arbitrate steps. A committee config change makes `dispute` the guardian of new markets, with no other script rebuilt. The arbiter is trusted as a guardian is. The bond is fixed per instance, so a large holder may find it cheap. Rules DG1–DG4 and DB1–DB5 are in the [spec](spec/verdict.md#dispute-open-disputes). Tests: 69 Aiken tests and 7 scenarios on the TxEmulator ([`dispute.test.ts`](off-chain/src/verdict/dispute.test.ts)). SDK: [`dispute.ts`](off-chain/src/verdict/dispute.ts). On a market whose guardian is `dispute`, the app's market page shows the bond and offers Dispute, Let stand and Settle ([`DisputePanel.tsx`](frontend/src/components/DisputePanel.tsx)).

## Results as credentials

<!-- when-verdict-status:begin -->
Built and tested. On preprod: a 10 tADA ContractsLibrary linear vesting grant to `when_verdict(M-FINAL, Yes, …)`, claimed after M-FINAL resolved Yes ([transactions](docs/preprod-evidence.md#results-as-credentials)).
<!-- when-verdict-status:end -->

[`when_verdict`](on-chain/validators/when_verdict.ak)`(outcome_policy, market_id, side, then)` turns a market's final result into a `Credential`, so another contract can wait on a Verdict result without knowing anything about Verdict. It authorizes only when the market, read as a reference input, is `Final(side)` at the transaction's lower bound, by the same rule the pool pays by, and `then` authorizes too (WV1–WV3). It holds nothing and changes nothing. The tests run a ContractsLibrary linear vesting grant whose beneficiary is `when_verdict(m, Yes, holder)`: it vests to the holder only once market `m` is finally Yes, and whatever never vests goes back to the locker after the recovery time. A result can be proven only until the market is retired after its claim deadline, and a market that times out has no result.

Spec: [`when_verdict`](spec/verdict.md#when_verdict-results-as-credentials). Tests: 17 Aiken tests and 3 scenarios on the TxEmulator ([`when-verdict.test.ts`](off-chain/src/verdict/when-verdict.test.ts)). SDK: [`when-verdict.ts`](off-chain/src/verdict/when-verdict.ts).

## Range events

<!-- events-status:begin -->
Built and tested. On preprod 1 event has been created, and its reference script is published.
<!-- events-status:end -->

One run on preprod used an event, a combo ticket and a derived market over the same three markets, from creation to payout: [transactions](docs/preprod-evidence.md#range-events-combos-and-derived-markets-end-to-end).

[`event`](on-chain/validators/event.ak) splits one question into 2 to 8 outcomes: ranges, such as where ADA/USD will be at a given minute (below 0.12, 0.12 to below 0.125, 0.125 to below 0.13, or 0.13 and above), or options of which exactly one should come true. One unit of collateral mints one token of every outcome, and a complete set burns back for the unit at any time until the claim deadline. Once the event has a result, each token of the winning outcome pays the whole unit and the others pay nothing. A Void event pays a floor of 1/N of the unit per token, so rounding never pays out more than was locked. Each event's collateral sits in one vault, marked by the event's beacon; mint fees and unclaimed collateral are swept after the claim deadline and split between the protocol and the creator, as for markets.

An event has no resolver of its own. It is created over binary markets that already exist and reads them as reference inputs, the way `when_verdict` reads one: one market per threshold ("is ADA/USD at or above 0.12?") for ranges, one per option for options. Ranges resolve to the range between the last Yes and the next No; options to the one option that resolved Yes. So every resolver Verdict has, and the open-dispute guardian, decides events unchanged. If the answers contradict each other (a Yes above a No, or two options Yes), or any linked market is Void or timed out, the event is Void. Polymarket handles multi-outcome questions by converting a NO of one outcome into a YES of every other; that mints a token without its partner and moves several markets at once, which Verdict's accountant refuses, so events keep their own vault instead. The [spec](spec/verdict.md#event-range-events) weighs the three designs.

Rules EC1–EC11, EM1–EM2, EV1–EV5, ER1–ER5, EK1–EK9 and ES1–ES3 are in the [spec](spec/verdict.md#event-range-events). Tests: 111 Aiken tests and 16 scenarios on the TxEmulator ([`event.test.ts`](off-chain/src/verdict/event.test.ts)), 12 of them attack cases (A70–A81), plus 9 property tests and 2 example tests of the payout and result rules (P16–P21). SDK: [`event.ts`](off-chain/src/verdict/event.ts). From the command line, `just event-create --ada-usd 0.12,0.125,0.13 --attestor` creates the three threshold markets and then the event, one transaction each; `event-mint`, `event-burn`, `event-redeem` and `event-sweep` follow ([commands](docs/cli.md#range-events)). No keeper is needed: the linked markets' keepers resolve them, and the event reads their results.

## Combo tickets

<!-- combo-status:begin -->
Built and tested. On preprod the combo instance `734cdd0471…` is recorded with a settle window of 3 days; quotes and tickets sit at [`addr_test1wpe5ehgywysjvw90malfz7p2zd08u2gw0dklwtrhqfyfr4gtj95fp`](https://preprod.cardanoscan.io/address/addr_test1wpe5ehgywysjvw90malfz7p2zd08u2gw0dklwtrhqfyfr4gtj95fp), and its script is published as a reference script ([`7d2f9ec2fd…`](https://preprod.cardanoscan.io/transaction/7d2f9ec2fdc59173622af3a2e1dfcf1ea59a0d6ae1ab12d0b650e2f8cb31d043)).
<!-- combo-status:end -->

One run on preprod used an event, a combo ticket and a derived market over the same three markets, from creation to payout: [transactions](docs/preprod-evidence.md#range-events-combos-and-derived-markets-end-to-end).

[`combo`](on-chain/validators/combo.ak) settles a two-party contract on several Verdict results at once. A maker quotes "every one of these legs ends on its side", say three markets, with 50 tUSD of its own against 10 from whoever takes it, and the maker's stake is locked with the quote. Anyone takes the whole quote with one signature, locking the 10 tUSD: the quote becomes a ticket that holds the 60 tUSD pot. When the legs are final, anyone submits the settlement, which pays both parties at the addresses in the ticket, so nobody claims. Every leg hit: the taker gets the pot. A leg missed: the maker gets the pot, as soon as that one leg is final. A Void or timed-out leg refunds both stakes, or, if the quote says `DropLeg`, is left out while the other legs decide. A ticket nobody settles by its `settle_by` goes back to both parties.

Each leg is read by reference, the way `when_verdict` reads a market, so nothing in `outcome` or `pool` changes. The take checks that every leg is still trading until the quote stops being takeable, so nobody takes a quote once a leg's answer can be known, and that every leg's result will be final, and still readable, at least `settle_window` before `settle_by`, so every ticket has at least that long, with all its legs final, for anyone to settle it before the refund opens. The ticket names its quote and every settlement output names its ticket and party, so two quotes cannot become one ticket and one payment cannot settle two tickets. There are no partial takes and no fee. Nothing on chain marks a ticket, so anyone can pay a ticket-shaped output to the address; the `combo-settle` keeper therefore settles only the tickets that name its own role, unless told `--all`, and never adds lovelace to a payout. Unlike a derived market, a combo has no tokens, no pool and no resolution step of its own: it is a fixed contract between two parties, fully collateralized from the moment it exists. Rules CB1–CB11, the case table and the limitations are in the [spec](spec/verdict.md#combo-combo-tickets).

Tests: 106 Aiken tests and 9 properties of the settlement rule, plus a test of the terms on their own ([`combo_test.ak`](on-chain/validators/tests/combo_test.ak), [`combo_props.ak`](on-chain/lib/verdict/combo_props.ak)), 7 scenarios, 2 suites of SDK checks and 13 must-reject cases (A82–A94) on the TxEmulator ([`combo.test.ts`](off-chain/src/verdict/combo.test.ts)), the keeper against tickets no take made ([`combo-keeper.test.ts`](off-chain/src/combo-keeper.test.ts)), and the CLI on the emulator ([`combo-cli.test.ts`](off-chain/src/combo-cli.test.ts)). SDK: [`combo.ts`](off-chain/src/verdict/combo.ts). Commands: `just combo-deploy`, `combos`, `combo-quote`, `combo-take`, `combo-cancel` and `combo-settle`, the keeper that settles the decided tickets naming its role, or anyone's with `--all` ([docs/cli.md](docs/cli.md#combo-tickets)).

## Curves: always-on quotes

On preprod since 2026-12-13: a curve on the attestor market `3893060c04…`, which a 12 YES buy went through, and one on each wADA market ([transactions](docs/preprod-evidence.md#curves-wrapped-ada-and-collect-orders)).

[`curve.ak`](on-chain/validators/curve.ak) holds one maker's YES and NO of one market and quotes both at every size ([spec](spec/verdict.md#curve-always-on-quotes)). A trade moves the reserves from `x` YES and `y` NO to `x'` and `y'`, and is accepted when `(10⁴·x' − f·in_x)(10⁴·y' − f·in_y) ≥ 10⁸·x·y`, where `f` is the curve's fee in basis points (at most 10%) and `in_x`, `in_y` are what came in: a constant product with the fee kept in the curve, in exact integers with no division, so no rounding can drain it (CV5). YES costs `y / (x + y)` of the unit and NO `x / (x + y)`, and every trade moves the price. The continuation names the spent curve, so two curves can never share it, and only the market's own YES and NO may change (CV2, CV3). A trade reads the market by its beacon and must end by the cutoff, which is before any proposal can exist, so a curve stops trading when the market closes (CV4). The owner closes it whenever they like, or closes it and opens another at a new price in one transaction (CV1).

The router treats a curve as one more source. Buying YES through a curve mints `k` complete sets and sells the `k` NO to it for the rest of the YES; selling gives it part of the YES for NO and burns those sets. `buyParts` and `sellParts` take the cheapest of the book, the sets and the market's curves, still in one signature, and quote exactly as before when a market has no curve. The SDK quotes by bisection on the validator's own inequality, so it never offers a trade the chain refuses. CLI: `just curve-open <id> <sets> --price 0.6 --fee 30`, `just curves`, `just curve-close <ref>`; `buy` and `sell` use curves on their own.

In the app, a market with curves lists them under its order book: each maker's short address, the reserves, the YES price the curve quotes, its fee and what 10 and 100 YES cost through it (one YES cannot come through a curve: a buy mints at least one set and takes at least one YES from it). The trade panel names the curve and its fee when the route uses one. A holder of complete sets opens a curve from the market page with the number of sets, YES's starting price and the fee, and closes their own there. A market with no curve, viewed by someone without sets to open one, shows nothing of this. Tests: 46 for `curve` in [`curve_test.ak`](on-chain/validators/tests/curve_test.ak), three of them properties (P25, P26, P28) and three the must-reject cases A108–A110, and the trades, closes and must-reject cases on the TxEmulator in [`curve.test.ts`](off-chain/src/verdict/curve.test.ts) (A95–A100, A112).

## ADA-settled markets

On preprod since 2026-12-13: the committee allowed wADA as collateral, market `c8c85fd10e…` ran from minting in ADA to a redemption paid in ADA, and `9cbb0ab893…` trades until 2026-12-17 ([transactions](docs/preprod-evidence.md#curves-wrapped-ada-and-collect-orders)).

The market config lists native tokens only (CF2), so a market priced in ADA uses wADA: [`wrapped_ada.ak`](on-chain/validators/wrapped_ada.ak) mints N wADA only when the transaction locks N more lovelace at its vault than it takes out, and lets a vault UTxO be spent only in a transaction that mints or burns wADA, so the same check covers every vault input ([spec](spec/verdict.md#wrapped_ada-ada-as-a-native-token)). It takes no parameters and has no admin key and no fee. Lovelace sent to the vault with a datum, a stake part, a token or a reference script is not counted as locked. The committee adds wADA to the collateral list as it added USDCx (`just collateral-allow wada`). For a wADA market the SDK wraps what a mint or a buy pays and unwraps what a burn, a sell or a redeem receives, in the same transaction (`inAda`), so a holder of ADA alone trades and is paid in ADA. CLI: `just wrap 10`, `just unwrap 10`, `just vault`. On a wADA market the trading commands (mint, burn, redeem, buy, sell, bids and their cancels, `mm-quote`, `curve-open`) pay and are paid in ADA; a sweep pays the protocol and the creator in wADA, and a keeper's collect profit is wADA, which `just unwrap` turns into ADA.

In the app, a wADA market says what wADA is wherever its collateral is named (the terms, the position panel): ADA wrapped one for one, redeemable at any time. The position panel counts the wallet's ADA, the trade panel says that a buy or a bid wraps ADA and that a sell is paid in ADA, and cancelling an order that holds wADA unwraps it in the same transaction when the vault's outputs can pay it out exactly (otherwise the wADA comes back as it is). Tests: 26 for `wrapped_ada` in [`wrapped_ada_test.ak`](on-chain/validators/tests/wrapped_ada_test.ak), one of them a property (P27) and one the must-reject case A111, and wraps, unwraps, a wADA market's mint, burn, buy and redeem and the must-reject cases A101–A105 on the TxEmulator in [`wrap.test.ts`](off-chain/src/verdict/wrap.test.ts).

## Collect orders

On preprod since 2026-12-13: a collect order on the derived market `3b160db46a…`, filled and redeemed by a collect round once the result was final, its proceeds paid to the holder ([transactions](docs/preprod-evidence.md#curves-wrapped-ada-and-collect-orders)).

A holder who will not be around when a market resolves can leave a collect order: an ordinary ask of their YES or NO at 0.99 of the unit, valid until the claim deadline (`just collect-order <id> yes`). Once the result is final, the collect keeper (`just collect-run`) fills every collect order whose tokens redeem for more than it asks and redeems them in the same transaction, keeping the 1%. It uses the order validator unchanged, which keeps a fill's proceeds in the order's own continuation, so the holder still cancels the order once to receive them; what the keeper changes is that the payout leaves the pools before the claim deadline, after which it would be swept. A collect order is never filled on a Void market, where a token redeems for half the unit, and can be filled before the result by anyone who pays its price. Spec: [Collect orders](spec/verdict.md#order-l1-venue) (CO1–CO3).

In the app, a holder leaves a collect order from the position panel, which explains the 1% and that they cancel once to receive the proceeds, and the portfolio lists their collect orders with what each collected and a button that pays it out. The project's hosted keeper does not run collect rounds; anyone can, with `just collect-run`. Tests: [`collect.test.ts`](off-chain/src/verdict/collect.test.ts) on the TxEmulator (A106, A107 and A113, the keeper never filling an ask whose tokens redeem for no more than it pays) and the keeper in [`keepers/collect.test.ts`](off-chain/src/keepers/collect.test.ts).

## Build for me, trade tape and price cover

Three off-chain features on the transactions Verdict already has. None adds a script or changes one, so nothing new is deployed: the trade tape and the cover page read preprod live, and the build API answers on the hosted site at `https://verdict-cardano.vercel.app/api/build`.

- **Build for me.** `POST /api/build` takes an intent (buy, sell, mint, burn, redeem, place or cancel an order) and returns an unsigned transaction with a plain summary, for a wallet, a bot or an agent that cannot build Verdict transactions. The server holds no key and is not trusted: the caller runs the SDK's `checkIntent(tx, intent, address)` on its own reads before signing, and it refuses anything beyond the intent, such as another market, an extra output or mint, a moved stake, a reference input the scripts should not read, a transaction marked to fail its scripts, or one that stays valid for more than an hour (rules CI1–CI7, [spec §11](spec/verdict.md#11-build-for-me-off-chain-service)). It builds from the order book and the pools, never through a curve. Endpoint, fields and limits: [docs/api.md](docs/api.md). The Vercel build packs it as a function; `server.mjs` serves it after `npm run build:api`, given the provider key the `/chain` proxy uses. SDK: [`intent.ts`](off-chain/src/verdict/intent.ts). Tested on the TxEmulator, with every hostile build in the attack report (A120–A135, A142–A147); the hosted endpoint answers.
- **Trade tape.** A market's history from the chain, with no indexer: every fill with its price as a percentage, every mint, burn and redemption, every proposal, dispute and decision, and finality reached by time. It reads the provider's transaction lists of the market's beacon, YES and NO, at most 3 lists and 12 transactions a page; only fills of orders in the market's book count, at the order's own price (TP1–TP4, [spec §12](spec/verdict.md#12-trade-tape-off-chain-reader)). A curve trade is not a fill: it shows only as the sets it mints or burns. The market page shows it below the order book and the curves: a small chart of the YES price the fills imply, then every event as a ledger, newest first, with older pages on request. It reads preprod live, through the `/chain` proxy or public Koios. SDK: [`tape.ts`](off-chain/src/verdict/tape.ts).
- **Price cover.** An ADA holder worried about a price on a date finds a verified market asking "Will ADA/USD be at or above X at T?" and buys its NO from the live book with one signature. The app's cover page (`/app/#/cover`, linked from the market list, the Protocol page and each ADA/USD market) shows the premium and what the cover pays back if ADA ends below, at or above, if the market resolves Void, and if nobody proposes. A writer mints sets and offers their NO at a premium in one transaction, keeping the YES (PC1–PC4, [spec §13](spec/verdict.md#13-price-cover-off-chain)). Buying cover is the venue's ordinary buy of NO, the one the Trade panel sends on preprod; the writer's transaction is tested on the TxEmulator and has not been submitted on preprod. SDK: [`protect.ts`](off-chain/src/verdict/protect.ts).

## Practice mode and live attack checks

Practice mode runs the app on a private copy of preprod held in the browser tab. It opens a snapshot of the live deployment ([`deployments/practice/preprod.json`](deployments/practice/preprod.json), written by `just practice-snapshot` from public Koios) and gives a throwaway wallet test ADA and tUSD that exist only there. Its clock moves only when asked: to the moment a market's trading closes, a result may be proposed, the result is final, or the claim deadline passes. The same SDK builds every transaction, and the same compiled validators check it by Plutus evaluation (Scalus). Nothing reaches a network, and a connected wallet is never asked to sign: practice signs only with its own throwaway wallets. The hosted keeper's pass runs there too, as the practice keeper: the same jobs, guard and caps, in the tab, with a throwaway wallet of its own. While its switch is on (the default), each move of the clock runs it at every moment on the way at which a step falls due, so pools get swept and a disputed proposal the arbiter ignores is let stand. It proposes only from Kraken and Coinbase closes they serve now, in real time; for a later minute it proposes nothing. Rules PM1–PM11 are in [spec §10](spec/verdict.md#10-practice-mode-and-live-attack-checks-off-chain), and the keeper's side is in [docs/keeper.md](docs/keeper.md#in-practice-mode). The engine is in [`frontend/src/data/practice/`](frontend/src/data/practice) and [`practice.ts`](off-chain/src/verdict/practice.ts). In the app, [`/app/#/practice`](https://verdict-cardano.vercel.app/app/#/practice) opens it: a banner with the practice clock, the keeper's switch and "Run the keeper", throwaway wallets and a counterparty to trade with, buttons that move the clock to each moment of a market, an activity list that shows what the keeper did, and a market form whose resolver is the practice wallet, or the practice keeper when it can answer the market's minute. The Attacks page's Live tab shows the live attack checks and can rerun them against preprod or on the practice ledger. Curves and collect orders work there as they are, since a curve's script goes into each transaction whole and a collect order is an ordinary order: a practice market can be given a curve, traded through it and left a collect order. A wADA market cannot be opened there, because the snapshot's market config does not list wADA and only the committee can add it.

The live attack checks build attacks from the attack report against live preprod markets and ask the chain's evaluator which script refuses each. Each attack is one change to an honest transaction built in the same state, and the honest twin is evaluated before it: an attack's refusal counts only when the chain accepted its twin. Nothing is signed or submitted. `just live-attacks` asks through public Koios's Ogmios; the app's engine ([`frontend/src/data/attacks-live/`](frontend/src/data/attacks-live)) asks the provider, through the hosted site's `/chain` proxy (`utils/txs/evaluate`), or puts the same attacks to the practice ledger. [`reports/live-attacks/preprod.json`](reports/live-attacks/preprod.json) holds the latest run, each attack next to what the attack report recorded: on preprod, 12 of the 15 twins were accepted and each of those attacks was refused by exactly the script the report names; the other 3 need a market state preprod does not have now. In [`preprod.proof.json`](reports/live-attacks/preprod.proof.json), three attacks and their twins built on the practice ledger were evaluated unchanged by the practice ledger and by the chain: both accepted each twin and named the same redeemer and script for each attack.

## Security model

- **Solvency.** Until the claim deadline, the pools for a market hold at least `unit × max(YES supply, NO supply)` while the outcome is pending, and at least the exact payout liability once it is final. Mints must add `k × unit` plus the fee; burns and redemptions may remove at most what they pay out. z3 proves this for all integers on a model of the code (see **Proof** below).
- **Exits.** Burning complete sets and redeeming never depend on the admin, the resolver or Settings.
- **Authenticity.** Positions mint only against an authentic market beacon. Collateral is counted by its exact asset class, and pool outputs must be clean: the exact address, the canonical datum, no reference script, and only lovelace plus the exact collateral (AC3). Fee and sweep outputs carry `(market, role)` tags, so one output cannot satisfy two obligations.
- **Curves and wrapped ADA.** A curve cannot be drained by rounding (CV5), though its maker can lose to better-informed traders, as any market maker can. Every wADA is backed by a lovelace in the vault (I26): a mint needs lovelace locked in the same transaction, and a vault UTxO moves only beside a wADA mint or burn that counts it.
- **Roles.** Every resolver differs from the guardian, and neither may be the outcome script. Resolvers, the guardian and the creator are checked to be well-formed. A creator may name itself as resolver. Every resolver key co-signs market creation. The pool's own credential, which anyone can satisfy with a pure burn, can never hold a role in a market with positions (K16).
- **Inherited trust.** The resolver is trusted, within the challenge window and the guardian's veto. A guardian majority can misdecide a disputed market: once any proposal exists, the guardian alone can veto it and arbitrate any outcome. Any `t` attestors of a group can sign any outcome; fewer than `t` learn nothing about the group's key. A real stablecoin issuer can freeze pool assets. On preprod one operator holds all guardian, committee and admin keys, all five attestor shares, and every VGOV stake position that votes in DAO polls. The full list is in [spec §7](spec/verdict.md#7-known-limitations-and-inherited-trust).

**Tests.** [`reports/attacks/`](reports/attacks) holds the 781 paired Aiken validator tests in 13 modules (a valid base transaction accepted, single-field mutations rejected) and the 221 transactions the end-to-end suites expect to fail, each with its attack, the spec rule it breaks and the script that rejected it (for the build API, the trade tape and price cover, the SDK function that refused it before signing or left it off on reading). Case ids such as A16 are defined in the spec's [Appendix A](spec/verdict.md#appendix-a-attack-catalogue), and a frontend test fails if a test or a report row cites an id the spec does not define. CI regenerates that report on every push to main and every pull request, and fails if it differs from the committed copy; the app's Attacks page is built from it. Every test layer is in [docs/tests.md](docs/tests.md).

**Proof.** [`formal/`](formal/README.md) restates in SMT-LIB the code that moves numbers: the accountant's case table, the fee and payout rules, the pool's three modes and the status arcs with their time guards, each definition citing the Aiken lines it mirrors. z3 proves, over unbounded integers, that the solvency invariant holds by induction across every step (mint, set burn, redemption under each outcome, merge, pure burn, sweep, proposal, veto, decision, time passing), that a final result never changes, that positions are created only by a paid mint before the cutoff, that holders can always exit before the claim deadline, and that Void pays exactly half a unit per token. 22 deliberately broken copies of the model, each dropping one rule (a mint one base unit short, burns that skip the pairing check, a late veto, a timeout read before a live proposal, a pool output with a planted datum), must each give a counterexample, and do. The model's pure functions (the case table, fee, payout, effective resolution and sweep split) are checked against the code on 775 inputs that `aiken check` replays through the validators' own functions; the withdraw modes and status arcs are matched by line citations, and `just prove` fails when a cited Aiken file changes. It is a model of the arithmetic, not of Plutus: script evaluation, encoding, signatures and who may act are left to the tests. It found no counterexample in the shipped validators. CI runs `just prove` on every push to main and every pull request.

**Review.** The author reviewed the deployed validators on 2026-12-11 in three adversarial passes (kernel, resolvers, composition): [`reports/review/2026-12-11.md`](reports/review/2026-12-11.md). This is the author's own review, not an audit; `dispute`, `when_verdict`, `derived`, `event`, `combo`, `curve` and `wrapped_ada` came after it. No critical or high findings. Two medium, both fixed: a DAO poll not bound to its market's options or event time (RE4, on-chain) and a sweeper that trusted a planted pool datum (in the SDK). The RE4 fix covers markets created after it; older DAO markets keep the original build, which the app labels. Three low and nine informational: R-6 was fixed on-chain with RE2a and RE2b, and the rest are fixed in the SDK or stated in §7. CI reruns the review's 40 proof tests on every push to main and every pull request (`just review-proofs`).

A second review on 2026-12-12 attacked the order venue, the resolver scripts and the keepers: [`reports/review/2026-12-12.md`](reports/review/2026-12-12.md). `dispute`, `when_verdict`, `derived`, `event`, `combo`, `curve` and `wrapped_ada` were outside its scope. No critical or high findings. Two medium, both fixed off-chain: a DAO poll at a stake-variant address that the tools did not list, and a keeper tally that a split stake could stall. Each finding was fixed in the SDK, the CLI or the keepers, or stated in the spec, and no validator changed. Its mutation run found seven conditions no test covered; each has a test now.

## Transaction budgets

Each kind of transaction, measured on the TxEmulator against the real validators by [`budget.test.ts`](off-chain/src/verdict/budget.test.ts), as a share of the per-transaction limits in the TxEmulator's preprod parameters (16,384 bytes, 10 billion steps, 17.5 million memory units). `just test` fails if a transaction uses more than 80% of any limit. The figures are from one run of `just budget` and move by a few percent between runs, because the test keys, and so the order of inputs, are random.

<!-- budget:begin -->
| Transaction | Size (of 16,384 B) | CPU steps (of 10B) | Memory (of 17.5M) | Fee |
|---|---|---|---|---|
| **Market lifecycle** | | | | |
| tUSD faucet (preprod test asset) | 462 (2.8%) | 0.1% | 0.1% | 0.181 ADA |
| Create a market (resolver key consents) | 1,181 (7.2%) | 1.9% | 2.8% | 0.335 ADA |
| Mint 5 sets into a new pool | 1,050 (6.4%) | 2.5% | 3.8% | 0.349 ADA |
| Mint 3 sets, topping up the pool | 1,102 (6.7%) | 3.0% | 4.6% | 0.363 ADA |
| Burn 2 complete sets | 1,066 (6.5%) | 2.1% | 3.4% | 0.342 ADA |
| Propose an outcome (resolver key) | 911 (5.6%) | 0.9% | 1.3% | 0.300 ADA |
| Guardian veto (2-of-3 native script) | 1,273 (7.8%) | 0.8% | 1.2% | 0.315 ADA |
| Guardian decision | 1,267 (7.7%) | 0.8% | 1.2% | 0.315 ADA |
| Redeem 6 YES and 6 NO after finality | 971 (5.9%) | 2.1% | 3.4% | 0.338 ADA |
| Sweep the pool after the claim deadline | 763 (4.7%) | 1.4% | 2.2% | 0.312 ADA |
| Retire the market (creator) | 505 (3.1%) | 0.6% | 1.1% | 0.278 ADA |
| **Order venue** | | | | |
| Place a YES ask and a NO bid | 849 (5.2%) | 0.0% | 0.0% | 0.193 ADA |
| Buy 4 YES: mint 4 sets and sell the NO into the bid | 1,485 (9.1%) | 4.2% | 6.5% | 0.436 ADA |
| Buy 3 YES from the ask (partial fill) | 894 (5.5%) | 1.1% | 1.7% | 0.248 ADA |
| Cancel an order | 520 (3.2%) | 0.1% | 0.2% | 0.210 ADA |
| **Price cover** | | | | |
| Write cover: mint 10 sets and ask for their NO | 1,297 (7.9%) | 2.5% | 3.8% | 0.360 ADA |
| Buy cover: 3 NO from the writer's ask | 894 (5.5%) | 1.1% | 1.7% | 0.248 ADA |
| **Resolution by an attestor group** | | | | |
| Register the group's credential | 2,428 (14.8%) | 0.8% | 0.1% | 0.269 ADA |
| Create an attestor-resolved market (creator signs alone) | 1,045 (6.4%) | 1.9% | 2.8% | 0.328 ADA |
| Propose with the group's signature (3 of 5) | 3,024 (18.5%) | 12.4% | 2.2% | 0.486 ADA |
| **Curves** | | | | |
| Open a curve (100 sets, YES at 0.6) | 535 (3.3%) | 0.0% | 0.0% | 0.179 ADA |
| Buy 10 YES: mint sets and sell the NO to the curve | 4,288 (26.2%) | 4.3% | 6.9% | 0.535 ADA |
| Sell 10 YES: give the curve part for NO and burn the sets | 4,252 (26.0%) | 3.4% | 5.6% | 0.514 ADA |
| Close a curve (owner) | 3,337 (20.4%) | 0.1% | 0.2% | 0.305 ADA |
| **Wrapped ADA** | | | | |
| Wrap 20 ADA | 1,348 (8.2%) | 0.3% | 0.5% | 0.222 ADA |
| Unwrap 5 ADA (one vault UTxO, remainder kept) | 1,400 (8.5%) | 0.5% | 0.8% | 0.229 ADA |
| Mint 5 sets of a wADA market, paying in ADA | 1,993 (12.2%) | 2.9% | 4.4% | 0.399 ADA |
| Redeem 5 YES and 5 NO of a wADA market, paid in ADA | 2,005 (12.2%) | 2.9% | 4.5% | 0.400 ADA |
| **Scaling** | | | | |
| Collect 1 collect order and redeem | 1,327 (8.1%) | 3.4% | 5.4% | 0.413 ADA |
| Collect 2 collect orders and redeem | 1,688 (10.3%) | 4.5% | 7.1% | 0.454 ADA |
| Collect 4 collect orders and redeem | 2,408 (14.7%) | 6.8% | 10.7% | 0.539 ADA |
| **Resolution by other markets (derived)** | | | | |
| Create a market resolved by 2 others (registers its credential) | 4,668 (28.5%) | 1.9% | 2.8% | 0.489 ADA |
| Propose from 2 legs (anyone) | 4,263 (26.0%) | 3.0% | 4.6% | 0.496 ADA |
| Propose from 8 legs (the most a combo takes) | 4,726 (28.8%) | 9.6% | 15.6% | 0.675 ADA |
| **Range events (4 ranges over 3 linked markets)** | | | | |
| Create an event over 3 linked markets | 1,164 (7.1%) | 4.0% | 6.2% | 0.417 ADA |
| Mint 5 sets (one token of each range per unit) | 1,374 (8.4%) | 2.4% | 4.1% | 0.393 ADA |
| Burn 2 complete sets (no market read) | 1,336 (8.2%) | 1.8% | 3.1% | 0.377 ADA |
| Redeem the winning range (3 markets read) | 1,312 (8.0%) | 3.8% | 6.4% | 0.423 ADA |
| Burn the losing ranges (3 markets read) | 1,247 (7.6%) | 3.9% | 6.6% | 0.423 ADA |
| Sweep the event after the claim deadline | 795 (4.9%) | 1.6% | 2.5% | 0.346 ADA |
| **Largest event (8 options over 8 linked markets)** | | | | |
| Create an event over 8 linked markets | 1,514 (9.2%) | 10.1% | 16.2% | 0.578 ADA |
| Mint 3 sets of 8 options | 1,816 (11.1%) | 3.2% | 5.8% | 0.436 ADA |
| Redeem unequal amounts of all 8 options on Void (8 markets read) | 1,938 (11.8%) | 10.4% | 17.3% | 0.609 ADA |
| **Scaling** | | | | |
| Redeem an event of 3 ranges (2 markets read) | 1,208 (7.4%) | 2.9% | 4.9% | 0.398 ADA |
| Redeem an event of 5 ranges (4 markets read) | 1,416 (8.6%) | 4.9% | 8.1% | 0.454 ADA |
| Redeem an event of 8 ranges (7 markets read) | 1,728 (10.5%) | 8.5% | 14.1% | 0.553 ADA |
| **Combo tickets** | | | | |
| Quote 3 legs (maker's stake locked) | 577 (3.5%) | 0.0% | 0.0% | 0.181 ADA |
| Take a 3-leg quote (reads 3 markets) | 1,037 (6.3%) | 3.0% | 4.7% | 0.340 ADA |
| Cancel a quote (maker) | 454 (2.8%) | 0.1% | 0.3% | 0.249 ADA |
| Settle: every leg hit (reads 3 markets) | 764 (4.7%) | 2.7% | 4.4% | 0.323 ADA |
| Settle early on a miss (reads 1 market) | 692 (4.2%) | 1.6% | 2.6% | 0.294 ADA |
| Refund after settle_by (reads no market) | 699 (4.3%) | 0.7% | 1.1% | 0.273 ADA |
| **Scaling** | | | | |
| Take an 8-leg combo quote (reads 8 markets) | 1,422 (8.7%) | 8.5% | 13.7% | 0.488 ADA |
| Settle an 8-leg combo ticket, every leg hit (reads 8 markets) | 944 (5.8%) | 8.1% | 12.9% | 0.457 ADA |
| Merge 2 pools into one | 819 (5.0%) | 2.5% | 3.9% | 0.339 ADA |
| Merge 4 pools into one | 923 (5.6%) | 3.6% | 5.5% | 0.368 ADA |
| Merge 8 pools into one | 1,133 (6.9%) | 6.3% | 9.1% | 0.434 ADA |
| Buy 2 YES across 1 ask | 828 (5.1%) | 1.0% | 1.6% | 0.244 ADA |
| Buy 6 YES across 3 asks | 1,534 (9.4%) | 3.1% | 4.8% | 0.323 ADA |
| Buy 10 YES across 5 asks | 2,240 (13.7%) | 5.3% | 8.3% | 0.405 ADA |
<!-- budget:end -->

## How ContractsLibrary is used

| Library piece | Where |
|---|---|
| `settings/reference.reference_spend` / `reference_mint` | The body of `verdict_settings`, with Verdict's config-bounds predicate. Out-of-bounds configs are rejected at Launch, Propose and Apply |
| `settings/utils.get_settings_datum` | Read only by CreateMarket, CreateEvent and position mints, never by exits |
| Library `settings` validator (from `@contracts-library/meshjs`) | S_C, holding the committee's `WalletConfig` |
| `smart_wallet/checks.signed_m_of_n` | The `committee` credential |
| `authorization.is_authorized` | Propose, Veto, Arbitrate and Retire. Credentials include native scripts. Also the `dispute` arbiter, `when_verdict`'s `then`, `order`'s Cancel and a combo maker's cancel |
| `withdraw_zero.accept_registration` | `publish` of `pool`, `committee`, `resolve_effect`, `bls_attestor`, `dispute`, `when_verdict` and `derived` |
| `dao/proposal/effect.am_i_the_winner`, `dao/utils.spend_redeemer` | `resolve_effect`: the poll ended with this script as its winner, and the market was spent with `ProposeResolution` of its side. `bls_attestor` and `dispute` use `spend_redeemer` to find the one market a transaction acts on |
| The library's DAO validators (`stake`, `proposal`, `vote`) and their parts (`createStakePositionParts`, `createProposalParts`, `acceptDraftParts`, `voteParts`, `endVotingStageParts`, `tallyParts`, `endProposalParts`) | DAO-resolved markets, unchanged; [`off-chain/src/verdict/dao.ts`](off-chain/src/verdict/dao.ts) composes `endProposalParts` with the market's `ProposeResolution` |
| The library's linear vesting (`lockParts`, `claimParts`, `cancelParts`) | The `when_verdict` example: a grant whose beneficiary is a market's result |
| `dao/utils.token_name_from_ref` | Market ids (one-shot beacon names), and event ids, hashed with a domain prefix so an event and a market never share one |
| `launchParts`, `proposeParts`, `applyParts`, `settingsScript`, codecs and timing helpers (`@contracts-library/meshjs`) | Deploy and governance |
| `registerWithdrawalScript`, `depositParts` (`@contracts-library/meshjs`) | Registering every withdraw-0 credential; pruning a stake position's expired locks before a vote |

Pinned: `input-output-hk/contracts-library-aiken` v0.2.0 (`on-chain/aiken.toml`, `on-chain/aiken.lock`) and `@contracts-library/meshjs` 0.2.0 (`off-chain/package.json`, `frontend/package.json`). The scaffold pinned the Aiken package at v0.1.0 ([`FRICTION.md`](FRICTION.md), H9).

## How cardano-init is used

The repository begins with commit `9242cb8`, the output of `cardano-init --contracts-library`. Its layout and rules are still the project's frame:
- `on-chain/` (Aiken) writes the CIP-57 blueprint to `blueprint/plutus.json`, and `off-chain/` (Mesh) takes its scripts from that file.
- `devnet/` (Yaci DevKit) is the local chain `just test` starts for the integration tests; with `CARDANO_INIT_REQUIRE_DEVNET=1` a devnet that cannot start is a failure.
- The root `Justfile` combines each component's `build`, `test` and `clean`. `frontend/`, which this project added, joins it as one more component with the same three tasks.
- The root `.env` is the connection file. It stays `CARDANO_NETWORK=preprod` with `INDEXER_URL` empty, and CI checks both.
- Verdict's validators replaced the scaffold's gift-card example. Where the project departs from the scaffold's rules is in the [Repository layout](#repository-layout) notes.

## Open-source parts

Verdict's own work is the validators, the SDK, the command line, the keepers, the app, the proofs and the tests. Everything below comes from elsewhere:

| Part | Used for |
|---|---|
| cardano-init (commit `9242cb8`) | The layout, the Justfiles, the devnet test and the `.env` connection file |
| ContractsLibrary: `contracts-library-aiken` v0.2.0, `@contracts-library/meshjs` 0.2.0 | Settings, the smart wallet, the DAO, vesting and the `Credential` type; see [How ContractsLibrary is used](#how-contractslibrary-is-used) |
| Aiken v1.1.24, `aiken-lang/stdlib` v4.0.0, `aiken-lang/fuzz` v3.0.0 | The validators and their property tests |
| Mesh: `@meshsdk/core` 2.0.1, `@meshsdk/tx-emulator` 2.0.1 | Building transactions; the TxEmulator the end-to-end suites run on |
| Scalus 1.5.0 | Plutus evaluation in practice mode |
| `@noble/curves` and `@noble/hashes` 2.5.0 | BLS12-381 signatures and share combining for the attestor group; hashing |
| Yaci DevKit 0.12.0 | The local devnet for the integration tests |
| z3 | Checking the solvency model |
| React 19, Vite 6, three.js, Lenis | The app and the landing page |
| Bodoni Moda, Public Sans, IBM Plex Mono (Fontsource) | The brand's type |
| Koios, Blockfrost and Demeter; Kraken and Coinbase public candles | Chain reads; the ADA/USD question's sources |

## Business model

The pitch deck sets out the business case: [`docs/verdict-pitch.pdf`](docs/verdict-pitch.pdf).

Verdict earns from use, at rates its validators enforce. When it is paid depends on the claim deadline each creator sets, which has no ceiling (spec §7, R-4); markets opened in the app give winners 30 days.

| Source | Rule | Preprod setting | Bound in the config |
|---|---|---|---|
| Mint fee | A share of the collateral locked by every mint stays in the market's pool | 0.50% | at most 2% |
| Residual sweep | After the claim deadline, the pool's residual (mint fees and unclaimed collateral) is split between the protocol and the market's creator | 30% to the creator | at most 50% to the creator |
| Creation fee | Each new market pays the protocol's fee address | 2 ADA | at most 100 ADA |

Burning complete sets and redeeming never pay a fee. At the preprod settings the protocol keeps 0.35% of minted volume, about $3,500 for every $1M minted, plus 70% of collateral left unclaimed.

**Who pays:**
- Applications that need a payout conditional on an event: parametric cover, grants released on a milestone, hedges on a price or a protocol event. They hold YES and NO as ordinary native tokens and use Verdict's resolvers instead of writing their own escrow and oracle code.
- Market creators, who earn the creator share of their markets' fees, so opening and promoting a market pays.
- Resolution as a service: an application that needs an event decided can open a Verdict market resolved by the attestor group or a DAO poll, and wait on its result with `when_verdict`. The group's and the effects' own credentials pass only in a transaction that proposes one Verdict market (BA1, RE2a), or, for an effect, one that proposes nothing once its market can no longer take a proposal (RE2b), so another contract requires the result, not the resolver. Pricing that service is an off-chain agreement; the validators do not enforce it.

**Context** (DefiLlama, Dec 11, 2026): the protocols in DefiLlama's Prediction Market category hold about $305M across all chains, and the one listed on Cardano holds under $1K. [Cardano DeFi](https://defillama.com/chain/Cardano) holds $37.6M and [Cardano stablecoins](https://defillama.com/stablecoins/Cardano) $55.6M. Stablecoin collateral such as USDCx is an entry in the governed collateral allow-list, not a code change.

## Repository layout

```
on-chain/validators/
  outcome.ak           market registry: one-shot beacon, immutable terms, status machine
  pool.ak              collateral vault, YES/NO policy, withdraw-0 accountant
  verdict_settings.ak  S_M: ContractsLibrary reference Settings with CF1–CF11 config bounds
  committee.ak         M-of-N credential (ContractsLibrary signed_m_of_n)
  test_usd.ak          preprod/devnet test collateral
  reference_vault.ak   always-fails holder for frozen reference scripts
  order.ak             L1 venue: ratio-fill limit orders tagged with prev_input
  resolve_effect.ak    L2: a DAO poll's winning option proposes its side on one market
  bls_attestor.ak      L3: a t-of-n attestor group's BLS signature proposes one market's outcome
  dispute.ak           open disputes: a guardian anyone can trigger with a bond
  when_verdict.ak      a market's final result as a Credential
  derived.ak           a market resolved by other markets' final results (combo, range, conditional)
  event.ak             range events: one vault, N outcome tokens, a result read from linked markets
  combo.ak             combo tickets: a two-party contract settled by several markets' results
  curve.ak             a maker's YES and NO on a constant product with a fee
  wrapped_ada.ak       wADA: ADA as a native token, one for one
  tests/               paired validator tests
on-chain/lib/verdict/  pure modules: types, tokens, phase, config, accountant, venue, attest, dispute, derive, events, combo, curve, wrap
off-chain/src/verdict/ the SDK (browser-safe) and the TxEmulator suites
off-chain/src/         command line, deployment records, keepers, stage-demo, smoke test
frontend/              Vite + React app (CIP-30 via Mesh BrowserWallet), the landing page and brand sheet (landing/), the brand's tokens, mark and fonts (brand/), the /api/build function (src/api/)
devnet/                Yaci DevKit devnet for the integration tests
spec/verdict.md        protocol specification: rules, case table, invariants, limitations
formal/                SMT model of the accountant's arithmetic and its z3 proofs (just prove)
deployments/           preprod records (the generated tables are built from them) and practice mode's snapshot
reports/               attack report, live attack checks, transaction budgets, the 2026-12-11 review and its proofs, the 2026-12-12 review
docs/                  preprod evidence, command line, tests, the hosted keeper, the build API, the pitch deck (PDF)
scripts/               table and report generators, the review-proof runner
```

Two notes:
- **`AGENTS.md` and `CLAUDE.md`** are the cardano-init scaffold's files, kept byte-identical on purpose. They describe the scaffold's gift-card example, which this project replaced; this README and the spec describe Verdict.
- **The frontend imports the off-chain SDK's source directly** (the `verdict-off-chain` alias in [`frontend/vite.config.ts`](frontend/vite.config.ts) points at `off-chain/src/verdict`). That keeps one implementation of the transaction rules, shared by the command line, the keepers and the app, so the browser builds its transactions with the same code the tests run. The app also reads the records in `deployments/` and the attack report in `reports/` as data files. Both depart from the scaffold's rule that components talk only through `blueprint/` and `.env`.

## Friction log

[`FRICTION.md`](FRICTION.md) records the problems we actually hit with cardano-init, ContractsLibrary, Mesh and Yaci DevKit during the build, with workarounds.

## License

Apache-2.0.
