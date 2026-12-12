// The hosted keeper's identity and key (docs/keeper.md).
//
// The keeper has its own mnemonic, KEEPER_MNEMONIC, and acts as its account
// 0. It never reads MNEMONIC, the deployment's mnemonic whose accounts hold
// every protocol role: a keeper started with MNEMONIC set and KEEPER_MNEMONIC
// not set refuses to start, so the deployment's key can never be used by
// accident where the keeper runs. In a keeper runtime only one role slot
// holds a key (KEEPER_SLOT, account 0 of KEEPER_MNEMONIC); every other slot
// is sealed: reading its wallet throws and its key hash is empty, so no code
// path can sign as a guardian, the committee, an admin or the deployer.
//
// Its public identity (address, key hash, hosted resolver credential) is
// recorded in deployments/<network>.keeper.json, so the deployer can open
// keeper-resolved markets without the keeper's mnemonic, and a dry run with
// no key at all can still find the keeper's markets and balance.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { deserializeAddress, type IFetcher, MeshWallet } from "@meshsdk/core";

import { DEPLOYMENTS_DIR, type Role, ROLES, type RoleWallet, type RoleWallets, type VerdictRuntime } from "./deploy-node.js";
import type { ChainProvider } from "./node.js";
import { type HostedResolver, hostedResolver, readCommittee, readConfig } from "./verdict/index.js";

/**
 * The runtime slot the keeper's one key fills: "deployer" is the name of
 * account 0 in ROLE_ACCOUNTS, and the keeper is account 0 of KEEPER_MNEMONIC.
 * It is not the deployer: the deployment's mnemonic is never read.
 */
export const KEEPER_SLOT: Role = "deployer";

export type KeeperRecord = {
  network: string;
  /** The keeper's payment key hash (account 0 of KEEPER_MNEMONIC); null until recorded. */
  keyHash: string | null;
  /** Account 0's address, which the keeper pays from; null until recorded. */
  address: string | null;
  /** The hosted resolver credential (verdict/keeper.ts), derived from keyHash; null until recorded. */
  resolver: { hash: string; rewardAddress: string } | null;
  /** Where the hosted runs are visible. */
  runs?: string;
};

export type KeeperIdentity = { keyHash: string; address: string; resolver: HostedResolver };

export function keeperPath(network: string, dir = DEPLOYMENTS_DIR): string {
  return join(dir, `${network}.keeper.json`);
}

export function loadKeeperRecord(network: string, dir = DEPLOYMENTS_DIR): KeeperRecord | null {
  const p = keeperPath(network, dir);
  return existsSync(p) ? (JSON.parse(readFileSync(p, "utf-8")) as KeeperRecord) : null;
}

export function saveKeeperRecord(rec: KeeperRecord, dir = DEPLOYMENTS_DIR): void {
  const p = keeperPath(rec.network, dir);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, `${JSON.stringify(rec, null, 2)}\n`);
}

/** The record's fields for an identity. */
export function recordOf(network: string, id: KeeperIdentity, runs?: string): KeeperRecord {
  return {
    network,
    keyHash: id.keyHash,
    address: id.address,
    resolver: { hash: id.resolver.hash, rewardAddress: id.resolver.rewardAddress },
    ...(runs ? { runs } : {}),
  };
}

/**
 * The identity a record states, checked against itself: the address pays
 * from the recorded key, and the resolver is the one that key derives. Null
 * while the record is absent or still the placeholder (no key hash).
 */
export function identityFromRecord(rec: KeeperRecord | null): KeeperIdentity | null {
  if (!rec || rec.keyHash === null) return null;
  const resolver = hostedResolver(rec.keyHash);
  const where = `${rec.network}.keeper.json`;
  if (rec.address === null) throw new Error(`${where} records a key hash but no address`);
  let pays: string;
  try {
    pays = deserializeAddress(rec.address).pubKeyHash;
  } catch {
    throw new Error(`${where}: ${rec.address} is not an address`);
  }
  if (pays !== resolver.keyHash) throw new Error(`${where}: the address does not pay from the recorded key hash`);
  if (rec.resolver && (rec.resolver.hash !== resolver.hash || rec.resolver.rewardAddress !== resolver.rewardAddress)) {
    throw new Error(`${where}: the resolver credential is not the one the recorded key hash derives (${resolver.hash})`);
  }
  return { keyHash: resolver.keyHash, address: rec.address, resolver };
}

/** Why the keeper will not start with only the deployment's mnemonic. */
export const ONLY_MNEMONIC =
  "KEEPER_MNEMONIC is not set, and MNEMONIC is. The keeper never acts as MNEMONIC, which holds every role of the deployment: " +
  "give it its own mnemonic in KEEPER_MNEMONIC (or KEEPER_MNEMONIC_FILE), or unset MNEMONIC for a dry run with no key.";

const WORD_COUNTS = [12, 15, 18, 21, 24];

/**
 * The keeper's mnemonic words: KEEPER_MNEMONIC, or the file KEEPER_MNEMONIC_FILE
 * names. Null when neither is set and MNEMONIC is not either (a dry run with
 * no key). Refuses to go on when only MNEMONIC is set, and when the keeper's
 * mnemonic is MNEMONIC itself. Never returns, prints or reads anything of
 * MNEMONIC beyond comparing it.
 */
export function keeperWordsFromEnv(
  vars: Record<string, string | undefined> = process.env,
  readFile: (path: string) => string = (p) => readFileSync(p, "utf-8"),
): string[] | null {
  let phrase = (vars.KEEPER_MNEMONIC ?? "").trim();
  const file = (vars.KEEPER_MNEMONIC_FILE ?? "").trim();
  if (phrase === "" && file !== "") phrase = readFile(file.replace(/^~(?=\/)/, homedir())).trim();
  const deployer = (vars.MNEMONIC ?? "").trim().split(/\s+/).join(" ");
  if (phrase === "") {
    if (deployer !== "") throw new Error(ONLY_MNEMONIC);
    return null;
  }
  const words = phrase.split(/\s+/);
  if (!WORD_COUNTS.includes(words.length)) {
    throw new Error(`The keeper's mnemonic has ${words.length} words; a mnemonic has ${WORD_COUNTS.join(", ")}`);
  }
  if (deployer !== "" && deployer === words.join(" ")) {
    throw new Error("KEEPER_MNEMONIC is MNEMONIC. The keeper must have a mnemonic of its own, never the deployment's.");
  }
  return words;
}

function sealed(role: Role): RoleWallet {
  return Object.freeze({
    role,
    get wallet(): MeshWallet {
      throw new Error(`The hosted keeper holds no ${role} key: it signs only as itself (account 0 of KEEPER_MNEMONIC)`);
    },
    address: "",
    pkh: "",
  });
}

/** Account 0 of `words` in KEEPER_SLOT, every other slot sealed (see the note at the top). */
export async function keeperWallets(words: string[], fetcher?: IFetcher, submitter?: ChainProvider): Promise<RoleWallets> {
  const wallet = new MeshWallet({ networkId: 0, fetcher, submitter, key: { type: "mnemonic", words }, accountIndex: 0 });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  const own: RoleWallet = { role: KEEPER_SLOT, wallet, address, pkh: deserializeAddress(address).pubKeyHash };
  const out = {} as RoleWallets;
  for (const role of ROLES) out[role] = role === KEEPER_SLOT ? own : sealed(role);
  return out;
}

/** The identity of the keeper whose wallet fills KEEPER_SLOT. */
export function identityOf(w: RoleWallets): KeeperIdentity {
  const own = w[KEEPER_SLOT];
  return { keyHash: own.pkh, address: own.address, resolver: hostedResolver(own.pkh) };
}

/** The identity KEEPER_MNEMONIC derives, with no provider. */
export async function identityFromWords(words: string[]): Promise<KeeperIdentity> {
  return identityOf(await keeperWallets(words));
}

/**
 * The keys of this deployment that hold a protected role, by what they hold:
 * the S_C admin and guardian keys (the record), the committee members (S_C)
 * and the fee address's key (S_M). The keeper's key must be none of them.
 */
export async function protectedKeys(rt: VerdictRuntime): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const add = (k: string, what: string) => out.set(k.toLowerCase(), out.has(k.toLowerCase()) ? `${out.get(k.toLowerCase())}, ${what}` : what);
  rt.record.params.admin.keys.forEach((k, i) => add(k, `S_C admin key ${i + 1}`));
  rt.record.params.guardian.keys.forEach((k, i) => add(k, `guardian key ${i + 1}`));
  const [sc, sm] = await Promise.all([readCommittee(rt.provider, rt.scripts), readConfig(rt.provider, rt.scripts)]);
  sc?.current.members.forEach((k, i) => add(k, `committee member ${i + 1}`));
  const fee = sm?.datum.current.feeAddress.payment;
  if (fee?.kind === "key") add(fee.hash, "the protocol's fee address");
  return out;
}

/** Refuse a keeper key that holds a protected role of the deployment. */
export async function assertUnprivileged(rt: VerdictRuntime, keyHash: string): Promise<void> {
  const held = (await protectedKeys(rt)).get(keyHash.toLowerCase());
  if (held) {
    throw new Error(`The keeper's key is ${held} of this deployment. The keeper must have a key of its own that holds no role.`);
  }
}

/**
 * The hosted resolver of `network`'s keeper, for opening a keeper-resolved
 * market: from the record, or from KEEPER_MNEMONIC when the record holds the
 * placeholder (both, when both are there, must agree). The deployer needs
 * only the record: the market names a script, which signs nothing at
 * creation (C11 asks only resolver keys to sign).
 */
export async function hostedResolverFor(network: string, dir = DEPLOYMENTS_DIR, vars: Record<string, string | undefined> = process.env): Promise<HostedResolver> {
  const recorded = identityFromRecord(loadKeeperRecord(network, dir));
  const given = (vars.KEEPER_MNEMONIC ?? "").trim() !== "" || (vars.KEEPER_MNEMONIC_FILE ?? "").trim() !== "";
  const derived = given ? await identityFromWords(keeperWordsFromEnv(vars)!) : null;
  if (recorded && derived && recorded.keyHash !== derived.keyHash) {
    throw new Error(`KEEPER_MNEMONIC is not the keeper ${keeperPath(network, dir)} records (key hash ${recorded.keyHash})`);
  }
  const id = recorded ?? derived;
  if (!id) {
    throw new Error(`No hosted keeper for ${network}: ${keeperPath(network, dir)} holds no identity. Record one with keeper-id --write (it needs KEEPER_MNEMONIC).`);
  }
  return id.resolver;
}
