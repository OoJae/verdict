// The solvency proof (formal/, checked by `just prove` in CI): the z3 queries
// as their own headers state them, and the deliberately broken copies of the
// model that each must fail. Bundled at build time; pure parsing here.

export type Answer = "sat" | "unsat";

/** One file of formal/queries/: a theorem (z3 must answer unsat) or a witness (sat). */
export type ProofQuery = {
  id: string;
  file: string;
  kind: "theorem" | "witness";
  /** One answer per check-sat in the file. */
  expect: Answer[];
  claim: string;
  /** The spec rules and source lines it mirrors, as the header lists them. */
  mirrors: string[];
};

/** One entry of formal/controls.json: a rule dropped, and the theorems that must then fail. */
export type ProofControl = { id: string; broken: string; mirrors: string; refutes: string[] };

export type Proof = { theorems: ProofQuery[]; witnesses: ProofQuery[]; controls: ProofControl[] };

/** The `; key: value` lines that open a query file. */
function header(text: string): Record<string, string> {
  const h: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const m = /^; (\w+): (.*)$/.exec(line);
    if (!m) break;
    h[m[1]!] = m[2]!.trim();
  }
  return h;
}

/** A query file read from its header, or null if it is not one. */
export function parseQuery(file: string, text: string): ProofQuery | null {
  const h = header(text);
  if (!h.id || !h.expect || !h.claim) return null;
  const expect = h.expect.split(/\s+/);
  if (!expect.every((a): a is Answer => a === "sat" || a === "unsat")) return null;
  return {
    id: h.id,
    file,
    kind: expect.every((a) => a === "unsat") ? "theorem" : "witness",
    expect,
    claim: h.claim,
    mirrors: h.mirrors ? h.mirrors.split(";").map((s) => s.trim()).filter(Boolean) : [],
  };
}

function isControl(c: unknown): c is { id: string; broken: string; mirrors: string; queries: string[] } {
  if (typeof c !== "object" || c === null) return false;
  const x = c as Record<string, unknown>;
  return typeof x.id === "string" && typeof x.broken === "string" && typeof x.mirrors === "string" && Array.isArray(x.queries);
}

const order = (a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id, "en", { numeric: true });

/** The proof from the query files (path -> text) and the parsed controls.json. */
export function parseProof(files: Record<string, string>, controls: unknown): Proof {
  const queries = Object.entries(files)
    .map(([path, text]) => parseQuery(path.slice(path.lastIndexOf("/") + 1), text))
    .filter((q): q is ProofQuery => q !== null)
    .sort(order);
  const list = Array.isArray(controls) ? controls.filter(isControl) : [];
  return {
    theorems: queries.filter((q) => q.kind === "theorem"),
    witnesses: queries.filter((q) => q.kind === "witness"),
    controls: list.map((c) => ({ id: c.id, broken: c.broken, mirrors: c.mirrors, refutes: c.queries.map(String) })).sort(order),
  };
}
