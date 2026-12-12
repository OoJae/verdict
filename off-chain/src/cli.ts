import { bundledBlueprint } from "./blueprint.generated.js";
import { defaultNetwork, deploymentPath, loadRecord } from "./deploy-node.js";
import { describeProvider, loadEnv, safeErrorText } from "./node.js";
import { runVerdictCommand, VERDICT_COMMANDS } from "./verdict-cli.js";
import { commandHelp, helpText } from "./cli-usage.js";

// Runnable entry point for `just dev` / `npm start` and the Verdict commands.
// The blueprint is bundled from ../blueprint/plutus.json before this runs (the
// npm "pre" hooks call scripts/bundle-blueprint.mjs).
//
//   npm start                                          # status: blueprint, env, deployment
//   npx tsx src/cli.ts help                            # every command (src/cli-usage.ts)
//   npx tsx src/cli.ts deploy | faucet | markets | market-…   (see src/verdict-cli.ts)

function printStatus(): void {
  if (bundledBlueprint === null) {
    console.log("No blueprint bundled.");
    console.log("Build the on-chain component before this:  just -f ../on-chain/Justfile build");
    return;
  }

  // Titles are <module>.<validator>.<purpose>; list each validator once.
  const validators = [
    ...new Set(bundledBlueprint.validators.map((v) => v.title.split(".").slice(0, 2).join("."))),
  ];
  console.log(`Bundled on-chain blueprint: ${validators.length} validators`);
  for (const v of validators) console.log(`  ${v}`);
  console.log("");

  const env = loadEnv();
  if (!env.ok) {
    console.log("To submit transactions, set the following (see .env.example):");
    for (const key of env.missing) console.log(`  - ${key}`);
  } else {
    console.log(`Provider: ${describeProvider(env.env.provider)}`);
  }

  const network = defaultNetwork();
  const record = loadRecord(network);
  if (record === null) {
    console.log(`No Verdict deployment for ${network}; create one with: just deploy --network ${network}`);
    return;
  }
  console.log(`Verdict deployment for ${network}: ${deploymentPath(network)}`);
  console.log(`  outcome policy: ${record.policyIds.outcome}`);
  console.log(`  pool policy:    ${record.policyIds.pool}`);
  console.log(`  tUSD unit:      ${record.tusdUnit}`);
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);

  if ((VERDICT_COMMANDS as readonly string[]).includes(command ?? "")) {
    await runVerdictCommand(command!, args);
    return;
  }

  switch (command) {
    case undefined:
    case "status":
      printStatus();
      break;
    case "help":
    case "--help":
    case "-h": {
      // `help <command>` shows that command; `help` alone, every command.
      const of = args[0];
      if (of === undefined) console.log(helpText());
      else if (of === "status") console.log("status: print the bundled blueprint, the environment and the deployment record; submits nothing and needs no mnemonic.");
      else if ((VERDICT_COMMANDS as readonly string[]).includes(of)) console.log(commandHelp(of));
      else throw new Error(`Unknown command "${of}". Run help for the list of commands.`);
      break;
    }
    default:
      throw new Error(`Unknown command "${command}". Run help for the list of commands.`);
  }
}

main().catch((err) => {
  // Never the raw error: a provider's can carry its URL, and a Demeter key is part of it.
  console.error(safeErrorText(err));
  process.exit(1);
});
