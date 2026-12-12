# The hosted keeper

The hosted keeper runs on a schedule, so the steps that fall due on preprod get taken even when nobody is at a terminal. [`.github/workflows/keeper.yml`](../.github/workflows/keeper.yml) is scheduled every 10 minutes; each run is one bounded pass of `just keeper`, which then exits. GitHub starts scheduled runs on a best-effort basis: late, or not at all, when it is busy, and a new schedule can take hours to start. `gh workflow run keeper.yml` starts a pass at once, and the operator does so when the schedule falls behind. A pass signs as one key: account 0 of its own mnemonic, held in the `KEEPER_MNEMONIC` repository secret. That key holds no protocol role. The deployment's mnemonic (`MNEMONIC`), from which every protocol role is derived, never goes on the host.

Until the `KEEPER_MNEMONIC` secret is set, each run does nothing and succeeds. The keeper's public identity (address, key hash and resolver credential) is recorded in [`deployments/preprod.keeper.json`](../deployments/preprod.keeper.json). That file holds a placeholder until the operator records a key.

Code: [`keeper-cli.ts`](../off-chain/src/keeper-cli.ts) (commands), [`keeper-node.ts`](../off-chain/src/keeper-node.ts) (the key and the record), [`keepers/hosted.ts`](../off-chain/src/keepers/hosted.ts) (a pass on a host: its key, its lock, its submissions), [`keepers/pass.ts`](../off-chain/src/keepers/pass.ts) (a pass and its guard), [`keepers/job-set.ts`](../off-chain/src/keepers/job-set.ts) (the jobs), [`keepers/jobs.ts`](../off-chain/src/keepers/jobs.ts) (the jobs reading a host's records), [`verdict/keeper.ts`](../off-chain/src/verdict/keeper.ts) (the hosted resolver credential). `pass.ts`, `job-set.ts`, `resolver.ts` and `disputes.ts` need no Node, so practice mode runs them in the browser (below).

## What it does

A pass runs these jobs in this order, nearest deadline at the head. Each job reads the chain and acts only when its step is due.

| Job | What it may do | Who the validators let do it |
|---|---|---|
| `dispute-stand` | Let a disputed proposal stand when its arbiter has not decided by the last third of the decision window. The whole bond goes back to its challenger | Anyone (DG3) |
| `register` | Register the hosted resolver's reward address, once, when a market names it. It pays a 2 tADA deposit, which comes back only when the address is deregistered with the keeper's key | The keeper's key: the certificate of a native script needs the script's signature |
| `propose` | Propose on markets whose resolver is the hosted resolver, the operator's recorded markets ahead of others. The answer is Yes or No from the Kraken and Coinbase closes the question names, or Void where the question's void rule says (a close missing, or the two more than 0.5% apart). It proposes nothing while a source does not answer, and nothing on a market whose question is observed before its trading cutoff | The keeper's key, only on markets that name its credential (PR3) |
| `dao-advance` | Move each DAO poll along: accept a draft that has enough cosigning stake, end voting, tally, then end the poll and propose its winner, or close it | Anyone; a poll's effect is its market's resolver |
| `bond-settle` | Settle each dispute bond whose dispute is over, as its rule says: back to the challenger, or donated to the Cardano treasury less the settler's 2 tADA tip | Anyone (DB3–DB5) |
| `sweep` | After a market's claim deadline, sweep its pools, the operator's recorded markets ahead of others. The residual goes to the protocol's fee address and the creator, split by the pools' own snapshot. For a retired market, it sweeps only clean pools that pay this deployment's fee address | Anyone (K13) |

`propose` uses `resolverRound`, the same logic as `just resolver-run` (spec §8). It runs only on ADA/USD questions whose document it can rebuild and match to the market's `question_hash`. Anyone can name the hosted resolver without its consent, so it also skips a market whose question is observed before trading closes (its answer would be public while it still trades; the app flags such a market as a trap) or at or after its resolution timeout. Markets opened with `--resolver keeper` observe at the cutoff. Every proposal it makes still faces the market's challenge window, the guardian's veto and, on markets with open disputes, any holder's dispute.

In the tally, a vote's ada goes back to the address its staker voted from, when that address pays to the staker's key. Otherwise it goes to the enterprise address of the staker's credential, as with `just dao-advance`. Settling a forfeited bond pays the settler its 2 tADA tip.

What a step costs the keeper, measured on the emulator: about 0.32 tADA for a proposal, 2.17 tADA for the one registration (most of it the deposit), and about 0.96 tADA for a sweep. A sweep frees the pools' min-ADA, which comes back to the keeper (spec §7, "Pool lovelace"), but it pays the min-ADA of the two new outputs, to the fee address and to the creator, and the fee.

**The operator's markets.** `market-create --resolver keeper` adds each market it opens to the `markets` list of `deployments/<network>.keeper.json`. Commit that file with `deployments/<network>.questions.json`: the hosted runs read the default branch. `propose` and `sweep` serve these recorded markets before any other, then look at no more than 2 other markets per pass (`--others`), soonest deadline at the head. A recorded market raises an alert, and its run fails, when its answer still has not come 30 minutes after its observation time or by the last third of its resolution window, when the pass's cap leaves it out, and for an hour after it times out with no proposal. A dry run, such as CI's, only warns of these. A stranger's market never raises an alert: it could not, without letting anyone turn the runs red.

Other branches add a job by writing one `KeeperJob` (a name, what it may do, a check that it applies, and the work) and adding it to `keeperJobs` in `keepers/job-set.ts`. The hosted runs (`KEEPER_JOBS`) and practice mode both take their jobs from there.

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
- It refuses to start when only `MNEMONIC` is set, and, where both are set (a laptop), refuses a `KEEPER_MNEMONIC` that is `MNEMONIC`. It never falls back to the deployment's mnemonic.
- On a host `MNEMONIC` is not there to compare with. So the keeper derives the public key hashes of accounts 0–15 of its own words, the accounts the deployment's roles use, and refuses to run if any of them is a key of this deployment. Before it connects, it checks them against the deployment's records: the S_C admin and guardian keys, the DAO's stake-token mint key (the deployer's), a key arbiter of open disputes, and each grant's locker and holder. Before any transaction, it also checks the committee and the fee address's key from the chain. The deployment's mnemonic pasted into `KEEPER_MNEMONIC` is caught by the records alone (its accounts 2–7 are the admin and guardian keys), whatever the fee address is. The other accounts are derived only to compare their key hashes, then dropped.
- It holds one wallet, account 0. Every other role slot is sealed, the deployer's included, and asking for its wallet throws. The keeper's wallet sits in the `refs` slot, which no helper pays or signs with by default, so a helper that pays as the deployer fails instead of paying as the keeper.
- Every transaction goes through a guard before it is signed. The guard refuses one that needs any signature but the keeper's, pays only from the keeper's own UTxOs, and enforces the caps.
- It takes no `--as`.

**If the deployment's mnemonic was used.** The keeper refuses before it connects or signs anything, and says which account matched. Its words still sat where `KEEPER_MNEMONIC` is kept, so treat them as exposed. Delete the secret at once (`gh secret delete KEEPER_MNEMONIC --repo OoJae/verdict`), then move every role of the deployment to keys of a new mnemonic: the S_C admin and guardian keys and the committee through their own update steps, and the deployer's, the resolver's and the other roles' balances by plain payments.

**If the key leaks.** Whoever has it can spend the keeper's balance. They can also propose any outcome on markets that name the hosted resolver and are open and inside their resolution window. Each such proposal faces the challenge window, the guardian or arbiter, and open disputes. Nothing else is exposed: no other market, no config, no collateral. Keep the balance small, and follow "Rotating or revoking the key" below.

## Where its runs are visible

- **The workflow.** Every run is listed under [Actions → keeper](https://github.com/OoJae/verdict/actions/workflows/keeper.yml). The log has one line per action. The step summary has a table of every action with its transaction hash and a [Cardanoscan](https://preprod.cardanoscan.io) link, the keeper's balance, the caps, and each job with its reason when it did not run.
- **The chain.** Every transaction pays from the keeper's address, recorded in [`deployments/preprod.keeper.json`](../deployments/preprod.keeper.json).
- **CI.** The `keeper-dry-run` job of [`ci.yml`](../.github/workflows/ci.yml) runs a dry pass against preprod on every push and pull request. It uses no secret and no key. It reads preprod through keyless Koios, which limits requests per IP address, so the job retries once after a minute and fails if Koios still refuses. A low keeper balance is a warning there, not a failure.

## Bounds of a pass

- **Caps.** By default a pass submits at most 6 transactions (`--max-tx`) and spends at most 10 tADA (`--max-ada`). Spent means the lovelace that leaves the keeper's address (fees, deposits, anything paid away), less what comes back to it in the same transaction. A pass that reaches a cap stops, and the rest waits for the next pass.
- **Balance.** Below `--min-balance` (default 20 tADA), a live pass does nothing and fails, so the run turns red. A dry run warns of the low balance and goes on without failing, so CI's dry run on every push does not turn red because the keeper needs funds.
- **Strangers' markets.** Per job, at most 2 markets that the operator did not record (`--others`), so they cannot crowd the operator's out of a pass, and they cost at most about 2.6 tADA a pass.
- **One pass at a time.** The workflow's concurrency group runs one pass at a time and never cancels one in progress. On one machine, a lock file keeps two live passes apart; the second does nothing. The lock is written whole and then linked into place, so no pass ever reads it half written. It is taken over only when its holder has ended: a process on this host that is no longer running, or, for a holder on another host, a lock file untouched for 30 minutes. Two passes on different machines with the same key are caught by the guard and the ledger. The guard pays from the keeper's UTxOs as the provider lists them, less those it has spent, plus its own change not yet listed. It stops when a keeper UTxO it has seen is gone without its doing. Every transaction carries its pass's id (metadata label 7465), so two passes never build the same transaction: when both spend one UTxO, the ledger takes one and refuses the other as spending a spent input, and that pass stops. Either way it reports "another pass is at work", and the two reports never claim the same transaction (`keepers/keeper.test.ts`).
- **Unknown outcomes.** When the outcome of a submission is unknown, the guard counts its cost, never reuses its inputs, and stops the pass.
- **Rerun safety.** A job acts only when its step is due, and a step taken is no longer due. A second pass right after a full one does nothing (`keepers/keeper.test.ts`).
- **Time.** A pass starts no transaction 10 minutes after it began, and the workflow stops a run after 15 minutes. Each transaction is logged the moment it is counted, so a run stopped mid-job still names what it submitted.
- **Provider silence.** When the provider does not say whether the hosted resolver is registered (a rate limit, say), `register` and `propose` wait for the next pass instead of registering again.
- **Secrets.** Only the pass step sees `KEEPER_MNEMONIC` and the optional `DEMETER_URL`, and GitHub masks both in the log. The CLI scrubs provider URLs, keys and the mnemonic, from `KEEPER_MNEMONIC` or read from `KEEPER_MNEMONIC_FILE`, from the event lines and the summary it writes. Output of libraries and of Node's own error printer is not scrubbed by the CLI; on GitHub the masking covers it. The workflow never echoes a secret, and installs dependencies with their install scripts off.

## In practice mode

The app's practice mode runs the same pass in the browser tab, against the practice ledger (spec §10, PM8–PM11). The jobs, the guard and the caps are the ones above, from the same modules. [`frontend/src/data/practice/keeper.ts`](../frontend/src/data/practice/keeper.ts) supplies only what a host holds differently: the records the app bundles, the practice ledger, and a throwaway practice wallet of its own with 1,000 test ADA and no protocol role.
- **When it runs.** While its switch in the practice bar is on (the default), each move of the practice clock runs a pass at every moment on the way at which a step may fall due, then one at the time reached. Work that waits gets a pass of its own, as the next scheduled run would take it: the steps already due when the session opens, and those a pass left for later, 10 minutes after it. "Run the keeper" runs one pass at the clock's time. Practice takes a step at the moment it falls due; the hosted keeper takes it at its next run, up to 10 minutes later.
- **What it proposes.** It asks Kraken and Coinbase only for a minute they serve now, in real time, whatever the practice clock says: a minute that ended at least 10 minutes ago and that Kraken still keeps (about 12 hours of 1-minute candles). For any other minute it proposes nothing and says why, for a later one "the sources have no price for that minute yet". The practice market form offers the keeper as a resolver only for a market whose minute it can answer that way.
- **What it does not run.** `dao-advance`: the practice snapshot does not carry the DAO's state.
- **Where to see it.** The practice activity lists each action with its practice transaction, in the words of the run summary. The keeper's wallet is listed among the practice wallets, and cannot be chosen to act.

## Running one yourself

From `off-chain/`:

```sh
just keeper --dry-run --network preprod                       # what a pass would do; no key needed
KEEPER_MNEMONIC_FILE=~/keeper.mnemonic just keeper --network preprod
KEEPER_MNEMONIC_FILE=~/keeper.mnemonic just keeper-id         # the key's address, key hash and resolver
```

`--jobs propose,sweep` runs only the named jobs. `--others <n>` sets how many markets the operator did not record each job looks at per pass (0 serves recorded markets only). `--summary <file>` writes the Markdown summary, and `--lock <file>` names the lock file. If `off-chain/.env.local` sets `MNEMONIC`, the keeper refuses to start, even for a dry run, until `KEEPER_MNEMONIC` or `KEEPER_MNEMONIC_FILE` is set too.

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
3. Set `deployments/preprod.keeper.json` back to the placeholder (`keyHash`, `address` and `resolver` null; `markets` may stay). Then run `KEEPER_MNEMONIC_FILE=<new file> just keeper-id --write` and commit the record.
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

Anyone can create a market that names the hosted resolver, as for any script resolver (C11). Each costs its creator the creation fee (2 tADA in the preprod config) plus the market's min-ADA, which on preprod is no deterrent: test ADA is free. So:
- **No starvation.** Every pass serves the operator's recorded markets before any other. Strangers' markets that time out sooner cannot push them out.
- **A bounded drain.** Each job looks at no more than 2 strangers' markets a pass: at most about 0.64 tADA of proposals and 1.9 tADA of sweeps. Over a day of every-10-minute passes that can still add up, and once the balance falls under the minimum the keeper stops and its runs fail, which shows on the workflow page. Run with `--others 0` to serve recorded markets only; on GitHub, set the repository variable `KEEPER_OTHERS` to `0` (`gh variable set KEEPER_OTHERS --body 0 --repo OoJae/verdict`).
- **No forced answers.** The keeper proposes only on ADA/USD questions it can rebuild and check, observed inside the market's resolution window, never during trading.
- **No forced alerts.** Only a recorded market can turn a run red. A stranger's market that cannot be answered is skipped quietly.
