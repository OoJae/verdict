# Solvency as a theorem

This folder holds an SMT-LIB model of the arithmetic that decides how much collateral may enter or leave a Verdict market, and the queries that make z3 prove facts about it over unbounded integers. The main one is the spec's invariant I1: until the claim deadline, a market's pools hold at least what its token holders are owed.

```bash
just prove                          # every query, every control, the vectors
node formal/prove.mjs --show X3     # z3's counterexample for one control
node formal/prove.mjs --write       # regenerate the Aiken vectors and the source pins after a change
```

It needs [z3](https://github.com/Z3Prover/z3) (`apt install z3`, `brew install z3`), and nothing else beyond Node. CI runs it on every push with the z3 that Ubuntu 24.04 ships (4.8.12). The full run takes a few seconds.

## What is modelled, and what is not

`model.smt2` restates, line by line, the parts of the validators that move numbers. Every definition cites the lines it mirrors:

- `phase.ak`: `effective` (the effective resolution, status before time), `fee` (rounded up), `payout`;
- `accountant.ak`: `classify` (the case table), `account_ok`, `sweep_split`;
- `pool.ak`: the withdraw handler's three modes (pure burn, sweep, account), its pool-input and pool-output rules (W2, AC2, AC3, including AC3's check that the pool output carries `canonical(md)`) and how `Δ` is counted (AC4);
- `outcome.ak`: the three status arcs (ProposeResolution, Veto, Arbitrate) with their time guards, and the CreateMarket and config bounds on the terms the arithmetic reads.

This is a model of the arithmetic, not of Plutus or of the ledger. It does not cover script evaluation, the encoding of datums and values, hashes, signatures, or who may act: the resolver and the guardian are left free, so every result holds whatever they decide. Those parts are covered by the Aiken validator tests and the end-to-end suites (see [docs/tests.md](../docs/tests.md)). The model takes these facts as given:

| Fact | Where it comes from |
|---|---|
| L1 A transaction is valid at time `t` only if `lo ≤ t < hi` for the bounds it sets | The ledger's validity interval (spec I12) |
| L2 A supply never goes below zero: burning needs the tokens | The ledger |
| L3 Spent pool collateral was in the pools; output quantities are not negative | The ledger |
| L4 Time never goes backwards | The ledger |
| L5 Only an accountant transaction for this market spends its pools or mints and burns its positions; anyone may pay into its pools | K15, W1–W3 (`pool.ak:95-128`) |
| The accountant reads the market's current status | One beacon per market (I5), carried only by the market UTxO (`outcome.ak:76-91`) |
| Distinct markets have distinct position names | Spec §7, "Market id length" |
| The collateral's issuer does not freeze or take back pool funds | Spec §7, "Collateral" |

No timing term of the market is assumed: the proofs hold for any cutoff, resolution window, challenge window or claim deadline.

## The queries

Each file in `queries/` states one claim in its header, cites the rule, and says what z3 must answer. A theorem asserts the negation of its claim and must come back `unsat` (no counterexample exists).

| Id | Claim |
|---|---|
| I1.0–I1.6 | I1 by induction: a new market is solvent, and every step keeps a solvent market solvent. The steps are time passing, a payment into the pools, a proposal, a veto, a decision, and any transaction the accountant accepts (mint, set burn, redemption under Yes, No, Void and a timeout, merge, pure burn, sweep) |
| I4.1 | Positions are created only by a K1 mint: equal YES and NO, on an Open market, before the cutoff, with Settings passing, and the pools' collateral growing by the unit plus the fee for each set |
| I6.1–I6.3 | A final effective resolution never changes: not as time passes, not by choosing a transaction's lower bound, not by any status arc |
| I7.1–I7.3 | Holders can always exit before the claim deadline: complete sets burn for their unit, and once final any tokens redeem for what they are owed, with the pools holding enough and without Settings. Only a mint depends on Settings |
| I12.1 | Where `resolve_after ≥ cutoff`, every mint happens strictly before any proposal can, because a validity range's upper bound is exclusive |
| P4, P7, P8, P12 | The kernel properties of the spec's Appendix A, for all integers rather than random samples |
| U1–U3 | No resolution pays more than the unit for a YES and a NO; under Void or a timeout each token gets exactly half the unit; once final, splitting a redemption pays exactly what doing it at once pays |
| T1 | `classify` gives every observation the row the spec's case table gives it |
| L1 | The validator's `unit % 2 == 0` is the model's `unit = 2h` |
| N1, N2 | Witnesses (must be `sat`): every path above can actually be taken, and the steps compose into a whole market. Without them, a contradiction in the model would make every theorem hold vacuously |

## Broken controls

A proof that cannot fail shows nothing. `controls.json` lists 22 copies of the model, each with one rule dropped or loosened by a one-line edit, and the theorems that must then fail. For each, `just prove` checks that the line occurs exactly once in the model (so the edit cannot silently miss) and that z3 finds a counterexample. They include a mint one base unit short (X2), burns that skip the pairing check (X3), unpaired burns paid while pending (X4), Void paying a whole unit (X5), a timeout read before a live proposal (X6, attack A38), a late veto, decision or proposal (X7–X9), a sweep mixing a planted pool with the market's own (X11, attack A28), a pool output carrying a planted datum that a sweep would pay to the attacker (X20, attack A69), a mint on a market that is no longer Open (X21), and time going backwards or a validity range that includes its upper bound (X19 and X22, to show the proofs rely on L4 and L1).

## The model against the code

There are two links between the model and the Aiken it mirrors, of different strength.

**Vectors, for the pure functions.** `prove.mjs` evaluates the model's `classify`, `account_ok`, `effective`, `payout`, `fee` and `sweep_split` with z3 on 775 inputs around every boundary of one market, and writes them to [`on-chain/lib/verdict/formal_vectors.ak`](../on-chain/lib/verdict/formal_vectors.ak), whose tests run the Aiken functions on the same inputs and expect the model's answers. If one of these functions drifts from the code, `aiken check` fails; a vectors file that is not what the model gives fails `just prove`. The market's terms are written into the generated file, so editing the test fixtures does not break it.

**Citations, for the rest.** The withdraw handler's modes, the pool-input and pool-output rules and the status arcs are not run against the code: they are matched to it by the line each definition cites. To keep those citations honest, [`sources.json`](sources.json) holds the sha256 of every Aiken file the model, the queries or the controls cite. `just prove` fails when one of them changes, until someone has compared the model with the new code and run `node formal/prove.mjs --write`.

## Results

Every theorem holds, every witness is found, and every control fails as it should. The model found no counterexample in the validators as shipped. The controls show which rules the proof rests on, and that the bounds are exact: one base unit less on a mint, or reading the timeout before a live proposal, is enough to lose solvency.

z3's non-linear integer arithmetic can stall on one random seed and answer at once on another. `prove.mjs` therefore runs each query under five seeds at once and takes whichever definite answer arrives soonest; a query that no seed settles within the time limit (`PROVE_TIMEOUT`, 10 s) fails the run. Evaluating the vectors is a single longer z3 run with its own limit (`PROVE_EVAL_TIMEOUT`, 120 s).
