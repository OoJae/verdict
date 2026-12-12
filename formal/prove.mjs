// Runs the SMT model of the accountant's arithmetic through z3 and checks
// every answer (`just prove`).
//
//   formal/queries/*.smt2  each is appended to formal/model.smt2 and run;
//                          its `; expect:` header says what z3 must answer:
//                          unsat for a theorem, sat for a witness.
//   formal/controls.json   one-line edits of the model that drop a rule; each
//                          must turn the theorems it names sat (refuted).
//   vectors                the model's pure functions evaluated on generated
//                          inputs, written as Aiken tests that run the
//                          validators' own functions on the same inputs
//                          (`aiken check`).
//   formal/sources.json    the sha256 of every Aiken file the model cites. The
//                          withdraw modes and status arcs are matched to the
//                          code by those citations only, so any edit to a
//                          cited file fails the run until the model has been
//                          compared with it again.
//
// Usage: node formal/prove.mjs [--write] [--show <id>]
//   --write      regenerate on-chain/lib/verdict/formal_vectors.ak and
//                formal/sources.json
//   --show <id>  print z3's counterexample for a control, or its witness
//                for a query, e.g. --show X3
//
// z3 is found as $Z3 or on PATH. Each query runs under five random seeds at
// once, for up to PROVE_TIMEOUT seconds each (default 10): z3's non-linear
// arithmetic can stall on one seed and answer at once on another. The earliest
// definite answer (sat or unsat) is final, since z3 is sound either way; the
// run fails if no seed gives one. Evaluating the vectors is one long z3 run
// with its own limit, PROVE_EVAL_TIMEOUT seconds (default 120).

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
const root = fileURLToPath(new URL("..", import.meta.url));
const z3 = process.env.Z3 ?? "z3";
const timeout = Number(process.env.PROVE_TIMEOUT ?? 10);
const evalTimeout = Number(process.env.PROVE_EVAL_TIMEOUT ?? 120);
const seeds = [0, 1, 2, 3, 4];
const vectorsPath = root + "on-chain/lib/verdict/formal_vectors.ak";

const args = process.argv.slice(2);
const write = args.includes("--write");
const showIx = args.indexOf("--show");
const show = showIx >= 0 ? args[showIx + 1] : null;

const model = readFileSync(here + "model.smt2", "utf8");

function version() {
  const r = spawnSync(z3, ["--version"], { encoding: "utf8" });
  if (r.error || r.status !== 0) {
    console.error(`z3 not found (tried "${z3}"). Install it (apt install z3, brew install z3) or set Z3 to its path.`);
    process.exit(2);
  }
  return r.stdout.trim();
}

const z3args = (seed, limit = timeout) => ["-in", "-smt2", `-T:${limit}`, `smt.random_seed=${seed}`];

/** z3's output: the answers to the check-sats, any errors, all of it. */
function parse(out) {
  const lines = out.split("\n");
  const answers = lines.filter((l) => /^(sat|unsat|unknown|timeout)$/.test(l.trim())).map((l) => l.trim());
  const errors = lines.filter((l) => l.startsWith("(error"));
  return { answers, errors, out };
}

/** Run one SMT-LIB text and wait for it, for at most `limit` seconds. */
function run(text, seed, limit = timeout) {
  const r = spawnSync(z3, z3args(seed, limit), { input: text, encoding: "utf8", maxBuffer: 256 << 20 });
  return parse(r.stdout ?? "");
}

/** Start one SMT-LIB text; its process, and a promise of its output. */
function start(text, seed) {
  const proc = spawn(z3, z3args(seed));
  let out = "";
  proc.stdout.setEncoding("utf8");
  proc.stdout.on("data", (d) => (out += d));
  proc.stdin.on("error", () => {});
  const done = new Promise((resolve) => {
    proc.on("error", (e) => resolve({ answers: [], errors: [`(error "${e.message}")`], out: "", seed }));
    proc.on("close", () => resolve({ ...parse(out), seed }));
  });
  proc.stdin.end(text);
  return { proc, done };
}

/** Header fields of a query file: `; key: value` lines at the top. */
function header(text) {
  const h = {};
  for (const line of text.split("\n")) {
    const m = /^; (\w+): (.*)$/.exec(line);
    if (!m) break;
    h[m[1]] = m[2].trim();
  }
  return h;
}

/**
 * Settle a text whose check-sats should answer `expect`: run it under every
 * seed at once and take the earliest run that answers every check-sat with sat
 * or unsat (or reports an error), stopping the others. If none does, the
 * last run to finish.
 */
function settle(text, expect) {
  const started = Date.now();
  const definite = (r) =>
    r.errors.length > 0 || (r.answers.length === expect.length && r.answers.every((a) => a === "sat" || a === "unsat"));
  const runs = seeds.map((seed) => start(text, seed));
  return new Promise((resolve) => {
    let left = runs.length;
    let settled = false;
    for (const { done } of runs) {
      done.then((r) => {
        left -= 1;
        if (settled || (!definite(r) && left > 0)) return;
        settled = true;
        for (const { proc } of runs) if (proc.exitCode === null) proc.kill();
        resolve({ ...r, seconds: (Date.now() - started) / 1000 });
      });
    }
  });
}

const queries = readdirSync(here + "queries")
  .filter((f) => f.endsWith(".smt2"))
  .sort()
  .map((f) => {
    const text = readFileSync(here + "queries/" + f, "utf8");
    const h = header(text);
    for (const k of ["id", "expect", "claim"]) if (!h[k]) throw new Error(`formal/queries/${f}: no "; ${k}:" header`);
    const expect = h.expect.split(/\s+/);
    const checks = (text.match(/\(check-sat\)/g) ?? []).length;
    if (checks !== expect.length) throw new Error(`formal/queries/${f}: ${checks} check-sats, ${expect.length} expected answers`);
    return { file: f, text, ...h, expect };
  })
  .sort((a, b) => a.id.localeCompare(b.id, "en", { numeric: true }));
const byId = new Map(queries.map((q) => [q.id, q]));

let failures = 0;
const fail = (msg) => {
  failures += 1;
  console.log(`FAIL  ${msg}`);
};
const pad = (s, n) => (s + " ".repeat(n)).slice(0, Math.max(n, s.length));

console.log(version());
console.log(`model formal/model.smt2, ${model.split("\n").length} lines; ${queries.length} queries, each run under seeds ${seeds.join(" ")} at once, ${timeout} s limit`);

// ---------------------------------------------------------------- queries

let theorems = 0;
let witnesses = 0;
for (const q of queries) {
  const r = await settle(model + "\n" + q.text, q.expect);
  const got = r.answers.join(" ");
  if (r.errors.length > 0) {
    fail(`${q.id} (${q.file}): z3 reported ${r.errors.join("; ")}`);
    continue;
  }
  if (got !== q.expect.join(" ")) {
    fail(`${q.id} (${q.file}): expected ${q.expect.join(" ")}, z3 answered ${got || "nothing"}`);
    if (r.answers.includes("sat") && q.expect.includes("unsat")) console.log("      run with --show " + q.id + " for the counterexample");
    continue;
  }
  theorems += q.expect.filter((a) => a === "unsat").length;
  witnesses += q.expect.filter((a) => a === "sat").length;
  const took = `${r.seconds.toFixed(1)} s${r.seed > 0 ? `, seed ${r.seed}` : ""}`;
  console.log(`ok    ${pad(q.id, 5)} ${pad(got.length > 12 ? `${q.expect.length} x sat` : got, 9)} ${pad(took, 14)} ${q.claim}`);
  if (show === q.id && q.show && q.expect.length === 1) console.log(values(model, q, r.seed));
}

/** z3's model values for the query's `; show:` terms. */
function values(m, q, seed) {
  const r = run(`${m}\n${q.text}\n(get-value (${q.show}))\n`, seed);
  return r.out
    .split("\n")
    .slice(1)
    .map((l) => "      " + l)
    .join("\n");
}

// --------------------------------------------------------------- controls

const controls = JSON.parse(readFileSync(here + "controls.json", "utf8"));
let caught = 0;
for (const c of controls) {
  const n = model.split(c.find).length - 1;
  if (n !== 1) {
    fail(`${c.id}: the line it edits occurs ${n} times in formal/model.smt2, not once: ${c.find.trim()}`);
    continue;
  }
  const broken = model.replace(c.find, c.replace);
  const refuted = [];
  const started = Date.now();
  for (const id of c.queries) {
    const q = byId.get(id);
    if (!q || q.expect.length !== 1 || q.expect[0] !== "unsat") {
      fail(`${c.id}: ${id} is not a single theorem`);
      continue;
    }
    const r = await settle(broken + "\n" + q.text, ["sat"]);
    if (r.errors.length > 0) fail(`${c.id} on ${id}: z3 reported ${r.errors.join("; ")}`);
    else if (r.answers.join(" ") !== "sat") fail(`${c.id} (${c.broken}): ${id} still holds (z3 answered ${r.answers.join(" ") || "nothing"}), so the theorem does not depend on that rule`);
    else {
      refuted.push(id);
      if (show === c.id) {
        console.log(`      ${id} with ${c.id}:`);
        console.log(values(broken, q, r.seed));
      }
    }
  }
  if (refuted.length === c.queries.length) {
    caught += 1;
    const took = `${((Date.now() - started) / 1000).toFixed(1)} s`;
    console.log(`ok    ${pad(c.id, 5)} ${pad("sat", 9)} ${pad(took, 14)} broken: ${c.broken} (${c.mirrors}); refutes ${refuted.join(", ")}`);
  }
}

// ---------------------------------------------------------------- vectors
//
// The model and the validators' functions on the same inputs. The inputs
// are a fixed pseudo-random sample around every boundary of the fixtures'
// market; z3 evaluates the model on each, then a balanced selection (every
// label, accepted and refused) becomes Aiken tests. If a mirrored function
// and its Aiken original disagree on any vector, `aiken check` fails.

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}
const pick = (r, xs) => xs[Math.floor(r() * xs.length)];
const smtInt = (x) => (x < 0n ? `(- ${-x})` : `${x}`);
const readInt = (s) => {
  const m = /^\(- (\d+)\)$/.exec(s);
  return m ? -BigInt(m[1]) : BigInt(s);
};

// The fixtures' market (on-chain/lib/verdict/fixtures.ak) with three units:
// the fixtures' own, the smallest even unit, and an odd one, which no
// market can have but which exercises the rounding of both sides.
const terms = { cutoff: 1000n, ra: 1000n, rt: 2000n, cw: 100n, cd: 5000n, bps: 50n, share: 3000n };
const units = [1_000_000n, 2n, 7n];
const statuses = [
  ["Open", "Open"],
  ["(Proposed Yes 2100)", "Proposed { outcome: Yes, finalize_after: 2_100 }"],
  ["(Proposed No 2100)", "Proposed { outcome: No, finalize_after: 2_100 }"],
  ["(Proposed VoidOutcome 2100)", "Proposed { outcome: VoidOutcome, finalize_after: 2_100 }"],
  ["(Disputed Yes 2300)", "Disputed { proposed: Yes, decide_by: 2_300 }"],
  ["(Decided Yes)", "Decided { outcome: Yes }"],
  ["(Decided No)", "Decided { outcome: No }"],
  ["(Decided VoidOutcome)", "Decided { outcome: VoidOutcome }"],
];
const los = [null, 999n, 1000n, 2000n, 2001n, 2099n, 2100n, 2299n, 2300n, 5000n];
const his = [null, 999n, 1000n, 1001n, 2000n, 5000n, 5001n];
const shapes = [[0, 0], [0, 1], [1, 0], [1, 1], [2, 1], [3, 1], [2, 2]];
const feeOf = (k, u) => (k * u * terms.bps + 9999n) / 10000n;
const floorDiv = (a, b) => (a >= 0n ? a / b : -((-a + b - 1n) / b));

function sample(count) {
  const r = rng(20261212);
  const out = [];
  for (let i = 0; i < count; i++) {
    const u = pick(r, units);
    const st = Math.floor(r() * statuses.length);
    const y = BigInt(Math.floor(r() * 7) - 3);
    const n = BigInt(Math.floor(r() * 7) - 3);
    const [pin, pout] = pick(r, shapes);
    const lo = pick(r, los);
    const hi = pick(r, his);
    // Deltas around every requirement the case table can set for (y, n).
    const near = [0n, y * u, n * u, y * u + feeOf(y > 0n ? y : 0n, u), floorDiv((y + n) * u, 2n), floorDiv(-(y + n) * u, 2n)];
    const delta = pick(r, near) + BigInt(Math.floor(r() * 3) - 1);
    const extra = r() < 0.85;
    out.push({ u, st, y, n, pin, pout, lo, hi, delta, extra });
  }
  return out;
}

const smtOpt = (x) => (x === null ? "None" : `(Some ${smtInt(x)})`);
const akOpt = (x) => (x === null ? "None" : `Some(${x})`);
const smtMarket = (v) =>
  `(mk-market ${v.u} ${terms.cutoff} ${terms.ra} ${terms.rt} ${terms.cw} ${terms.cd} ${terms.bps} ${terms.share} ${statuses[v.st][0]})`;
const smtObs = (v) => `(mk-obs ${smtInt(v.y)} ${smtInt(v.n)} ${v.pin} ${v.pout} ${smtInt(v.delta)} ${smtOpt(v.lo)} ${smtOpt(v.hi)})`;

/** Evaluate ground terms of the model, one z3 run of up to PROVE_EVAL_TIMEOUT seconds. */
function evaluate(terms) {
  const text = `${model}\n(check-sat)\n${terms.map((t) => `(eval ${t})`).join("\n")}\n`;
  const r = run(text, 0, evalTimeout);
  if (r.errors.length > 0) throw new Error(`z3 could not evaluate the vectors: ${r.errors[0]}`);
  const lines = r.out.split("\n").slice(1).filter((l) => l.trim() !== "");
  if (lines.length !== terms.length) {
    throw new Error(`z3 evaluated ${lines.length} of ${terms.length} vector terms within ${evalTimeout} s (raise PROVE_EVAL_TIMEOUT on a slow machine)`);
  }
  return lines.map((l) => l.trim());
}

const labelOf = { KMint: "KMint", KMintUnequal: "KMintUnequal", KMixed: "KMixed", KBurnSet: "KBurnSet", KRedeem: "KRedeem", KUnpairedPending: "KUnpairedPending", KMerge: "KMerge", KTouch: "KTouch", KMintLate: "KMintLate", KAccountAfterDeadline: "KAccountAfterDeadline" };

function accountVectors() {
  const vs = sample(12000);
  const results = evaluate(vs.flatMap((v) => [`(classify ${smtMarket(v)} ${smtObs(v)})`, `(account-ok ${smtMarket(v)} ${smtObs(v)} ${v.extra})`]));
  const buckets = new Map();
  vs.forEach((v, i) => {
    v.label = results[2 * i];
    v.ok = results[2 * i + 1] === "true";
    if (!labelOf[v.label]) throw new Error(`unexpected label from z3: ${v.label}`);
    const key = `${v.label} ${v.ok}`;
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(v);
  });
  const chosen = [];
  for (const key of [...buckets.keys()].sort()) chosen.push(...buckets.get(key).slice(0, 40));
  for (const label of Object.keys(labelOf)) {
    if (!chosen.some((v) => v.label === label)) throw new Error(`no vector reaches ${label}`);
  }
  for (const label of ["KMint", "KBurnSet", "KRedeem", "KMerge"]) {
    for (const ok of [true, false]) if (!chosen.some((v) => v.label === label && v.ok === ok)) throw new Error(`no vector where ${label} is ${ok ? "accepted" : "refused"}`);
  }
  return chosen;
}

function effectiveVectors() {
  const vs = [];
  for (let st = 0; st < statuses.length; st++) for (const lo of los) vs.push({ st, lo });
  const results = evaluate(vs.map((v) => `(effective ${statuses[v.st][0]} ${terms.rt} ${smtOpt(v.lo)})`));
  return vs.map((v, i) => ({ ...v, e: results[i] }));
}

function payoutVectors() {
  const effs = [["(Final Yes)", "Final(Yes)"], ["(Final No)", "Final(No)"], ["(Final VoidOutcome)", "Final(VoidOutcome)"], ["TimedOut", "TimedOut"], ["Pending", "Pending"]];
  const vs = [];
  for (let e = 0; e < effs.length; e++) for (const u of units) for (const [y, n] of [[0n, 0n], [3n, 3n], [3n, 0n], [0n, 3n], [3n, 2n], [1n, 4n], [5n, 0n]]) vs.push({ e, u, y, n });
  const results = evaluate(vs.map((v) => `(payout ${effs[v.e][0]} ${v.u} ${v.y} ${v.n})`));
  return vs.map((v, i) => ({ ...v, eff: effs[v.e][1], p: results[i] }));
}

function feeVectors() {
  const vs = [];
  for (const k of [1n, 2n, 3n, 7n, 1000n]) for (const u of units) for (const bps of [0n, 1n, 50n, 199n, 200n]) vs.push({ k, u, bps });
  const results = evaluate(vs.map((v) => `(fee ${v.k} ${v.u} ${v.bps})`));
  return vs.map((v, i) => ({ ...v, f: readInt(results[i]) }));
}

function sweepVectors() {
  const vs = [];
  for (const r of [0n, 1n, 2n, 3n, 9999n, 10000n, 10001n, 1_000_000_007n]) for (const bps of [0n, 1n, 3000n, 4999n, 5000n]) vs.push({ r, bps });
  const results = evaluate(vs.flatMap((v) => [`(sweep-protocol ${v.r} ${v.bps})`, `(sweep-creator ${v.r} ${v.bps})`]));
  return vs.map((v, i) => ({ ...v, pc: readInt(results[2 * i]), cc: readInt(results[2 * i + 1]) }));
}

/** An Aiken integer literal with `_` every three digits, as the code base writes them. */
const ak = (x) => {
  const s = (x < 0n ? -x : x).toString().replace(/\B(?=(\d{3})+(?!\d))/g, "_");
  return x < 0n ? `-${s}` : s;
};
const akEff = (s) => s.replace(/^\(Final (\w+)\)$/, "Final($1)");
const akOptInt = (s) => {
  if (s === "None") return "None";
  const m = /^\(Some (.*)\)$/.exec(s);
  return `Some(${readInt(m[1])})`;
};

function aikenModule() {
  const acct = accountVectors();
  const eff = effectiveVectors();
  const pay = payoutVectors();
  const fees = feeVectors();
  const sweeps = sweepVectors();
  const st = (i) => statuses[i][1];
  const lines = [];
  lines.push("//// Generated by `node formal/prove.mjs --write` from formal/model.smt2. Do not");
  lines.push("//// edit: `just prove` fails if this file differs from what the model gives.");
  lines.push("////");
  lines.push("//// Each vector is an input and the answer z3 computed for it from the SMT");
  lines.push("//// model of the accountant. The tests run the validators' own functions on");
  lines.push("//// the same inputs, so a model that drifts from the Aiken it mirrors fails");
  lines.push("//// `aiken check`. Only these pure functions are checked this way; the");
  lines.push("//// withdraw modes and status arcs are matched to the code by the line");
  lines.push("//// citations in the model, pinned by formal/sources.json.");
  lines.push("");
  lines.push("use aiken/collection/list");
  lines.push("use verdict/accountant.{");
  lines.push("  KAccountAfterDeadline, KBurnSet, KMerge, KMint, KMintLate, KMintUnequal,");
  lines.push("  KMixed, KRedeem, KTouch, KUnpairedPending, Label, Observation, account_ok,");
  lines.push("  classify, sweep_split,");
  lines.push("}");
  lines.push("use verdict/fixtures.{market}");
  lines.push("use verdict/phase.{effective, fee, payout}");
  lines.push("use verdict/types.{");
  lines.push("  Decided, Disputed, Effective, Final, MarketDatum, No, Open, Proposed, Status,");
  lines.push("  TimedOut, Pending, VoidOutcome, Yes,");
  lines.push("}");
  lines.push("");
  lines.push("/// The market the vectors were computed for: every term the model reads is");
  lines.push("/// written here, so the vectors do not depend on the fixtures' values.");
  lines.push("fn md(status: Status, unit: Int) -> MarketDatum {");
  lines.push("  MarketDatum {");
  lines.push("    ..market(status),");
  lines.push("    unit: unit,");
  lines.push(`    cutoff: ${ak(terms.cutoff)},`);
  lines.push(`    resolve_after: ${ak(terms.ra)},`);
  lines.push(`    resolution_timeout: ${ak(terms.rt)},`);
  lines.push(`    challenge_window: ${ak(terms.cw)},`);
  lines.push(`    claim_deadline: ${ak(terms.cd)},`);
  lines.push(`    mint_fee_bps: ${ak(terms.bps)},`);
  lines.push(`    creator_share_bps: ${ak(terms.share)},`);
  lines.push("  }");
  lines.push("}");
  lines.push("");
  lines.push("/// (status, unit, YES minted, NO minted, pools in, pools out, delta, lo, hi,");
  lines.push("/// mint checks pass, the model's label, the model's verdict)");
  lines.push("fn account_vectors() -> List<(Status, Int, Int, Int, Int, Int, Int, Option<Int>, Option<Int>, Bool, Label, Bool)> {");
  lines.push("  [");
  for (const v of acct)
    lines.push(`    (${st(v.st)}, ${v.u}, ${v.y}, ${v.n}, ${v.pin}, ${v.pout}, ${v.delta}, ${akOpt(v.lo)}, ${akOpt(v.hi)}, ${v.extra ? "True" : "False"}, ${v.label}, ${v.ok ? "True" : "False"}),`);
  lines.push("  ]");
  lines.push("}");
  lines.push("");
  lines.push(`test model_agrees_on_account_ok() {`);
  lines.push("  list.all(");
  lines.push("    account_vectors(),");
  lines.push("    fn(v) {");
  lines.push("      let (status, unit, y, n, pin, pout, delta, lo, hi, extra, label, ok) = v");
  lines.push("      let ob = Observation { yes_minted: y, no_minted: n, pools_in: pin, pools_out: pout, delta, lo, hi }");
  lines.push("      classify(md(status, unit), ob) == label && account_ok(md(status, unit), ob, fn() { extra }) == ok");
  lines.push("    },");
  lines.push("  )");
  lines.push("}");
  lines.push("");
  lines.push(`/// (status, lo, the model's effective resolution), resolution timeout ${ak(terms.rt)}`);
  lines.push("fn effective_vectors() -> List<(Status, Option<Int>, Effective)> {");
  lines.push("  [");
  for (const v of eff) lines.push(`    (${st(v.st)}, ${akOpt(v.lo)}, ${akEff(v.e)}),`);
  lines.push("  ]");
  lines.push("}");
  lines.push("");
  lines.push("test model_agrees_on_effective() {");
  lines.push("  list.all(effective_vectors(), fn(v) {");
  lines.push("    let (status, lo, e) = v");
  lines.push(`    effective(status, ${ak(terms.rt)}, lo) == e`);
  lines.push("  })");
  lines.push("}");
  lines.push("");
  lines.push("/// (resolution, unit, YES burnt, NO burnt, the model's payout)");
  lines.push("fn payout_vectors() -> List<(Effective, Int, Int, Int, Option<Int>)> {");
  lines.push("  [");
  for (const v of pay) lines.push(`    (${v.eff}, ${v.u}, ${v.y}, ${v.n}, ${akOptInt(v.p)}),`);
  lines.push("  ]");
  lines.push("}");
  lines.push("");
  lines.push("test model_agrees_on_payout() {");
  lines.push("  list.all(payout_vectors(), fn(v) {");
  lines.push("    let (e, unit, y, n, p) = v");
  lines.push("    payout(e, unit, y, n) == p");
  lines.push("  })");
  lines.push("}");
  lines.push("");
  lines.push("/// (sets, unit, fee in basis points, the model's fee)");
  lines.push("fn fee_vectors() -> List<(Int, Int, Int, Int)> {");
  lines.push("  [");
  for (const v of fees) lines.push(`    (${v.k}, ${v.u}, ${v.bps}, ${v.f}),`);
  lines.push("  ]");
  lines.push("}");
  lines.push("");
  lines.push("test model_agrees_on_fee() {");
  lines.push("  list.all(fee_vectors(), fn(v) {");
  lines.push("    let (k, unit, bps, f) = v");
  lines.push("    fee(k, unit, bps) == f");
  lines.push("  })");
  lines.push("}");
  lines.push("");
  lines.push("/// (residual, creator share in basis points, the model's protocol and creator cuts)");
  lines.push("fn sweep_vectors() -> List<(Int, Int, Int, Int)> {");
  lines.push("  [");
  for (const v of sweeps) lines.push(`    (${v.r}, ${v.bps}, ${v.pc}, ${v.cc}),`);
  lines.push("  ]");
  lines.push("}");
  lines.push("");
  lines.push("test model_agrees_on_sweep_split() {");
  lines.push("  list.all(sweep_vectors(), fn(v) {");
  lines.push("    let (r, bps, pc, cc) = v");
  lines.push("    sweep_split(r, bps) == (pc, cc)");
  lines.push("  })");
  lines.push("}");
  lines.push("");
  return { text: lines.join("\n"), counts: { acct: acct.length, eff: eff.length, pay: pay.length, fees: fees.length, sweeps: sweeps.length } };
}

try {
  const started = Date.now();
  const { text, counts } = aikenModule();
  const took = `${((Date.now() - started) / 1000).toFixed(1)} s`;
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  const rel = "on-chain/lib/verdict/formal_vectors.ak";
  const summary = `${total} vectors (${counts.acct} accountant observations, ${counts.eff} effective resolutions, ${counts.pay} payouts, ${counts.fees} fees, ${counts.sweeps} sweep splits)`;
  if (write) {
    writeFileSync(vectorsPath, text);
    console.log(`wrote ${rel}: ${summary}`);
  } else if (!existsSync(vectorsPath) || readFileSync(vectorsPath, "utf8") !== text) {
    fail(`${rel} differs from what the model gives: run node formal/prove.mjs --write, then aiken check`);
  } else {
    console.log(`ok    vectors   ${pad(took, 14)} ${rel} is current: ${summary}; aiken check runs them against the validators' functions`);
  }
} catch (e) {
  fail(`vectors: ${e.message}`);
}

// ---------------------------------------------------------------- sources
//
// The withdraw modes, the pool-input rules and the status arcs are tied to
// the code by the model's line citations, not by vectors. So the run pins
// every Aiken file the model, the queries or the controls cite: an edit to
// one fails `just prove` until someone has compared the model with the new
// code and run --write.

{
  const rel = "formal/sources.json";
  const cited = new Set();
  const texts = [model, ...queries.map((q) => q.text), JSON.stringify(controls)];
  for (const t of texts) for (const m of t.matchAll(/\b([a-z_]+)\.ak:\d/g)) cited.add(m[1]);
  const dirs = ["on-chain/validators/", "on-chain/lib/verdict/"];
  const files = {};
  for (const name of [...cited].sort()) {
    const found = dirs.map((d) => `${d}${name}.ak`).filter((f) => existsSync(root + f));
    if (found.length !== 1) {
      fail(`sources: ${name}.ak is cited by the model but found ${found.length === 0 ? "nowhere" : "twice"} under ${dirs.join(" and ")}`);
      continue;
    }
    files[found[0]] = createHash("sha256").update(readFileSync(root + found[0])).digest("hex");
  }
  const pinned = existsSync(here + "sources.json") ? JSON.parse(readFileSync(here + "sources.json", "utf8")).files ?? {} : {};
  if (write) {
    const note = "sha256 of every Aiken file formal/model.smt2 cites. `just prove` fails when one changes: compare the model's citations with the new code, then run node formal/prove.mjs --write.";
    const sorted = Object.fromEntries(Object.entries(files).sort(([a], [b]) => a.localeCompare(b)));
    writeFileSync(here + "sources.json", JSON.stringify({ note, files: sorted }, null, 2) + "\n");
    console.log(`wrote ${rel}: ${Object.keys(files).length} cited files`);
  } else {
    const changed = [...new Set([...Object.keys(files), ...Object.keys(pinned)])].filter((f) => files[f] !== pinned[f]).sort();
    if (changed.length > 0) fail(`sources: ${changed.join(", ")} changed since the model was last compared with them (${rel}): check the model's citations against the new code, then run node formal/prove.mjs --write`);
    else console.log(`ok    sources                  ${Object.keys(files).length} cited Aiken files match ${rel}: ${Object.keys(files).map((f) => f.split("/").pop()).join(", ")}`);
  }
}

console.log(
  failures === 0
    ? `${theorems} theorems proved, ${witnesses} witnesses found, ${caught} of ${controls.length} broken models refuted`
    : `${failures} failure(s)`,
);
process.exit(failures === 0 ? 0 : 1);
