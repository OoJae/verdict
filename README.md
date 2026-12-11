# Verdict

**Conditional-token markets for Cardano, built on ContractsLibrary.** Lock collateral and receive a YES and a NO token. A complete set always redeems for its collateral. After resolution, the winning side redeems for the full unit. Resolution is any Cardano `Credential` behind a public challenge window, with a guardian veto and a timeout.

## Team

- **O.O. Jae** ([github.com/OoJae](https://github.com/OoJae)): design, on-chain, off-chain, frontend.

## Overview

Prediction and event markets need two things that are hard to get right on a UTxO chain: collateral that is always solvent, and resolution that one party cannot quietly capture. Verdict provides both as a settlement layer that other applications can build on.

- **Conditional tokens.**
  - `unit` of collateral mints 1 YES + 1 NO.
  - A complete set burns back for `unit` at any time before the claim deadline.
  - After resolution, the winning token pays `unit` and the losing token pays nothing. A Void market or a timeout pays `unit / 2` per token.
  - YES and NO are ordinary native tokens, so any wallet, DEX or order book can trade them. Price discovery happens outside the protocol.
- **One conservation equation.**
  - Every position mint, burn, redemption, merge and sweep runs through a single withdraw-0 **accountant** in the `pool` validator.
  - The accountant checks one collateral equation per market per transaction, following a 17-row case table. See [`spec/verdict.md`](spec/verdict.md).
- **Resolution as a credential.**
  - The resolver is any `Credential`: a key, a native multisig, the `committee` M-of-N script, or a DAO effect script.
  - A proposal becomes final by time alone, after a public challenge window. No finalize transaction is needed.
  - A native-script **guardian**, snapshotted into each market at creation, can veto a proposal and then arbitrate. If the guardian does not arbitrate in time, the market resolves Void. If nobody proposes before the timeout, holders claim `unit / 2` per token.
- **Honest exit.**
  - Burning complete sets and redeeming after resolution never read the governed configuration.
  - Pausing the protocol or closing its Settings can stop new markets and new mints, but never an exit.
- **Fees.** Mint fees and unclaimed collateral accrue in the pools. After the claim deadline they are swept, split between the protocol and the market creator by an on-chain rule.

Verdict implements the conditional-token design explored by ContractsLibrary (issues #7 and #26), using the library's own Settings, authorization, withdraw-zero, smart-wallet M-of-N and DAO utilities rather than re-implementing them.

> **Status:** not audited. ContractsLibrary is a 0.x preview and is not audited either. Verdict runs on preprod and on a local devnet only. `tUSD` is a test token.

## Quick start

**Requirements:**
- [just](https://just.systems)
- Node 22 or later
- [Aiken](https://aiken-lang.org) v1.1.24
- For the devnet tests, [Yaci DevKit](https://devkit.yaci.xyz) 0.12.0 (`npm i -g @bloxbean/yaci-devkit@0.12.0`; Linux x64 or macOS arm64) with ports 8080, 10000 and 3001 free

```bash
just build                               # on-chain first (writes blueprint/plutus.json), then off-chain
just test                                # Aiken tests, off-chain unit + emulator tests, devnet integration
CARDANO_INIT_REQUIRE_DEVNET=1 just test  # same, but fail instead of skipping when no devnet can start
just clean
```

The first devnet run downloads Yaci DevKit's components (about 1.5 GB), which can take a while. See [`FRICTION.md`](FRICTION.md).

### Frontend against preprod

```bash
cp frontend/.env.example frontend/.env   # optional: put a provider URL or key here
just frontend                            # http://localhost:5173
```

The app works without a key through a local Koios proxy. For better rate limits, use either of these:
- paste a Demeter Blockfrost-compatible URL (`https://<key>.cardano-preprod.blockfrost-m1.dmtr.host/api/v0`) or a Blockfrost preprod project id into **Settings** in the app;
- set `VITE_BLOCKFROST_URL` or `VITE_BLOCKFROST_PROJECT_ID` in `frontend/.env`.

Connect a CIP-30 wallet (Lace, Eternl, …) on **preprod** with collateral set, use the tUSD faucet on the Protocol page, then mint, burn and redeem.

### Command line (preprod)

Put `MNEMONIC` and a provider (`DEMETER_URL`, `KOIOS_TOKEN` or `BLOCKFROST_PROJECT_ID`) in `off-chain/.env.local`. See [`off-chain/.env.example`](off-chain/.env.example). Then run the commands from `off-chain/`:

```bash
just markets                                    # list markets and their phase
just faucet 100000000 --to alice                # tUSD (6 decimals)
just market-create "Will ADA/USD close above 1.00 on 2026-12-31?" --trading 1h --resolution 1h --claim 2h
just market-mint <market-id> 5 --as alice
just market-propose <market-id> yes --as resolver
just market-redeem <market-id> --as alice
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
| Reference script `outcome` | [`567433825a…`](https://preprod.cardanoscan.io/transaction/567433825af0b468a2fec3338c4702b42a11d52c719ff5857c828bb0d433c787)#0 |
| Reference script `pool` | [`bd2b772742…`](https://preprod.cardanoscan.io/transaction/bd2b77274232586dcf40848ecd902fc5bcfc3e88855c71b336557560e8864ffa)#0 |
| Reference script `sm` | [`d70d44909a…`](https://preprod.cardanoscan.io/transaction/d70d44909a2dba3a5d2592d246d811b2242ee55c6a92490892d72f621ba9f3ae)#0 |
| Reference script `committee` | [`7c6a919711…`](https://preprod.cardanoscan.io/transaction/7c6a9197115cdc628025cda35603515a6ae22726d2d72507f99cd3095a44fe89)#0 |
| Reference script `testUsd` | [`6187648eb0…`](https://preprod.cardanoscan.io/transaction/6187648eb0201f3b1f87e994139c7c5b99603e3eae16a8aa116786d415a4acec)#0 |

| Deploy step | Transaction |
|---|---|
| seeds | [`9e4c985d9d…`](https://preprod.cardanoscan.io/transaction/9e4c985d9dac29bd12ca30186327350efd0492251505cd0f46c9ec946aae4914) |
| refs:outcome | [`567433825a…`](https://preprod.cardanoscan.io/transaction/567433825af0b468a2fec3338c4702b42a11d52c719ff5857c828bb0d433c787) |
| refs:pool | [`bd2b772742…`](https://preprod.cardanoscan.io/transaction/bd2b77274232586dcf40848ecd902fc5bcfc3e88855c71b336557560e8864ffa) |
| refs:sm | [`d70d44909a…`](https://preprod.cardanoscan.io/transaction/d70d44909a2dba3a5d2592d246d811b2242ee55c6a92490892d72f621ba9f3ae) |
| refs:committee | [`7c6a919711…`](https://preprod.cardanoscan.io/transaction/7c6a9197115cdc628025cda35603515a6ae22726d2d72507f99cd3095a44fe89) |
| refs:testUsd | [`6187648eb0…`](https://preprod.cardanoscan.io/transaction/6187648eb0201f3b1f87e994139c7c5b99603e3eae16a8aa116786d415a4acec) |
| register | [`7d967abb63…`](https://preprod.cardanoscan.io/transaction/7d967abb633ecb86bdaa230ed6b08b0a1104777e37689c6f750662600ed07847) |
| launch-sc | [`770b1fd4cf…`](https://preprod.cardanoscan.io/transaction/770b1fd4cf438d47b82476e3f82df6884c70384364b5566315526197b4c40b74) |
| launch-sm | [`fd18e45e62…`](https://preprod.cardanoscan.io/transaction/fd18e45e6219eff5052224583c0e28f46d3086c6b155d0959ef32237807ede73) |
| faucet | [`7f7b13dd3b…`](https://preprod.cardanoscan.io/transaction/7f7b13dd3b20eabbfa913751d83f699872bd1dd39f45dfe295a423e9fc8e9b00) |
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

## Architecture

```
on-chain/validators/
  outcome.ak           market registry: one-shot beacon, immutable terms, status machine
  pool.ak              collateral vault + YES/NO policy + withdraw-0 accountant (+ publish)
  verdict_settings.ak  ContractsLibrary reference Settings with CF1–CF11 config bounds
  committee.ak         M-of-N credential (ContractsLibrary signed_m_of_n)
  test_usd.ak          preprod/devnet test collateral
  reference_vault.ak   always-fails holder for frozen reference scripts
on-chain/lib/verdict/  pure modules: types, tokens, phase (time + payouts), config, accountant
off-chain/src/verdict/ SDK: scripts, codec, Mesh 2 part builders, readers, deploy plan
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

**Solvency.** The pools for a market always hold at least `unit × max(YES supply, NO supply)` while the outcome is pending, and at least the exact payout liability once it is final. Mints must add `k × unit` plus the fee. Burns and redemptions may remove at most what they pay out.

**Exits.** Burning complete sets and redeeming never depend on the admin, the resolver or Settings.

**Authenticity checks:**
- Positions can only be minted against an authentic market beacon.
- Collateral is counted by its exact asset class.
- Pool outputs must be clean: the exact address, the canonical datum, no reference script, and only the collateral asset.
- Fee and sweep outputs carry `(market, role)` tags, so one output cannot satisfy two obligations.

**Roles.**
- Resolver, guardian and creator are checked to be distinct and well-formed.
- Every resolver key co-signs market creation, which rules out markets with dead keys.
- The pool's own credential can never hold a market role: anyone can satisfy it with a pure burn.

**Inherited trust.**
- The resolver is trusted, within the challenge window and the guardian's veto.
- A guardian majority can misdecide a disputed market.
- A resolver colluding with the guardian can decide a market arbitrarily.
- A real stablecoin issuer can freeze pool assets.

These limits are stated in full in [`spec/verdict.md` §7](spec/verdict.md#7-known-limitations-and-inherited-trust).

## How ContractsLibrary is used

| Library piece | Where |
|---|---|
| `settings/reference.reference_spend` / `reference_mint` | The body of `verdict_settings`, with Verdict's config-bounds predicate. Out-of-bounds configs are rejected at Launch, Propose and Apply |
| `settings/utils.get_settings_datum` | Read only by CreateMarket and position mints, never by exits |
| Library `settings` validator (from `@contracts-library/meshjs`) | S_C, holding the committee's `WalletConfig` |
| `smart_wallet/checks.signed_m_of_n` | The `committee` credential |
| `authorization.is_authorized` | Propose, Veto, Arbitrate and Retire. Credentials include native scripts |
| `withdraw_zero.accept_registration` | `publish` of `pool` and `committee` |
| `dao/utils.token_name_from_ref` | Market ids (one-shot beacon names) |
| `launchParts`, `proposeParts`, `applyParts`, `settingsScript`, codecs and timing helpers (`@contracts-library/meshjs`) | Deploy and governance |

## Tests

| Layer | What | Command |
|---|---|---|
| Aiken unit + property tests | Case table, fees, payouts, phases, config bounds, token names, address well-formedness | `just test-on-chain` |
| Aiken validator tests | 177 paired tests: a valid base transaction accepted and single-field mutations rejected, for `outcome` and `pool` | `just test-on-chain` |
| Off-chain unit | Codecs (exact constructor bytes), `compose()`, phase/payout vectors, canonical pools | `just test-off-chain` |
| TxEmulator lifecycle | Create, mint, burn, pure burn, propose → final → redeem, veto → Void, veto → arbitrate, timeout, merge, sweep + retire, pause then exit | `just test-off-chain` |
| TxEmulator must-reject | Paired cases: the base is accepted and the mutation fails script evaluation at the expected redeemer | `just test-off-chain` |
| Devnet integration | Yaci DevKit devnet started and stopped by `just test` | `just test-integration` |
| Frontend | Phase/payout mirror, provider resolution, client | `just -f frontend/Justfile test` |

CI runs `just build` and `CARDANO_INIT_REQUIRE_DEVNET=1 just test` on every push. See [`.github/workflows/ci.yml`](.github/workflows/ci.yml).

## Friction log

[`FRICTION.md`](FRICTION.md) records the problems we actually hit with cardano-init, ContractsLibrary, Mesh and Yaci DevKit during the build, with workarounds.

## License

Apache-2.0.
