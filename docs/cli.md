# Command line

The off-chain package has a command line for the Verdict transactions and for the keepers. It builds every transaction with the SDK's part builders, the same ones the TxEmulator suites and the app use. This page covers the commands in [`verdict-cli.ts`](../off-chain/src/verdict-cli.ts), which the entry point [`cli.ts`](../off-chain/src/cli.ts) runs.

## Setup

Put `MNEMONIC` and a provider (`DEMETER_URL`, `KOIOS_TOKEN` or `BLOCKFROST_PROJECT_ID`) in `off-chain/.env.local`. See [`off-chain/.env.example`](../off-chain/.env.example). Use a throwaway test wallet. Every command that submits a transaction needs the mnemonic. The commands that only read run without it: `markets`, `stats`, `orders`, `dao-polls`, `bonds`, `grants`, `events`, `curves`, `vault`, `smoke` without `--tx`, `guardian-watch` without `--veto` or `--arbitrate`, and `attestor-run` and `bond-settle` with `--dry-run`. `resolver-run --dry-run` still needs it, to know which markets the resolver key serves. With no provider set, the commands use keyless Koios, which is rate limited.

`npm start` in `off-chain/` needs no mnemonic: it prints the bundled blueprint, the environment and the deployment record, and submits nothing. Nor does help: `just help` lists every command with its arguments and default role, and `just help <command>` (or `npx tsx src/cli.ts <command> --help`, or `-h`) shows one in full.

Then run the commands from `off-chain/`. Each takes:
- `--network devnet|preview|preprod`. The default is devnet when the root `.env` has `INDEXER_URL`, else `CARDANO_NETWORK` (preprod in this repository).
- `--as <role>`. Each role (deployer, refs, a1–a3, g1–g3, c1–c3, resolver, mm, creator, alice, bob) is an account index of the one mnemonic. With your own mnemonic, "deployer" is your own account 0, not the deployment's deployer. The Role column below gives the role each command acts as without `--as`. Where it says "fixed", the command always signs with the same keys and refuses `--as`; where it says "reads only", there is nothing to sign.
- `--ttl <duration>`: how long a transaction stays valid, default 2m. Durations are `90s`, `10m`, `2h`, `1d` or plain milliseconds.

A market id is 64 hex characters. Every command that takes one also takes its start, 8 characters or more (the keepers print 16), when only one market starts that way. An argument past a command's last one is refused, with the option it was likely meant for: `buy <id> yes 1 0.30` asks whether you meant `--max-price 0.30`. Quote a question that has spaces.

Before building, the commands check the market's phase, the role's key and the role's balances, and say what to do and when: `market-propose` during trading gives the time the resolver can propose from, `market-propose --as alice` names the role that holds the market's resolver key, and `market-mint` with too little tUSD gives the `just faucet` line that covers it. Amounts are in tUSD and ADA.

## Who can run what

- **Anyone**: any wallet, with your own mnemonic. Read-only commands, and holder actions: minting, burning, redeeming, trading, and acting on markets you created yourself.
- **Deployment operator only**: needs keys of the deployment itself: the deployer, the committee (c1–c3), the guardian (g1–g3), the S_C admin (a1–a3) or the attestor group's shares, which are dealt from the deployer key. On preprod one operator holds all of them.

### Deployment and governance

| Command | What it does | Role | Who |
|---|---|---|---|
| `just deploy [--vault]` | Deploy Verdict, or resume a deploy, and write `deployments/<network>.json`. Refuses a public network while `INDEXER_URL` is set. `--vault` publishes the reference scripts to `reference_vault`, where their ADA stays locked for good. On a deployment that exists, `--vault` publishes all six again and the old copies stay where they are; the command says so before it starts | deployer (fixed) | Deployment operator only |
| `just collateral-allow usdcx\|wada\|<unit>` | The committee (c1 + c2) adds an asset to the market config's collateral list (`wada`: wrapped ADA, for markets settled in ADA). One run proposes it; a rerun after the delay applies it | c1 + c2 sign, deployer pays (fixed) | Deployment operator only |
| `just stage-demo` | Stage the demo markets (one per lifecycle phase, plus a pause episode) and record them in `deployments/<network>.stage.json`. A keeper: it waits for each deadline and resumes when rerun | each role in turn (fixed) | Deployment operator only |
| `just smoke [--tx] [--site <url>]` | Check the deployment against the chain: reference scripts, market config, committee, DAO, markets and pools, the order venue. `--tx` also mints a set and burns it; `--site` also checks a hosted copy: its landing page at `/`, the app at `/app/`, its chain proxy and its build API (an empty intent, refused before any chain read). It fails while no market is trading, as on a fresh deployment: create one, then rerun | reads only; alice with `--tx` | Anyone |

### Markets

| Command | What it does | Role | Who |
|---|---|---|---|
| `just markets` | List markets: each one's phase, question and resolver | reads only | Anyone |
| `just stats [--json]` | Markets by phase and resolver, collateral locked (`lockedTusd` in `--json`), live orders, and expired orders that still hold funds | reads only | Anyone |
| `just faucet [amount] [--to role\|addr]` | Mint tUSD test collateral to `--to`, or to the paying role. The amount is in base units (6 decimals: 1000000 is 1 tUSD); the default is 1000000000 (1000 tUSD). The tUSD policy lets anyone mint at most 10000 tUSD (10000000000) per transaction | deployer | Anyone |
| `just market-create "<question>" [--trading d] [--resolution d] [--claim d] [--unit 2000000] [--resolver role]` | Open a market. Each window defaults to the market config's minimum (devnet 10s, 10s and 30s; preprod 5m, 5m and 7 days), and trading counts from when the transaction expires; a shorter window is raised to the minimum, with a warning. `--unit` is in base units, even and at least 1000000; the default is 2000000 (2 tUSD). The creator pays the 2 ADA creation fee; the creator and the resolver key (`--resolver`, default resolver) are accounts of your mnemonic, and both sign. `--doc <file.json>` takes a question document, JSON of the form `{"title", "description", "sources", "voidRule"}`; `--ada-usd <threshold>` the standard ADA/USD question; `--collateral usdcx\|wada\|<unit>` an allowed asset other than tUSD. On a `wada` market the trading commands below (mint, burn, redeem, buy, sell, bids and their cancels, `mm-quote`, `curve-open`) pay and are paid in ADA, wrapping and unwrapping in the same transaction; a sweep pays in wADA, and so does a keeper's collect profit. The output gives the unit, the fee and each window's end | creator | Anyone |
| `just market-create ... --dao` | The market's resolver is the DAO (no resolver key signs) | creator | Anyone |
| `just market-create ... --attestor` | The market's resolver is the attestor group (no resolver key signs) | creator | Anyone |
| `just market-create --ada-usd <threshold> --resolver keeper` | The market's resolver is the hosted keeper's credential, a native script of the keeper's key (no resolver key signs). Only for the ADA/USD question. The credential comes from `deployments/<network>.keeper.json`, or from `KEEPER_MNEMONIC`; when both are there they must agree. The market is added to that record's `markets`, which the keeper serves ahead of strangers' markets once committed | creator | Anyone |
| `just market-mint <id> <k>` | Mint `k` complete sets until trading closes, for `k × unit` plus the 0.5% mint fee | alice | Anyone |
| `just market-burn <id> <k>` | Burn `k` complete sets for `k × unit`, until the claim deadline | alice | Anyone |
| `just market-propose <id> yes\|no\|void` | The resolver proposes, from the cutoff until the resolution timeout. Works only on a market whose resolver is a key of your mnemonic; with another role, the command names the role that holds it | resolver | Anyone |
| `just market-veto <id>` | The guardian (g1 + g2) vetoes a proposal: as `G_ns`, or as the arbiter on a market open to disputes | g1 pays; g1 + g2 sign | Deployment operator only |
| `just market-arbitrate <id> yes\|no\|void` | The guardian (g1 + g2) decides a disputed market: as `G_ns`, or as the arbiter on a market open to disputes | g1 pays; g1 + g2 sign | Deployment operator only |
| `just market-redeem <id>` | Redeem every position the role holds once the outcome is final, until the claim deadline | alice | Anyone |
| `just market-merge <id>` | Merge the market's pools into one | deployer | Anyone |
| `just market-sweep <id>` | After the claim deadline, split the residual between the protocol's fee address and the creator | deployer | Anyone |
| `just market-retire <id>` | After the claim deadline, the creator burns the beacon. Works only on a market whose creator is an account of your mnemonic. Orders left on its book still hold funds: the command says how many, and `just orders <id>` lists them to cancel | creator | Anyone |

`market-create` takes each window as a lower bound: the market config sets a minimum for each. On preprod the minimum claim window is 7 days, so a shorter `--claim` is raised to it.

`market-veto`, `market-arbitrate` and `guardian-watch --veto` sign with the `G_ns` keys. On a market whose guardian is `G_ns` they act as the guardian; on a market whose guardian is the `dispute` script (on preprod, every market created after the committee made it the guardian of new markets) they act as its arbiter, through the dispute script.

### Resolution as a service

Both keepers read the question documents in `deployments/<network>.questions.json` (and questions rebuilt from creation messages) and fetch the sources each question names. One round by default; `--every 1m` keeps watching.

| Command | What it does | Role | Who |
|---|---|---|---|
| `just resolver-run [--dry-run] [--every 1m]` | The resolver proposes the answer on every open market its key serves. Works only on markets whose resolver is a key of your mnemonic. `--dry-run` submits nothing but still needs the mnemonic. A question that is not an ADA/USD one is a `skip` line; a market within 30 s of its resolution timeout is a `pass over` line, since a proposal could land too late. Then it proposes every derived market whose legs decide it, which any wallet may do (see [Derived markets](#derived-markets)) | resolver | Anyone |
| `just guardian-watch [--every 1m]` | Check every live proposal against the guardian's own answer and report; submits nothing and needs no mnemonic | reads only | Anyone |
| `just guardian-watch --veto [--arbitrate]` | The same, and the guardian (g1 + g2) vetoes a proposal that differs from its answer; `--arbitrate` decides disputed markets. On markets whose guardian is `G_ns` or the `dispute` script | g1 pays; g1 + g2 sign (fixed) | Deployment operator only |

`guardian-watch` prints `ALERT` only where it is expected to check and cannot: an ADA/USD question whose sources did not answer, or a question it could not look up because the provider did not answer. A market whose question is of another kind (a DAO question such as "Did CI pass on commit …?"), or whose transactions name no question, is reported as a plain `skip` line. Past Kraken's 12 hours of 1-minute candles it takes Kraken's close from the evidence on chain: its own veto's, else the proposal's, reading back through the market's last few transactions. A dispute's message is not read, since anyone can open one. A derived market is checked against its formula instead: the guardian applies it to the legs as the chain holds them, so it agrees with a derived proposal and, with `--arbitrate`, confirms one that was disputed, which sends the bond to the treasury. It prints `ALERT` when the legs give nothing (a leg retired, say).

### The L1 venue

Prices are in the market's collateral per token (6 decimals). For a market whose unit is 1 tUSD, that is the probability. At the default unit of 2 tUSD, a price of 1 is a probability of one half.

| Command | What it does | Role | Who |
|---|---|---|---|
| `just orders <id>` | The YES and NO order books, and the market's curves at their marginal prices. For a retired market, the orders made on it that still hold funds, each with the ref to cancel it by | reads only | Anyone |
| `just order-place <id> yes\|no ask\|bid <qty> <price> [--min-fill n] [--until d]` | Place a limit order. `--min-fill` counts tokens. Without `--until` the order lasts until the market's cutoff | mm | Anyone |
| `just order-cancel <txHash#ix>` | The owner cancels, taking back what is left and the proceeds. Works on a retired market's orders too | mm | Anyone |
| `just buy <id> yes\|no <qty> [--max-price p]` | Buy by the cheapest route: the asks, minting sets and selling the other side into its bids, or minting sets and selling the other side to one of the market's curves, in one transaction | alice | Anyone |
| `just sell <id> yes\|no <qty> [--min-price p]` | Sell by the best route: the bids, buying the other side and burning sets, or giving a curve part of the tokens for the other side and burning sets, in one transaction. Without `--min-price` it sells at no less than a twentieth of the unit per token (0.05 tUSD for a 1 tUSD unit), so a dust bid is refused; pass `--min-price` to sell lower | alice | Anyone |
| `just mm-quote <id> [--mid <half the unit>] [--spread 0.04] [--size 10]` | Quote YES and NO bids and asks in one transaction, minting any missing sets. `--mid` defaults to half the unit: 0.5 for a 1 tUSD unit, 1 for the default 2 tUSD | mm | Anyone |

### Curves

Curves, wrapped ADA and collect orders run on preprod since 2026-12-13: the committee allowed wADA as collateral, and curves, wADA markets and collect orders exist there ([evidence](preprod-evidence.md#curves-wrapped-ada-and-collect-orders)).

A curve holds a maker's YES and NO of one market and quotes both at every size along a constant product with a fee; see `curve` in [spec/verdict.md](../spec/verdict.md) §5. `buy` and `sell` use curves on their own.

| Command | What it does | Role | Who |
|---|---|---|---|
| `just curves [id]` | Every curve, or one market's: prices, reserves, fee, owner | reads only | Anyone |
| `just curve-open <id> <sets> [--price 0.5] [--fee 30] [--replace <txHash#ix>]` | Open a curve from `sets` complete sets, with YES at `--price` of the unit and a fee in basis points (at most 1000), minting any sets the role lacks in the same transaction. `--replace` closes one of the role's curves in the same transaction, which re-prices it | mm | Anyone |
| `just curve-close <txHash#ix>` | The owner takes a curve back | mm | Anyone (the curve's owner) |

### Wrapped ADA

wADA is ADA as a native token, one for one; see `wrapped_ada` in [spec/verdict.md](../spec/verdict.md) §5. Trading commands on a wADA market wrap and unwrap on their own, so these are needed only to hold wADA itself or to unwrap what a sweep or a collect paid in wADA.

| Command | What it does | Role | Who |
|---|---|---|---|
| `just wrap <ada>` | Lock ADA at the vault and mint as much wADA | alice | Anyone |
| `just unwrap <ada>` | Burn wADA and take as much ADA back. An amount that would leave less than the ledger's minimum in a vault UTxO is refused with the reason | alice | Anyone |
| `just vault` | The ADA in the vault, which backs every wADA | reads only | Anyone |

### Collect orders

A collect order is an ask of a winning side at 0.99 of the unit (a 1% tip), valid until the claim deadline. Once the result is final a keeper fills it and redeems the tokens in the same transaction. The proceeds stay in the order until its owner cancels it with `order-cancel`. See "Collect orders" under `order` in [spec/verdict.md](../spec/verdict.md) §5.

| Command | What it does | Role | Who |
|---|---|---|---|
| `just collect-order <id> yes\|no [qty] [--tip 100]` | Leave a collect order of `qty` tokens (default: all the role holds of that side) with a tip in basis points (default 100, 1%) | alice | Anyone |
| `just collect-run [--dry-run] [--every 1m] [--min-profit n]` | In every market whose result is final, fill the collect orders whose tokens redeem for more than they ask, and redeem, one transaction per market; the payer keeps the difference. `--min-profit` is in the market's collateral base units | mm | Anyone |

### DAO-resolved markets (L2)

Record: `deployments/<network>.dao.json`.

| Command | What it does | Role | Who |
|---|---|---|---|
| `just dao-deploy [--execute 150] [--draft 2m] [--voting 6m] [--tally 6m]` | Launch the DAO: VGOV is staked, `A_ns` governs its thresholds and phase lengths | deployer (fixed) | Deployment operator only |
| `just dao-stake <amount>` | Open a stake position. The deployer's key mints the VGOV in the same transaction | alice | Deployment operator only |
| `just dao-poll <id> [--start 4m]` | Open and accept a poll on a DAO-resolved market. A market of the original effects build is refused: the poll's options are the current build's effects, so it could never propose that market. Opening the poll adds a draft lock to the position's datum; when the position's ADA no longer covers it, the role's wallet adds the difference and the command prints how much, in ADA. Needs a stake position | creator | Anyone |
| `just dao-vote <id> yes\|no\|void [--poll <id>\|all]` | Vote the role's whole stake. By default it votes in one poll: of the polls taking votes that can propose and the role has not voted in, the one whose voting ends soonest, since the earliest poll ended with a winner proposes. A poll cannot propose on a market of the current build when its draft ends before the market's `resolve_after`, which the market's effects refuse (RE4). Such a poll always ends before any poll opened after the event. Naming a poll the role voted in, or one that cannot propose, with `--poll` is refused. `--poll` takes a poll id or its start, or `all` for every poll left. Each vote is its own transaction and is printed as it lands, so if a later one fails the earlier ones are listed above the error. Each vote adds a lock to the position's datum; when the position's ADA no longer covers it, the role's wallet adds the difference and the command prints how much. A poll's opener or cosigner can vote in it once the draft is over: the command prunes the draft lock before voting. Needs a stake position | alice | Anyone |
| `just dao-polls` | Every poll, its phase and tally. A poll at a stake-variant address is marked, and so is a poll that cannot propose, with the reason | reads only | Anyone |
| `just dao-advance [--every 1m]` | Move every poll along: accept, end voting, tally, then end the poll and propose its winner (or close it). Each step is permissionless; the role pays the fees. A poll at a stake-variant address is reported each round. A poll that cannot propose is reported once, and closed once its market can no longer take a proposal | resolver | Anyone |

`dao-poll` and `dao-vote` need no deployment key, but they need a VGOV stake position, and on preprod only the deployer's key mints VGOV. In practice only the operator's roles hold positions there.

Anyone with the DAO's `create` threshold can open a poll, so a market can have more than one. `dao-poll` opens and accepts its own poll whatever else is open, and both commands list the market's other polls, marking the ones the role has voted in.

The DAO's validators and the market's effects check only the payment credential of a poll or a ballot, so they also accept one at the proposal or vote script with any stake part attached (a stake key, a stake script or a stake pointer): a stake-variant address. The commands list polls, ballots and stake positions by payment credential, so these are found and counted. That read needs a provider that lists by credential. Blockfrost and Demeter do (`addresses/script1…/utxos`; an endpoint that refuses it as an invalid address is read by the script's tokens instead), and so do Koios (`credential_utxos`) and Yaci (`addresses/addr_vkh1…/utxos`).

### Attestor-resolved markets (L3)

Record: `deployments/<network>.attestor.json`. Attestors are numbered 1 to n. The shares are dealt from the deployer key's CIP-8 signature over a label, so every command that signs needs the deployer key. Since `dealerVersion: 2` the label names the network, the threshold and the size, so a deal at other values gives another group key. A record without `dealerVersion`, such as the live preprod one, was dealt with one fixed label and keeps it, so its shares do not change.

Anyone who gets the deployer key to sign that label, for example through a wallet's signData request, learns every share. Never sign it outside these commands.

| Command | What it does | Role | Who |
|---|---|---|---|
| `just attest-deploy [--threshold 3] [--size 5]` | Deal the group and register its credential. A rerun resumes a record whose registration was not saved; if the ledger answers that the credential is registered already, an earlier registration landed, and the error names the stake address to check and the record to put its transaction in. `--threshold` and `--size` apply only when a new group is dealt: a rerun with other values is refused | deployer (fixed) | Deployment operator only |
| `just attest-sign <id> yes\|no\|void [--signers 1,3,5]` | Each attestor's partial signature and the combined one; submits nothing | deployer key (fixed) | Deployment operator only |
| `just attest-propose <id> yes\|no\|void [--signers 1,3,5]` | Propose with the group's signature, from the cutoff until the resolution timeout | resolver pays | Deployment operator only |
| `just attestor-run --dry-run [--every 1m]` | Each attestor recomputes the answer from the sources, and the command reports what `t` of them would propose; submits nothing and needs no mnemonic | reads only | Anyone |
| `just attestor-run [--signers 1,2,3,4,5] [--every 1m]` | The same, and when `t` agree, their partial signatures combine and the group proposes | resolver pays | Deployment operator only |

### Derived markets

Record: `deployments/<network>.derived.json`. A derived market is resolved by other markets' final results through a `derived` instance: once its legs decide it, anyone may propose the outcome they give, and the chain checks it against the legs. The question is written from the legs, so none is given. The instance is registered in the creation transaction (2 tADA deposit, which cannot be taken back), unless an earlier market with the same formula registered it. The formula also goes into the creation's CIP-20 message, so the keeper finds derived markets created elsewhere. See `derived` in [spec/verdict.md](../spec/verdict.md) §5.

| Command | What it does | Role | Who |
|---|---|---|---|
| `just market-create --combo <id>[:yes\|no],<id>[:yes\|no],… [--trading 10m] [--resolution 10m] [--claim 30m]` | A combo of up to 8 legs, each on Yes unless `:no`: Yes when every leg ends on its side, No as soon as one ends on the other side, otherwise Void | creator | Anyone |
| `just market-create --range <aboveLowId>,<aboveHighId>` | A range: Yes when the lower threshold's market ends Yes and the higher one's ends No. Both must be ADA/USD threshold markets observed at the same minute, the lower threshold's market before the higher one | creator | Anyone |
| `just market-create --given <id>[:yes\|no] --then <id>` | A conditional: if the `--given` market ends on its side (Yes unless `:no`), as the `--then` market ends; otherwise Void | creator | Anyone |
| `just derived-propose <id> [--as role]` | Propose the outcome the legs give now; refuses, naming the legs still pending, while they do not decide it | resolver | Anyone |

Trading closes at the earliest leg's cutoff, or sooner with `--trading`, never later: once a leg closes its answer may be known (an ADA/USD leg's cutoff is its observation minute). `market-create` refuses a leg that has closed and legs that close sooner than the minimum trading window allows. The resolution timeout falls after every leg can have a result (its timeout plus two challenge windows) and before any leg's claim deadline, after which a leg may be retired and can no longer be read; `market-create` refuses legs that already decide the formula.

### Open disputes

Record: `deployments/<network>.dispute.json`. On a market whose guardian is the `dispute` script, anyone can dispute a proposed result by locking the bond; the arbiter (`G_ns` on preprod) decides. See `dispute` in [spec/verdict.md](../spec/verdict.md) §5.

| Command | What it does | Role | Who |
|---|---|---|---|
| `just dispute-deploy [--bond 50] [--min-claim d]` | Register the dispute guardian, then, in the same run, the committee (c1 + c2) proposes it as the guardian of new markets, with `--min-claim` as the new minimum claim window (without it, the window stays as it is); rerun after the apply delay to apply. The bond is part of the guardian's script, so `--bond` applies only to a new record, and `--min-claim` goes only into the proposal: a rerun with another bond, or with `--min-claim` once the proposal is made, is refused | deployer, c1 + c2 sign (fixed) | Deployment operator only |
| `just bonds [id]` | Every dispute bond, its market and what will happen to it | reads only | Anyone |
| `just market-dispute <id> [--as role]` | Dispute a proposed result by locking the bond. Overturned, it comes back; confirmed, it goes to the Cardano treasury. The output gives the time the arbiter has until, and the time from which anyone may also let the proposal stand | bob | Anyone |
| `just bond-settle [--dry-run] [--every 1m] [--as role]` | Let stand the disputes the arbiter left into the last third of their window, and settle every bond whose dispute is over; the payer keeps the 2 ADA tip of a forfeited bond. `--dry-run` needs no mnemonic | mm | Anyone |

### The hosted keeper

Record: `deployments/<network>.keeper.json`. The keeper signs as account 0 of its own mnemonic (`KEEPER_MNEMONIC`, or `KEEPER_MNEMONIC_FILE` naming a file that holds it), never as a role of `MNEMONIC`. `keeper` and `keeper-id` take no `--as`. See [keeper.md](keeper.md).

| Command | What it does | Role | Who |
|---|---|---|---|
| `just keeper [--dry-run] [--max-tx 6] [--max-ada 10] [--min-balance 20] [--others 2] [--jobs a,b] [--summary <file>]` | One bounded pass of every hosted job, then exit. It lets disputes stand, registers the hosted resolver, proposes on the markets that name it, advances DAO polls, settles bonds and sweeps. Recorded markets come ahead of others, and each job looks at no more than `--others` markets the operator did not record. It logs one line per action and per transaction, and writes a Markdown summary (also to `GITHUB_STEP_SUMMARY`). A dry run needs no key, and warns of a low balance. A live pass fails without doing anything when the keeper's balance is under `--min-balance`, and does nothing when another pass holds its lock. It refuses to start when only `MNEMONIC` is set, and refuses words of which any account holds a role of the deployment | the keeper (account 0 of `KEEPER_MNEMONIC`) | Anyone, with your own keeper key; it proposes only on markets that name that key's credential |
| `just keeper-id [--write]` | The keeper's address, key hash, hosted resolver hash and reward address, from `KEEPER_MNEMONIC`. `--write` records them, and refuses to replace another recorded key. Like `keeper`, it refuses the deployment's own words | reads only | Anyone |
| `just keeper-fund <ada> [--as role]` | Pay the recorded keeper address (default `--as deployer`) | deployer | Anyone, with your own funds |

### Results as credentials

Record: `deployments/<network>.when-verdict.json`. A ContractsLibrary linear vesting grant whose beneficiary is `when_verdict(market, side, holder)` vests to the holder only once the market is final on that side. See `when_verdict` in [spec/verdict.md](../spec/verdict.md) §5.

| Command | What it does | Role | Who |
|---|---|---|---|
| `just grant-on <id> yes\|no\|void <ada> [--to role] [--as role] [--vest 1m] [--recover 7d]` | Register the credential (once) and lock the grant from `--as` to `--to` (default alice) | deployer | Anyone, with your own funds |
| `just grants` | Every recorded grant and its transactions | reads only | Anyone |
| `just grant-claim <id> [--as role]` | The holder claims once the market is final on the grant's side | alice | Anyone (the grant's holder) |
| `just grant-recover <id> [--as role]` | After the recovery time, the locker takes back a grant nobody could claim | deployer | Anyone (the grant's locker) |

### Range events

Record: `deployments/<network>.events.json`. A range event splits one question into 2 to 8 outcomes, ranges of a price or a list of options. One unit mints one token of each outcome, a complete set burns back for the unit, the winning outcome pays the unit, and a Void event pays the unit divided by the number of outcomes, rounded down. Its result is read from ordinary markets linked to it, one per threshold or option, each resolved as usual. The event mints until the earliest cutoff of its linked markets, and pays until the earliest of their claim deadlines. See `event` in [spec/verdict.md](../spec/verdict.md) §5. An event id, like a market id, may be given by its start, 8 characters or more.

| Command | What it does | Role | Who |
|---|---|---|---|
| `just event-deploy` | Publish the event script as a reference script in `reference_vault`, where its deposit stays for good. Optional: without it each event transaction carries the script | deployer | Anyone, with your own funds |
| `just events` | Every live event: its outcomes, the linked markets' status, the locked collateral, its phase and the result | reads only | Anyone |
| `just event-create --ada-usd 0.12,0.125,0.13 [--resolver role \| --dao \| --attestor] [--trading 1h] [--resolution d] [--claim d] [--unit N] [--collateral usdcx\|<unit>]` | One ADA/USD threshold market per threshold, all observed at the same minute (each with its CIP-20 terms, as `market-create --ada-usd`), then a range event over them. `--trading` defaults to an hour, since the markets are created one after another before the event. The question and the labels are written from the thresholds, so a question, `--doc` or `--labels` is refused | creator | Anyone (a `--resolver` key co-signs each market; `--attestor` and `--dao` need none) |
| `just event-create --ranges <id>,<id>,… ["<question>" \| --doc file.json] [--labels a,b,…]` | A range event over markets that exist, by ascending threshold. Over ADA/USD threshold markets whose questions are published, the thresholds are checked to ascend and the question and labels are written from them. The linked markets keep their own resolvers and windows, so `--resolver`, `--dao`, `--attestor`, `--trading`, `--resolution` and `--claim` are refused | creator | Anyone |
| `just event-create --options <id>,<id>,… ("<question>" \| --doc file.json) [--labels a,b,…]` | An options event: outcome k wins when market k alone resolves Yes. The same options are refused as for `--ranges` | creator | Anyone |
| `just event-mint <id> <k> [--as role]` | Mint k sets: one token of each outcome per unit, plus the mint fee, until the event's cutoff | alice | Anyone |
| `just event-burn <id> <k> [--as role]` | Burn k complete sets for k units, at any time until the claim deadline | alice | Anyone |
| `just event-redeem <id> [--as role]` | Redeem every position held: by the result once every linked market is final, else only the complete sets, saying from when the rest can be redeemed | alice | Anyone |
| `just event-sweep <id> [--as role]` | After the claim deadline, split what is left between the protocol and the creator, and return the vault's deposit to the creator | mm | Anyone |

### Combo tickets

Record: `deployments/<network>.combo.json`. A maker quotes "every leg ends on its side" with its own stake locked; anyone takes the whole quote; the legs' results decide who gets the pot, and the settlement pays both parties at their own addresses. Stakes are in tUSD; a leg is a market id (or a unique prefix of one), a colon and `yes` or `no`. See `combo` in [spec/verdict.md](../spec/verdict.md) §5.

| Command | What it does | Role | Who |
|---|---|---|---|
| `just combo-deploy [--window 3d] [--ref]` | Record the combo instance; `--window` is how long a ticket can still be settled by its legs after every leg is final (default 3 days), and `--ref` publishes the script as a reference script at the refs role's address. Rerunning is safe; another window is refused | deployer | Deployment operator only |
| `just combos [id]` | Every quote and ticket (or those with a leg on market `id`), each leg as it reads now, and what can happen next; needs no mnemonic | reads only | Anyone |
| `just combo-quote <leg>[,<leg>…] <maker-stake> <taker-stake> [--on-void refund\|drop] [--until 1h] [--settle-by 2d] [--as role]` | Quote the legs (default `--as mm`): the taker's stake wins the pot if every leg ends on its side. `--until` is how long the quote can be taken: at most until the earliest leg cutoff, which is the default, as the script refuses a take after any leg's cutoff. `--settle-by`, until when the legs decide it (default: the latest the legs allow) | mm | Anyone, with your own funds |
| `just combo-take <txHash#ix> [--as role]` | Take a whole quote (default `--as alice`), paid at that role's address | alice | Anyone, with your own funds |
| `just combo-cancel <txHash#ix>… [--as role]` | The maker takes back quotes nobody took, up to 20 at once (default `--as mm`) | mm | The quote's maker |
| `just combo-settle [txHash#ix] [--all] [--max 10] [--dry-run] [--every 1m] [--as role]` | Settle every ticket naming the role (default `mm`) as maker or taker once its legs decide, and refund those past their `settle_by`. The payer pays the fees, is paid nothing and never adds lovelace to a payout. `--all` also settles other parties' tickets, at most `--max` (default 10) transactions a round: anyone can pay a ticket-shaped output to the combo address, and each one settled costs the payer a fee. An out ref settles that one ticket, whoever its parties are | mm | Anyone |

## Example commands on preprod

The guardian (`guardian-watch --veto`), committee (`collateral-allow`), `dao-stake` and `attest-sign` lines need the operator's mnemonic, and `dao-poll` and `dao-vote` need a VGOV stake position (see [DAO-resolved markets](#dao-resolved-markets-l2)).

```bash
just markets                                    # list markets and their phase
just stats                                      # markets by phase and resolver, collateral locked, live orders (--json)
just smoke --tx                                 # compare the deployment with its records, then mint and burn a set
just faucet 100000000 --to alice                # 100 tUSD (base units, 6 decimals)
just market-create "Will ADA/USD close above 1.00 on 2026-12-31?" --trading 1h --resolution 1h --claim 7d --unit 1000000
just market-mint <market-id> 5 --as alice
just market-propose <market-id> yes --as resolver   # once trading has closed: before then it says from when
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

just market-create --range <above-0.11-id>,<above-0.13-id>   # ADA/USD at or above 0.11 and below 0.13, from two threshold markets
just market-create --combo <id-a>:yes,<id-b>:no              # A ends Yes and B ends No
just derived-propose <market-id> --as alice                  # propose a derived market once its legs decide it
just combo-quote <id-1>:yes,<id-2>:no 50 10     # 50 tUSD against 10 that both legs end on their sides
just combos                                     # quotes, tickets and what each leg reads now
just combo-take <txHash#ix> --as alice
just combo-settle --every 1m                    # settle mm's decided tickets, refund those past settle_by

just collateral-allow usdcx                     # the committee allows a stablecoin: propose, then rerun to apply
just market-create --ada-usd 0.13 --attestor --collateral usdcx   # a market that settles in it

just event-deploy                               # the event script as a reference script (optional)
just event-create --ada-usd 0.12,0.125,0.13 --attestor   # three threshold markets, then four ranges over them
just events                                     # outcomes, linked markets and result
just event-mint <event-id> 5 --as alice
just event-redeem <event-id> --as alice         # complete sets now; the rest once every linked market is final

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
| `just landing` | The dev server for the landing page and the brand sheet (`/brand`) |
| `just budget` | Measure each transaction's size and execution units on the TxEmulator, then refresh the budget table in the README |
| `just attack-report` | Regenerate `reports/attacks/`: every validator test and every rejection the end-to-end suites assert |
| `just review-proofs` | Rerun the 2026-12-11 review's proof tests against the current validators |
| `just practice-snapshot` | Write practice mode's snapshot of the live preprod deployment, `deployments/practice/preprod.json`, from public Koios (keyless) |
| `just live-attacks` | Build the live attack catalogue against live preprod markets, each with its honest twin, have the chain evaluate both through public Koios (the twin before the attack; nothing is signed or submitted), and write `reports/live-attacks/preprod.json`. `--only A9,A23` reruns some attacks; `--proof` writes `preprod.proof.json` |
| `just smoke-preprod [--tx]` | Check the generated tables in the README and `docs/`, then run `smoke` against preprod and the hosted app (needs `off-chain/.env.local`) |
| `just clean` | Remove build artifacts and `blueprint/plutus.json` |
