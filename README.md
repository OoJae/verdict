# Verdict

**Conditional-token markets for Cardano, built on ContractsLibrary.** Lock collateral and receive a YES and a NO token. A complete set redeems for its collateral at any time until the claim deadline. After resolution, the winning side redeems for the full unit. Resolution is any Cardano `Credential` behind a public challenge window, with a guardian veto and a timeout.

**Try it on preprod: [verdict-cardano.vercel.app](https://verdict-cardano.vercel.app).** Nothing to install; three markets are open for trading (see [Markets to trade now](#markets-to-trade-now)). To trade, connect a CIP-30 wallet set to preprod.

## Team

- **OoJae** ([github.com/OoJae](https://github.com/OoJae)): design, on-chain, off-chain, frontend.

## Overview

Prediction and event markets need two things that are hard to get right on a UTxO chain: collateral that is always solvent, and resolution that one party cannot quietly capture. Verdict provides both as a settlement layer that other applications can build on.

- **Conditional tokens.**
  - `unit` of collateral mints 1 YES + 1 NO.
  - A complete set burns back for `unit` at any time before the claim deadline.
  - After resolution, the winning token pays `unit` and the losing token pays nothing. A Void market or a timeout pays `unit / 2` per token.
  - YES and NO are ordinary native tokens, so any wallet, DEX or order book can trade them. Price discovery happens outside the protocol.
- **One conservation equation.**
  - Every position mint, burn, redemption, merge and sweep runs through a single withdraw-0 **accountant** in the `pool` validator.
  - The accountant checks one collateral equation per market per transaction, following a 10-row case table, plus separate sweep and pure-burn modes (rules K1–K17). See [`spec/verdict.md`](spec/verdict.md).
- **Resolution as a credential.**
  - The resolver is any `Credential`: a key, a native multisig, the `committee` M-of-N script, or a DAO effect script.
  - A proposal becomes final by time alone, after a public challenge window. No finalize transaction is needed.
  - A native-script **guardian**, snapshotted into each market at creation, can veto a proposal and then arbitrate. If the guardian does not arbitrate in time, the market resolves Void. If nobody proposes before the timeout, holders claim `unit / 2` per token.
- **Honest exit.**
  - Burning complete sets and redeeming after resolution never read the governed configuration.
  - Pausing the protocol or closing its Settings can stop new markets and new mints, but never an exit.
- **Fees.** Mint fees and unclaimed collateral accrue in the pools. After the claim deadline they are swept, split between the protocol and the market creator by an on-chain rule.
- **Trading.** An on-chain limit-order venue (`order`) quotes YES and NO against the collateral. "Buy YES" is one signature: the SDK compares filling the YES asks with minting a set and selling the NO into the bids, and takes the cheaper route.
- **Resolution by a DAO poll.** A market can name a ContractsLibrary DAO as its resolver. Stakers vote in a poll whose options are the market's three outcomes, and the transaction that ends the poll also proposes the winner on the market. The challenge window and the guardian still apply. A market on preprod has been resolved this way, from its creation to the winners' redemption. See [Resolution by a DAO poll](#resolution-by-a-dao-poll).
- **Resolution by an attestor group.** A market can name a group of `n` attestors as its resolver, any `t` of whom must agree. Their partial BLS signatures combine into one signature that the chain checks with one pairing, whatever `t` and `n` are. Anyone can open such a market from the app's Create page, signing alone. Two markets on preprod have been resolved by a 3-of-5 group, one of them opened through the Create page's code. See [Resolution by an attestor group](#resolution-by-an-attestor-group).
- **Resolution as a service.** Each market commits to a question document: title, rules, sources and a void rule. A resolver keeper proposes from those sources and attaches its evidence to the transaction. An independent guardian keeper recomputes the answer and vetoes a wrong proposal. The frontend re-checks a resolution in the browser.

Verdict implements the conditional-token design that ContractsLibrary explored and planned to build (issues #7 and #26; the team's own `26-implement-conditional-token-settlement-prediction-market` branch holds validators whose bodies return `True`). It uses the library's Settings, authorization, withdraw-zero, smart-wallet M-of-N and DAO utilities. Where it writes a check by hand instead, the [ContractsLibrary table](#how-contractslibrary-is-used) says why. [What it answers from the exploration](#what-it-answers-from-the-exploration) lists which of the exploration's open questions Verdict settles and which stay open.

## What it answers from the exploration

ContractsLibrary's [conditional-token exploration](https://github.com/input-output-hk/contracts-library/blob/main/docs/prediction-market-conditional-token/exploration.md) lists four risks and five open questions. This is where Verdict stands on each.

| Item in the exploration | In Verdict | Status |
|---|---|---|
| Double satisfaction on the payout path (High) | Every fee and sweep output carries a `(market, role)` tag; an order's continuation names the input it continues (`prev_input`); a returned dispute bond names its bond | Settled, with must-reject tests |
| Position fabrication (High) | Positions mint only against the market's authentic beacon, while it is Open and before the cutoff (K1, K11) | Settled |
| Stuck funds when no resolution comes | Timeout pays half a unit per token; the residual is swept after the claim deadline. Pools snapshot the market's terms, so retiring the market can never lock a pool | Settled |
| Composability: assert only your own UTxOs | Validators check their own UTxOs, with three stated exceptions: one market per accountant transaction, and exactly one proposal per attestor or DAO-effect transaction (each closes a double-satisfaction route; spec §7) | Mostly; exceptions stated |
| Q-SCOPE-1: binary or categorical | Binary. Multi-outcome questions would be linked binary markets, as the exploration suggests | Open |
| Q-ORACLE-1: what makes the resolver honest and on time | Resolvers are pluggable credentials (a key with published evidence, a DAO poll, a 3-of-5 attestor group), with a public challenge window and a timeout. The `dispute` guardian lets any holder challenge a proposal by locking a bond, decided by an arbiter, with a forfeited bond going to the Cardano treasury. No bond or slashing on the resolver itself | Partly answered |
| Q-DISPUTE-1: an optimistic resolution window | Yes: a proposal becomes final by time alone after the challenge window, unless vetoed; a vetoed market is decided by the guardian or lapses to Void | Settled |
| Q-LIFECYCLE-1: cancelling a market with no positions | Not built. A market with no positions simply times out; its creator retires it after the claim deadline | Open |
| Q-FEES-1: fees, and the resolver's incentive | A mint fee and a creation fee, and a creator/protocol split of the residual, all governed within on-chain bounds. Resolvers are not paid by the protocol | Fees settled; resolver pay open |

YES and NO are plain native tokens rather than CIP-113 programmable tokens, so any wallet, DEX or order book can hold and trade them without the CIP-113 machinery.

> **Status:** not audited. ContractsLibrary is a 0.x preview and is not audited either. Verdict runs on preprod and on a local devnet only. `tUSD` is a test token.

## Business model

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
- Resolution as a service: an attestor group or a DAO poll can be offered to other applications, which require its `Credential` the way a market does. Pricing that service is an off-chain agreement; the validators do not enforce it.

**Context** (DefiLlama, Dec 11, 2026): prediction-market protocols hold about $305M across all chains, and the one listed on Cardano holds under $1K. Cardano DeFi holds $37.6M and Cardano stablecoins $55.6M. Stablecoin collateral such as USDCx is an entry in the governed collateral allow-list, not a code change.

## Quick start

**Requirements:**
- [just](https://just.systems)
- Node 22 or later
- [Aiken](https://aiken-lang.org) v1.1.24
- For the devnet tests, [Yaci DevKit](https://devkit.yaci.xyz) 0.12.0 (`npm i -g @bloxbean/yaci-devkit@0.12.0`; Linux x64 or macOS arm64) with ports 8080, 10000 and 3001 free

```bash
just build                               # on-chain first (writes blueprint/plutus.json), then off-chain and the frontend
just test                                # Aiken tests, off-chain unit + emulator tests, frontend tests, devnet integration
CARDANO_INIT_REQUIRE_DEVNET=1 just test  # same, but fail instead of skipping when no devnet can start
just budget                              # re-measure each transaction's size and execution units (see Transaction budgets)
just clean
```

The first devnet run downloads Yaci DevKit's components (about 1.5 GB), which can take a while. See [`FRICTION.md`](FRICTION.md).

### Frontend against preprod

```bash
cp frontend/.env.example frontend/.env   # optional: put a provider URL or key here
just frontend                            # http://localhost:5173
```

The app works without a key through a local Koios proxy. Keyless Koios allows about 5,000 requests a day from one IP address. The app batches and shares its reads, refreshes every 20 s, backs off when the provider fails and stops reading while its tab is hidden, but a long session can still reach that limit. For a long session, use any of these:
- paste a Demeter Blockfrost-compatible URL (`https://<key>.cardano-preprod.blockfrost-m1.dmtr.host/api/v0`), a Blockfrost preprod project id or a Koios token into **Settings** in the app;
- set `VITE_BLOCKFROST_URL`, `VITE_BLOCKFROST_PROJECT_ID` or `VITE_KOIOS_TOKEN` in `frontend/.env`.

The hosted copy is the same build. It reads the chain through a small same-origin proxy ([`frontend/chain-proxy.mjs`](frontend/chain-proxy.mjs)) that forwards only the endpoints the app uses and keeps any provider key on the server. The host may share identical reads between visitors for 3 seconds, and scripts, which never change, for a day. [`frontend/scripts/vercel-output.mjs`](frontend/scripts/vercel-output.mjs) packs it for Vercel, and `npm start` in `frontend/` serves it anywhere Node runs.

Connect a CIP-30 wallet (Lace, Eternl, …) on **preprod** with collateral set, use the tUSD faucet on the Protocol page, then mint, burn and redeem. The **Create** page opens your own ADA/USD market, resolved by the attestor group: one transaction, signed by you alone.

### Command line (preprod)

Put `MNEMONIC` and a provider (`DEMETER_URL`, `KOIOS_TOKEN` or `BLOCKFROST_PROJECT_ID`) in `off-chain/.env.local`. See [`off-chain/.env.example`](off-chain/.env.example). The commands that only read (`markets`, `stats`, `orders`, `dao-polls`, and `smoke` without `--tx`) run without `MNEMONIC`. Then run the commands from `off-chain/`:

```bash
just markets                                    # list markets and their phase
just stats                                      # markets by phase and resolver, collateral locked, live orders (--json)
just smoke --tx                                 # compare the deployment with its records, then mint and burn a set
just faucet 100000000 --to alice                # tUSD (6 decimals)
just market-create "Will ADA/USD close above 1.00 on 2026-12-31?" --trading 1h --resolution 1h --claim 2h
just market-mint <market-id> 5 --as alice
just market-propose <market-id> yes --as resolver
just market-redeem <market-id> --as alice

just mm-quote <market-id> --mid 0.6 --spread 0.04 --size 10   # market maker: YES and NO bids and asks
just orders <market-id>                                       # the YES and NO books
just buy <market-id> yes 2 --max-price 0.65 --as alice        # cheaper of the asks and mint-and-sell-NO
just sell <market-id> yes 1 --as alice

just resolver-run --dry-run                     # what the resolver would propose, from the question's sources
just guardian-watch --veto --arbitrate --every 1m

just dao-stake 100 --as alice                   # a VGOV stake position (the deployer's key mints the VGOV)
just market-create --doc question.json --dao    # the market's resolver is the DAO
just dao-poll <market-id> --as creator          # open and accept a poll on it
just dao-vote <market-id> yes --as alice
just dao-advance --every 1m                     # end voting, tally, then end the poll + propose its winner

just market-create --ada-usd 0.13 --attestor    # the market's resolver is the 3-of-5 attestor group
just attest-sign <market-id> yes --signers 1,3,5   # each attestor's partial signature and the combined one
just attestor-run --dry-run                     # each attestor's own answer; t that agree propose (finds questions of
                                                # markets opened elsewhere in their transactions' CIP-20 messages)

just collateral-allow usdcx                     # the committee allows a stablecoin: propose, then rerun to apply
just market-create --ada-usd 0.13 --attestor --collateral usdcx   # a market that settles in it
```

Each role (deployer, creator, resolver, guardians g1–g3, committee c1–c3, alice, bob, …) is an account index of the one mnemonic.

## Preprod deployment

Source: [`deployments/preprod.json`](deployments/preprod.json). This table is generated by `node scripts/gen-readme.mjs`.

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

Preprod parameters:

| Parameter | Value |
|---|---|
| Guardian | 2-of-3 |
| Committee | 2-of-3 |
| S_C admin | 2-of-3 |
| Mint fee | 50 bps |
| Creator share of the residual | 30% |
| Creation fee | 2 tADA |
| Challenge window | 15 min |
| Settings `apply_delay` | 5 min |
| Window floors | 5 min challenge, 15 min claim, 5 min trading/resolution |

On preprod, all guardian, committee and admin keys are held by one operator. The M-of-N structure is real; the independence of the signers is not.

Every reference script sits at `reference_vault`, a script that always fails, so no key (ours included) can remove or replace one.

## Staged markets on preprod

`just stage-demo` (a keeper in [`off-chain/src/stage-demo.ts`](off-chain/src/stage-demo.ts)) staged one market in each phase of the lifecycle on preprod. Every market asks whether ADA/USD is at or above a threshold at a given minute, and resolves from public Kraken and Coinbase candles. The rows below are generated from [`deployments/preprod.stage.json`](deployments/preprod.stage.json). The question documents are in [`deployments/preprod.questions.json`](deployments/preprod.questions.json).

<!-- staged:begin -->
| Market | Phase | Question | Observed (Kraken / Coinbase) | Resolution | Transactions |
|---|---|---|---|---|---|
| **M-FINAL** `a42638fd48…` | Final: the proposal stood | Will ADA/USD be at or above 0.1248 USD at 2026-12-11 11:49 UTC? | 0.125488 / 0.12546 → Yes | proposed Yes | [create](https://preprod.cardanoscan.io/transaction/fcb383c28f87fd152b63f9b17de6e0576b2227bc99c99b3882e540a57338dff5) · [propose](https://preprod.cardanoscan.io/transaction/dd385f10168457f0a4bff5682f5b3f13fabdb37f9c16abcab7ac06e81d480a41) · [redeem](https://preprod.cardanoscan.io/transaction/8aaaedcc5ffff8af7e0446a42ee0043e488b70d53250d913a9738ba7b68d519d) |
| **M-VOID** `527eb457cd…` | Void: vetoed, never decided | Will ADA/USD be at or above 0.1258 USD at 2026-12-11 11:49 UTC? | 0.125488 / 0.12546 → No | proposed Yes | [create](https://preprod.cardanoscan.io/transaction/c15ec80f4ef1880bdb2eabbd567254a25a991022bea01cf9ef2b770e694b4b4b) · [propose](https://preprod.cardanoscan.io/transaction/433e03ebc98a8549065ee5ebd89818985d9cc87f5dfafc9d6c2c9e08563e1360) · [veto](https://preprod.cardanoscan.io/transaction/2d07c483de3ce740454ae441ece0ec1d180032bed504c1de695b4274ad56f1c1) · [redeem](https://preprod.cardanoscan.io/transaction/242e97bec543a51be45dd41f97c33d14d4443f3dc3e74d5454d63a38e244e65c) |
| **M-ARB** `dc6435fc2c…` | Decided by the guardian | Will ADA/USD be at or above 0.1262 USD at 2026-12-11 11:49 UTC? | 0.125488 / 0.12546 → No | proposed Yes, decided No | [create](https://preprod.cardanoscan.io/transaction/d975fa510ddbe7118d04b2e24b9843a6203c82f27247c765ce9392f955570b4c) · [propose](https://preprod.cardanoscan.io/transaction/234d5f08438d1c3fa4d16c5137355dddaf6e6074d51ff9225d3a3f029ddc45f3) · [veto](https://preprod.cardanoscan.io/transaction/889c89fb4776e74d28d57fc5d18890d16346b3db7383e0c1bf09e193048ccad2) · [decide](https://preprod.cardanoscan.io/transaction/a80a04da470807e561907508622f986347fbcf65baedba04ab5aa6b80c0d51a9) · [redeem](https://preprod.cardanoscan.io/transaction/9693148d52dc14ff63f496069c8602bcdc2a0c83a05fd8eff869f4d74291e37f) |
| **M-TIMEOUT** `5c255a0cb1…` | Timed out: ½ per token | Will ADA/USD be at or above 0.1257 USD at 2026-12-11 11:49 UTC? | — | — | [create](https://preprod.cardanoscan.io/transaction/2ac18cd0377904ecad481320bc4a36458e9168b0e2ac2f12b6b20a8de91c58d0) · [redeem](https://preprod.cardanoscan.io/transaction/990087849deee7effcd24646cfb6bef2893a219d5cbeb999611c44c5da9f58b6) |
| **M-SWEPT** `56efb97246…` | Swept and retired | Will ADA/USD be at or above 0.1252 USD at 2026-12-11 11:49 UTC? | 0.125488 / 0.12546 → Yes | proposed Yes | [create](https://preprod.cardanoscan.io/transaction/89bf081fa9642606fd3ea4c9693ddd3ee1f7d19bf8366d80d00bf7d46f391a29) · [propose](https://preprod.cardanoscan.io/transaction/814209a267529311a5e361e9413398e0258537027f3f959bb9af4648b101b057) · [redeem](https://preprod.cardanoscan.io/transaction/3d2ce21ca763bfd798cc46117e10fe4b42db22355a4a77d6f98064729fa665ef) · [sweep](https://preprod.cardanoscan.io/transaction/ad8c9b1ce2c646fd0274eb1314a76534ee2e18e7e011fc5bbf09155e6218b4b8) · [retire](https://preprod.cardanoscan.io/transaction/7171232dcd1c4480b92617c2888688896300a151f344578e35f6cd8ec940aa3c) · [sweep rest](https://preprod.cardanoscan.io/transaction/1c1b2aa781cee4de5dcad06134accbd8b9e8d6a8dd5c03c8db1e1add8b2900c5) |
| **M-OPEN** `9962d97c59…` | Trading (24 h challenge window) | Will ADA/USD be at or above 0.1300 USD at 2026-12-31 00:00 UTC? | — | — | [create](https://preprod.cardanoscan.io/transaction/a4dd0485a116609c3aef21f33a6c092a0578964d388c0289c1b67319ba4a6ca6) |
| **M-CLOSED** `2bfdfc02d9…` | Trading closed (24 h challenge window) | Will ADA/USD be at or above 0.1200 USD at 2026-12-16 00:00 UTC? | — | — | [create](https://preprod.cardanoscan.io/transaction/89bd7c0a29e49a159eb7f689ff658085a582c73ca06452613bf69625207cc14f) |

| Governance and exits while paused | Transaction |
|---|---|
| Committee proposes a 24 h challenge window | [ed6efddd13…](https://preprod.cardanoscan.io/transaction/ed6efddd1385322e5163f270e7f37ef6a02c6dc84255ec09dff79839d5208f07) |
| Committee applies it after the delay | [bbebd132b4…](https://preprod.cardanoscan.io/transaction/bbebd132b4010c279cd2f1adf7998d48245e74fef8ba48a9980381d4b3248548) |
| Committee proposes pausing S_M (15 min window restored) | [b63b96ffb3…](https://preprod.cardanoscan.io/transaction/b63b96ffb36a8109d5e9667cf5acbff686f84514d41b308558f614a2ae3e4e5e) |
| Committee applies the pause | [7ec21c4f4b…](https://preprod.cardanoscan.io/transaction/7ec21c4f4bcd7955db55efb2bdd6539fe1e307328bd1bf45a805fe85f814e709) |
| Committee proposes unpausing | [5a72d7376a…](https://preprod.cardanoscan.io/transaction/5a72d7376ace1fbe48dc73e4d88256d98f993a48c3b7e4d4eaf2c5280788758c) |
| Committee applies the unpause | [ae31ea76a1…](https://preprod.cardanoscan.io/transaction/ae31ea76a181bd7df6dbd45a0132bb96f815adc26fdec52a0cfdce28dc3cf55e) |
| Burn of a complete set while S_M is paused | [8a608e3532…](https://preprod.cardanoscan.io/transaction/8a608e35326f295f1bf3c6277f3cd99592d281e4a554b5caac30f47005201634) |
| Redemption while S_M is paused | [990087849d…](https://preprod.cardanoscan.io/transaction/990087849deee7effcd24646cfb6bef2893a219d5cbeb999611c44c5da9f58b6) |
<!-- staged:end -->

### Markets to trade now

Three markets stay open for trading past 15 December, one for each kind of resolver. Each has a market maker's YES and NO bids and asks, up to 10 tokens each, good until its cutoff unless filled. A fourth takes USDCx instead of tUSD; its book is empty.

| Market | Resolver | Question | Trading until (UTC) | Transactions |
|---|---|---|---|---|
| `9962d97c59…` (M-OPEN) | a resolver key | Will ADA/USD be at or above 0.1300 USD at 2026-12-31 00:00 UTC? | 2026-12-30 00:00 | [create](https://preprod.cardanoscan.io/transaction/a4dd0485a116609c3aef21f33a6c092a0578964d388c0289c1b67319ba4a6ca6) · [quote](https://preprod.cardanoscan.io/transaction/9bc178705937858aa77e49fc3ab5d495e92eb5a745d7a4e420495cb2e36c623b) |
| `3893060c04…` | the 3-of-5 attestor group | Will ADA/USD be at or above 0.1250 USD at 2026-12-17 00:54 UTC? | 2026-12-17 00:54 | [create](https://preprod.cardanoscan.io/transaction/0372c1be5d8580e17c4f626c43eb61a0930a3c0aef160c823af3ebf42dc94614) · [quote](https://preprod.cardanoscan.io/transaction/fda97db286c9edb77e8d50d8265b6f74175660f627a3502987d627485b9800ef) |
| `cb93b7463a…` | a DAO poll | Will ADA/USD be at or above 0.1300 USD at 2026-12-17 00:56 UTC? | 2026-12-17 00:56 | [create](https://preprod.cardanoscan.io/transaction/9504c7d1c72567cea0e5576cf5b215710b11925859fede9d072ecdd6e607bf6b) · [quote](https://preprod.cardanoscan.io/transaction/67400b443551d7f8c81dcc6a8ec4478944d8009f2a05f9a825bf88b6186308d0) |
| `cfe756cebe…`, in USDCx | the 3-of-5 attestor group | Will ADA/USD be at or above 0.1270 USD at 2026-12-17 01:55 UTC? | 2026-12-17 01:55 | [create](https://preprod.cardanoscan.io/transaction/abeaa91d9a1e15a6610c909196aa8ec2bb222975db1ab2059a6f3773c704ee0f) |

**A second stablecoin.** Collateral is a list in the market config, so adding one is a committee decision, not a new contract. On 12 December the committee (2 of 3) [proposed](https://preprod.cardanoscan.io/transaction/467ee83943a470dadf23e0d088dfa0e424ee3481382d49163749f16dd6b1c078) and, after the 5-minute delay, [allowed](https://preprod.cardanoscan.io/transaction/65f34b4c454c162f7581ec412e5a1ad6f76b77440030f8fb0f6a7d74edb89292) USDCx, the asset Circle [lists for Cardano Preprod](https://developers.circle.com/xreserve/references/supported-blockchains-and-domains) (`31dde3db…b0bf66.USDCx`). A market settles in the collateral it was created with, and an order priced in anything else is not in its book. Test E13 runs a USDCx market from that committee decision through to redemption.

### The venue and the keepers, live

These ran on preprod with the commands shown, after staging. M-OPEN keeps its book open until its cutoff, so anyone can trade against it in the app.

| Step | Command | Transaction |
|---|---|---|
| The market maker quotes M-OPEN: YES 0.33 / 0.37 and NO 0.63 / 0.67, 10 each, four orders in one transaction | `just mm-quote <M-OPEN> --mid 0.35 --spread 0.04 --size 10 --as mm` | [`9bc1787059…`](https://preprod.cardanoscan.io/transaction/9bc178705937858aa77e49fc3ab5d495e92eb5a745d7a4e420495cb2e36c623b) |
| Bob bids 0.66 for 3 NO | `just order-place <M-OPEN> no bid 3 0.66 --as bob` | [`836eacca58…`](https://preprod.cardanoscan.io/transaction/836eacca585a19d6079e228a24efd107f4ff36243f3395faad533855cc2b075b) |
| Alice buys 3 YES in one signature. The router mints 3 sets and sells the NO into Bob's bid: 1.035 tUSD, against 1.11 from the asks | `just buy <M-OPEN> yes 3 --max-price 0.37 --as alice` | [`4e09f1bd38…`](https://preprod.cardanoscan.io/transaction/4e09f1bd3816bf5a8a3a58aaed9117f77927886d996c57664187ab191d8b0d67) |
| Alice sells 2 NO into the market maker's bid, a partial fill. The continuation is tagged with the order it replaces | `just sell <M-OPEN> no 2 --min-price 0.6 --as alice` | [`dddd50f5de…`](https://preprod.cardanoscan.io/transaction/dddd50f5ded6d75fccf513587bfdf327ab819aed10a9b52ea1d6971d100a742f) |
| Bob collects his filled order: 3 NO | `just order-cancel <order> --as bob` | [`d45077e44c…`](https://preprod.cardanoscan.io/transaction/d45077e44c33c39a78448ef0c688a21de2d7275a87d5a66d79e6210d3f7f8941) |
| M-KEEPER is created with the standard ADA/USD question, observed at its cutoff | `just market-create --ada-usd 0.1250 --trading 20m --resolution 30m --claim 90d --unit 1000000` | [`2665980203…`](https://preprod.cardanoscan.io/transaction/26659802039cd5b67284e8c735bf6ba557fdb294b9fdfb4aff3796ae32482a9a) |
| Alice mints 5 sets and Bob 3 on M-KEEPER | `just market-mint <M-KEEPER> 5 --as alice`, then `3 --as bob` | [`00f6b0398c…`](https://preprod.cardanoscan.io/transaction/00f6b0398c8d6a0319ecf17e189d0c07dbc171d11fa227e2d6e90cf7f92c58af), [`8e10f0466e…`](https://preprod.cardanoscan.io/transaction/8e10f0466e64d6a19a6d5148804a7d75272a8411e2c0f26aed8b83953c1d27da) |
| At the cutoff the resolver keeper fetches both sources and proposes Yes: Kraken 0.125026, Coinbase 0.12506, mean 0.125043 ≥ 0.1250. The proposal's CIP-20 message carries the evidence, and the app's "Check the resolution" recomputes it and shows a match | `just resolver-run --every 1m` | [`e16960e0e1…`](https://preprod.cardanoscan.io/transaction/e16960e0e1415762dd3ea6a2a9550bd32217ea4b0015c84c823aa4f2d1e3a21c) |
| The guardian keeper fetches the same sources, agrees, and so submits nothing | `just guardian-watch --veto` | none |
| After the 15-minute challenge window, with no transaction to finalize, Alice redeems 5 YES for 5 tUSD and Bob 3 YES for 3 tUSD. Their NO tokens are burned with them | `just market-redeem <M-KEEPER> --as alice` | [`0548256e0b…`](https://preprod.cardanoscan.io/transaction/0548256e0be14c21c83b8a33bb99eaedcd601f1a54cb23aeab1fd4c4474b9162), [`a917d7ca6d…`](https://preprod.cardanoscan.io/transaction/a917d7ca6d8b7f011ef5c9f98dd90497fbe4a8cd621c52d97725ada2f8809d3a) |
<!-- keeper-rows -->

## Trading: the L1 order venue

[`order.ak`](on-chain/validators/order.ak) is a ratio-fill limit order:
- The datum holds `owner`, `offer`, `ask`, a price `price_num / price_den` (ask units per offer unit), `min_fill`, an optional `valid_until` and `prev_input`.
- **Fill** may take part or all of the offer. Its continuation output must sit at the same address with no reference script. It must hold exactly the order's assets minus what was taken plus what was paid, and its datum must name the spent order in `prev_input`. Tagging the continuation with its order means two orders can never be satisfied by one output.
- The price must be positive, and the payment must meet it: `paid × den ≥ taken × num`. So a fill can never take the proceeds of earlier fills. Each fill takes at least `min_fill`, or everything left. Orders expire at `valid_until`.
- **Cancel** needs the owner's authorization through ContractsLibrary's `is_authorized`, so a key, a native multisig or a script credential can own an order.

**What the SDK checks.** The validator knows nothing about markets. A "YES" token minted by some other policy can be offered just as well, so the SDK reads only orders whose tokens are the exact pool policy and market id and whose collateral is the exact asset class. The must-reject suite shows a look-alike order that fills on chain but never reaches the book. When placing an order, the SDK also refuses owners that could never cancel, and caps a position order's expiry at the market's cutoff.

**One-signature trades.** `buyParts` and `sellParts` in [`off-chain/src/verdict/parts.ts`](off-chain/src/verdict/parts.ts) compare two routes:
- the book: fill the asks, or sell into the bids;
- the mint: mint complete sets and sell the other side, or buy the other side and burn sets.

The cost of each route includes the mint fee and the ADA left in outputs. The cheaper route is built as one transaction with one signature. A market maker quotes both sides with `just mm-quote`.

## Resolution as a service

A market's `question_hash` is the SHA-256 of its question. A question is plain text, or a document `{title, description, sources, voidRule}` hashed as canonical JSON. The rules a resolver must follow are therefore committed on chain when the market is created. The documents are published in `deployments/<network>.questions.json`, and the frontend shows a document only if it reproduces the market's hash.

**The ADA/USD rule** ([`off-chain/src/verdict/resolution.ts`](off-chain/src/verdict/resolution.ts)):
- Take the mean of the Kraken and Coinbase closes of the latest 1-minute candle that opens in the ten minutes before the observation time.
- **Void** if either close is missing, or if the two differ by more than 0.5% of the lower one.
- Otherwise **Yes** if the mean is at or above the threshold.
- The rule is computed in exact decimal arithmetic.

**Keepers** ([`off-chain/src/keepers/watch.ts`](off-chain/src/keepers/watch.ts)):
- `just resolver-run` proposes the answer on every open market the resolver key serves, once the observation time has passed. The transaction carries its evidence (both closes, the threshold and the observation time) as a CIP-20 message.
- `just guardian-watch` fetches the sources itself and checks every live proposal against its own answer. With `--veto` it vetoes a proposal that differs, inside the challenge window. With `--arbitrate` it decides a disputed market.
- Neither keeper trusts the other.
- In the frontend, **Check the resolution** re-fetches both sources in the browser and compares them with the proposal and its evidence. Kraken serves 1-minute candles for only about 12 hours, so for older markets the check compares the Coinbase close and the stated evidence.

The full procedure is in [`spec/verdict.md` §8](spec/verdict.md#8-resolution-as-a-service-off-chain-procedure).

## Resolution by a DAO poll

A market can be resolved by a poll of a ContractsLibrary DAO, with no resolver key at all. This uses the DAO the library ships (its `stake`, `proposal` and `vote` validators and its Settings) unchanged. Verdict adds one small validator, [`resolve_effect`](on-chain/validators/resolve_effect.ak), that plugs the DAO's "execute the winner" step into the market's resolver credential.

**How it fits together.**
- A DAO-resolved market's resolver is `PerOutcome { yes, no, void }`. Each credential is an instance of `resolve_effect(proposal_policy, outcome_policy, market_id, side)`, so it is bound to this DAO, this market and one side. `market-create --dao` registers the three instances in the creation transaction.
- A poll on the market lists the three hashes as its options. Stakers vote their whole stake.
- After the tally window, one transaction does three things:
  - it ends the poll: the DAO's proposal validator checks that the declared winner matches the tally and burns the poll token;
  - it runs the winning instance as a withdraw-0, which the DAO requires;
  - it proposes that side on the market, with that same withdrawal as the resolver's authorization.
- From there the market behaves like any other: a public challenge window, the guardian's veto, then finality by time.

**What `resolve_effect` checks.**
- The transaction ends exactly one poll, which declared this script the winner (the library's `am_i_the_winner`).
- The transaction proposes exactly one market, this one, on this instance's side.
- The poll is this market's poll (RE4):
  - its options are the market's three effects, in Yes, No, Void order;
  - its draft ends no earlier than the market's `resolve_after`, so voting cannot close until at least the voting length after the event.
- Or, so that a poll can always close, the transaction proposes nothing and the market is only read and can no longer take a proposal: it is already proposed, or its resolution window has passed.

So a poll can only ever propose its winning side on its own market, and only once stakers have had the whole voting stage after the event. The paired tests show the cases that fail:
- another option, or a forged winner;
- a poll about another market, or an effect run without its poll;
- a one-option poll, options out of order, or a poll held before the event;
- a second market proposed alongside.

RE4 and the single-market rule came out of the [2026-12-11 review](reports/review/2026-12-11.md) (R-1, R-6). Markets created before it, including M-DAO below, name the original build (`b6549f52…`) and keep its rules. The app labels them.

The whole path also runs on the TxEmulator, through to the winners' redemption. Ending the poll and proposing take one transaction: 10.7 KB on preprod with the current effects, 9.7 KB with the original build.

**On preprod** the stake token is VGOV, minted by the deployer's key, as a demo distribution. Its Settings are governed by `A_ns`, like the committee's.

<!-- dao:begin -->
| DAO script (ContractsLibrary, from `@contracts-library/meshjs`) | Hash / policy id | Address |
|---|---|---|
| Settings (thresholds and phase lengths; governed by `A_ns`) | `41ef28116500c85f6eace66e1c927ef1fb8ed94dee967c91a95c4f4f` | [`addr_test1wpq772q3v5qvshmw4nnxu8yj0mclhrkefhhfvly349wy7ncwdm40r`](https://preprod.cardanoscan.io/address/addr_test1wpq772q3v5qvshmw4nnxu8yj0mclhrkefhhfvly349wy7ncwdm40r) |
| `stake` (stake positions) | `3a779109275ad93db03613df248780e2354032758fe7a57a544439b9` | [`addr_test1wqa80ygfyaddj0dsxcfa7fy8sr3r2spjwk870ft623zrnwgf4jyn7`](https://preprod.cardanoscan.io/address/addr_test1wqa80ygfyaddj0dsxcfa7fy8sr3r2spjwk870ft623zrnwgf4jyn7) |
| `proposal` (polls; every market's effects are bound to this hash) | `39694e22dc732276f808767a5030ae28698dc67e451e7c4f40120852` | [`addr_test1wqukjn3zm3ejyahcppm855ps4c5xnrwx0ez3ulz0gqfqs5st2yax9`](https://preprod.cardanoscan.io/address/addr_test1wqukjn3zm3ejyahcppm855ps4c5xnrwx0ez3ulz0gqfqs5st2yax9) |
| `vote` (ballots) | `f7c77a3843723f07e443767c82449af3117d2e6bf28745ad9b7f74aa` | [`addr_test1wrmuw73cgder7plygdm8eqjynte3zlfwd0egw3ddndlhf2sm23ys8`](https://preprod.cardanoscan.io/address/addr_test1wrmuw73cgder7plygdm8eqjynte3zlfwd0egw3ddndlhf2sm23ys8) |

| Item | Value |
|---|---|
| Stake token (VGOV, minted by the deployer's key) | `ccb99e670f5002fdabc19e673ec6b89c67e6c1b4e33b21510df712ca56474f56` |
| DAO Settings NFT | `41ef28116500c85f6eace66e1c927ef1fb8ed94dee967c91a95c4f4f73657474696e6773` |
| Thresholds (VGOV) | create 1, accept 1, vote 1; a winner needs at least 150 |
| Phase lengths | draft 2 min, voting 6 min, tally 6 min |
| Settings launch | [`38d3291006…`](https://preprod.cardanoscan.io/transaction/38d3291006af7509ca2a47b117687f7bb16bf8732eb36d6770e6695dce7a9025) |
<!-- dao:end -->

**Live run, original build.** M-DAO was created with `--dao` and resolved by its poll on preprod before RE4. Its resolver names the original effects (`b6549f52…`).

| Step | Command | Transaction |
|---|---|---|
| M-DAO is created with `--dao`. Its resolver is the three `resolve_effect` instances, registered in the same transaction | `just market-create --doc m-dao.json --dao --trading 4m --resolution 45m --claim 90d --unit 1000000` | [`6f26fd8ce2…`](https://preprod.cardanoscan.io/transaction/6f26fd8ce268069c79fa997ff5c354d113bdd0e7915139734e0975400c9adb25) |
| Alice mints 2 sets and Bob 1 | `just market-mint <M-DAO> 2 --as alice`, then `1 --as bob` | [`fe42454d2a…`](https://preprod.cardanoscan.io/transaction/fe42454d2a44274106378a21a536b1b50455872c1edbec2e1525ba1b3a9ad3cd), [`df7489f486…`](https://preprod.cardanoscan.io/transaction/df7489f4860587e2e776eab06c8a51d300e2b782a6f36b9ef444acb6414d6db1) |
| The creator, Alice, Bob and the market maker each open a 100 VGOV stake position. The deployer's key mints the VGOV in the same transaction | `just dao-stake 100 --as alice` | [`788fc8e0e7…`](https://preprod.cardanoscan.io/transaction/788fc8e0e7703a12c6a1c2539147b33a4d781dc3da6b35222550462603116727), [`a3c19c427c…`](https://preprod.cardanoscan.io/transaction/a3c19c427cc196214be87efd5a57f420cd0978b5c1c146be84941262e4a9a4ff), [`db6cb80b2c…`](https://preprod.cardanoscan.io/transaction/db6cb80b2ca8daaf6c59897d0ef9801930abd2811a9fd2a3f31852813affcce1), [`fa16413415…`](https://preprod.cardanoscan.io/transaction/fa1641341512ddfd8506319436e711983a584c2ebd7812b146577ffc3058b1ac) |
| The creator opens a poll on M-DAO, then accepts its draft. Its options are the market's three `resolve_effect` hashes | `just dao-poll <M-DAO> --as creator` | [`7c6fb7651e…`](https://preprod.cardanoscan.io/transaction/7c6fb7651ec74e45fa2a90e434952f7effc6401eb23abeda9068d3a18799fad4), [`38d44c2901…`](https://preprod.cardanoscan.io/transaction/38d44c2901cf82e5cdc1091c6b089522be82ef3af891c3d7f75dc0a779b6782d) |
| Alice and Bob vote Yes and the market maker No: 200 VGOV to 100 | `just dao-vote <M-DAO> yes --as alice` | [`0e8696d3c2…`](https://preprod.cardanoscan.io/transaction/0e8696d3c213fd64e0376ffbd83efd1dbbb54b74e9a60303db06c7d8dac3577f), [`97e1d65f73…`](https://preprod.cardanoscan.io/transaction/97e1d65f730416c35eecdd3269b66935b8e15111e26ef49cfa7f52cfd1b00fb0), [`dd67beffed…`](https://preprod.cardanoscan.io/transaction/dd67beffed75516e9cc51f46d63d752acbe25aa1e5d818a908345d04d329274e) |
| The keeper ends voting, then counts the three ballots | `just dao-advance --every 1m` | [`5420fc1201…`](https://preprod.cardanoscan.io/transaction/5420fc1201ee3b4a5312faaf58c1d4a9f7b3cb098fbad75fc0e43909389ea643), [`1c8513a4c4…`](https://preprod.cardanoscan.io/transaction/1c8513a4c4f415db3d378bc644cfa4059ac52de238f397979d3ccba90b07a266) |
| After the tally window, one transaction ends the poll (the DAO checks the declared winner and burns the poll token), runs the Yes effect as a withdraw-0, and proposes Yes on M-DAO: 9,698 bytes, fee 0.72 tADA | (the same keeper) | [`0912d0286c…`](https://preprod.cardanoscan.io/transaction/0912d0286ca769644b079abc97fe2f80277f019d0ea67a685c1be4fc3dc4dfae) |
| After the 15-minute challenge window, Alice redeems 2 YES for 2 tUSD and Bob 1 YES for 1 tUSD. Their NO tokens are burned with them | `just market-redeem <M-DAO> --as alice` | [`5ba335d18c…`](https://preprod.cardanoscan.io/transaction/5ba335d18c8c4f4cfdeb2ef1d13ec6fd91910239b6112a8be2aae801a63f0d91), [`54c5538eb1…`](https://preprod.cardanoscan.io/transaction/54c5538eb1da1f2d89438fbe31749327a72bdeec2fa57b23a76310b998447499) |

**Live run with RE4.** The same flow on a market created after the fix.

| Step | Command | Transaction |
|---|---|---|
| M-DAO2 asks whether CI passed on commit `205f68a`, the commit that added RE4. It is created with `--dao`; its resolver names the current effects (`6e65c4e4…`). Trading closes, and the event time `resolve_after` falls, at 21:39:51 UTC | `just market-create --doc m-dao2.json --dao --trading 15m --resolution 45m --claim 90d --unit 1000000` | [`08486292ef…`](https://preprod.cardanoscan.io/transaction/08486292efd958f728a9ee425e6d08c6ec2145806f867811b31a87b878b0e2f0) |
| Alice mints 2 sets and Bob 1 | `just market-mint <M-DAO2> 2 --as alice`, then `1 --as bob` | [`b1c1ea25e3…`](https://preprod.cardanoscan.io/transaction/b1c1ea25e37cc0c4933ace5c69377df371fbd5d3bef37ee185c78a90f9675758), [`d204d01d62…`](https://preprod.cardanoscan.io/transaction/d204d01d62811a3c93dadbe249f432c2ba693595086aa805b69a26969525f7b5) |
| At 21:27 the SDK refuses to open a poll: its draft would end before the event. It names the earliest time one can open, 21:33:51 | `just dao-poll <M-DAO2> --as creator` | nothing submitted |
| At 21:34 the creator opens the poll and accepts its draft. The poll starts at 21:38:44, so its draft ends at 21:40:44, after the event (RE4) | `just dao-poll <M-DAO2> --as creator` | [`bcda49aa2e…`](https://preprod.cardanoscan.io/transaction/bcda49aa2e4423510853ad270579971d9605e54ffa56ba642ec65326a58a95ee), [`424894fa65…`](https://preprod.cardanoscan.io/transaction/424894fa656a927578e58c00e62a80253bb90cba4647a11f2746316f4780c23e) |
| After the event, with CI green, Alice and Bob vote Yes and the market maker No: 200 VGOV to 100 | `just dao-vote <M-DAO2> yes --as alice` | [`41f259a9be…`](https://preprod.cardanoscan.io/transaction/41f259a9bebc0706bb5ea0fcf2f9dca6d275c2dade12c67abbfa2e5eecd18072), [`d0f6b593a4…`](https://preprod.cardanoscan.io/transaction/d0f6b593a4bb4eaafc2d0de842f1a2710e4a7e4f708cdf343c446bf4c612ee5f), [`7885b2307d…`](https://preprod.cardanoscan.io/transaction/7885b2307d84aedd31779414a62bf782470e9fab876a97141097d7877c3579c7) |
| The keeper ends voting at 21:48, then counts the three ballots | `just dao-advance --every 1m` | [`011a4a29b9…`](https://preprod.cardanoscan.io/transaction/011a4a29b964a9f74d9f753661b1e94da918cba41f1c5d53b6052c81de871f95), [`7314a05181…`](https://preprod.cardanoscan.io/transaction/7314a0518132884316f941e63b993d6f9b43b4de1dda9a0b1376e7d9c0ec1407) |
| After the tally window, one transaction ends the poll, runs the Yes effect (which now also checks the poll's options and timing) and proposes Yes on M-DAO2: 10,713 bytes, fee 0.79 tADA | (the same keeper) | [`b7e355d2ac…`](https://preprod.cardanoscan.io/transaction/b7e355d2ac739545ab1d9285fcc356a6d90bfbb6c5e7cb416d29c401fc30fa44) |
| After the 15-minute challenge window (final at 22:17:58), Alice redeems 2 YES for 2 tUSD and Bob 1 YES for 1 tUSD. Their NO tokens are burned with them | `just market-redeem <M-DAO2> --as alice` | [`d5fea8c2ed…`](https://preprod.cardanoscan.io/transaction/d5fea8c2edf366f485a3d44d3240867f88664346f09048440982d83262c17709), [`41107454fb…`](https://preprod.cardanoscan.io/transaction/41107454fb224fa9c2c44d9e278bc536a29210fa2bb215607139c092d12018cf) |

## Resolution by an attestor group

A market can be resolved by a group of `n` attestors, any `t` of whom must agree. The group answers with one BLS signature, so the chain does the same work for 3 of 5 as for 30 of 50, and a market's terms name one credential, not a list of keys. Verdict adds one validator, [`bls_attestor`](on-chain/validators/bls_attestor.ak): a withdraw-0 credential that a market names as its resolver like any other.

**How it fits together.**
- The group has one public key: 96 bytes, a compressed BLS12-381 G2 point. Each attestor holds a Shamir share of the group's secret and has its own public key, so its partial signatures can be checked one by one. How the shares are dealt is outside the protocol. On preprod one operator deals them; a distributed key generation would give the group the same kind of key with no dealer.
- To answer, each attestor signs `blake2b_256(network_tag ‖ outcome_policy ‖ market_id ‖ outcome)` with its share. Any `t` partial signatures combine off-chain into the group's signature: the same 48 bytes whichever `t` attestors signed.
- The proposing transaction spends the market with `ProposeResolution` and withdraws 0 from the group's credential, with the signature as the redeemer. From there the market follows the usual path: a public challenge window, the guardian's veto, then finality by time.

**What `bls_attestor` checks.**
- The transaction proposes exactly one market, known by its beacon.
- The signature is the group's, over that market's id and the outcome it proposes, for this deployment's outcome policy and this network.

So one signature proposes one outcome on one market, once: after the proposal the market is no longer `Open`. The paired tests show the cases that fail: 2 of 5 attestors, a single share, another outcome, market, network, deployment or group, and two markets proposed with one signature. The check is one pairing: about 1.15 billion CPU steps and 163,000 memory units, under an eighth of a transaction's budget, whatever `t` and `n` are.

**In the browser.** The market page of an attestor-resolved market reads the proposing transaction, takes the signature from the group's withdrawal and checks it against the group key, with the message rebuilt from the market and the outcome. So anyone can confirm that `t` attestors signed what was proposed, without trusting the operator.

**The keeper.** `just attestor-run` runs each attestor's work separately: each fetches the question's sources itself, computes the answer and would sign only that. When `t` of them have the same answer, their partials combine and the group proposes it, with the evidence in the transaction's message. When no `t` agree, nothing is proposed. If that lasts past the resolution window, the market times out to Void.

<!-- attestor:begin -->
| Item | Value |
|---|---|
| `bls_attestor` credential (withdraw-0) | `3142879605381c067707e109baed88caefa422014c6033bd0989fe9b` |
| Reward address | [`stake_test17qc59pukq5upcpnhqlssnwhd3r9wlfpzq9xxqvaapxylaxck4j3h0`](https://preprod.cardanoscan.io/address/stake_test17qc59pukq5upcpnhqlssnwhd3r9wlfpzq9xxqvaapxylaxck4j3h0) |
| Group | 3 of 5 attestors |
| Network tag (in every signed message) | `verdict-preprod` |
| Group key (96-byte compressed G2) | `a0835d40fa14f4d37839722433594272f69b48ad38a38fd5ad1b4215aecd2ea0c5d6105eda69e9cad651e6b5a836cdbd08258869f4d575d66bb28eb693ae096c89cadd5def2aee2a5fe6013fd0e4b750158c591e43bb821d16167a41150ae574` |
| Attestor 1 public key | `8e97495d0a2838f2…` |
| Attestor 2 public key | `8f48fd0d417c4995…` |
| Attestor 3 public key | `8def61a5707edcef…` |
| Attestor 4 public key | `857cdb5115b9f583…` |
| Attestor 5 public key | `8f9d9931b1ca895e…` |
| Credential registration | [`810693bb8e…`](https://preprod.cardanoscan.io/transaction/810693bb8ef38b5ba92bcbb76b9574584430392bc0696e4e1b7ca93cfc154b1f) |
<!-- attestor:end -->

**Live run.** The market below asked whether ADA/USD would be at or above 0.1240 USD at its cutoff. The 3-of-5 group resolved it on preprod.

| Step | Command | Transaction |
|---|---|---|
| The group is dealt and its credential registered (2 tADA stake deposit) | `just attest-deploy` | [`810693bb8e…`](https://preprod.cardanoscan.io/transaction/810693bb8ef38b5ba92bcbb76b9574584430392bc0696e4e1b7ca93cfc154b1f) |
| M-BLS is created with `--attestor`. Its resolver is the group's credential | `just market-create --ada-usd 0.1240 --attestor --trading 5m --resolution 30m` | [`ea8b4c2866…`](https://preprod.cardanoscan.io/transaction/ea8b4c2866567ac02658c073280b11ea1e02e63794dba81b15bd11603b8e7cc0) |
| Alice mints 3 sets | `just market-mint <M-BLS> 3 --as alice` | [`437898ccae…`](https://preprod.cardanoscan.io/transaction/437898ccae32cb2445341524bda599449d83a0d161876cae1809cfe299ea00e6) |
| After the cutoff, all five attestors fetch the Kraken and Coinbase closes on their own (0.125613 and 0.12561, above 0.1240). Attestors 1, 2 and 3 combine their partials, and the group proposes Yes with that evidence: 3,436 bytes, fee 0.50 tADA; the pairing check took 1.16 billion CPU steps | `just attestor-run` | [`962624f24a…`](https://preprod.cardanoscan.io/transaction/962624f24a729150f66b66d682a76bfde95b8b7760c499cdb457fab9741b4802) |
| The guardian's watch recomputes the answer from the same sources and agrees, so there is no veto | `just guardian-watch` | — |
| After the 15-minute window closes, Alice redeems. Her 3 YES pay 2 tUSD each and her 3 NO pay nothing, so she gets 6 tUSD | `just market-redeem <M-BLS> --as alice` | [`12a20713d7…`](https://preprod.cardanoscan.io/transaction/12a20713d7a5fdd0684bfe577750eb32c788d0f7942acd5776ca9ea8786049d5) |

**Opened from the browser.** The **Create** page opens an attestor-resolved market with one signature, the creator's: the group's credential is a script, so no resolver key consents. The run below used the page's own code (`ChainClient.createMarket`), with the deployer's software wallet standing in for a CIP-30 wallet. The creation transaction's CIP-20 message states the market's terms (`verdict create ada-usd`, the market, its question hash, `threshold 0.1255 at 2026-12-11T18:46:00.000Z`). The question was in no list: the app and both keepers rebuilt it from that message, and used it because its text hashes to the market's `question_hash`.

| Step | Command | Transaction |
|---|---|---|
| A market on "Will ADA/USD be at or above 0.1255 USD at 2026-12-11 18:46 UTC?" is opened by the Create page's code (1,493 bytes, fee 0.35 tADA) | Create page | [`cd4eb44e0d…`](https://preprod.cardanoscan.io/transaction/cd4eb44e0d7aa15078a58bbdd5fe714f83c573b2cb70badb3345a27813ba9eff) |
| Alice mints 2 sets | `just market-mint <id> 2 --as alice` | [`1712195dc9…`](https://preprod.cardanoscan.io/transaction/1712195dc9b9625750da92f6e08e6d6590d1fe27caa2e5bb8e27972f3aefce02) |
| After the cutoff, the attestor keeper finds the question in the creation message. Each attestor reads the closes itself (Kraken 0.125696, Coinbase 0.12572, above 0.1255); attestors 1, 2 and 3 agree, and the group proposes Yes | `just attestor-run` | [`91df3078c2…`](https://preprod.cardanoscan.io/transaction/91df3078c22525896e356cea6f2559b77b4acb77e65bfae50ed4f302ed5ae06c) |
| The guardian's watch rebuilds the same question, recomputes the answer and agrees | `just guardian-watch` | — |
| After the challenge window, Alice redeems: 2 YES at 2 tUSD each, 2 NO at nothing | `just market-redeem <id> --as alice` | [`e1d39fdcdb…`](https://preprod.cardanoscan.io/transaction/e1d39fdcdb8852d8b8d4e492a10634e92235f660dd56ee27c4bb68ccc1157d98) |

## Architecture

```
on-chain/validators/
  outcome.ak           market registry: one-shot beacon, immutable terms, status machine
  pool.ak              collateral vault + YES/NO policy + withdraw-0 accountant (+ publish)
  verdict_settings.ak  ContractsLibrary reference Settings with CF1–CF11 config bounds
  committee.ak         M-of-N credential (ContractsLibrary signed_m_of_n)
  test_usd.ak          preprod/devnet test collateral
  reference_vault.ak   always-fails holder for frozen reference scripts
  order.ak             L1 venue: ratio-fill limit orders tagged with prev_input
  resolve_effect.ak    L2: a ContractsLibrary DAO poll's winning option proposes its side on one market
  bls_attestor.ak      L3: a t-of-n attestor group's BLS signature proposes one market's outcome
on-chain/lib/verdict/  pure modules: types, tokens, phase (time + payouts), config, accountant, venue,
                       attest (the attested message and the pairing check)
off-chain/src/verdict/ SDK: scripts, codec, Mesh 2 part builders, readers, deploy plan,
                       venue routing, question documents, resolution rules, DAO polls,
                       threshold BLS (dealing, partial signing, combining) (browser-safe)
off-chain/src/dao-node.ts    DAO record, deploy, staking, polls, votes and the dao-advance keeper
off-chain/src/attestor-node.ts  attestor record, deploy, signing and the attestor-run keeper
off-chain/src/keepers/ resolver and guardian keepers
off-chain/src/stage-demo.ts  stages the preprod demo markets (a resumable keeper)
frontend/              Vite + React dApp (CIP-30 via Mesh BrowserWallet)
spec/verdict.md        protocol specification: rules, case table, invariants, limitations
```

**Lifecycle:**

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

## Security model

The full rule set is in [`spec/verdict.md`](spec/verdict.md).

**Solvency.** Until the claim deadline, the pools for a market hold at least `unit × max(YES supply, NO supply)` while the outcome is pending, and at least the exact payout liability once it is final. Mints must add `k × unit` plus the fee. Burns and redemptions may remove at most what they pay out.

**Exits.** Burning complete sets and redeeming never depend on the admin, the resolver or Settings.

**Authenticity checks:**
- Positions can only be minted against an authentic market beacon.
- Collateral is counted by its exact asset class.
- Pool outputs must be clean: the exact address, the canonical datum, no reference script, and only the collateral asset.
- Fee and sweep outputs carry `(market, role)` tags, so one output cannot satisfy two obligations.

**Roles.**
- Every resolver must differ from the guardian, and neither may be the outcome script. Resolvers, the guardian and the creator are checked to be well-formed. A creator may name itself as resolver.
- Every resolver key co-signs market creation, which rules out markets with dead keys.
- The pool's own credential can never hold a market role in a market with positions (K16, checked when minting): anyone can satisfy it with a pure burn.

**Inherited trust.**
- The resolver is trusted, within the challenge window and the guardian's veto.
- A guardian majority can misdecide a disputed market. Once any proposal exists, the guardian alone can veto it and arbitrate any outcome.
- Any `t` attestors of a group can sign any outcome, within the challenge window and the guardian's veto. Fewer than `t` learn nothing about the group's key.
- A real stablecoin issuer can freeze pool assets.

These limits are stated in full in [`spec/verdict.md` §7](spec/verdict.md#7-known-limitations-and-inherited-trust).

**Review.** The author reviewed the deployed validators on 2026-12-11 in three adversarial passes (kernel, resolvers, composition). The results are in [`reports/review/2026-12-11.md`](reports/review/2026-12-11.md). This is the author's own review, not an audit. There were no critical or high findings:
- **Two medium.** A DAO poll was not bound to its market's options or event time; this is fixed on-chain in `resolve_effect` (RE4). The off-chain sweeper trusted a planted pool datum; this is fixed in the SDK.
- **Three low and nine informational.** Each is fixed in the SDK or stated in §7.

Each finding that a transaction can show is an Aiken proof test. `just review-proofs` reruns all 40 tests (21 proofs of findings, 17 controls showing an attack is refused, and 2 that only check the fixtures compile) against the current code, and CI runs it on every push: the four proofs of findings fixed on-chain must be refused, and the rest must behave as recorded.

## How ContractsLibrary is used

| Library piece | Where |
|---|---|
| `settings/reference.reference_spend` / `reference_mint` | The body of `verdict_settings`, with Verdict's config-bounds predicate. Out-of-bounds configs are rejected at Launch, Propose and Apply |
| `settings/utils.get_settings_datum` | Read only by CreateMarket and position mints, never by exits |
| Library `settings` validator (from `@contracts-library/meshjs`) | S_C, holding the committee's `WalletConfig` |
| `smart_wallet/checks.signed_m_of_n` | The `committee` credential |
| `authorization.is_authorized` | Propose, Veto, Arbitrate and Retire. Credentials include native scripts |
| `withdraw_zero.accept_registration` | `publish` of `pool`, `committee`, `resolve_effect` and `bls_attestor` |
| `dao/proposal/effect.am_i_the_winner`, `dao/utils.spend_redeemer` | `resolve_effect`: the poll ended with this script as its winner, and the market was spent with `ProposeResolution` of its side. `bls_attestor` uses `spend_redeemer` to find the one market a transaction proposes |
| The library's DAO validators (`stake`, `proposal`, `vote`) and their parts (`createStakePositionParts`, `createProposalParts`, `acceptDraftParts`, `voteParts`, `endVotingStageParts`, `tallyParts`, `endProposalParts`) | DAO-resolved markets, unchanged; [`off-chain/src/verdict/dao.ts`](off-chain/src/verdict/dao.ts) composes `endProposalParts` with the market's `ProposeResolution` |
| `dao/utils.token_name_from_ref` | Market ids (one-shot beacon names) |
| `launchParts`, `proposeParts`, `applyParts`, `settingsScript`, codecs and timing helpers (`@contracts-library/meshjs`) | Deploy and governance |

## Transaction budgets

Each kind of transaction, measured on the TxEmulator against the real validators by [`budget.test.ts`](off-chain/src/verdict/budget.test.ts): its size, and the CPU steps and memory of all its scripts together, as a share of the per-transaction limits (preprod's: 16,384 bytes, 10 billion steps, 17.5 million memory units). The test runs in `just test` and fails if a transaction uses more than 80% of any limit. The scaling rows show how the cost grows with the number of pools merged or asks filled in one transaction. The figures are from one run of `just budget`; they move by a few percent between runs, because the test keys, and so the order of inputs, are random.

<!-- budget:begin -->
| Transaction | Size (of 16,384 B) | CPU steps (of 10B) | Memory (of 17.5M) | Fee |
|---|---|---|---|---|
| **Market lifecycle** | | | | |
| tUSD faucet (preprod test asset) | 462 (2.8%) | 0.1% | 0.1% | 0.181 ADA |
| Create a market (resolver key consents) | 1,181 (7.2%) | 1.9% | 2.8% | 0.335 ADA |
| Mint 5 sets into a new pool | 1,050 (6.4%) | 2.4% | 3.8% | 0.348 ADA |
| Mint 3 sets, topping up the pool | 1,102 (6.7%) | 2.9% | 4.6% | 0.362 ADA |
| Burn 2 complete sets | 1,066 (6.5%) | 2.0% | 3.3% | 0.341 ADA |
| Propose an outcome (resolver key) | 911 (5.6%) | 0.9% | 1.3% | 0.300 ADA |
| Guardian veto (2-of-3 native script) | 1,273 (7.8%) | 0.8% | 1.2% | 0.315 ADA |
| Guardian decision | 1,267 (7.7%) | 0.8% | 1.2% | 0.315 ADA |
| Redeem 6 YES and 6 NO after finality | 971 (5.9%) | 2.1% | 3.4% | 0.338 ADA |
| Sweep the pool after the claim deadline | 763 (4.7%) | 1.4% | 2.2% | 0.312 ADA |
| Retire the market (creator) | 505 (3.1%) | 0.6% | 1.1% | 0.278 ADA |
| **Order venue** | | | | |
| Place a YES ask and a NO bid | 849 (5.2%) | 0.0% | 0.0% | 0.193 ADA |
| Buy 4 YES: mint 4 sets and sell the NO into the bid | 1,485 (9.1%) | 4.2% | 6.4% | 0.436 ADA |
| Buy 3 YES from the ask (partial fill) | 894 (5.5%) | 1.0% | 1.6% | 0.248 ADA |
| Cancel an order | 520 (3.2%) | 0.1% | 0.2% | 0.210 ADA |
| **Resolution by an attestor group** | | | | |
| Register the group's credential | 2,428 (14.8%) | 0.8% | 0.1% | 0.269 ADA |
| Create an attestor-resolved market (creator signs alone) | 1,045 (6.4%) | 1.9% | 2.8% | 0.328 ADA |
| Propose with the group's signature (3 of 5) | 3,024 (18.5%) | 12.4% | 2.2% | 0.486 ADA |
| **Scaling** | | | | |
| Merge 2 pools into one | 819 (5.0%) | 2.5% | 3.9% | 0.339 ADA |
| Merge 4 pools into one | 923 (5.6%) | 3.6% | 5.5% | 0.368 ADA |
| Merge 8 pools into one | 1,133 (6.9%) | 6.3% | 9.1% | 0.434 ADA |
| Buy 2 YES across 1 ask | 828 (5.1%) | 1.0% | 1.6% | 0.244 ADA |
| Buy 6 YES across 3 asks | 1,534 (9.4%) | 3.1% | 4.8% | 0.323 ADA |
| Buy 10 YES across 5 asks | 2,240 (13.7%) | 5.3% | 8.3% | 0.405 ADA |
<!-- budget:end -->

## Tests

| Layer | What | Command |
|---|---|---|
| Aiken unit + property tests | 26 in `verdict/props` (11 properties with label coverage): case table, fees, payouts, phases, config bounds, token names, address well-formedness. 7 in `verdict/attest`: a signature made with `@noble/curves`, the vector the off-chain SDK produces, and the message binding every field | `just test-on-chain` |
| Aiken validator tests | 274 paired tests: a valid base transaction accepted and single-field mutations rejected. 87 for `outcome`, 90 for `pool`, 32 for `order` (including a fill-iff-price property), 39 for `resolve_effect` (including `outcome`, `resolve_effect` and the library's own proposal validator run on the same transaction; a one-option poll, a poll held before the event and a second market proposed alongside are rejected), and 26 for `bls_attestor` (every 3 of 5 attestors accepted; 2 of 5, another outcome, market, network, deployment or group rejected; two proposals in one transaction rejected) | `just test-on-chain` |
| Off-chain unit | Codecs (exact constructor bytes), `compose()`, phase/payout vectors, canonical pools, the sweep guard against planted pool snapshots, venue checks, the resolution rule and evidence, the creation message and the keepers' question lookup (a message about another market, or terms the market did not hash, adds nothing), and address reads (a provider failure throws instead of reading as an empty address; Koios reads made together share one call; a request refused for coming too fast is retried) | `just test-off-chain` |
| TxEmulator lifecycle | Create, mint, burn, pure burn, propose → final → redeem, veto → Void, veto → arbitrate, timeout, merge, sweep + retire, pause then exit, a market in a second stablecoin; venue: quote, one-signature buy, partial fill, sell routing, cancel | `just test-off-chain` |
| TxEmulator must-reject | Paired cases: the base is accepted and the mutation fails script evaluation at the expected redeemer. Includes double satisfaction of two orders, short payment, expired fill, non-owner cancel and look-alike orders | `just test-off-chain` |
| Keepers and staging | Resolver and guardian rounds (propose, agree, veto, decide) and the whole stage-demo plan, on the TxEmulator with stubbed price sources; the venue and keeper CLI commands; the smoke test, including what it must report as wrong | `just test-off-chain` |
| DAO-resolved markets | On the TxEmulator with the library's DAO: stake, poll, vote, tally, then end + propose in one transaction, through to redemption. Rejected: a forged winner, the other side, another market's poll, an effect without its poll, a poll held before the event and a one-option poll (RE4). A tie and a late poll close without touching the market. The DAO CLI commands and the `dao-advance` keeper, as from the shell | `just test-off-chain` |
| Attestor-resolved markets | Threshold signing: any 3 of 5 partials combine into the same signature, 2 do not; an identity or malformed group key is refused. On the TxEmulator: an attested proposal through to redemption, and rejections for too few attestors, one share, another outcome, market or network, no withdrawal, and one signature for two markets. The attestor CLI commands and the `attestor-run` keeper, where attestors that disagree propose nothing | `just test-off-chain` |
| Devnet integration | Yaci DevKit devnet started and stopped by `just test`: create, mint, burn, final → redeem, veto → Void, timeout, sweep + retire, and the venue (place, one-signature buy, rejected short fill, fill, cancel), against a real node | `just test-integration` |
| Frontend | 209 tests: the phase/payout mirror, the hosted build's chain proxy (only the app's endpoints pass, and an error never shows the provider's URL), provider resolution and errors (Koios's daily limit told apart from a burst limit), shared reads (identical reads share one request; failures, writes and submissions are never kept) and the refresh back-off, the mock and chain clients (position supply summed from live balances), the order book and quotes, resolution checks that recompute the answer from the sources and read the CIP-20 evidence, DAO polls (the checked DAO record, recognising a DAO-resolved market, including one that names the original effects build, poll phases and tallies), and attestor groups (the checked record, the ledger's redeemer order, and the group's signature on the real preprod proposal), the attack report behind the Attacks page, and market creation (questions rebuilt from CIP-20 messages only when they hash to the market's question). An opt-in check against preprod builds a market through the same code and stops at the wallet's signature | `just test-frontend` |

**Attack report.** `just attack-report` writes [`reports/attacks/`](reports/attacks): the 274 validator tests from `aiken check`, and the 36 transactions the end-to-end suites expect to fail, each with the attack, the spec rule it breaks and the script whose evaluation rejected it. CI regenerates the report and fails if it differs from the committed copy. The frontend's Attacks page (`#/attacks`) is built from the same files. It lists each rejected transaction and, for every validator, each test with what it expects: accepted or rejected, as read from the test's source.

**Review proofs.** `just review-proofs` reruns the 40 proof tests of the [2026-12-11 review](reports/review/2026-12-11.md) against the current validators. The four proofs of findings fixed on-chain must be refused, and every other proof must behave as recorded.

**Smoke test.** `just smoke-preprod` checks the live deployment against this repository: the README's tables, every reference script's hash, the market config and committee, the DAO, the markets, the order book and the hosted app. With `--tx` it also mints a set and burns it, on the staged M-OPEN or another market the creator role made, and only if the market's unit is at most 10 tUSD; that needs `MNEMONIC` in `off-chain/.env.local` (see [Command line](#command-line-preprod)).

CI runs `just build` and `CARDANO_INIT_REQUIRE_DEVNET=1 just test` on every push, then checks the attack report and the review proofs. See [`.github/workflows/ci.yml`](.github/workflows/ci.yml).

## Friction log

[`FRICTION.md`](FRICTION.md) records the problems we actually hit with cardano-init, ContractsLibrary, Mesh and Yaci DevKit during the build, with workarounds.

## License

Apache-2.0.
