import { spawnSync } from "node:child_process";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "./config.js";
import { confirmFinding } from "./confirm.js";
import { escalate, nonNegativeInteger } from "./escalate.js";
import {
  collectGitHubCiIncident,
  extractCiIncidentFromText,
  formatCiIncidentMarker,
  parseCiIncident,
  type CiIncident,
} from "./incident.js";
import {
  DEFAULT_INCIDENT_COOLDOWN_SECONDS,
  DEFAULT_INCIDENT_DAILY_CAP,
  DEFAULT_INCIDENT_DEDUP_SECONDS,
  DEFAULT_LEASE_TTL_SECONDS,
  FileIncidentLeaseStore,
  GitHubIssueLeaseStore,
  escalateCiIncident,
  type IncidentConfirmResult,
  type IncidentExecutorResult,
  type IncidentLeaseStore,
} from "./lease.js";
import { run } from "./run.js";

const usage = `Usage:
  plumb run [--context <key>=<value>]
  plumb escalate <context-name> <log-file>
  plumb confirm <context-name> <finding-file> <repro-command>
  plumb incident collect --repo <owner/repo> --run-id <id> [--token <token>] [--api-url <url>] [--max-log-bytes <n>] [--out <file>] [--format json|marker]
  plumb incident claim (--incident <file> | --episode-key <key>) --worker-id <id> [--worker-kind <kind>] [--ttl <secs>] [--store file|github] [--state-dir <dir>] [--repo <owner/repo>] [--token <token>] [--api-url <url>] [--label <label>]
  plumb incident escalate (--incident <file> | --repo <owner/repo> --run-id <id>) --worker-id <id> [--worker-kind <kind>] [--ttl <secs>] [--store file|github] [--state-dir <dir>] [--repo <owner/repo>] [--token <token>] [--api-url <url>] [--label <label>] [--cooldown-secs <n>] [--daily-cap <n>] [--dedup-secs <n>] [--claim-wait-secs <n>] [--confirm-cmd <cmd>] [--exec-cmd <cmd>] [--fallback-cmd <cmd>]`;

const confirmExitCodes = { reproduced: 0, "not-reproduced": 2, inconclusive: 3 } as const;

export interface RunCliOptions {
  readonly fetch?: typeof globalThis.fetch;
  readonly stdout?: Pick<NodeJS.WriteStream, "write">;
  readonly stderr?: Pick<NodeJS.WriteStream, "write">;
  readonly env?: NodeJS.ProcessEnv;
}

function parseFlags(args: readonly string[], allowedFlags: ReadonlySet<string>): Map<string, string> {
  const flags = new Map<string, string>();
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index]!;
    if (!flag.startsWith("--") || !allowedFlags.has(flag)) {
      throw new Error(`Unknown or unexpected argument: ${flag}`);
    }
    const value = args[index + 1];
    if (value === undefined) {
      throw new Error(`Missing value for ${flag}`);
    }
    if (flags.has(flag)) {
      throw new Error(`Duplicate flag: ${flag}`);
    }
    flags.set(flag, value);
    index += 1;
  }
  return flags;
}

function parsePositiveIntFlag(value: string | undefined, name: string, fallback?: number): number {
  if (value === undefined) {
    if (fallback !== undefined) return fallback;
    throw new Error(`Missing required option: ${name}`);
  }
  const parsed = nonNegativeInteger(value, 0, name);
  if (parsed < 1) throw new Error(`${name} must be a positive integer, got ${JSON.stringify(value)}`);
  return parsed;
}

function loadIncidentFile(filePath: string): CiIncident {
  const raw = readFileSync(filePath, "utf8");
  const fromMarker = extractCiIncidentFromText(raw);
  if (fromMarker) return fromMarker;
  return parseCiIncident(raw);
}

function readVerdictFile(file: string): { verdict?: string; invalid?: string } {
  let descriptor: number | undefined;
  try {
    descriptor = openSync(file, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK | fsConstants.O_NOFOLLOW);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" ? {} : { invalid: `verdict file could not be opened (${code})` };
  }
  try {
    const stat = fstatSync(descriptor);
    if (!stat.isFile()) return { invalid: "verdict file is not a regular file" };
    const buffer = Buffer.alloc(Math.min(stat.size, 64));
    const bytesRead = readSync(descriptor, buffer, 0, buffer.length, 0);
    const verdict = buffer.subarray(0, bytesRead).toString("utf8").trim();
    return verdict ? { verdict } : {};
  } finally {
    closeSync(descriptor);
  }
}

function createLeaseStoreFromFlags(
  flags: Map<string, string>,
  env: NodeJS.ProcessEnv,
  incident: CiIncident | undefined,
  fetchImpl: typeof globalThis.fetch | undefined,
): IncidentLeaseStore {
  const explicitStore = flags.get("--store");
  const stateDir = flags.get("--state-dir") ?? env.PLUMB_STATE_DIR;
  const repo = flags.get("--repo") ?? incident?.repository ?? env.GITHUB_REPOSITORY;
  const token = flags.get("--token") ?? env.GITHUB_TOKEN ?? env.GH_TOKEN;
  const apiUrl = flags.get("--api-url") ?? env.GITHUB_API_URL;
  const label = flags.get("--label");

  const storeKind = explicitStore ?? (stateDir && !flags.get("--repo") ? "file" : repo && token ? "github" : stateDir ? "file" : undefined);
  if (storeKind === "file") {
    if (!stateDir) throw new Error("--state-dir (or PLUMB_STATE_DIR) is required when using --store file");
    return new FileIncidentLeaseStore({ directory: stateDir });
  }
  if (storeKind === "github") {
    if (!repo) throw new Error("--repo (or GITHUB_REPOSITORY) is required when using --store github");
    if (!token) throw new Error("--token (or GITHUB_TOKEN) is required when using --store github");
    return new GitHubIssueLeaseStore({
      repository: repo,
      token,
      apiBaseUrl: apiUrl,
      label,
      fetch: fetchImpl,
    });
  }
  throw new Error(
    explicitStore
      ? `Unsupported --store value ${JSON.stringify(explicitStore)}; expected "file" or "github"`
      : "Specify --store file with --state-dir, or --store github with --repo and --token",
  );
}

function runShellConfirmCommand(
  command: string,
  incident: CiIncident,
  env: NodeJS.ProcessEnv,
): IncidentConfirmResult {
  const dir = mkdtempSync(path.join(os.tmpdir(), "plumb-incident-confirm-"));
  try {
    const incidentFile = path.join(dir, "incident.json");
    const verdictFile = path.join(dir, "verdict");
    writeFileSync(incidentFile, `${JSON.stringify(incident, null, 2)}\n`);
    const result = spawnSync("bash", ["-c", 'set -o pipefail; eval "$PLUMB_CONFIRM_CMD"'], {
      env: {
        ...env,
        PLUMB_CONFIRM_CMD: command,
        PLUMB_INCIDENT_FILE: incidentFile,
        PLUMB_VERDICT_FILE: verdictFile,
      },
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
    });
    const verdictRead = readVerdictFile(verdictFile);
    if (verdictRead.invalid) {
      return { outcome: "inconclusive", reason: verdictRead.invalid };
    }
    if (result.error) {
      return { outcome: "inconclusive", reason: `confirm command failed to start: ${result.error.message}` };
    }
    if (result.status === null) {
      return { outcome: "inconclusive", reason: `confirm command killed by ${result.signal ?? "signal"}` };
    }
    if (verdictRead.verdict === "reproduced" && result.status !== 0) {
      return { outcome: "reproduced", detail: `exit ${result.status}` };
    }
    if (verdictRead.verdict === "not-reproduced" && result.status === 0) {
      return { outcome: "not-reproduced", detail: "exit 0" };
    }
    return {
      outcome: "inconclusive",
      reason:
        verdictRead.verdict === undefined
          ? `confirm exited ${result.status} without writing a verdict to PLUMB_VERDICT_FILE`
          : `confirm verdict ${JSON.stringify(verdictRead.verdict)} does not match exit ${result.status}`,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function runShellExecutorCommand(
  command: string,
  incident: CiIncident,
  env: NodeJS.ProcessEnv,
  extraEnv: Record<string, string>,
  label: string,
): IncidentExecutorResult {
  const dir = mkdtempSync(path.join(os.tmpdir(), "plumb-incident-exec-"));
  try {
    const incidentFile = path.join(dir, "incident.json");
    const outcomeFile = path.join(dir, "outcome.json");
    writeFileSync(incidentFile, `${JSON.stringify(incident, null, 2)}\n`);
    const result = spawnSync("bash", ["-c", 'set -o pipefail; eval "$PLUMB_EXEC_CMD"'], {
      env: {
        ...env,
        ...extraEnv,
        PLUMB_EXEC_CMD: command,
        PLUMB_INCIDENT_FILE: incidentFile,
        PLUMB_OUTCOME_FILE: outcomeFile,
        PLUMB_EPISODE_KEY: incident.episodeKey,
      },
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
    });
    if (result.error) throw result.error;
    if (result.status !== 0) {
      throw new Error(`${label} exited with status ${result.status ?? "unknown"}`);
    }
    try {
      const raw = readFileSync(outcomeFile, "utf8").trim();
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<IncidentExecutorResult>;
        if (parsed.outcome && parsed.summary) {
          return {
            outcome: parsed.outcome,
            summary: parsed.summary,
            ...(parsed.prUrl ? { prUrl: parsed.prUrl } : {}),
            ...(parsed.fixSha ? { fixSha: parsed.fixSha } : {}),
            ...(parsed.closeIssue !== undefined ? { closeIssue: parsed.closeIssue } : {}),
          };
        }
      }
    } catch {
      // Outcome file is optional; fall back to default summary on exit 0.
    }
    return { outcome: "fix-proposed", summary: `${label} exited 0` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function runIncidentCli(
  args: readonly string[],
  options: RunCliOptions,
): Promise<number> {
  const stdout = options.stdout ?? process.stdout;
  const env = options.env ?? process.env;
  const [subcommand, ...rest] = args;

  if (subcommand === "collect") {
    const flags = parseFlags(
      rest,
      new Set(["--repo", "--run-id", "--token", "--api-url", "--max-log-bytes", "--out", "--format"]),
    );
    const repository = flags.get("--repo") ?? env.GITHUB_REPOSITORY;
    if (!repository) throw new Error("Missing required option: --repo (or GITHUB_REPOSITORY)");
    const runId = parsePositiveIntFlag(flags.get("--run-id") ?? env.GITHUB_RUN_ID, "--run-id");
    const token = flags.get("--token") ?? env.GITHUB_TOKEN ?? env.GH_TOKEN;
    const apiBaseUrl = flags.get("--api-url") ?? env.GITHUB_API_URL;
    const maxLogTailBytes = flags.has("--max-log-bytes")
      ? nonNegativeInteger(flags.get("--max-log-bytes"), 0, "--max-log-bytes")
      : undefined;
    const format = flags.get("--format") ?? "json";
    if (format !== "json" && format !== "marker") {
      throw new Error(`Unsupported --format ${JSON.stringify(format)}; expected "json" or "marker"`);
    }

    const incident = await collectGitHubCiIncident({
      repository,
      runId,
      token,
      apiBaseUrl,
      maxLogTailBytes,
      fetch: options.fetch,
    });
    const output = format === "marker"
      ? `${formatCiIncidentMarker(incident)}\n`
      : `${JSON.stringify(incident, null, 2)}\n`;
    const outPath = flags.get("--out");
    if (outPath) {
      mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
      writeFileSync(outPath, output);
    } else {
      stdout.write(output);
    }
    return 0;
  }

  if (subcommand === "claim") {
    const flags = parseFlags(
      rest,
      new Set([
        "--incident",
        "--episode-key",
        "--worker-id",
        "--worker-kind",
        "--ttl",
        "--store",
        "--state-dir",
        "--repo",
        "--token",
        "--api-url",
        "--label",
      ]),
    );
    const incidentPath = flags.get("--incident");
    const incident = incidentPath ? loadIncidentFile(incidentPath) : undefined;
    const episodeKey = flags.get("--episode-key") ?? incident?.episodeKey;
    if (!episodeKey) throw new Error("Provide either --incident <file> or --episode-key <key>");
    const workerId = flags.get("--worker-id") ?? env.PLUMB_WORKER_ID;
    if (!workerId) throw new Error("Missing required option: --worker-id (or PLUMB_WORKER_ID)");
    const workerKind = flags.get("--worker-kind") ?? (env.GITHUB_ACTIONS === "true" ? "github-actions" : "local");
    const ttlSeconds = parsePositiveIntFlag(flags.get("--ttl"), "--ttl", DEFAULT_LEASE_TTL_SECONDS);

    const store = createLeaseStoreFromFlags(flags, env, incident, options.fetch);
    const result = await store.claim({
      incident,
      episodeKey,
      workerId,
      workerKind,
      ttlSeconds,
    });
    stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return result.acquired ? 0 : 2;
  }

  if (subcommand === "escalate") {
    const flags = parseFlags(
      rest,
      new Set([
        "--incident",
        "--repo",
        "--run-id",
        "--worker-id",
        "--worker-kind",
        "--ttl",
        "--store",
        "--state-dir",
        "--token",
        "--api-url",
        "--label",
        "--cooldown-secs",
        "--daily-cap",
        "--dedup-secs",
        "--claim-wait-secs",
        "--confirm-cmd",
        "--exec-cmd",
        "--fallback-cmd",
      ]),
    );
    let incident: CiIncident;
    const incidentPath = flags.get("--incident");
    if (incidentPath) {
      incident = loadIncidentFile(incidentPath);
    } else {
      const repository = flags.get("--repo") ?? env.GITHUB_REPOSITORY;
      if (!repository) throw new Error("Provide --incident <file> or --repo <owner/repo> --run-id <id>");
      const runId = parsePositiveIntFlag(flags.get("--run-id") ?? env.GITHUB_RUN_ID, "--run-id");
      incident = await collectGitHubCiIncident({
        repository,
        runId,
        token: flags.get("--token") ?? env.GITHUB_TOKEN ?? env.GH_TOKEN,
        apiBaseUrl: flags.get("--api-url") ?? env.GITHUB_API_URL,
        fetch: options.fetch,
      });
    }

    const workerId =
      flags.get("--worker-id") ??
      env.PLUMB_WORKER_ID ??
      (env.GITHUB_RUN_ID ? `gha-${env.GITHUB_RUN_ID}` : undefined);
    if (!workerId) throw new Error("Missing required option: --worker-id (or PLUMB_WORKER_ID)");
    const workerKind = flags.get("--worker-kind") ?? (env.GITHUB_ACTIONS === "true" ? "github-actions" : "local");
    const ttlSeconds = parsePositiveIntFlag(flags.get("--ttl"), "--ttl", DEFAULT_LEASE_TTL_SECONDS);
    const stateDir = flags.get("--state-dir") ?? env.PLUMB_STATE_DIR;
    const cooldownSeconds = nonNegativeInteger(
      flags.get("--cooldown-secs") ?? env.PLUMB_ESCALATE_COOLDOWN_SECS,
      DEFAULT_INCIDENT_COOLDOWN_SECONDS,
      "--cooldown-secs",
    );
    const dailyCap = nonNegativeInteger(
      flags.get("--daily-cap") ?? env.PLUMB_ESCALATE_DAILY_CAP,
      DEFAULT_INCIDENT_DAILY_CAP,
      "--daily-cap",
    );
    const dedupWindowSeconds = nonNegativeInteger(
      flags.get("--dedup-secs"),
      DEFAULT_INCIDENT_DEDUP_SECONDS,
      "--dedup-secs",
    );
    const claimWaitSeconds = nonNegativeInteger(flags.get("--claim-wait-secs"), 0, "--claim-wait-secs");

    const leaseStore = createLeaseStoreFromFlags(flags, env, incident, options.fetch);
    const confirmCmd = flags.get("--confirm-cmd");
    const execCmd = flags.get("--exec-cmd");
    const fallbackCmd = flags.get("--fallback-cmd");

    const result = await escalateCiIncident(incident, {
      leaseStore,
      workerId,
      workerKind,
      ttlSeconds,
      claimWaitMs: claimWaitSeconds * 1000,
      guards: stateDir
        ? { stateDir, cooldownSeconds, dailyCap, dedupWindowSeconds }
        : undefined,
      confirm: confirmCmd
        ? (inc) => runShellConfirmCommand(confirmCmd, inc, env)
        : undefined,
      executor: execCmd
        ? (inc, lease) =>
            runShellExecutorCommand(
              execCmd,
              inc,
              env,
              {
                PLUMB_LEASE_TOKEN: lease.leaseToken,
                PLUMB_WORKER_ID: lease.workerId,
                PLUMB_WORKER_KIND: lease.workerKind,
              },
              "executor command",
            )
        : undefined,
      fallback: fallbackCmd
        ? (inc, context) =>
            runShellExecutorCommand(
              fallbackCmd,
              inc,
              env,
              {
                PLUMB_FALLBACK_REASON: context.reason,
                ...(context.error ? { PLUMB_FALLBACK_ERROR: context.error } : {}),
                ...(context.lease ? { PLUMB_LEASE_TOKEN: context.lease.leaseToken } : {}),
                PLUMB_WORKER_ID: workerId,
                PLUMB_WORKER_KIND: workerKind,
              },
              "fallback command",
            )
        : undefined,
    });

    stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    if (result.status === "executed" || result.status === "fallback-executed" || result.status === "suppressed") {
      return 0;
    }
    if (result.status === "not-reproduced" || result.status === "claimed-by-other") return 2;
    if (result.status === "inconclusive") return 3;
    return 1;
  }

  return -1;
}

export async function runCli(
  argv = process.argv.slice(2),
  options: RunCliOptions = {},
): Promise<number> {
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const [command, ...args] = argv;
  try {
    if (command === "run" && args.length === 0) return run(loadConfig());
    if (command === "run" && args.length === 2 && args[0] === "--context") {
      return run(loadConfig(), { context: args[1] });
    }
    if (command === "escalate" && args.length === 2) {
      escalate(args[0]!, args[1]!, loadConfig());
      return 0;
    }
    if (command === "confirm" && args.length === 3) {
      const result = confirmFinding(args[0]!, args[1]!, args[2]!, loadConfig());
      const detail = result.reason ?? `repro exit ${result.status}`;
      stdout.write(`plumb: ${args[0]} ${result.outcome} (${detail})\n`);
      return confirmExitCodes[result.outcome];
    }
    if (command === "incident") {
      const incidentCode = await runIncidentCli(args, options);
      if (incidentCode >= 0) return incidentCode;
    }
  } catch (error) {
    let message = error instanceof Error ? error.message : String(error);
    const tokenIndex = argv.indexOf("--token");
    if (tokenIndex >= 0 && argv[tokenIndex + 1]) {
      message = message.replaceAll(argv[tokenIndex + 1]!, "[REDACTED]");
    }
    stderr.write(`plumb: ${message}\n`);
    return 1;
  }
  const informational =
    command === undefined ||
    command === "--help" ||
    command === "-h" ||
    command === "--version" ||
    (command === "incident" && (args[0] === "--help" || args[0] === "-h"));
  (informational ? stdout : stderr).write(`${usage}\n`);
  return informational ? 0 : 1;
}
