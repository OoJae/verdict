// Node-only side of the Verdict deploy and of the market commands: role
// wallets derived from one mnemonic, the network guard, the deploy profiles,
// and reading/writing deployments/<network>.json at the repository root.
//
// Roles are accounts of MNEMONIC (CIP-1852 account index per role), as the
// design allows for testnets. The M-of-N structure (A_ns, G_ns, committee) is
// real; on these profiles one operator holds every key.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  type BuiltTx,
  deserializeAddress,
  type IFetcher,
  MeshWallet,
  type NetworkInput,
  type TxPart,
  TxBuilder,
  TxError,
} from "@meshsdk/core";
import { parse as parseDotenv } from "dotenv";

import {
  type ChainProvider,
  createProvider,
  DEFAULT_NETWORK,
  describeProvider,
  type ChainEnv,
  loadEnv,
  loadEnvFiles,
  type Network,
  providerFromEnv,
  resolveNetwork,
  topupOnDevnet,
  walletFetcher,
} from "./node.js";
import { chainTime, koiosSubmitUrl, submitCbor, waitForTx } from "./chain.js";
import {
  type Action,
  compose,
  type DeployConfig,
  type DeploymentRecord,
  type QuestionDoc,
  questionText,
  refsFromRecord,
  runDeploy,
  type ScriptRefs,
  scriptsFromRecord,
  testUsdScript,
  TUSD_NAME,
  type VerdictContext,
  type VerdictScripts,
} from "./verdict/index.js";

/** Networks Verdict deploys to. Mainnet is documented in the design only. */
export const VERDICT_NETWORKS = ["devnet", "preview", "preprod"] as const;
export type VerdictNetwork = (typeof VERDICT_NETWORKS)[number];

/** Account index of each role in MNEMONIC. */
export const ROLE_ACCOUNTS = {
  deployer: 0,
  refs: 1,
  a1: 2,
  a2: 3,
  a3: 4,
  g1: 5,
  g2: 6,
  g3: 7,
  c1: 8,
  c2: 9,
  c3: 10,
  resolver: 11,
  mm: 12,
  creator: 13,
  alice: 14,
  bob: 15,
} as const;
export type Role = keyof typeof ROLE_ACCOUNTS;
export const ROLES = Object.keys(ROLE_ACCOUNTS) as Role[];

export type RoleWallet = { role: Role; wallet: MeshWallet; address: string; pkh: string };
export type RoleWallets = Record<Role, RoleWallet>;

/** Derive (and initialize) a wallet per role from one mnemonic. */
export async function roleWallets(
  words: string[],
  networkId: 0 | 1,
  fetcher?: IFetcher,
  submitter?: ChainProvider,
): Promise<RoleWallets> {
  const out = {} as RoleWallets;
  for (const role of ROLES) {
    const wallet = new MeshWallet({
      networkId,
      fetcher,
      submitter,
      key: { type: "mnemonic", words },
      accountIndex: ROLE_ACCOUNTS[role],
    });
    await wallet.init();
    const address = await wallet.getChangeAddress();
    out[role] = { role, wallet, address, pkh: deserializeAddress(address).pubKeyHash };
  }
  return out;
}

/** Floors, apply delays and windows per profile. */
export const PROFILES = {
  devnet: {
    bounds: { floorChallenge: 10_000, floorClaim: 30_000, floorWindow: 10_000 },
    applyDelay: 20_000,
    challengeWindow: 60_000,
    minTradingWindow: 10_000,
    minResolutionWindow: 10_000,
    minClaimWindow: 30_000,
  },
  preprod: {
    bounds: { floorChallenge: 300_000, floorClaim: 900_000, floorWindow: 300_000 },
    applyDelay: 300_000,
    challengeWindow: 900_000,
    minTradingWindow: 300_000,
    minResolutionWindow: 300_000,
    minClaimWindow: 900_000,
  },
} as const;

/** tUSD: 6 decimals; the faucet mints at most 10,000 tUSD per transaction. */
export const TUSD_MAX_PER_TX = 10_000_000_000n;
export const INITIAL_TUSD = 1_000_000_000n;

/** The deploy parameters for a network, with 2-of-3 role scripts from `w`. */
export function deployConfigFor(
  network: VerdictNetwork,
  w: RoleWallets,
  opts: { vault?: boolean } = {},
): DeployConfig {
  const p = network === "devnet" ? PROFILES.devnet : PROFILES.preprod;
  const tusd = { policy: testUsdScript(TUSD_MAX_PER_TX).hash, name: TUSD_NAME };
  return {
    network,
    networkId: 0,
    admin: { keys: [w.a1.pkh, w.a2.pkh, w.a3.pkh], threshold: 2 },
    guardian: { keys: [w.g1.pkh, w.g2.pkh, w.g3.pkh], threshold: 2 },
    adminSigners: [w.a1.pkh, w.a2.pkh],
    guardianSigners: [w.g1.pkh, w.g2.pkh],
    committee: { members: [w.c1.pkh, w.c2.pkh, w.c3.pkh], threshold: 2 },
    committeeSigners: [w.c1.pkh, w.c2.pkh],
    committeeNonce: "00",
    scApplyDelay: p.applyDelay,
    smApplyDelay: p.applyDelay,
    bounds: { ...p.bounds },
    tusdMaxPerTx: TUSD_MAX_PER_TX,
    initialConfig: {
      paused: false,
      feeAddress: { payment: { kind: "key", hash: w.deployer.pkh }, stake: null },
      allowedCollateral: [tusd],
      minUnit: 1_000_000n,
      creationFeeLovelace: 2_000_000n,
      mintFeeBps: 50,
      creatorShareBps: 3000,
      challengeWindow: p.challengeWindow,
      minTradingWindow: p.minTradingWindow,
      minResolutionWindow: p.minResolutionWindow,
      minClaimWindow: p.minClaimWindow,
    },
    refsTo: opts.vault ? "vault" : w.refs.address,
    initialTusd: INITIAL_TUSD,
  };
}

// ------------------------------------------------------------------ records

/** deployments/ at the repository root (two levels above src/ or dist/). */
export const DEPLOYMENTS_DIR = fileURLToPath(new URL("../../deployments/", import.meta.url));

export function deploymentPath(network: string, dir = DEPLOYMENTS_DIR): string {
  return join(dir, `${network}.json`);
}

/** deployments/<network>.questions.json: the question documents the frontend shows. */
export function questionsPath(network: string, dir = DEPLOYMENTS_DIR): string {
  return join(dir, `${network}.questions.json`);
}

/**
 * Add a market's question to deployments/<network>.questions.json (once), so
 * the frontend can show the text whose hash the market datum holds.
 */
export function recordQuestion(network: string, q: string | QuestionDoc, dir = DEPLOYMENTS_DIR): void {
  const path = questionsPath(network, dir);
  const list: unknown[] = existsSync(path) ? (JSON.parse(readFileSync(path, "utf-8")) as unknown[]) : [];
  const text = questionText(q);
  const known = list.some((e) => {
    if (typeof e === "string") return e === text;
    if (e === null || typeof e !== "object") return false;
    const d = e as Partial<QuestionDoc>;
    return questionText({
      title: String(d.title ?? ""),
      description: String(d.description ?? ""),
      sources: Array.isArray(d.sources) ? d.sources.map(String) : [],
      voidRule: String(d.voidRule ?? ""),
    }) === text;
  });
  if (known) return;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify([...list, q], null, 2)}\n`);
}

export function loadRecord(network: string, dir = DEPLOYMENTS_DIR): DeploymentRecord | null {
  const path = deploymentPath(network, dir);
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf-8")) as DeploymentRecord) : null;
}

export function saveRecord(rec: DeploymentRecord, dir = DEPLOYMENTS_DIR): void {
  const path = deploymentPath(rec.network, dir);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(rec, null, 2)}\n`);
}

// ------------------------------------------------------------------ network guard

/** INDEXER_URL as the root .env sets it, or as exported in the process. */
export function rootIndexerUrl(rootEnvPath = "../.env"): string {
  const fromFile = existsSync(rootEnvPath)
    ? (parseDotenv(readFileSync(rootEnvPath)).INDEXER_URL ?? "").trim()
    : "";
  return fromFile || (process.env.INDEXER_URL ?? "").trim();
}

/**
 * Refuse a deploy (or any write) whose target does not match the connection:
 * a public network while a local devnet's INDEXER_URL is set would land on the
 * devnet and record it as the public network; devnet needs INDEXER_URL.
 */
export function checkTarget(network: string, indexerUrl: string): asserts network is VerdictNetwork {
  if (!(VERDICT_NETWORKS as readonly string[]).includes(network)) {
    throw new Error(`Unknown network "${network}" (one of ${VERDICT_NETWORKS.join(", ")}; mainnet is not deployed)`);
  }
  if (network !== "devnet" && indexerUrl !== "") {
    throw new Error(
      `Refusing to use ${network}: INDEXER_URL is set in ../.env, so transactions would go to the local devnet. ` +
        "Stop the devnet (or clear INDEXER_URL), or pass --network devnet.",
    );
  }
  if (network === "devnet" && indexerUrl === "") {
    throw new Error("No local devnet: INDEXER_URL is empty in ../.env. Start one with `just -f devnet/Justfile dev`.");
  }
}

/**
 * The default network: devnet when a local devnet is up, else CARDANO_NETWORK
 * as the environment and the dotenv files set it (`loadEnvFiles`: .env.local
 * wins over ../.env), else DEFAULT_NETWORK. A devnet that is up while
 * CARDANO_NETWORK names another network somewhere other than ../.env (which
 * always names one) is ambiguous, so it is refused: pass --network.
 */
export function defaultNetwork(rootEnvPath = "../.env"): string {
  loadEnvFiles();
  const named = (process.env.CARDANO_NETWORK ?? "").trim();
  if (rootIndexerUrl(rootEnvPath) === "") return named || DEFAULT_NETWORK;
  const shared = existsSync(rootEnvPath) ? (parseDotenv(readFileSync(rootEnvPath)).CARDANO_NETWORK ?? "").trim() : "";
  if (named !== "" && named !== "devnet" && named !== shared) {
    throw new Error(
      `Which network? A local devnet is up (INDEXER_URL in ../.env), but CARDANO_NETWORK is ${named} ` +
        `(set in the environment or .env.local). Pass --network devnet, or stop the devnet to use ${named}.`,
    );
  }
  return "devnet";
}

/**
 * On a public network, check that the provider serves the network the name
 * says (preprod magic 1, preview magic 2), so a key for one network does not
 * deploy to another.
 */
export async function checkNetworkMagic(provider: ChainProvider, network: VerdictNetwork): Promise<void> {
  if (network === "devnet") return;
  const expected = network === "preprod" ? 1 : 2;
  let magic: number | undefined;
  // A public endpoint can fail one request in passing, so ask up to 3 times.
  for (let attempt = 0; attempt < 3 && magic === undefined; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 2000 * attempt));
    try {
      // Blockfrost-compatible: { network_magic }; Koios: [{ networkmagic }].
      const g = await provider.get("genesis");
      const v = Array.isArray(g) ? (g[0]?.networkmagic ?? g[0]?.network_magic) : g?.network_magic;
      if (v !== undefined) magic = Number(v);
    } catch {
      // retried, then reported below
    }
  }
  if (magic === undefined) throw new Error("Could not read the network magic from the provider");
  if (magic !== expected) throw new Error(`The provider serves network magic ${magic}, not ${network} (${expected})`);
}

// ------------------------------------------------------------------ runtime

export type VerdictRuntime = {
  network: VerdictNetwork;
  provider: ChainProvider;
  networkInput: NetworkInput;
  builder: TxBuilder;
  wallets: RoleWallets;
  record: DeploymentRecord;
  scripts: VerdictScripts;
  refs: ScriptRefs;
  ctx: VerdictContext;
  now(): Promise<number>;
  /**
   * Build with `payer`'s wallet, sign with it and the `signers` roles, submit
   * and wait until the transaction is visible. Returns the built transaction.
   */
  send(payer: Role, actions: Action | Action[] | TxPart[], signers?: Role[]): Promise<BuiltTx>;
};

/** Pieces a runtime or a deploy needs, so tests can supply an emulator. */
export type Connection = {
  network: VerdictNetwork;
  provider: ChainProvider;
  networkInput: NetworkInput;
  builder: TxBuilder;
  wallets: RoleWallets;
  now: () => Promise<number>;
  /**
   * Wait until `txHash` is visible to the provider; `resubmit` sends the same
   * signed transaction again while it is not.
   */
  waitFor: (txHash: string, resubmit?: () => Promise<unknown>) => Promise<void>;
  /** A second submit path (signed CBOR hex), tried alongside the provider's. */
  alsoSubmit?: (signedCbor: string) => Promise<unknown>;
  log?: (msg: string) => void;
};

export function partsOf(actions: Action | Action[] | TxPart[]): TxPart[] {
  if (Array.isArray(actions) && actions.length > 0 && "kind" in (actions[0] as object)) {
    return actions as TxPart[];
  }
  return compose(...([actions].flat() as Action[]));
}

const signersOf = (w: RoleWallets, roles: Role[]) => [...new Set(roles)].map((r) => w[r].wallet);

/**
 * The provider's own words for a failure: Mesh keeps them as the error's
 * `cause`, often a JSON string ({ data, status }) that error printers skip.
 */
export function causeText(err: unknown): string {
  const parts: string[] = [];
  let e: unknown = (err as { cause?: unknown })?.cause;
  for (let depth = 0; e !== undefined && e !== null && depth < 5; depth++) {
    if (typeof e === "string") {
      try {
        const j = JSON.parse(e) as { data?: unknown; status?: unknown };
        parts.push(j && typeof j === "object" && "data" in j ? `${j.status ?? ""} ${JSON.stringify(j.data)}`.trim() : e);
      } catch {
        parts.push(e);
      }
      break;
    }
    if (e instanceof Error) parts.push(e.message);
    else parts.push(JSON.stringify(e));
    e = (e as { cause?: unknown }).cause;
  }
  return parts.join(" <- ");
}

/** Submit, and on failure rethrow with the provider's reason in the message. */
export async function submitExplained(built: BuiltTx): Promise<void> {
  try {
    await built.submit();
  } catch (err) {
    const why = causeText(err);
    if (!why) throw err;
    throw new Error(`${err instanceof Error ? err.message : String(err)}\n  provider: ${why}`, { cause: err });
  }
}

/**
 * Submit through the provider and, when the connection has one, the second
 * path as well. Only the provider's refusal is reported: the second path
 * often refuses a transaction the provider has already relayed.
 */
async function submitBoth(conn: Connection, built: BuiltTx): Promise<void> {
  await submitExplained(built);
  const cbor = built.signedTx;
  if (conn.alsoSubmit && cbor) await conn.alsoSubmit(cbor).catch(() => undefined);
}

/**
 * What a failed submit says of the transaction: "refused" when the provider
 * answered and did not take it, "unknown" when it may be on its way, null when
 * the error is not a submit's. Mesh reports a 400 the ledger or a script
 * refused as REJECTED, and every other failure as SUBMIT_FAILED, even an
 * answer that proves the request was not taken: a wrong or missing key (401,
 * 403), a rate limit (429), a body it would not read (413). Those are refusals
 * too. Only no answer, a timeout (408, or none at all), a 425 or a server
 * error (5xx) leaves the outcome unknown. So does a SUBMIT_FAILED whose
 * reason is "refused": Mesh gives it to a ledger refusal it could not count,
 * from a wallet or while an earlier send may have gone through, and says the
 * refusal proves nothing.
 */
export function submitOutcome(err: unknown): { outcome: "refused" | "unknown"; status?: number; error: unknown } | null {
  for (let e = err, depth = 0; e !== undefined && e !== null && depth < 5; depth++) {
    if (TxError.is(e, "REJECTED")) return { outcome: "refused", error: e };
    if (TxError.is(e, "SUBMIT_FAILED")) {
      const d = ((e as { details?: unknown }).details ?? {}) as { reason?: string; status?: number };
      if (d.reason === "refused") return { outcome: "unknown", error: e };
      const s = d.status;
      if (s !== undefined) {
        const answered = s >= 400 && s < 500 && s !== 408 && s !== 425;
        return { outcome: answered ? "refused" : "unknown", status: s, error: e };
      }
      const said = d.reason === "unauthorized" || d.reason === "rateLimited";
      return { outcome: said ? "refused" : "unknown", error: e };
    }
    e = (e as { cause?: unknown }).cause;
  }
  return null;
}

/**
 * Submit, then wait until the transaction is visible, resending the same
 * bytes meanwhile. A submit the provider refused fails at once: nothing was
 * taken, so running the command again is safe. A submit whose outcome is
 * unknown (no answer, a timeout, a server error: the transaction may be on its
 * way) is not a failure: building again would make a second transaction that
 * can land beside the one already sent. So its hash is logged at once and
 * waited for, the same bytes resent while it is not visible; a timeout names
 * it. A resend that the node refuses because the same bytes are already in
 * (Yaci: "All inputs are spent. Transaction has probably already been
 * included") does not end the wait: Mesh knows those bytes were sent, and the
 * wait reports a resend's error only if it times out.
 */
export async function submitAndWait(conn: Connection, built: BuiltTx): Promise<void> {
  try {
    await submitBoth(conn, built);
  } catch (err) {
    const said = submitOutcome(err);
    if (said?.outcome === "refused" && TxError.is(said.error, "SUBMIT_FAILED")) {
      // Mesh's own words for SUBMIT_FAILED say the outcome is unknown; here it is not.
      const http = said.status === undefined ? "" : ` (HTTP ${said.status})`;
      const why = causeText(said.error);
      throw new Error(`The provider refused ${built.txHash}${http}; it was not submitted.${why ? `\n  provider: ${why}` : ""}`, { cause: err });
    }
    if (said?.outcome !== "unknown") throw err;
    conn.log?.(`submit of ${built.txHash} has an unknown outcome (it may be on its way); waiting for it and resending the same bytes`);
  }
  await conn.waitFor(built.txHash, () => submitBoth(conn, built));
}

/** Deploy (or resume) on an open connection, persisting the record after every step. */
export async function deployOn(
  conn: Connection,
  opts: { vault?: boolean; prev?: DeploymentRecord | null; save?: (rec: DeploymentRecord) => void } = {},
): Promise<{ record: DeploymentRecord; scripts: VerdictScripts; refs: ScriptRefs }> {
  const w = conn.wallets;
  const cfg = deployConfigFor(conn.network, w, { vault: opts.vault });
  const roleSigners = signersOf(w, ["deployer", "a1", "a2", "g1", "g2", "c1", "c2"]);
  return runDeploy(
    {
      fetcher: conn.provider,
      builder: conn.builder,
      payer: w.deployer.wallet,
      changeAddress: w.deployer.address,
      sign: async (built) => {
        await built.sign({ signers: roleSigners });
      },
      submitAndWait: async (built) => {
        await submitAndWait(conn, built);
        return built.txHash;
      },
      now: conn.now,
      log: conn.log,
    },
    cfg,
    opts.prev ?? null,
    (rec) => opts.save?.(rec),
  );
}

/** A market runtime on an open connection and an existing deployment record. */
export async function runtimeOn(conn: Connection, record: DeploymentRecord): Promise<VerdictRuntime> {
  const scripts = scriptsFromRecord(record);
  const refs = await refsFromRecord(conn.provider, record);
  const ctx: VerdictContext = { scripts, clock: conn.builder, refs };
  return {
    ...conn,
    record,
    scripts,
    refs,
    ctx,
    send: async (payer, actions, signers = []) => {
      const built = await conn.builder.build(partsOf(actions), { payer: conn.wallets[payer].wallet });
      await built.sign({ signers: signersOf(conn.wallets, [payer, ...signers]) });
      await submitAndWait(conn, built);
      return built;
    },
  };
}

/**
 * Open a connection from the environment: the network guard, the provider
 * (by `providerFromEnv` precedence), the role wallets and a TxBuilder.
 * `opts.mnemonic` replaces MNEMONIC (a throwaway devnet wallet, for example).
 * `opts.readOnly` lets a command that only reads run without MNEMONIC: the
 * role wallets then come from a throwaway mnemonic, so they hold nothing and
 * name no role of the deployment. `opts.wallets` derives the wallets from the
 * mnemonic in place of `roleWallets` (the hosted keeper derives one account).
 */
export async function connectFromEnv(
  networkArg?: string,
  log?: (msg: string) => void,
  opts: {
    mnemonic?: string[];
    readOnly?: boolean;
    wallets?: (words: string[], fetcher: IFetcher, submitter: ChainProvider) => Promise<RoleWallets>;
  } = {},
): Promise<Connection> {
  // Before anything reads the environment (the network, the guard, the keys).
  loadEnvFiles();
  const network = networkArg ?? defaultNetwork();
  checkTarget(network, rootIndexerUrl());
  const loaded = loadEnv();
  let mnemonic = opts.mnemonic ?? (loaded.ok ? loaded.env.mnemonic : undefined);
  if (mnemonic === undefined) {
    const missing = loaded.ok ? ["MNEMONIC"] : loaded.missing;
    if (!opts.readOnly || missing.some((m) => m !== "MNEMONIC")) {
      throw new Error(`Missing required configuration: ${missing.join(", ")}. See .env.example.`);
    }
    mnemonic = MeshWallet.brew() as string[];
    log?.("no MNEMONIC: reading only (the roles' own wallets are not known)");
  }
  const cardanoNetwork: Network = network === "devnet" ? "preprod" : network;
  const providerConfig = providerFromEnv(process.env, cardanoNetwork);
  const env: ChainEnv = { mnemonic, network: cardanoNetwork, networkId: 0, provider: providerConfig };
  const provider = createProvider(providerConfig);
  log?.(`network: ${network} via ${describeProvider(providerConfig)}`);
  await checkNetworkMagic(provider, network);
  const networkInput = await resolveNetwork(env, provider);
  const wallets = await (opts.wallets ?? ((words, fetcher, submitter) => roleWallets(words, 0, fetcher, submitter)))(
    env.mnemonic,
    walletFetcher(provider),
    provider,
  );
  const builder = new TxBuilder({ network: networkInput, provider });
  return {
    network,
    provider,
    networkInput,
    builder,
    wallets,
    now: () => chainTime(provider),
    waitFor: (txHash, resubmit) => waitForTx(provider, txHash, undefined, 180_000, resubmit),
    alsoSubmit: (() => {
      const url = network === "devnet" ? undefined : koiosSubmitUrl(network);
      return url ? (cbor: string) => submitCbor(url, cbor) : undefined;
    })(),
    log,
  };
}

/** The roles that pay for market commands (g1 pays veto/arbitrate). */
export const PAYING_ROLES = ["creator", "resolver", "g1", "mm", "alice", "bob"] as const;

/**
 * On a local devnet, fund the deployer (10,000 ADA) and the paying roles
 * (1,000 ADA each) from the faucet, then wait until the provider lists every
 * top-up. Returns false (and does nothing) on any other provider.
 */
export async function fundRolesOnDevnet(conn: Connection): Promise<boolean> {
  const w = conn.wallets;
  const plan: [Role, string][] = [["deployer", "10000"], ...PAYING_ROLES.map((r): [Role, string] => [r, "1000"])];
  const count = async (role: Role) => {
    try {
      return (await conn.provider.fetchAddressUTxOs(w[role].address)).length;
    } catch {
      return 0; // an address the indexer has never seen
    }
  };
  const before = new Map<Role, number>();
  for (const [role] of plan) before.set(role, await count(role));
  for (const [role, ada] of plan) {
    if (!(await topupOnDevnet(conn.provider, w[role].address, ada))) return false;
  }
  // The faucet answers once its transaction is in a block; the indexer may
  // list the new output a moment later.
  const deadline = Date.now() + 60_000;
  for (const [role] of plan) {
    while ((await count(role)) <= before.get(role)!) {
      if (Date.now() > deadline) throw new Error(`The devnet faucet's top-up of ${role} did not show up`);
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  conn.log?.("funded the deployer and the market roles from the devnet faucet");
  return true;
}

/** `just deploy`: guard, fund on devnet, deploy or resume, write the record. */
export async function deployFromEnv(
  opts: { network?: string; vault?: boolean; log?: (msg: string) => void } = {},
): Promise<DeploymentRecord> {
  const conn = await connectFromEnv(opts.network, opts.log);
  await fundRolesOnDevnet(conn);
  const prev = loadRecord(conn.network);
  const { record } = await deployOn(conn, { vault: opts.vault, prev, save: (rec) => saveRecord(rec) });
  saveRecord(record);
  return record;
}

/** The runtime for market commands: needs deployments/<network>.json. `opts.readOnly`: see `connectFromEnv`. */
export async function runtimeFromEnv(
  networkArg?: string,
  log?: (msg: string) => void,
  opts: { readOnly?: boolean } = {},
): Promise<VerdictRuntime> {
  const conn = await connectFromEnv(networkArg, log, opts);
  const record = loadRecord(conn.network);
  if (record === null) {
    throw new Error(`No deployment for ${conn.network} (${deploymentPath(conn.network)}). Run \`just deploy\` to make one.`);
  }
  return runtimeOn(conn, record);
}
