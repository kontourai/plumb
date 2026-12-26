# Reference

The complete public surface of `@kontourai/plumb`: the `plumb` command, the
config file, the files plumb writes, and the programmatic API. For how the
pieces behave together, read [Concepts](concepts.md).

## CLI

```text
plumb run [--context <key>=<value>]
plumb escalate <context-name> <log-file>
plumb confirm <context-name> <finding-file> <repro-command>
plumb incident collect --repo <owner/repo> --run-id <id> [--token <token>] [--api-url <url>] [--max-log-bytes <n>] [--out <file>] [--format json|marker]
plumb incident claim (--incident <file> | --episode-key <key>) --worker-id <id> [--worker-kind <kind>] [--ttl <secs>] [--store file|github] [--state-dir <dir>] [--repo <owner/repo>] [--token <token>] [--api-url <url>] [--label <label>]
plumb incident escalate (--incident <file> | --repo <owner/repo> --run-id <id>) --worker-id <id> [--worker-kind <kind>] [--ttl <secs>] [--store file|github] [--state-dir <dir>] [--repo <owner/repo>] [--token <token>] [--api-url <url>] [--label <label>] [--cooldown-secs <n>] [--daily-cap <n>] [--dedup-secs <n>] [--claim-wait-secs <n>] [--confirm-cmd <cmd>] [--exec-cmd <cmd>] [--fallback-cmd <cmd>]
```

`plumb run`, `plumb escalate`, and `plumb confirm` load the config first (see
[Configuration](#configuration)). `plumb incident` subcommands work standalone
without `PLUMB_CONFIG`. Any error is printed as `plumb: <message>` on stderr
with exit code 1.

### plumb run

Runs `CHECKS_CMD`, appends its output to `LOG_FILE`, and escalates under the
context name `checks` if it exits non-zero. See
[Check runner](concepts.md#check-runner).

`--context` takes exactly one `key=value` as a separate argument;
`--context=key=value` is not accepted. The `deploy` key records deploy
provenance (see
[Run context and deploy provenance](concepts.md#run-context-and-deploy-provenance)).
A malformed context is ignored with a warning.

Exits 0 once the config has loaded and the header line is written to
`LOG_FILE`, whatever the checks, guards, or agent do. Failing to create, open,
or write `LOG_FILE` exits 1.

### plumb escalate

Escalates the failure named `<context-name>`, using the last 4000 bytes of
`<log-file>` as evidence, through the same
[guards](concepts.md#escalation-guards) and agent as `plumb run`. Use a distinct
context name per failure mode so they do not share a lock or cooldown.

Exits 0 when the agent ran successfully and when a guard suppressed the
escalation. Exits 1 when the config is invalid, a guard setting is not a
plain non-negative integer, or the agent command fails.

### plumb confirm

Runs `<repro-command>` and escalates the finding in `<finding-file>` under
`<context-name>` only if the repro fails. See
[Confirming findings](concepts.md#confirming-findings). Prints one line,
`plumb: <context-name> <outcome> (<detail>)`, on stdout.

| Outcome | Meaning | Exit |
| --- | --- | --- |
| `reproduced` | The repro wrote `reproduced` to `PLUMB_VERDICT_FILE` and exited non-zero. The finding was escalated or a guard suppressed it. | 0 |
| `not-reproduced` | The repro wrote `not-reproduced` and exited 0. Nothing was escalated. | 2 |
| `inconclusive` | No verdict, a verdict that disagrees with the exit status, an invalid verdict file, output over 64 MiB, a timeout, a signal, or a start failure. Nothing was escalated. | 3 |

Exits 1 when the config is invalid, the finding file is missing or blank,
`PLUMB_REPRO_TIMEOUT_SECS` or a guard setting is malformed or
`PLUMB_REPRO_TIMEOUT_SECS` exceeds `2000000` (both checked before the repro
runs), or the agent command fails.

The repro sees two extra variables: `PLUMB_REPRO_CMD`, the command itself,
and `PLUMB_VERDICT_FILE`, where it writes its verdict.

### plumb incident

Standalone subcommands for portable `ci-incident/v1` snapshots and worker claim
leases. None of these require `PLUMB_CONFIG`.

- **`plumb incident collect`**: fetches a GitHub Actions workflow run, failed
  jobs and steps, bounded log tails, last green SHA, and compare commits. Reads
  `GITHUB_REPOSITORY`, `GITHUB_RUN_ID`, `GITHUB_TOKEN` (or `GH_TOKEN`), and
  `GITHUB_API_URL` as fallbacks when the matching flags are omitted. `--format`
  accepts `json` (default) or `marker`. Writes to `--out <file>` or stdout and
  exits `0` on success.
- **`plumb incident claim`**: claims a TTL-bounded lease (default `1800`
  seconds) against `--store file` (`--state-dir` / `PLUMB_STATE_DIR`) or
  `--store github` (`--repo` and `--token` / `GITHUB_TOKEN`, optional `--label`
  defaulting to `plumb:ci-incident`). `--incident` accepts either JSON or
  markdown containing a `ci-incident/v1` marker. Prints the JSON
  `LeaseClaimResult` on stdout and exits `0` when acquired, `2` when denied
  (`already-claimed`, `conflict`, or `already-resolved`), or `1` on error.
- **`plumb incident escalate`**: loads `--incident <file>` or collects live from
  `--repo` and `--run-id`, then runs `escalateCiIncident`. Optional shell hooks:
  - `--confirm-cmd <cmd>` receives `PLUMB_INCIDENT_FILE` and
    `PLUMB_VERDICT_FILE` and follows the same `reproduced` / `not-reproduced` /
    `inconclusive` verdict contract as `plumb confirm`.
  - `--exec-cmd <cmd>` receives `PLUMB_INCIDENT_FILE`, `PLUMB_EPISODE_KEY`,
    `PLUMB_LEASE_TOKEN`, `PLUMB_WORKER_ID`, `PLUMB_WORKER_KIND`, and
    `PLUMB_OUTCOME_FILE` (optional JSON `{ outcome, summary, prUrl?, fixSha?,
    closeIssue? }`).
  - `--fallback-cmd <cmd>` runs when `--claim-wait-secs` expires or
    `--exec-cmd` fails, receiving `PLUMB_FALLBACK_REASON` and optional
    `PLUMB_FALLBACK_ERROR`.
  Prints the JSON `CiIncidentEscalationResult` on stdout. Exit codes: `0` for
  `executed`, `fallback-executed`, or `suppressed`; `2` for `not-reproduced` or
  `claimed-by-other`; `3` for `inconclusive`; `1` for `failed` or errors.

### Usage and exit codes

| Invocation | Output | Exit |
| --- | --- | --- |
| no arguments, `--help`, `-h`, `--version` | usage on stdout | 0 |
| any other unrecognized form | usage on stderr | 1 |
| a command that throws | `plumb: <message>` on stderr | 1 |

`--version` prints the usage text, not a version number.

## Configuration

The config is a bash file. Plumb loads it with
`bash -c 'set -a; source "$1"; env -0'`, so every assignment is exported and
bash handles quoting, comments, expansion, and command substitution. Start from
[`plumb.config.example`](../plumb.config.example).

### Config file location

The CLI reads the file named by the `PLUMB_CONFIG` environment variable. If
`PLUMB_CONFIG` is unset, it falls back to `plumb.config` at the root of the
installed package, which normally does not exist; keep your config with the
deployment and set `PLUMB_CONFIG`.

Because bash inherits plumb's environment, a key that is already set in the
environment counts as configured even when the file does not set it.

### Configuration keys

| Key | Required | Default | Meaning |
| --- | --- | --- | --- |
| `REPO_URL` | yes | | Repository cloned into `AGENT_WORKDIR`. |
| `CHECKS_CMD` | yes | | Shell command that exits non-zero when a hard check fails. |
| `AGENT_WORKDIR` | yes | | Dedicated clone for the agent. Reset to `origin/main` before each escalation; never the deployment checkout. |
| `AGENT_CMD` | yes | | Headless agent command. The prompt is appended as its last argument. |
| `LOG_FILE` | yes | | Append-only checks log. Also determines the escalations log and default state directory. |
| `CONTEXT_DOCS` | no | `the repo docs` | Text inserted into the prompt as the docs the agent reads first. |
| `PLUMB_STATE_DIR` | no | `state` beside `LOG_FILE` | Directory for lock, cooldown, counter, and `deploy-sha` files. |
| `PLUMB_ESCALATE_COOLDOWN_SECS` | no | `21600` | Per-context cooldown in seconds. Also the age after which a lock whose process has exited is treated as stale. |
| `PLUMB_ESCALATE_DAILY_CAP` | no | `8` | Escalations allowed per local day, across all contexts. |
| `PLUMB_REPRO_TIMEOUT_SECS` | no | `900` | Deadline for a `plumb confirm` repro command, in seconds, at most `2000000`. `0` means no deadline. |

A required key that is unset or empty fails with
`Missing required config key: <KEY>`. The two guard settings must be plain
decimal digits, such as `0`, `8`, or `21600`; so must `PLUMB_REPRO_TIMEOUT_SECS`. Anything else, including an empty
value, surrounding spaces, `1e3`, `0x10`, or `-1`, makes escalation fail with
`<KEY> must be a non-negative integer, got "<value>"`. To use a default, leave
the key unset rather than empty. A daily cap of `0` suppresses every
escalation. A cooldown of `0` disables the cooldown; the per-context lock still
holds while its escalation runs.

## Files written

| Path | Written by | Contents |
| --- | --- | --- |
| `LOG_FILE` | `plumb run` | `=== <timestamp> plumb checks[ context=<key>=<value>]` headers and checks output. |
| `LOG_FILE` with `.log` replaced by `-escalations.log` | escalations | Agent output and `<timestamp> SUPPRESS <context> (<reason>)` lines. |
| `LOG_FILE` with `.log` replaced by `-findings.log` | `plumb confirm` | One record per run: header, repro command and output, finding, `OUTCOME` line. |
| `<state>/lock-<context>` | escalations | Held while an escalation for the context runs. |
| `<state>/last-<context>[_3adeploy_3a<sha>]` | escalations | Unix time of the last escalation, for the cooldown. |
| `<state>/count-YYYYMMDD` | escalations | Number of escalations that day; deleted after three days. |
| `<state>/deploy-sha` | `plumb run --context deploy=<sha>` | The latest deploy SHA. |
| `AGENT_WORKDIR` | escalations | The agent's clone of `REPO_URL`. |

`<state>` is `PLUMB_STATE_DIR` or `state` beside `LOG_FILE`. In file names,
lowercase letters and digits of the context are kept and every other byte,
including `_` and uppercase letters, becomes `_` plus two lowercase hex digits:
`db-refresh` is `db_2drefresh` and `Checks` is `_43hecks`. An encoded name
longer than 100 characters, including any deploy signature, keeps its first 70
characters followed by `-` and a 24-character SHA-256 prefix of the full name.
Distinct context names therefore never share files. Plumb creates the directories it needs.

## Programmatic API

```ts
import { escalate, loadConfig, run } from "@kontourai/plumb";

const config = loadConfig(process.env.PLUMB_CONFIG);
run(config, { context: `deploy=${process.env.DEPLOY_SHA}` });
escalate("custom-job", "/var/log/custom-job.log", config);
```

The package exports the deployment functions synchronously and the CI incident
and lease APIs asynchronously (also available from `@kontourai/plumb/incident`
and `@kontourai/plumb/lease`).

### loadConfig

```ts
loadConfig(configPath?: string): PlumbConfig
```

Sources the file at `configPath` (default: `PLUMB_CONFIG`, else the package's
`plumb.config`) and returns a `PlumbConfig`. It has the required and optional
keys from [Configuration keys](#configuration-keys) that are set, plus
`environment`: every variable exported while sourcing, including those
inherited from plumb's own environment, which plumb passes to
the checks command and the agent. Throws on a missing required key.

### run

```ts
run(config: PlumbConfig, options?: RunOptions): number
```

The function behind `plumb run`. `RunOptions` has `context?: string` (the
`key=value` string) and `escalateOptions?: EscalateOptions`, passed through to
the escalation. A valid `context` derives `runContext` (`key=value`); a
`deploy` context also derives `deployContext` (with the previous recorded SHA)
and `guardSignature` (`deploy:<sha>`). Fields the context does not derive are
passed through unchanged, so without a context a caller's `deployContext`,
`guardSignature`, and `runContext` are all honored. Setting a field in
`escalateOptions` that the context also derives throws
`escalateOptions.<field> conflicts with context "<context>"; pass one or the other`
before the checks run. Returns 0. It throws if `LOG_FILE` cannot be created, opened, or written;
escalation errors are swallowed.

### escalate

```ts
escalate(
  context: string,
  logPath: string,
  config: PlumbConfig,
  options?: EscalateOptions,
): EscalateResult
```

The function behind `plumb escalate`. Returns `{ escalated: true }` after the
agent runs, or `{ escalated: false, reason }` when a guard suppressed it, with
`reason` one of `already running`, `within <N>s cooldown`, or
`daily cap <N> reached`. Throws on an invalid guard setting or a failed agent
command.

`EscalateOptions`:

| Option | Type | Effect |
| --- | --- | --- |
| `runAgent` | `(input: RunAgentInput) => void` | Replaces the agent call. When set, plumb also skips cloning, fetching, and the deploy diffstat. `RunAgentInput` is `{ config, prompt, escalationLog }`. |
| `now` | `() => Date` | Clock used for guards and timestamps. |
| `deployContext` | `DeployContext` | `{ sha, previousSha? }`; adds deploy provenance to the prompt. |
| `guardSignature` | `string` | Keys the cooldown to `<context>:<signature>` while sharing the context's lock. `plumb run` uses `deploy:<sha>`. |
| `runContext` | `string` | Adds `Run context: <value>.` to the prompt when there is no `deployContext`. |

### confirmFinding

```ts
confirmFinding(
  context: string,
  findingPath: string,
  reproCommand: string,
  config: PlumbConfig,
  options?: ConfirmFindingOptions,
): ConfirmFindingResult
```

The function behind `plumb confirm`. `ConfirmFindingOptions` has
`escalateOptions?: EscalateOptions`, passed to the escalation; when it sets no
`runContext`, plumb supplies one that says the finding was confirmed by a
failing repro. `ConfirmFindingResult` is `{ outcome, status, verdict?, reason?,
escalation? }`: `outcome` is a `FindingOutcome`
(`"reproduced" | "not-reproduced" | "inconclusive"`), `status` is the repro's
exit status or `null`, `verdict` is what the repro wrote to
`PLUMB_VERDICT_FILE`, `reason` explains an inconclusive result, and
`escalation` is the `EscalateResult`, present only when reproduced.
`findingsLogPath(logFile)` returns the findings log path. Throws on a missing
or blank finding file, a malformed setting, or a failed agent command.

### CI incidents (`@kontourai/plumb/incident`)

```ts
import {
  collectGitHubCiIncident,
  createCiIncident,
  deriveEpisodeKey,
  extractCiIncidentFromText,
  extractFailedLogExcerpt,
  formatCiIncidentMarker,
  parseCiIncident,
} from "@kontourai/plumb/incident";
```

- `createCiIncident(input)`: builds and deeply freezes a bounded `CiIncident`
  (`schemaVersion: "ci-incident/v1"`), normalizing SHAs to lowercase, deriving
  deterministic `id` and `episodeKey` when omitted, and truncating `logTail`
  safely on UTF-8 boundaries within the 48 KiB JSON budget.
- `parseCiIncident(value)`: validates an object or JSON string against the
  strict `ci-incident/v1` schema and size bounds, returning a deeply frozen
  `CiIncident` or throwing on malformed or oversized input.
- `formatCiIncidentMarker(incident)` / `extractCiIncidentFromText(text)`:
  serializes and extracts deterministic `<!-- plumb:ci-incident/v1 ... -->`
  markers with angle brackets escaped so arbitrary logs cannot break HTML
  comments. `extractCiIncidentFromText` returns `null` when no valid bounded
  marker is present.
- `extractFailedLogExcerpt(rawLog, maxBytes)`: extracts a bounded UTF-8 failure
  excerpt from a job log, stripping trailing GitHub Actions post-job cleanup
  sections (`##[group]Post ...`, `Post job cleanup.`, `Complete job`,
  `Cleaning up orphan processes`), prioritizing the last `##[error]` region
  with preceding context through the end of the failing step, and falling back
  to the trailing `maxBytes` when no GitHub Actions markers are present.
  For a generic process exit, the preceding 60 lines of the same step are
  searched for a specific Actions error, then a Node TAP assertion. Longer
  summaries can still require opening the raw job log.
- `collectGitHubCiIncident({ repository, runId, token?, fetch?, apiBaseUrl?, maxLogTailBytes? })`:
  collects workflow run metadata, failed jobs/steps, streaming bounded log
  excerpts via `extractFailedLogExcerpt` over a bounded sliding window (without
  forwarding `Authorization` across redirects and redacting `token`), the most
  recent preceding successful run SHA matching the same workflow, branch,
  repository, and trigger event across paginated history whose commit is proven
  via GitHub Compare (`status: "ahead"`, `behind_by: 0`, `ahead_by > 0`) to be
  a strict Git ancestor of `headSha` (failing closed to `lastGreenSha: null`
  whenever chronology, metadata, or ancestry cannot be proven), and
  `lastGreenSha...headSha` suspect commits with extracted PR numbers.

### Incident leases and escalation (`@kontourai/plumb/lease`)

```ts
import {
  FileIncidentLeaseStore,
  GitHubIssueLeaseStore,
  InMemoryIncidentLeaseStore,
  createIncidentGuardState,
  escalateCiIncident,
} from "@kontourai/plumb/lease";
```

- `IncidentLeaseStore`: provider-neutral async interface with `claim`,
  `heartbeat`, `release`, `status`, and `recordOutcome` over TTL-bounded
  `IncidentLease` records (`{ episodeKey, workerId, workerKind, claimedAt,
  expiresAt, leaseToken }`).
- `InMemoryIncidentLeaseStore`: deterministic in-memory store for tests.
- `FileIncidentLeaseStore`: exclusive-lockfile (`O_EXCL`) and atomic-rename
  local store with TTL expiry takeover.
- `GitHubIssueLeaseStore` requires one visible open issue per `episodeKey`.
  A creator retries label-index reads and verifies identity after the claim.
  Duplicate open issues, truncated issue listings and unconfirmed creation
  require intervention. Serialize intake per repository because GitHub issue
  listings lack atomic create-if-absent semantics. The newest run ID and
  attempt own the packet. The optional `recoveryJobNames` holds up to 100
  distinct outstanding names, including failures from delayed packets. A stale
  packet cannot acquire a lease. Consumers must check those names as well as
  the latest failed jobs. The collector checks up to ten pages of 100 jobs.
  A missing count, truncated evidence or an unverified fallback attempt sets
  `recoveryEvidenceIncomplete`. Never automatically close such an episode.
  Direct issue reads bracket updates and verify the stored requirements.
  A direct read that loses evidence present in the index blocks the update.
  The store uses a tracking issue
  (labeled `plumb:ci-incident` by default) embedding the `ci-incident/v1`
  marker, records claims/heartbeats/releases as bounded marker comments with
  post-write read-back conflict detection using monotonic comment IDs and
  authoritative GitHub server timestamps (`comment.created_at`), and closes the
  issue on `verified-green`. Only issues and comments from trusted GitHub actors
  are honored: by default, `OWNER`, `MEMBER`, and `COLLABORATOR` associations
  (`DEFAULT_TRUSTED_GITHUB_AUTHOR_ASSOCIATIONS`) plus `github-actions[bot]`
  (`DEFAULT_TRUSTED_GITHUB_ACTORS`, verified as a `Bot` account), customizable
  via `trustedActors` and `trustedAuthorAssociations`. Comments from untrusted
  actors are ignored, and self-writes by an untrusted actor or truncated/cross-origin
  comment pagination fail closed. A comment must carry one lease or outcome
  marker. A verified recovery also requires a closed tracker and a trusted
  verifier login (`recoveryActors`, default `github-actions[bot]`). A worker
  summary cannot supply another marker. The verifier login identifies the
  writer, not a specific workflow. A proposal cannot close an issue, and
  manual closure alone does not resolve an episode. Reopen the original
  tracker before retrying so its lease and failed jobs stay attached. The store
  refuses multiple trusted trackers for one episode, including closed copies.
  GitHub workers should pass the issue number from status as
  `expectedIssueNumber` when claiming. A missing or changed match then blocks
  the claim and prevents creation. Reserve unbound creation for serialized
  intake. Restrict issue write access and validate the recovery run before posting.
- `escalateCiIncident(incident, options)`: runs dedup, cooldown, and daily-cap
  guards (via `guards.stateDir` or `guardState` from
  `createIncidentGuardState()`), runs optional `confirm(incident)`, claims a
  lease (waiting up to `claimWaitMs`), invokes `executor(incident, lease)` or
  `fallback(incident, context)` on claim-window expiry or executor failure,
  records the outcome, releases the lease, and returns a frozen
  `CiIncidentEscalationResult`.

## Troubleshooting

| Symptom | Cause |
| --- | --- |
| `plumb: Missing required config key: REPO_URL` | `PLUMB_CONFIG` is unset or points at the wrong file, or the file leaves a required key empty. A preceding `No such file or directory` line from bash names the path it tried. |
| `plumb confirm` prints `inconclusive (repro exited <N> without writing a verdict ...)` | The repro never reached its deciding assertion, for example because a command was missing or the harness crashed, or it does not write `PLUMB_VERDICT_FILE`. Its output is in the findings log. |
| `plumb: ignoring malformed context ...` | The `--context` value failed validation, for example a `deploy` value that is not 7 to 64 hex digits. The run continued without it. |
| Usage text and exit 1 | The arguments did not match a form above, such as `--context=deploy=...` or `plumb escalate` with one argument. |
| A check failed but no agent ran | Look for a `SUPPRESS` line in the escalations log: the lock, cooldown, or daily cap stopped it. |
| `plumb: Agent command exited with status <N>` | From `plumb escalate`: the agent ran and failed. Its output is in the escalations log. |
| `plumb: PLUMB_ESCALATE_DAILY_CAP must be a non-negative integer, got "..."` | A guard setting is set but is not plain decimal digits, for example empty, `abc`, `-1`, or `1e3`. Unset it to use the default. `plumb run` ignores this error and does not escalate. |
| Every escalation is suppressed with `daily cap 0 reached` | `PLUMB_ESCALATE_DAILY_CAP` is set to `0`. |
| The agent did not see the latest commits | `git fetch origin` failed in `AGENT_WORKDIR`, so plumb skipped the reset. The fetch error is printed on plumb's stderr. |
