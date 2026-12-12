// What each command of src/cli.ts takes: its usage lines, what it does, how
// many positional arguments it reads, and the role it acts as without --as.
// `help`, `--help` and `-h` print these, the "usage:" errors quote them, and
// runVerdictCommand refuses an argument past a command's last one, so a price
// typed without --max-price or an unquoted question is never dropped.

import { ROLES } from "./deploy-node.js";

export type CommandUsage = {
  /** The usage lines, without the "just" or "npx tsx src/cli.ts" in front. */
  lines: string[];
  /** What it does, from the user's side. */
  about: string;
  /** The most positional arguments it reads. */
  args: number;
  /** The role it acts as without --as; or why it takes no --as. */
  as: { role: string } | { none: string };
  /** It only reads, so it runs without MNEMONIC. */
  readOnly?: boolean;
};

const ONLY_READS = { none: "it only reads" };

/** The commands by group, in the order `help` lists them. */
export const USAGE_GROUPS: { title: string; commands: Record<string, CommandUsage> }[] = [
  {
    title: "Deployment and governance",
    commands: {
      deploy: {
        lines: ["deploy [--vault]"],
        about:
          "Deploy Verdict, or resume a deploy, and write deployments/<network>.json. --vault publishes the reference scripts to reference_vault, " +
          "where their ADA stays locked for good; on an existing deployment it publishes all six again, and the old copies stay where they are.",
        args: 0,
        as: { none: "the deployer deploys" },
      },
      "collateral-allow": {
        lines: ["collateral-allow usdcx|wada|<unit>"],
        about:
          "The committee (c1 + c2) adds an asset to the market config's collateral list (wada: wrapped ADA, for markets settled in ADA). " +
          "One run proposes it; a rerun after the delay applies it.",
        args: 1,
        as: { none: "the committee (c1 + c2) signs and the deployer pays" },
      },
      "stage-demo": {
        lines: ["stage-demo"],
        about: "Stage the demo markets and record them in deployments/<network>.stage.json. It waits for each deadline; rerun to resume.",
        args: 0,
        as: { none: "it acts as each role in turn" },
      },
      smoke: {
        lines: ["smoke [--tx] [--site <url>]"],
        about:
          "Check the deployment against the chain. It fails while no market is trading, as on a fresh deployment: create one, then rerun. " +
          "--tx also mints a set and burns it; --site also checks a hosted copy of the app.",
        args: 0,
        as: { role: "alice (with --tx)" },
      },
    },
  },
  {
    title: "Markets",
    commands: {
      markets: {
        lines: ["markets"],
        about: "List markets: phase, question, resolver, unit, collateral locked and deadlines.",
        args: 0,
        as: ONLY_READS,
        readOnly: true,
      },
      stats: {
        lines: ["stats [--json]"],
        about: "Markets by phase and resolver, collateral locked, live orders, and orders that still hold funds after they expired.",
        args: 0,
        as: ONLY_READS,
        readOnly: true,
      },
      faucet: {
        lines: ["faucet [amount] [--to role|address]"],
        about:
          "Mint tUSD test collateral. The amount is in base units (6 decimals): 1000000 is 1 tUSD. Default 1000000000 (1000 tUSD); " +
          "at most 10000 tUSD (10000000000) per transaction. Without --to it goes to the paying role.",
        args: 1,
        as: { role: "deployer" },
      },
      "market-create": {
        lines: [
          'market-create "<question>" [--trading d] [--resolution d] [--claim d] [--unit 2000000] [--resolver role]',
          "market-create --doc <question.json> | --ada-usd <threshold>  [the same options]",
          "market-create ... --dao | --attestor  [--collateral usdcx|wada|<unit>]",
          "market-create --ada-usd <threshold> --resolver keeper  [the same options]",
          "market-create --combo <id>[:yes|no],<id>[:yes|no],… | --range <lowId>,<highId> | --given <id>[:yes|no] --then <id>",
        ],
        about:
          "Open a market. Quote the question. The windows default to the market config's minimums (devnet 10s, 10s and 30s; preprod 5m, 5m and 7 days), " +
          "trading counts from when the transaction expires (--ttl, default 2m), and a shorter window is raised to the minimum. " +
          "--unit is in base units: the default 2000000 is 2 tUSD, and it must be even and at least 1000000. " +
          "A question document is JSON: {title, description, sources, voidRule}. --ada-usd asks whether ADA/USD is at or above the threshold " +
          "at the cutoff. The creator pays the 2 ADA creation fee; the resolver key (--resolver, default resolver) signs too. " +
          "--resolver keeper names the hosted keeper's credential instead (no key signs) and records the market in deployments/<network>.keeper.json. " +
          "--combo, --range and --given make a derived market, resolved by other markets' final results: no resolver key signs, the question is written " +
          "from the legs, and trading closes at the earliest leg's cutoff (or sooner with --trading). " +
          "--collateral wada settles the market in wrapped ADA: every trading command on it pays and is paid in ADA, wrapping and unwrapping in the same transaction.",
        args: 1,
        as: { role: "creator" },
      },
      "market-mint": {
        lines: ["market-mint <marketId> <k>"],
        about: "Mint k complete sets (k YES and k NO) for k times the unit, plus the mint fee, while trading is open.",
        args: 2,
        as: { role: "alice" },
      },
      "market-burn": {
        lines: ["market-burn <marketId> <k>"],
        about: "Burn k complete sets for k times the unit, until the claim deadline.",
        args: 2,
        as: { role: "alice" },
      },
      "market-propose": {
        lines: ["market-propose <marketId> yes|no|void"],
        about: "The market's resolver key proposes the result, from the cutoff until the resolution timeout.",
        args: 2,
        as: { role: "resolver" },
      },
      "market-veto": {
        lines: ["market-veto <marketId>"],
        about: "The guardian (g1 + g2) vetoes a proposal before it is final: as G_ns, or as the arbiter on a market open to disputes.",
        args: 1,
        as: { role: "g1 (pays; g1 and g2 sign)" },
      },
      "market-arbitrate": {
        lines: ["market-arbitrate <marketId> yes|no|void"],
        about: "The guardian (g1 + g2) decides a disputed market.",
        args: 2,
        as: { role: "g1 (pays; g1 and g2 sign)" },
      },
      "market-redeem": {
        lines: ["market-redeem <marketId>"],
        about: "Redeem every position the role holds once the result is final, or the market timed out (then each token pays half the unit).",
        args: 1,
        as: { role: "alice" },
      },
      "market-merge": {
        lines: ["market-merge <marketId>"],
        about: "Merge the market's pools into one.",
        args: 1,
        as: { role: "deployer" },
      },
      "market-sweep": {
        lines: ["market-sweep <marketId>"],
        about: "After the claim deadline, split what is left between the protocol's fee address and the creator. Works on a retired market too.",
        args: 1,
        as: { role: "deployer" },
      },
      "market-retire": {
        lines: ["market-retire <marketId>"],
        about: "After the claim deadline, the market's creator burns the beacon and takes back its ADA.",
        args: 1,
        as: { role: "creator" },
      },
    },
  },
  {
    title: "Resolution as a service (one round, or --every 1m to keep watching)",
    commands: {
      "resolver-run": {
        lines: ["resolver-run [--dry-run] [--every 1m]"],
        about:
          "The resolver proposes the answer on the open ADA/USD markets its key serves, then every derived market whose legs decide it. --dry-run says what it would propose; " +
          "it still needs MNEMONIC, to know which markets the resolver key serves.",
        args: 0,
        as: { role: "resolver" },
      },
      "derived-propose": {
        lines: ["derived-propose <marketId>"],
        about: "Propose the outcome a derived market's legs give, once they decide it. Any role may pay; the derived script accepts only that outcome.",
        args: 1,
        as: { role: "resolver" },
      },
      "guardian-watch": {
        lines: ["guardian-watch [--veto] [--arbitrate] [--every 1m]"],
        about:
          "Check every live proposal against the guardian's own answer. --veto vetoes one that differs, --arbitrate decides disputed markets. " +
          "Without either it submits nothing and runs without MNEMONIC.",
        args: 0,
        as: { none: "the guardian keys g1 + g2 sign and g1 pays" },
      },
    },
  },
  {
    title: "The L1 venue (prices in the market's collateral per token; for a 1 tUSD unit, the probability)",
    commands: {
      orders: {
        lines: ["orders <marketId>"],
        about: "The YES and NO books, and the market's curves at their marginal prices. On a retired market, the orders that still hold funds, to cancel.",
        args: 1,
        as: ONLY_READS,
        readOnly: true,
      },
      "order-place": {
        lines: ["order-place <marketId> yes|no ask|bid <qty> <price> [--min-fill n] [--until d]"],
        about:
          "Place a limit order. --min-fill counts tokens (default 1). Without --until the order lasts until the market's cutoff. " +
          "A bid must be below the unit: a token never pays more.",
        args: 5,
        as: { role: "mm" },
      },
      "order-cancel": {
        lines: ["order-cancel <txHash#ix>"],
        about: "The owner cancels an order, taking back what is left and the proceeds. Works on a retired market's orders too.",
        args: 1,
        as: { role: "mm" },
      },
      buy: {
        lines: ["buy <marketId> yes|no <qty> [--max-price p]"],
        about:
          "Buy by the cheapest route: the asks, minting sets and selling the other side into its bids, or minting sets and selling the other side to one of the market's curves. " +
          "Without --max-price it pays at most the unit per token.",
        args: 3,
        as: { role: "alice" },
      },
      sell: {
        lines: ["sell <marketId> yes|no <qty> [--min-price p]"],
        about:
          "Sell by the best route: the bids, buying the other side and burning sets, or giving a curve part of the tokens for the other side and burning sets. " +
          "Without --min-price it takes at least a twentieth of the unit per token.",
        args: 3,
        as: { role: "alice" },
      },
      "mm-quote": {
        lines: ["mm-quote <marketId> [--mid p] [--spread 0.04] [--size 10]"],
        about: "Quote YES and NO asks and bids in one transaction, minting the sets it lacks. --mid defaults to half the unit (0.5 for a 1 tUSD unit).",
        args: 1,
        as: { role: "mm" },
      },
    },
  },
  {
    title: "DAO-resolved markets (L2)",
    commands: {
      "dao-deploy": {
        lines: ["dao-deploy [--execute 150] [--draft 2m] [--voting 6m] [--tally 6m]"],
        about: "Launch the DAO: VGOV is staked, and A_ns governs its thresholds and phase lengths.",
        args: 0,
        as: { none: "the deployer launches the DAO" },
      },
      "dao-stake": {
        lines: ["dao-stake <amount>"],
        about: "Open a VGOV stake position; the deployer's key mints the VGOV in the same transaction.",
        args: 1,
        as: { role: "alice" },
      },
      "dao-poll": {
        lines: ["dao-poll <marketId> [--start 4m]"],
        about: "Open and accept a poll on a DAO-resolved market. Needs a stake position.",
        args: 1,
        as: { role: "creator" },
      },
      "dao-vote": {
        lines: ["dao-vote <marketId> yes|no|void [--poll <id>|all]"],
        about:
          "Vote the role's whole stake. By default in one poll: of those taking votes that can propose and the role has not voted in, the one whose voting ends soonest.",
        args: 2,
        as: { role: "alice" },
      },
      "dao-polls": {
        lines: ["dao-polls"],
        about: "Every poll, its phase and tally.",
        args: 0,
        as: ONLY_READS,
        readOnly: true,
      },
      "dao-advance": {
        lines: ["dao-advance [--every 1m]"],
        about: "Move every poll along: accept, end voting, tally, then end the poll and propose its winner (or close it). The role pays the fees.",
        args: 0,
        as: { role: "resolver" },
      },
    },
  },
  {
    title: "Attestor-resolved markets (L3)",
    commands: {
      "attest-deploy": {
        lines: ["attest-deploy [--threshold 3] [--size 5]"],
        about: "Deal the attestor group from the deployer key and register its credential. A rerun keeps the recorded group.",
        args: 0,
        as: { none: "the deployer deals the group and registers it" },
      },
      "attest-sign": {
        lines: ["attest-sign <marketId> yes|no|void [--signers 1,3,5]"],
        about: "Each attestor's partial signature and the combined one. Submits nothing.",
        args: 2,
        as: { none: "the shares come from the deployer key, and it submits nothing" },
      },
      "attest-propose": {
        lines: ["attest-propose <marketId> yes|no|void [--signers 1,3,5]"],
        about: "Propose with the group's combined signature, from the cutoff until the resolution timeout.",
        args: 2,
        as: { role: "resolver (pays)" },
      },
      "attestor-run": {
        lines: ["attestor-run [--signers 1,2,3,4,5] [--dry-run] [--every 1m]"],
        about: "Each attestor recomputes the answer; when t agree, the group proposes. --dry-run submits nothing and runs without MNEMONIC.",
        args: 0,
        as: { role: "resolver (pays)" },
      },
    },
  },
  {
    title: "Open disputes and results as credentials",
    commands: {
      "dispute-deploy": {
        lines: ["dispute-deploy [--bond 50] [--min-claim d]"],
        about:
          "Register the dispute guardian, and in the same run the committee (c1 + c2) proposes it as the guardian of new markets; " +
          "rerun after the apply delay to apply. --min-claim sets the minimum claim window in the same proposal (default: unchanged). " +
          "The bond (ADA) is fixed when the record is made.",
        args: 0,
        as: { none: "the deployer registers it and the committee (c1 + c2) signs" },
      },
      bonds: {
        lines: ["bonds [marketId]"],
        about: "Every dispute bond, its market and what will happen to it.",
        args: 1,
        as: ONLY_READS,
        readOnly: true,
      },
      "market-dispute": {
        lines: ["market-dispute <marketId>"],
        about: "Dispute a proposed result by locking the bond. Overturned, it comes back; confirmed, it goes to the Cardano treasury.",
        args: 1,
        as: { role: "bob" },
      },
      "bond-settle": {
        lines: ["bond-settle [--dry-run] [--every 1m]"],
        about:
          "Let stand the disputes the arbiter left, and settle every bond whose dispute is over; the payer keeps the tips. --dry-run runs without MNEMONIC.",
        args: 0,
        as: { role: "mm" },
      },
      "grant-on": {
        lines: ["grant-on <marketId> yes|no|void <ada> [--to role] [--vest 1m] [--recover 7d]"],
        about: "Lock a ContractsLibrary vesting grant to --to (default alice) that vests only if the market resolves that side.",
        args: 3,
        as: { role: "deployer" },
      },
      grants: {
        lines: ["grants"],
        about: "Every recorded grant and its transactions.",
        args: 0,
        as: ONLY_READS,
        readOnly: true,
      },
      "grant-claim": {
        lines: ["grant-claim <marketId>"],
        about: "The holder claims once the market is final on the grant's side.",
        args: 1,
        as: { role: "alice" },
      },
      "grant-recover": {
        lines: ["grant-recover <marketId>"],
        about: "After the recovery time, the locker takes back a grant nobody could claim.",
        args: 1,
        as: { role: "deployer" },
      },
    },
  },
  {
    title: "Hosted keeper (docs/keeper.md)",
    commands: {
      keeper: {
        lines: ["keeper [--dry-run] [--max-tx 6] [--max-ada 10] [--min-balance 20] [--others 2] [--jobs a,b] [--summary <file>] [--lock <file>]"],
        about:
          "One bounded pass of the hosted keeper as its own key (account 0 of KEEPER_MNEMONIC, or the file KEEPER_MNEMONIC_FILE names): " +
          "propose on markets that name its credential, and take the steps anyone may take. It refuses to run as MNEMONIC or as any key that " +
          "holds a role of the deployment. --dry-run needs no key and submits nothing.",
        args: 0,
        as: { none: "it acts only as the keeper (account 0 of KEEPER_MNEMONIC)" },
      },
      "keeper-id": {
        lines: ["keeper-id [--write]"],
        about: "The keeper's address, key hash and resolver credential, from KEEPER_MNEMONIC; --write records them in deployments/<network>.keeper.json.",
        args: 0,
        as: { none: "it reads only KEEPER_MNEMONIC" },
      },
      "keeper-fund": {
        lines: ["keeper-fund <ada>"],
        about: "Pay <ada> to the recorded keeper address.",
        args: 1,
        as: { role: "deployer" },
      },
    },
  },
  {
    title: "Range events",
    commands: {
      "event-deploy": {
        lines: ["event-deploy"],
        about:
          "Publish the event script as a reference script in reference_vault, where its ADA stays locked for good, and write " +
          "deployments/<network>.events.json. Optional: without it, each event transaction carries the script.",
        args: 0,
        as: { role: "deployer" },
      },
      events: {
        lines: ["events"],
        about: "Every live event: its outcomes, linked markets, collateral locked, phase and result.",
        args: 0,
        as: ONLY_READS,
        readOnly: true,
      },
      "event-create": {
        lines: [
          "event-create --ada-usd <t1>,<t2>,... [--resolver role | --dao | --attestor] [--trading d] [--resolution d] [--claim d]",
          'event-create --ranges <id>,<id>,... ["<question>" | --doc <question.json>] [--labels a,b,...]',
          'event-create --options <id>,<id>,... ("<question>" | --doc <question.json>) [--labels a,b,...]',
          "event-create ...  [--unit 2000000] [--collateral usdcx|<unit>]",
        ],
        about:
          "Open a range event. --ada-usd creates one ADA/USD threshold market per threshold, all observed at the same minute, " +
          "then an event over them with one outcome more than there are thresholds; trading defaults to 1h, since the markets are created before the event, " +
          "one transaction each. --ranges links markets that exist, in ascending order of their thresholds; --options links one market per option " +
          "and needs the event's question. The event's cutoff and claim deadline come from the linked markets. " +
          "The event trusts the linked markets' resolvers: if their answers contradict each other, the event is Void. " +
          "--unit is in base units: the default 2000000 is 2 tUSD. The creator pays the creation fee for each market and for the event.",
        args: 1,
        as: { role: "creator" },
      },
      "event-mint": {
        lines: ["event-mint <eventId> <k>"],
        about: "Mint k sets (one token of every outcome each) for k times the unit, plus the mint fee, until the event's cutoff.",
        args: 2,
        as: { role: "alice" },
      },
      "event-burn": {
        lines: ["event-burn <eventId> <k>"],
        about: "Burn k complete sets for k times the unit, until the claim deadline.",
        args: 2,
        as: { role: "alice" },
      },
      "event-redeem": {
        lines: ["event-redeem <eventId>"],
        about:
          "Redeem every position the role holds once every linked market is final: each token of the winning outcome pays the unit, " +
          "and on Void every token pays the unit over the number of outcomes, rounded down. Until then only complete sets are burnt; the rest waits.",
        args: 1,
        as: { role: "alice" },
      },
      "event-sweep": {
        lines: ["event-sweep <eventId>"],
        about:
          "After the claim deadline, split what is left in the vault between the protocol and the creator, and return the vault's ADA to the creator. Anyone may sweep.",
        args: 1,
        as: { role: "mm" },
      },
    },
  },
  {
    title: "Combo tickets",
    commands: {
      "combo-deploy": {
        lines: ["combo-deploy [--window 3d] [--ref]"],
        about:
          "Record the combo instance in deployments/<network>.combo.json. --window is how long, after every leg is final, a ticket can still be " +
          "settled by its legs (default 3 days); it is fixed for the instance, and each leg's claim deadline must leave room for it. " +
          "--ref publishes the script as a reference script at the refs role's address. Rerunning is safe; another window is refused.",
        args: 0,
        as: { none: "the deployer pays for --ref" },
      },
      combos: {
        lines: ["combos [marketId]"],
        about: "Every quote and ticket (or those with a leg on the market), each leg as it reads now, and what can happen next.",
        args: 1,
        as: ONLY_READS,
        readOnly: true,
      },
      "combo-quote": {
        lines: ["combo-quote <leg>[,<leg>…] <maker-stake> <taker-stake> [--on-void refund|drop] [--until 1h] [--settle-by 2d]"],
        about:
          'Quote "every leg ends on its side" with the maker\'s stake locked: the taker\'s stake wins the pot if every leg does. A leg is a market id ' +
          "(or a unique prefix of one), a colon and yes or no; stakes are in tUSD. --until is how long the quote can be taken: at most until the " +
          "earliest leg cutoff, which is the default. --settle-by is until when the legs decide it (default: the latest the legs allow). " +
          "--on-void refund (the default) returns both stakes on a Void leg; drop leaves that leg out.",
        args: 3,
        as: { role: "mm" },
      },
      "combo-take": {
        lines: ["combo-take <txHash#ix>"],
        about: "Take a whole quote with the role's own stake. The role is paid at its own address when the ticket is settled.",
        args: 1,
        as: { role: "alice" },
      },
      "combo-cancel": {
        lines: ["combo-cancel <txHash#ix> [<txHash#ix>…]"],
        about: "The maker takes back quotes nobody took, up to 20 in one transaction.",
        args: 20,
        as: { role: "mm" },
      },
      "combo-settle": {
        lines: ["combo-settle [txHash#ix] [--all] [--max 10] [--dry-run] [--every 1m]"],
        about:
          "Settle every ticket naming the role as maker or taker once its legs decide, and refund those past settle_by. The payer pays the fees, " +
          "is paid nothing and never adds lovelace to a payout. --all also settles other parties' tickets, at most --max (default 10) " +
          "transactions a round: anyone can pay a ticket-shaped output to the combo address, and each one settled costs the payer a fee. " +
          "An out ref settles that one ticket, whoever its parties are. --dry-run says what it would do.",
        args: 1,
        as: { role: "mm" },
      },
    },
  },
  {
    title: "Curves, wrapped ADA and collect orders (built and tested on the TxEmulator, not on preprod yet)",
    commands: {
      curves: {
        lines: ["curves [marketId]"],
        about: "Every curve, or one market's: YES and NO prices at the margin, reserves, fee, owner.",
        args: 1,
        as: ONLY_READS,
        readOnly: true,
      },
      "curve-open": {
        lines: ["curve-open <marketId> <sets> [--price 0.5] [--fee 30] [--replace <txHash#ix>]"],
        about:
          "Open a curve from <sets> complete sets with YES at --price of the unit and a fee in basis points (at most 1000), minting the sets " +
          "the role lacks in the same transaction. --replace closes one of the role's curves in the same transaction, which re-prices it. " +
          "Trading stops at the market's cutoff.",
        args: 2,
        as: { role: "mm" },
      },
      "curve-close": {
        lines: ["curve-close <txHash#ix>"],
        about: "The owner takes a curve back: its YES, NO and ADA.",
        args: 1,
        as: { role: "mm" },
      },
      wrap: {
        lines: ["wrap <ada>"],
        about: "Lock ADA at the wrapped_ada vault and mint as much wADA, one per lovelace.",
        args: 1,
        as: { role: "alice" },
      },
      unwrap: {
        lines: ["unwrap <ada>"],
        about: "Burn wADA and take as much ADA back. An amount that would leave less than the ledger's minimum in a vault UTxO is refused with the reason.",
        args: 1,
        as: { role: "alice" },
      },
      vault: {
        lines: ["vault"],
        about: "The ADA in the wrapped_ada vault, which backs every wADA.",
        args: 0,
        as: ONLY_READS,
        readOnly: true,
      },
      "collect-order": {
        lines: ["collect-order <marketId> yes|no [qty] [--tip 100]"],
        about:
          "Leave a collect order: an ask of qty tokens (default all the role holds of that side) at the unit less a tip in basis points " +
          "(default 100, so 0.99 of the unit), valid until the claim deadline. The proceeds stay in the order: order-cancel takes them.",
        args: 3,
        as: { role: "alice" },
      },
      "collect-run": {
        lines: ["collect-run [--dry-run] [--every 1m] [--min-profit n]"],
        about:
          "In every market whose result is final, fill the collect orders whose tokens redeem for more than they ask and redeem them, " +
          "one transaction per market; the payer keeps the difference. --min-profit is in the collateral's base units. --dry-run says what it would do.",
        args: 0,
        as: { role: "mm" },
      },
    },
  },
];

export const USAGE: Record<string, CommandUsage> = Object.assign({}, ...USAGE_GROUPS.map((g) => g.commands));

/** Whether `command` takes --as. */
export function takesAs(command: string): boolean {
  const u = USAGE[command];
  return u === undefined || "role" in u.as;
}

/** "usage: <line>" for each of the command's usage lines, with [--as role] where it takes one. */
export function usageLine(command: string): string {
  const u = USAGE[command];
  if (!u) return `usage: ${command}`;
  const as = takesAs(command) ? " [--as role]" : "";
  return u.lines.map((l, i) => `${i === 0 ? "usage: " : "       "}${l}${i === 0 ? as : ""}`).join("\n");
}

/** The help for one command: its usage lines, what it does and its default role. */
export function commandHelp(command: string): string {
  const u = USAGE[command]!;
  const who = "role" in u.as ? `Acts as ${u.as.role} unless --as names another role.` : `Takes no --as: ${u.as.none}.`;
  return [usageLine(command), "", wrap(u.about, "  "), wrap(who, "  "), "", wrap(COMMON_OPTIONS, "  ")].join("\n");
}

const COMMON_OPTIONS =
  "Every command takes --network devnet|preview|preprod (default: devnet when ../.env has INDEXER_URL, else CARDANO_NETWORK) " +
  "and --ttl (how long a transaction stays valid, default 2m). Durations: 90s, 10m, 2h, 1d, or plain milliseconds. " +
  "A value follows its option or an = (--max-price 0.6, --max-price=0.6).";

/** `help`: every command, grouped, with a line each. */
export function helpText(): string {
  const out = [
    "Usage: npx tsx src/cli.ts <command> [arguments] [options], or just <command> ... from off-chain/",
    "",
    wrap(COMMON_OPTIONS, ""),
    wrap(`Roles (--as): ${ROLES.join(", ")}; each is an account index of MNEMONIC.`, ""),
    "",
    "  status",
    "      The bundled blueprint, the environment and the deployment record; submits nothing (the default).",
  ];
  for (const g of USAGE_GROUPS) {
    out.push("", g.title);
    for (const u of Object.values(g.commands)) {
      out.push(`  ${u.lines[0]!}`, wrap(u.about.split(/(?<=\.) /)[0]!, "      "));
    }
  }
  out.push("", "help <command>, or <command> --help, shows one command in full.");
  return out.join("\n");
}

/** `text` wrapped at 100 columns, each line indented by `indent`. */
function wrap(text: string, indent: string): string {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(" ")) {
    if (line && indent.length + line.length + 1 + word.length > 100) {
      lines.push(indent + line);
      line = word;
    } else {
      line = line ? `${line} ${word}` : word;
    }
  }
  if (line) lines.push(indent + line);
  return lines.join("\n");
}

/**
 * Refuse an argument past the command's last one: `buy <id> yes 1 0.30`
 * would otherwise pay up to the unit per token, and an unquoted question
 * would be cut to its opening word. The message guesses the option meant.
 */
export function checkArity(command: string, args: string[], flags: Record<string, string | true>): void {
  const u = USAGE[command];
  if (!u) return;
  if (command === "market-create") {
    const other = flags.doc !== undefined ? "--doc" : flags["ada-usd"] !== undefined ? "--ada-usd" : null;
    if (other !== null && args.length > 0) {
      throw new Error(`market-create takes a question, --doc or --ada-usd, not two: drop "${args.join(" ")}" or ${other}`);
    }
    if (args.length > 1) {
      throw new Error(`market-create takes the question as one argument: quote it, as in market-create "${args.join(" ")}"`);
    }
    return;
  }
  if (command === "event-create") {
    checkEventCreate(args, flags);
    return;
  }
  if (args.length <= u.args) return;
  const extra = args[u.args]!;
  throw new Error(`Unexpected argument ${extra}${guess(command, extra, flags)}\n${usageLine(command)}`);
}

/** The options of event-create that only --ada-usd uses: they shape the markets it creates. */
const ADA_USD_ONLY = ["resolver", "dao", "attestor", "trading", "resolution", "claim"];

/**
 * event-create takes one of --ada-usd, --ranges or --options. --ada-usd
 * writes the question and the labels from the thresholds, so it takes
 * neither; the market options apply only to the markets it creates, so
 * --ranges and --options, whose markets exist, refuse them rather than drop them.
 */
function checkEventCreate(args: string[], flags: Record<string, string | true>): void {
  const modes = ["ada-usd", "ranges", "options"].filter((f) => flags[f] !== undefined);
  if (modes.length !== 1) {
    const which = modes.length === 0 ? "" : `, not ${modes.map((f) => `--${f}`).join(" and ")}`;
    throw new Error(`event-create takes one of --ada-usd, --ranges or --options${which}\n${usageLine("event-create")}`);
  }
  const mode = modes[0]!;
  if (mode === "ada-usd") {
    const extra = args.length > 0 ? `"${args.join(" ")}"` : flags.doc !== undefined ? "--doc" : flags.labels !== undefined ? "--labels" : null;
    if (extra !== null) throw new Error(`event-create --ada-usd writes the question and the labels from the thresholds: drop ${extra}`);
    if (flags.dao !== undefined && flags.attestor !== undefined) throw new Error("A market has one resolver: --dao or --attestor, not both");
    const named = flags.dao !== undefined ? "--dao" : flags.attestor !== undefined ? "--attestor" : null;
    if (named !== null && flags.resolver !== undefined) throw new Error(`${named} names the markets' resolver: drop --resolver`);
    return;
  }
  const own = ADA_USD_ONLY.find((f) => flags[f] !== undefined);
  if (own !== undefined) {
    throw new Error(`--${own} applies only with --ada-usd, which creates the markets; with --${mode} the linked markets' own resolvers and windows apply`);
  }
  if (args.length > 0 && flags.doc !== undefined) throw new Error(`event-create takes a question or --doc, not two: drop "${args.join(" ")}" or --doc`);
  if (args.length > 1) throw new Error(`event-create takes the question as one argument: quote it, as in event-create --${mode} ... "${args.join(" ")}"`);
}

/** " (did you mean --x <extra>?)" for an extra argument that reads as an option's value; "" otherwise. */
function guess(command: string, extra: string, flags: Record<string, string | true>): string {
  const meant = (flag: string) => (flags[flag] === undefined ? ` (did you mean --${flag} ${extra}?)` : "");
  const price = /^\d+(\.\d+)?$/.test(extra);
  const role = (ROLES as string[]).includes(extra);
  if (command === "buy" && price) return meant("max-price");
  if (command === "sell" && price) return meant("min-price");
  if (command === "mm-quote" && price) return meant("mid");
  if (command === "faucet" && (role || /^addr(_test)?1/.test(extra))) return meant("to");
  if (command === "grant-on" && role) return meant("to");
  if (role && takesAs(command)) return meant("as");
  return "";
}
