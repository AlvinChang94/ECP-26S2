// What: runs one of the AWS server's commands from a laptop and prints its output: reset the demo, or update to the latest main.
// Who calls it: `npm run aws:reset-demo` (add `-- story3` for the Story 3 demo only) and `npm run aws:update`. Uses the AWS CLI you signed in with (`aws configure` or `aws sso login`); no keys here.
// To extend: add a command to COMMANDS; it must be one of the orderflow-* commands infra/ec2/install-commands.sh installs on the server.
import { execFileSync } from "node:child_process";

const COMMANDS = {
  "reset-demo": { run: "/usr/local/bin/orderflow-reset-demo", what: "Reset the demo (empties the database, reloads Spectra's pack, replays the history)" },
  update: { run: "/usr/local/bin/orderflow-update", what: "Update the server to the latest main (install, migrate, build, restart)" },
} as const;

const region = process.env.AWS_REGION ?? "ap-southeast-1";
const stackName = process.env.ORDERFLOW_STACK ?? "orderflow";

/**
 * Calls the AWS CLI directly (no shell), so Git Bash cannot rewrite the "/usr/local/bin/..." path.
 * UTF-8 output: on Windows the CLI otherwise fails ("'charmap' codec can't encode character") on symbols in the server's output.
 */
function aws(args: string[]): string {
  return execFileSync("aws", [...args, "--region", region, "--output", "text"], {
    encoding: "utf8",
    env: { ...process.env, PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" },
  }).trim();
}

/**
 * The command as the server runs it: its output (errors included) reduced to plain ASCII, so no symbol from a build log can
 * break printing it on a laptop. pipefail keeps the command's own success or failure as the result.
 */
function serverCommand(run: string): string {
  return `bash -o pipefail -c '${run} 2>&1 | LC_ALL=C tr -cd "[:print:][:space:]"'`;
}

/** Extra words a command accepts, e.g. `npm run aws:reset-demo -- story3`. Anything else is refused before it reaches the server. */
const OPTIONS: Partial<Record<keyof typeof COMMANDS, string[]>> = { "reset-demo": ["story3"] };

async function main(): Promise<void> {
  const name = process.argv[2] as keyof typeof COMMANDS;
  const option = process.argv[3];
  const command = COMMANDS[name];
  if (!command || (option !== undefined && !OPTIONS[name]?.includes(option))) {
    console.error(`Usage: tsx scripts/aws/run-on-server.ts ${Object.keys(COMMANDS).join(" | ")}   (reset-demo also takes: story3)`);
    process.exit(1);
  }
  const run = option ? `${command.run} ${option}` : command.run;
  const instanceId = aws(["cloudformation", "describe-stacks", "--stack-name", stackName, "--query", "Stacks[0].Outputs[?OutputKey=='InstanceId'].OutputValue | [0]"]);
  console.log(`${command.what}${option ? ` (${option})` : ""} on ${instanceId} (stack ${stackName}, ${region}). This takes a few minutes...`);
  const commandId = aws([
    "ssm", "send-command", "--instance-ids", instanceId, "--document-name", "AWS-RunShellScript",
    "--comment", `OrderFlow ${name} from a laptop`, "--timeout-seconds", "1800",
    "--parameters", JSON.stringify({ commands: [serverCommand(run)], executionTimeout: ["1800"] }),
    "--query", "Command.CommandId",
  ]);

  for (let attempt = 0; attempt < 180; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 10_000));
    let status = "Pending";
    try {
      status = aws(["ssm", "get-command-invocation", "--command-id", commandId, "--instance-id", instanceId, "--query", "Status"]);
    } catch {
      continue; // the invocation is not visible for the first seconds
    }
    if (["Pending", "InProgress", "Delayed"].includes(status)) continue;
    const output = aws(["ssm", "get-command-invocation", "--command-id", commandId, "--instance-id", instanceId, "--query", "StandardOutputContent"]);
    const errors = aws(["ssm", "get-command-invocation", "--command-id", commandId, "--instance-id", instanceId, "--query", "StandardErrorContent"]);
    console.log(output.split("\n").slice(-25).join("\n"));
    if (status !== "Success") {
      console.error(`${status}. Errors:\n${errors.split("\n").slice(-25).join("\n")}`);
      process.exit(1);
    }
    console.log(`Done (${status}).`);
    return;
  }
  console.error(`Still running after 30 minutes. Check Systems Manager, Run Command, command ${commandId}.`);
  process.exit(1);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
