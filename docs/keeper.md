# The hosted keeper

The hosted keeper runs on a schedule, so the steps that fall due on preprod get taken even when nobody is at a terminal. Every 10 minutes, [`.github/workflows/keeper.yml`](../.github/workflows/keeper.yml) runs one bounded pass of `just keeper` and then exits. A pass signs as one key: account 0 of its own mnemonic, held in the `KEEPER_MNEMONIC` repository secret. That key holds no protocol role. The deployment's mnemonic (`MNEMONIC`), from which every protocol role is derived, never goes on the host.

Until the `KEEPER_MNEMONIC` secret is set, each run does nothing and succeeds. The keeper's public identity (address, key hash and resolver credential) is recorded in [`deployments/preprod.keeper.json`](../deployments/preprod.keeper.json). That file holds a placeholder until the operator records a key.

Code: [`keeper-cli.ts`](../off-chain/src/keeper-cli.ts) (commands), [`keeper-node.ts`](../off-chain/src/keeper-node.ts) (the key and the record), [`keepers/hosted.ts`](../off-chain/src/keepers/hosted.ts) (a pass and its guard), [`keepers/jobs.ts`](../off-chain/src/keepers/jobs.ts) (the jobs), [`verdict/keeper.ts`](../off-chain/src/verdict/keeper.ts) (the hosted resolver credential).

## What it does

A pass runs these jobs in this order, nearest deadline at the head. Each job reads the chain and acts only when its step is due.

| Job | What it may do | Who the validators let do it |
|---|---|---|
| `dispute-stand` | Let a disputed proposal stand when its arbiter has not decided by the last third of the decision window. The whole bond goes back to its challenger | Anyone (DG3) |
| `register` | Register the hosted resolver's reward address, once, when a market names it. It pays a 2 tADA deposit, which comes back only when the address is deregistered with the keeper's key | The keeper's key: the certificate of a native script needs the script's signature |
| `propose` | Propose on markets whose resolver is the hosted resolver. The answer is Yes or No from the Kraken and Coinbase closes the question names, or Void where the question's void rule says (a close missing, or the two more than 0.5% apart). It proposes nothing while a source does not answer | The keeper's key, only on markets that name its credential (PR3) |
| `dao-advance` | Move each DAO poll along: accept a draft that has enough cosigning stake, end voting, tally, then end the poll and propose its winner, or close it | Anyone; a poll's effect is its market's resolver |
| `bond-settle` | Settle each dispute bond whose dispute is over, as its rule says: back to the challenger, or donated to the Cardano treasury less the settler's 2 tADA tip | Anyone (DB3–DB5) |
| `sweep` | After a market's claim deadline, sweep its pools. The residual goes to the protocol's fee address and the creator, split by the pools' own snapshot. For a retired market, it sweeps only clean pools that pay this deployment's fee address | Anyone (K13) |

`propose` uses `resolverRound`, the same logic as `just resolver-run` (spec §8). It runs only on ADA/USD questions whose document it can rebuild and match to the market's `question_hash`. Every proposal it makes still faces the market's challenge window, the guardian's veto and, on markets with open disputes, any holder's dispute.

In the tally, a vote's ada goes back to the address its staker voted from, when that address pays to the staker's key. Otherwise it goes to the enterprise address of the staker's credential, as with `just dao-advance`. Sweeping frees the pools' min-ADA deposits, and these go to whoever sweeps, the keeper included (spec §7, "Pool lovelace"). Settling a forfeited bond pays the settler its 2 tADA tip.

Other branches add a job by writing one `KeeperJob` (a name, what it may do, a check that it applies, and the work) and appending it to `KEEPER_JOBS`.

## What it does not do, and why

These steps need a key the keeper must never hold, or they are not the keeper's to take.

| Step | Why it is not hosted |
|---|---|
| `market-veto`, `market-arbitrate`, `guardian-watch --veto/--arbitrate` | They need the guardian's keys (g1 + g2 of `G_ns`), which also act as the arbiter of the `dispute` script. A host holding them could overturn any proposal on any market |
| `attestor-run`, `attest-sign`, `attest-propose` | They need the attestor group's BLS shares, which are dealt from the deployer key |
| `resolver-run` for the deployment's resolver | That resolver is the `resolver` role of `MNEMONIC`, a protocol key. The hosted keeper resolves only markets that name its own credential |
| `collateral-allow`, `dispute-deploy` and any config change | The committee's keys (c1 + c2) and the S_C admin's keys (a1–a3) |
| `deploy`, `dao-deploy`, `dao-stake`, `stage-demo`, `attest-deploy` | The deployer key or `A_ns` |
| `market-retire` | The market's creator |
| `grant-claim`, `grant-recover`, `order-cancel` | The grant's holder or locker, the order's owner |
| `dao-poll`, `dao-vote`, draft-lock pruning | A staker's own position |
| `market-dispute` | Anyone with the bond may dispute, but it is a judgment that a result is wrong, with 50 tADA at stake. A keeper does not make it |
| `market-redeem`, `market-burn`, minting, trading | A holder's own positions |
| `market-merge` | Anyone may merge, but nothing falls due: it only tidies a market's pools |

## Its key, and what it can never do

**The hosted resolver.** A keeper-resolved market names as its resolver a native script that requires one signature, from the keeper's key: `{"type": "sig", "keyHash": <keeper key hash>}`. That is a script credential, not the key itself. CreateMarket requires the signature of every resolver key (C11), but names a script resolver without its consent, so the operator creates these markets without the keeper's key leaving the host. To propose, the script's withdrawal must authorize. The ledger accepts that withdrawal only when the transaction carries the keeper's signature and the script's reward address is registered, which the `register` job does once.

The chain enforces all of the following, whatever code the host runs:
- The keeper cannot veto or arbitrate: those need the guardian's `G_ns` keys, or the arbiter's on a market with open disputes.
- It cannot attest: that needs `t` of the group's BLS shares.
- It cannot change the market config or the committee: that needs c1 + c2, or the S_C admin a1–a3.
- It cannot move market funds at its own discretion. Pools are spent only under the accountant's rules, which pay by the market's terms. A sweep pays the residual to the fee address and the creator; the sweeper picks neither.
- It cannot propose on any market that does not name its credential, before `resolve_after`, after `resolution_timeout`, or on a market already proposed. Its proposal cannot shorten the challenge window.

The code adds these refusals:
- It refuses to start when only `MNEMONIC` is set, and refuses a `KEEPER_MNEMONIC` that is `MNEMONIC`. It never falls back to the deployment's mnemonic.
- It derives only account 0. Every other role slot is sealed, and asking for its wallet throws.
- Every transaction goes through a guard before it is signed. The guard refuses one that needs any signature but the keeper's, pays only from the keeper's UTxOs, and enforces the caps.
- It refuses to run when its key is a key of this deployment's admin, guardian, committee or fee address.
- It takes no `--as`.

**If the key leaks.** Whoever has it can spend the keeper's balance. They can also propose any outcome on markets that name the hosted resolver and are open and inside their resolution window. Each such proposal faces the challenge window, the guardian or arbiter, and open disputes. Nothing else is exposed: no other market, no config, no collateral. Keep the balance small, and follow "Rotating or revoking the key" below.

## Where its runs are visible

- **The workflow.** Every run is listed under [Actions → keeper](https://github.com/OoJae/verdict/actions/workflows/keeper.yml). The log has one line per action. The step summary has a table of every action with its transaction hash and a [Cardanoscan](https://preprod.cardanoscan.io) link, the keeper's balance, the caps, and each job with its reason when it did not run.
- **The chain.** Every transaction pays from the keeper's address, recorded in [`deployments/preprod.keeper.json`](../deployments/preprod.keeper.json).
- **CI.** The `keeper-dry-run` job of [`ci.yml`](../.github/workflows/ci.yml) runs a dry pass against preprod on every push and pull request. It uses no secret and no key. It reads preprod through keyless Koios, which limits requests per IP address, so the job retries once after a minute and fails if Koios still refuses.

## Bounds of a pass

- **Caps.** By default a pass submits at most 6 transactions (`--max-tx`) and spends at most 10 tADA (`--max-ada`). Spent means the lovelace that leaves the keeper's address (fees, deposits, anything paid away), less what comes back to it in the same transaction. A pass that reaches a cap stops, and the rest waits for the next pass.
- **Balance.** Below `--min-balance` (default 20 tADA), a live pass does nothing and fails, so the run turns red. A dry run reports the low balance as an alert and goes on.
- **One pass at a time.** The workflow's concurrency group runs one pass at a time and never cancels one in progress. On one machine, a lock file keeps two live passes apart; the second does nothing. Two passes on different machines with the same key are caught by the guard. It notes the keeper's UTxOs at the start, pays only from those (never one it has spent), and stops when one of them is gone without its doing. A submission the ledger refuses because an input is already spent is read the same way. Either way the pass stops and reports "another pass is at work".
- **Unknown outcomes.** When the outcome of a submission is unknown, the guard counts its cost, never reuses its inputs, and stops the pass.
- **Rerun safety.** A job acts only when its step is due, and a step taken is no longer due. A second pass right after a full one does nothing (`keepers/keeper.test.ts`).
- **Time.** The workflow stops a run after 15 minutes.
- **Secrets.** Only the pass step sees `KEEPER_MNEMONIC` and the optional `DEMETER_URL`. The CLI scrubs provider URLs, keys and mnemonics from every line it prints and from the summary. The workflow never echoes a secret.

## Running one yourself

From `off-chain/`:

```sh
just keeper --dry-run --network preprod                       # what a pass would do; no key needed
KEEPER_MNEMONIC_FILE=~/keeper.mnemonic just keeper --network preprod
KEEPER_MNEMONIC_FILE=~/keeper.mnemonic just keeper-id         # the key's address, key hash and resolver
```

`--jobs propose,sweep` runs only the named jobs. `--summary <file>` writes the Markdown summary, and `--lock <file>` names the lock file. If `off-chain/.env.local` sets `MNEMONIC`, the keeper refuses to start, even for a dry run, until `KEEPER_MNEMONIC` or `KEEPER_MNEMONIC_FILE` is set too.

A pass with your own key takes the same permissionless steps. It proposes only on markets that name your key's hosted resolver. A live pass refuses a key that differs from the one recorded in `deployments/<network>.keeper.json`, so in a fork you record your own key with `just keeper-id --write`, after setting the record back to the placeholder.

To run it on your own schedule, call it from cron:

```sh
*/10 * * * * cd /path/to/verdict/off-chain && KEEPER_MNEMONIC_FILE=$HOME/keeper.mnemonic npx tsx src/cli.ts keeper --network preprod >> keeper.log 2>&1
```

In a fork on GitHub, set the `KEEPER_MNEMONIC` secret, and optionally `DEMETER_URL`. GitHub runs scheduled workflows only from the default branch.

## Rotating or revoking the key

**Revoke** (stop it now):
1. Delete the secret (`gh secret delete KEEPER_MNEMONIC --repo OoJae/verdict`) or disable the workflow (`gh workflow disable keeper.yml --repo OoJae/verdict`). The next run does nothing.
2. Move the balance out: import the words into a CIP-30 wallet set to preprod (account 0) and send it elsewhere.

**Rotate:**
1. Generate a new mnemonic and keep it off the repository.
2. Markets that name the old hosted resolver can be proposed only with the old key. Before deleting the old key, let the old keeper propose on them, or wait until each passes its resolution timeout (`just markets` lists them).
3. Set `deployments/preprod.keeper.json` back to the placeholder (`keyHash`, `address` and `resolver` null). Then run `KEEPER_MNEMONIC_FILE=<new file> just keeper-id --write` and commit the record.
4. Replace the secret: `gh secret set KEEPER_MNEMONIC --repo OoJae/verdict < <new file>`.
5. Fund the new address (`just keeper-fund 100`) and move the old balance out.
6. The old resolver's 2 tADA registration deposit comes back only through a deregistration signed with the old key. No command here builds it.

**If the key is compromised**, do all of the above at once. Until the markets that name the old resolver are past their resolution timeout, watch them: the guardian (or the arbiter on markets with open disputes) can veto a wrong proposal, and any holder can dispute one.

## If it stops

Nothing on chain depends on the keeper to stay safe. For a market whose resolver is the hosted resolver:
- **No proposal by `resolution_timeout`.** The market is TimedOut. No transaction is needed: its effective resolution follows from time alone (spec §4). Complete sets still burn for their collateral until the claim deadline. Unpaired positions redeem for half the unit per token (K8).
- **A proposal made before it stopped** becomes final at the end of its challenge window, with no further transaction. Holders then redeem by its outcome.
- **The claim window.** The claim deadline is at least `resolution_timeout + 2 × challenge window + min_claim_window` (C8), so holders have time to redeem after a timeout or a final result. After the claim deadline nothing can be redeemed (K12), and anyone may sweep the residual to the fee address and the creator (K13).
- **Disputes.** The arbiter decides. If it has not decided by the last third of the decision window, anyone may let the proposal stand (DG3). If nobody does, the market lapses to Void at `decide_by` (spec §4) and the bond is donated when settled (DB4). After the claim deadline, any bond goes back to its challenger (DB5). `just bond-settle` takes these steps by hand.
- **DAO polls.** Anyone may advance them with `just dao-advance`. A DAO-resolved market whose poll does not end inside the resolution window times out.

## Spam

Anyone can create a market that names the hosted resolver, as for any script resolver (C11). Each costs its creator the creation fee (2 tADA in the preprod config) plus the market's min-ADA. The keeper proposes only on ADA/USD questions it can rebuild and check, and each proposal costs it a transaction fee of about 0.3 tADA. The caps bound what one pass spends. The funded balance bounds the total: under the minimum balance, the keeper stops and its runs fail, which shows on the workflow page.
