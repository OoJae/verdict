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
} from "@meshsdk/core";
import { parse as parseDotenv } from "dotenv";

import {
  type ChainProvider,
  createProvider,
  describeProvider,
  type GiftCardEnv,
  loadEnv,
  type Network,
  providerFromEnv,
  resolveNetwork,
  topupOnDevnet,
  waitForTx,
} from "./node.js";
import { chainTime } from "./settings.js";
import {
  type Action,
  compose,
  type DeployConfig,
  type DeploymentRecord,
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

/** Floors, apply delays and windows per profile (design §B.2 profiles). */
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

/** The default network: devnet when a local devnet is up, else CARDANO_NETWORK. */
export function defaultNetwork(): string {
  if (rootIndexerUrl() !== "") return "devnet";
  return (process.env.CARDANO_NETWORK ?? "preprod").trim() || "preprod";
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
  try {
    // Blockfrost-compatible: { network_magic }; Koios: [{ networkmagic }].
    const g = await provider.get("genesis");
    const v = Array.isArray(g) ? (g[0]?.networkmagic ?? g[0]?.network_magic) : g?.network_magic;
    if (v !== undefined) magic = Number(v);
  } catch {
    // reported below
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
  /** Wait until `txHash` is visible to the provider. */
  waitFor: (txHash: string) => Promise<void>;
  log?: (msg: string) => void;
};

function partsOf(actions: Action | Action[] | TxPart[]): TxPart[] {
  if (Array.isArray(actions) && actions.length > 0 && "kind" in (actions[0] as object)) {
    return actions as TxPart[];
  }
  return compose(...([actions].flat() as Action[]));
}

const signersOf = (w: RoleWallets, roles: Role[]) => [...new Set(roles)].map((r) => w[r].wallet);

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
        await built.submit();
        await conn.waitFor(built.txHash);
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
      await built.submit();
      await conn.waitFor(built.txHash);
      return built;
    },
  };
}

/**
 * Open a connection from the environment: the network guard, the provider
 * (by `providerFromEnv` precedence), the role wallets and a TxBuilder.
 */
export async function connectFromEnv(networkArg?: string, log?: (msg: string) => void): Promise<Connection> {
  const network = networkArg ?? defaultNetwork();
  checkTarget(network, rootIndexerUrl());
  const loaded = loadEnv();
  if (!loaded.ok) throw new Error(`Missing required configuration: ${loaded.missing.join(", ")}. See .env.example.`);
  const cardanoNetwork: Network = network === "devnet" ? "preprod" : network;
  const providerConfig = providerFromEnv(process.env, cardanoNetwork);
  const env: GiftCardEnv = { ...loaded.env, network: cardanoNetwork, networkId: 0, provider: providerConfig };
  const provider = createProvider(providerConfig);
  log?.(`network: ${network} via ${describeProvider(providerConfig)}`);
  await checkNetworkMagic(provider, network);
  const networkInput = await resolveNetwork(env, provider);
  const wallets = await roleWallets(env.mnemonic, 0, provider, provider);
  const builder = new TxBuilder({ network: networkInput, provider });
  return {
    network,
    provider,
    networkInput,
    builder,
    wallets,
    now: () => chainTime(provider),
    waitFor: (txHash) => waitForTx(provider, txHash),
    log,
  };
}

/** `just deploy`: guard, fund on devnet, deploy or resume, write the record. */
export async function deployFromEnv(
  opts: { network?: string; vault?: boolean; log?: (msg: string) => void } = {},
): Promise<DeploymentRecord> {
  const conn = await connectFromEnv(opts.network, opts.log);
  const w = conn.wallets;
  if (await topupOnDevnet(conn.provider, w.deployer.address, "10000")) {
    // The roles that pay for market commands get ADA too (g1 pays veto/arbitrate).
    for (const role of ["creator", "resolver", "g1", "mm", "alice", "bob"] as const) {
      await topupOnDevnet(conn.provider, w[role].address, "1000");
    }
    opts.log?.("funded the deployer and the market roles from the devnet faucet");
  }
  const prev = loadRecord(conn.network);
  const { record } = await deployOn(conn, { vault: opts.vault, prev, save: (rec) => saveRecord(rec) });
  saveRecord(record);
  return record;
}

/** The runtime for market commands: needs deployments/<network>.json. */
export async function runtimeFromEnv(networkArg?: string, log?: (msg: string) => void): Promise<VerdictRuntime> {
  const conn = await connectFromEnv(networkArg, log);
  const record = loadRecord(conn.network);
  if (record === null) {
    throw new Error(`No deployment for ${conn.network} (${deploymentPath(conn.network)}). Run \`just deploy\` first.`);
  }
  return runtimeOn(conn, record);
}
