# Command line

The off-chain package has a command line for the Verdict transactions and for the keepers. It builds every transaction with the SDK's part builders, the same ones the TxEmulator suites and the app use. This page covers the commands in [`verdict-cli.ts`](../off-chain/src/verdict-cli.ts), which the entry point [`cli.ts`](../off-chain/src/cli.ts) runs.

## Setup

Put `MNEMONIC` and a provider (`DEMETER_URL`, `KOIOS_TOKEN` or `BLOCKFROST_PROJECT_ID`) in `off-chain/.env.local`. See [`off-chain/.env.example`](../off-chain/.env.example). Use a throwaway test wallet. Every command that submits a transaction needs the mnemonic; the commands that only read (`markets`, `stats`, `orders`, `dao-polls`, and `smoke` without `--tx`) run without it. With no provider set, the commands use keyless Koios, which is rate limited.

`npm start` in `off-chain/` needs no mnemonic: it prints the bundled blueprint, the environment and the deployment record, and submits nothing.

Then run the commands from `off-chain/`. Each takes:
- `--network devnet|preview|preprod`. The default is devnet when the root `.env` has `INDEXER_URL`, else `CARDANO_NETWORK` (preprod in this repository).
- `--as <role>`. Each role (deployer, refs, a1–a3, g1–g3, c1–c3, resolver, mm, creator, alice, bob) is an account index of the one mnemonic. With your own mnemonic, "deployer" is your own account 0, not the deployment's deployer.

## Who can run what

- **Anyone**: any wallet, with your own mnemonic. Read-only commands, and holder actions: minting, burning, redeeming, trading, and acting on markets you created yourself.
- **Deployment operator only**: needs keys of the deployment itself: the deployer, the committee (c1–c3), the guardian (g1–g3), the S_C admin (a1–a3) or the attestor group's shares, which are dealt from the deployer key. On preprod one operator holds all of them.

### Deployment and governance

| Command | What it does | Who |
|---|---|---|
| `just deploy [--vault]` | Deploy Verdict, or resume a deploy, and write `deployments/<network>.json`. Refuses a public network while `INDEXER_URL` is set. `--vault` publishes the reference scripts to `reference_vault` | Deployment operator only |
| `just collateral-allow usdcx\|wada\|<unit>` | The committee (c1 + c2) adds an asset to the market config's collateral list (`wada`: wrapped ADA, for markets settled in ADA). One run proposes it; a rerun after the delay applies it | Deployment operator only |
| `just stage-demo` | Stage the demo markets (one per lifecycle phase, plus a pause episode) and record them in `deployments/<network>.stage.json`. A keeper: it waits for each deadline and resumes when rerun | Deployment operator only |
| `just smoke [--tx] [--site <url>]` | Check the deployment against the chain: reference scripts, market config, committee, DAO, markets and pools, the order venue. `--tx` also mints a set and burns it; `--site` also checks a hosted copy of the app | Anyone |

### Markets

| Command | What it does | Who |
|---|---|---|
| `just markets` | List markets and their phase | Anyone |
| `just stats [--json]` | Markets by phase and resolver, collateral locked, live orders | Anyone |
| `just faucet [amount] [--to role\|addr]` | Mint tUSD test collateral (base units, 6 decimals). The tUSD policy lets anyone mint up to a per-transaction limit | Anyone |
| `just market-create "<question>" [--trading 10m] [--resolution 10m] [--claim 30m] [--unit N] [--resolver role]` | Open a market. The creator and the resolver key are accounts of your mnemonic, and both sign. `--doc <file.json>` takes a question document, `--ada-usd <threshold>` the standard ADA/USD question, `--collateral usdcx\|wada\|<unit>` an allowed asset other than tUSD. On a `wada` market the trading commands below (mint, burn, redeem, buy, sell, bids and their cancels, `mm-quote`, `curve-open`) pay and are paid in ADA, wrapping and unwrapping in the same transaction. A sweep pays in wADA, and so does a keeper's collect profit | Anyone |
| `just market-create ... --dao` | The market's resolver is the DAO (no resolver key signs) | Anyone |
| `just market-create ... --attestor` | The market's resolver is the attestor group (no resolver key signs) | Anyone |
| `just market-mint <id> <k>` | Mint `k` complete sets | Anyone |
| `just market-burn <id> <k>` | Burn `k` complete sets for `k × unit` | Anyone |
| `just market-propose <id> yes\|no\|void` | The resolver proposes. Works only on a market whose resolver is a key of your mnemonic | Anyone |
| `just market-veto <id>` | The guardian (g1 + g2) vetoes a proposal: as `G_ns`, or as the arbiter on a market open to disputes | Deployment operator only |
| `just market-arbitrate <id> yes\|no\|void` | The guardian (g1 + g2) decides a disputed market: as `G_ns`, or as the arbiter on a market open to disputes | Deployment operator only |
| `just market-redeem <id>` | Redeem every position the role holds once the outcome is final | Anyone |
| `just market-merge <id>` | Merge the market's pools into one | Anyone |
| `just market-sweep <id>` | After the claim deadline, split the residual between the protocol's fee address and the creator | Anyone |
| `just market-retire <id>` | After the claim deadline, the creator burns the beacon. Works only on a market whose creator is an account of your mnemonic | Anyone |

`market-veto`, `market-arbitrate` and `guardian-watch --veto` sign with the `G_ns` keys. On a market whose guardian is `G_ns` they act as the guardian; on a market whose guardian is the `dispute` script (on preprod, every market created after the committee made it the guardian of new markets) they act as its arbiter, through the dispute script.

### Resolution as a service

Both keepers read the question documents in `deployments/<network>.questions.json` (and questions rebuilt from creation messages) and fetch the sources each question names. One round by default; `--every 1m` keeps watching.

| Command | What it does | Who |
|---|---|---|
| `just resolver-run [--dry-run] [--every 1m]` | The resolver proposes the answer on every open market its key serves. Works only on markets whose resolver is a key of your mnemonic | Anyone |
| `just guardian-watch [--every 1m]` | Check every live proposal against the guardian's own answer and report; submits nothing | Anyone |
| `just guardian-watch --veto [--arbitrate]` | The same, and the guardian (g1 + g2) vetoes a proposal that differs from its answer; `--arbitrate` decides disputed markets. On markets whose guardian is `G_ns` or the `dispute` script | Deployment operator only |

`guardian-watch` prints `ALERT` only where it is expected to check and cannot: an ADA/USD question whose sources did not answer, or a question it could not look up because the provider did not answer. A market whose question is of another kind (a DAO question such as "Did CI pass on commit …?"), or whose transactions name no question, is reported as a plain `skip` line. Past Kraken's 12 hours of 1-minute candles it takes Kraken's close from the evidence on chain: its own veto's, else the proposal's, reading back through the market's last few transactions. A dispute's message is not read, since anyone can open one.

### The L1 venue

Prices are in the market's collateral per token (6 decimals). For a market whose unit is 1 tUSD, that is the probability.

| Command | What it does | Who |
|---|---|---|
| `just orders <id>` | The YES and NO order books, and the market's curves at their marginal prices | Anyone |
| `just order-place <id> yes\|no ask\|bid <qty> <price> [--min-fill n] [--until 1h]` | Place a limit order (default `--as mm`) | Anyone |
| `just order-cancel <txHash#ix>` | The owner cancels, taking back what is left and the proceeds | Anyone |
| `just buy <id> yes\|no <qty> [--max-price p]` | Buy by the cheapest route: the asks, minting sets and selling the other side into its bids, or minting sets and selling the other side to one of the market's curves, in one transaction | Anyone |
| `just sell <id> yes\|no <qty> [--min-price p]` | Sell by the best route: the bids, buying the other side and burning sets, or giving a curve part of the tokens for the other side and burning sets, in one transaction. Without `--min-price` it sells at no less than a twentieth of the unit per token (0.05 tUSD for a 1 tUSD unit), so a dust bid is refused; pass `--min-price` to sell lower | Anyone |
| `just mm-quote <id> [--mid 0.5] [--spread 0.04] [--size 10]` | Quote YES and NO bids and asks in one transaction, minting any missing sets | Anyone |

### Curves

A curve holds a maker's YES and NO of one market and quotes both at every size along a constant product with a fee; see `curve` in [spec/verdict.md](../spec/verdict.md) §5. `buy` and `sell` use curves on their own.

| Command | What it does | Who |
|---|---|---|
| `just curves [id]` | Every curve, or one market's: prices, reserves, fee, owner; needs no mnemonic | Anyone |
| `just curve-open <id> <sets> [--price 0.5] [--fee 30] [--replace <txHash#ix>]` | Open a curve from `sets` complete sets, with YES at `--price` of the unit and a fee in basis points (at most 1000), minting any sets the role lacks in the same transaction (default `--as mm`). `--replace` closes one of the role's curves in the same transaction, which re-prices it | Anyone |
| `just curve-close <txHash#ix>` | The owner takes a curve back | Anyone (the curve's owner) |

### Wrapped ADA

wADA is ADA as a native token, one for one; see `wrapped_ada` in [spec/verdict.md](../spec/verdict.md) §5. Trading commands on a wADA market wrap and unwrap on their own, so these are needed only to hold wADA itself or to unwrap what a sweep or a collect paid in wADA.

| Command | What it does | Who |
|---|---|---|
| `just wrap <ada>` | Lock ADA at the vault and mint as much wADA (default `--as alice`) | Anyone |
| `just unwrap <ada>` | Burn wADA and take as much ADA back. An amount that would leave less than the ledger's minimum in a vault UTxO is refused with the reason | Anyone |
| `just vault` | The ADA in the vault, which backs every wADA; needs no mnemonic | Anyone |

### Collect orders

A collect order is an ask of a winning side at 0.99 of the unit (a 1% tip), valid until the claim deadline. Once the result is final a keeper fills it and redeems the tokens in the same transaction. The proceeds stay in the order until its owner cancels it with `order-cancel`. See "Collect orders" under `order` in [spec/verdict.md](../spec/verdict.md) §5.

| Command | What it does | Who |
|---|---|---|
| `just collect-order <id> yes\|no [qty] [--tip 100]` | Leave a collect order of `qty` tokens (default: all the role holds of that side) with a tip in basis points (default `--as alice`) | Anyone |
| `just collect-run [--dry-run] [--every 1m] [--min-profit n]` | In every market whose result is final, fill the collect orders whose tokens redeem for more than they ask, and redeem, one transaction per market; the payer keeps the difference (default `--as mm`). `--min-profit` is in the market's collateral base units | Anyone |

### DAO-resolved markets (L2)

Record: `deployments/<network>.dao.json`.

| Command | What it does | Who |
|---|---|---|
| `just dao-deploy [--execute 150] [--draft 2m] [--voting 6m] [--tally 6m]` | Launch the DAO: VGOV is staked, `A_ns` governs its thresholds and phase lengths | Deployment operator only |
| `just dao-stake <amount>` | Open a stake position. The deployer's key mints the VGOV in the same transaction | Deployment operator only |
| `just dao-poll <id> [--start 4m]` | Open and accept a poll on a DAO-resolved market (default `--as creator`). A market of the original effects build is refused: the poll's options are the current build's effects, so it could never propose that market. Opening the poll adds a draft lock to the position's datum; when the position's ADA no longer covers it, the role's wallet adds the difference and the command prints how much. Needs a stake position | Anyone |
| `just dao-vote <id> yes\|no\|void [--poll <id>\|all]` | Vote the role's whole stake. By default it votes in one poll: of the polls taking votes that can propose and the role has not voted in, the one whose voting ends soonest, since the earliest poll ended with a winner proposes. A poll cannot propose on a market of the current build when its draft ends before the market's `resolve_after`, which the market's effects refuse (RE4). Such a poll always ends before any poll opened after the event. Naming a poll the role voted in, or one that cannot propose, with `--poll` is refused. `--poll` takes a poll id or its start, or `all` for every poll left. Each vote is its own transaction and is printed as it lands, so if a later one fails the earlier ones are listed above the error. Each vote adds a lock to the position's datum; when the position's ADA no longer covers it, the role's wallet adds the difference and the command prints how much. A poll's opener or cosigner can vote in it once the draft is over: the command prunes the draft lock before voting. Needs a stake position | Anyone |
| `just dao-polls` | Every poll, its phase and tally. A poll at a stake-variant address is marked, and so is a poll that cannot propose, with the reason | Anyone |
| `just dao-advance [--every 1m]` | Move every poll along: accept, end voting, tally, then end the poll and propose its winner (or close it). Each step is permissionless; the role pays the fees. A poll at a stake-variant address is reported each round. A poll that cannot propose is reported once, and closed once its market can no longer take a proposal | Anyone |

`dao-poll` and `dao-vote` need no deployment key, but they need a VGOV stake position, and on preprod only the deployer's key mints VGOV. In practice only the operator's roles hold positions there.

Anyone with the DAO's `create` threshold can open a poll, so a market can have more than one. `dao-poll` opens and accepts its own poll whatever else is open, and both commands list the market's other polls, marking the ones the role has voted in.

The DAO's validators and the market's effects check only the payment credential of a poll or a ballot, so they also accept one at the proposal or vote script with any stake part attached (a stake key, a stake script or a stake pointer): a stake-variant address. The commands list polls, ballots and stake positions by payment credential, so these are found and counted. That read needs a provider that lists by credential. Blockfrost and Demeter do (`addresses/script1…/utxos`; an endpoint that refuses it as an invalid address is read by the script's tokens instead), and so do Koios (`credential_utxos`) and Yaci (`addresses/addr_vkh1…/utxos`).

### Attestor-resolved markets (L3)

Record: `deployments/<network>.attestor.json`. Attestors are numbered 1 to n. The shares are dealt from the deployer key's CIP-8 signature over a label, so every command that signs needs the deployer key. Since `dealerVersion: 2` the label names the network, the threshold and the size, so a deal at other values gives another group key. A record without `dealerVersion`, such as the live preprod one, was dealt with one fixed label and keeps it, so its shares do not change.

Anyone who gets the deployer key to sign that label, for example through a wallet's signData request, learns every share. Never sign it outside these commands.

| Command | What it does | Who |
|---|---|---|
| `just attest-deploy [--threshold 3] [--size 5]` | Deal the group and register its credential. A rerun resumes a record whose registration was not saved; if the ledger answers that the credential is registered already, an earlier registration landed, and the error names the stake address to check and the record to put its transaction in | Deployment operator only |
| `just attest-sign <id> yes\|no\|void [--signers 1,3,5]` | Each attestor's partial signature and the combined one | Deployment operator only |
| `just attest-propose <id> yes\|no\|void [--signers 1,3,5]` | Propose with the group's signature | Deployment operator only |
| `just attestor-run --dry-run [--every 1m]` | Each attestor recomputes the answer from the sources, and the command reports what `t` of them would propose; submits nothing | Anyone |
| `just attestor-run [--signers 1,2,3,4,5] [--every 1m]` | The same, and when `t` agree, their partial signatures combine and the group proposes | Deployment operator only |


### Open disputes

Record: `deployments/<network>.dispute.json`. On a market whose guardian is the `dispute` script, any holder can dispute a proposed result by locking the bond; the arbiter (`G_ns` on preprod) decides. See `dispute` in [spec/verdict.md](../spec/verdict.md) §5.

| Command | What it does | Who |
|---|---|---|
| `just dispute-deploy [--bond 50] [--min-claim 7d]` | Register the dispute guardian, then the committee (c1 + c2) proposes it as the guardian of new markets, with `--min-claim` as the new minimum claim window; rerun after the apply delay to apply | Deployment operator only |
| `just bonds [id]` | Every dispute bond, its market and what will happen to it; needs no mnemonic | Anyone |
| `just market-dispute <id> [--as role]` | Dispute a proposed result by locking the bond. Overturned, it comes back; confirmed, it goes to the Cardano treasury | Anyone |
| `just bond-settle [--dry-run] [--every 1m] [--as role]` | Let stand the disputes the arbiter left into the last third of their window, and settle every bond whose dispute is over; the payer keeps the 2 ADA tip of a forfeited bond | Anyone |

### Results as credentials

Record: `deployments/<network>.when-verdict.json`. A ContractsLibrary linear vesting grant whose beneficiary is `when_verdict(market, side, holder)` vests to the holder only once the market is final on that side. See `when_verdict` in [spec/verdict.md](../spec/verdict.md) §5.

| Command | What it does | Who |
|---|---|---|
| `just grant-on <id> yes\|no\|void <ada> [--to role] [--as role] [--vest 1m] [--recover 7d]` | Register the credential (once) and lock the grant from `--as` (default deployer) to `--to` (default alice) | Anyone, with your own funds |
| `just grants` | Every recorded grant and its transactions; needs no mnemonic | Anyone |
| `just grant-claim <id> [--as role]` | The holder claims once the market is final on the grant's side | Anyone (the grant's holder) |
| `just grant-recover <id> [--as role]` | After the recovery time, the locker takes back a grant nobody could claim | Anyone (the grant's locker) |

## Example commands on preprod

The guardian (`guardian-watch --veto`), committee (`collateral-allow`), `dao-stake` and `attest-sign` lines need the operator's mnemonic, and `dao-poll` and `dao-vote` need a VGOV stake position (see [DAO-resolved markets](#dao-resolved-markets-l2)).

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

just curve-open <market-id> 100 --price 0.6 --fee 30   # market maker: a curve from 100 sets, YES at 0.6
just curves <market-id>
just buy <market-id> yes 5 --as alice           # takes the curve when it is the cheapest route

just collateral-allow wada                      # the committee allows wrapped ADA: propose, then rerun to apply
just market-create --ada-usd 0.13 --attestor --collateral wada --unit 2000000   # a market settled in ADA
just market-mint <market-id> 5 --as alice       # pays in ADA: wraps it in the same transaction

just collect-order <market-id> yes --as alice   # a keeper collects the winnings for 1%
just collect-run --dry-run                      # what the keeper would collect
```

## Repository tasks

Run from the repository root. They need no chain keys, except `smoke-preprod`, which reads `off-chain/.env.local`.

| Command | What it does |
|---|---|
| `just build` | Build on-chain (writes `blueprint/plutus.json`), then off-chain and the frontend |
| `just test` | Aiken tests, off-chain unit and emulator tests, frontend tests, devnet integration. With `CARDANO_INIT_REQUIRE_DEVNET=1` it fails instead of skipping when no devnet can start |
| `just frontend` | The app's dev server, on http://localhost:5173 |
| `just budget` | Measure each transaction's size and execution units on the TxEmulator, then refresh the budget table in the README |
| `just attack-report` | Regenerate `reports/attacks/`: every validator test and every rejection the end-to-end suites assert |
| `just review-proofs` | Rerun the 2026-12-11 review's proof tests against the current validators |
| `just smoke-preprod [--tx]` | Check the generated tables in the README and `docs/`, then run `smoke` against preprod and the hosted app (needs `off-chain/.env.local`) |
| `just clean` | Remove build artifacts and `blueprint/plutus.json` |
