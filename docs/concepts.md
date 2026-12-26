# Concepts

Plumb has three entry points and one shared mechanism. `plumb run` runs your
checks and escalates when they fail. `plumb escalate` lets any other job
escalate its own failure. `plumb confirm` escalates a reported finding only
once a repro command shows it. All three go through the same escalator: a set of guards,
a clean agent clone, and a guardrailed prompt.

```mermaid
flowchart LR
  timer["cron / systemd timer / deploy step"] --> run["plumb run"]
  job["any job"] --> esc["plumb escalate"]
  run --> checks["CHECKS_CMD"]
  checks -- "output" --> log["LOG_FILE"]
  checks -- "non-zero exit" --> guards
  finding["reported finding"] --> confirm["plumb confirm"]
  confirm -- "reproduced" --> guards
  confirm -- "not-reproduced or inconclusive" --> flog["findings log"]
  esc --> guards["lock, cooldown, daily cap"]
  guards -- "suppressed" --> elog["escalations log"]
  guards -- "allowed" --> clone["agent clone reset to origin/main"]
  clone --> agent["AGENT_CMD with prompt"]
  agent -- "output" --> elog
```

## Checks command

`CHECKS_CMD` is the one thing you write. It is a shell command that prints
evidence and exits non-zero when any hard check fails. Plumb runs it as
`bash -c 'set -uo pipefail; eval "$CHECKS_CMD"'`, with every variable from the
config file in its environment, and appends its stdout and stderr to
`LOG_FILE`. A command killed by a signal counts as a failure.

What counts as a hard check is up to you.
[`examples/checks-wrapper.sh`](../examples/checks-wrapper.sh) separates hard
checks, which set the failing exit code, from soft checks, which only print a
`WARN` line.

## Check runner

`plumb run` is the scheduled entry point. Each run:

1. Parses the optional `--context key=value` (see
   [Run context and deploy provenance](#run-context-and-deploy-provenance)).
2. Appends a header line, `=== <UTC timestamp> plumb checks`, to `LOG_FILE`,
   with ` context=<key>=<value>` added when a valid context was given.
3. Runs `CHECKS_CMD` and appends its output.
4. If the command exited non-zero, escalates under the context name `checks`,
   using `LOG_FILE` as the evidence.

Once the config has loaded and the header is written to `LOG_FILE`,
`plumb run` returns zero.
Suppressed escalations, agent failures, and escalation errors are all side
effects; none of them makes the run fail. This keeps the scheduler's view of
the job separate from the health of the deployment.

## Confirming findings

A finding from exploratory testing, an audit, or another agent is a claim, not
evidence. `plumb confirm <context> <finding-file> <repro-command>` turns it
into evidence before any agent spends effort on it.

An exit status alone cannot tell a failed assertion from a crashed harness: a
missing browser and a real defect can both exit 1. So the repro must say
what it observed. Plumb sets `PLUMB_VERDICT_FILE`, and the repro writes
`reproduced` (the defect showed) or `not-reproduced` (the expected behavior
held) to that file. Write the verdict only once the assertion that decides it
has actually run. Plumb trims surrounding whitespace and otherwise matches the
two words exactly, in lowercase. The verdict must be a regular file: a
symlink, FIFO, or device is refused, and only its first 64 bytes are read.

The verdict is a contract with whoever writes the repro, not independent proof
that the assertion ran correctly. A repro that writes `reproduced` and then
crashes or is killed with a non-zero exit still counts as reproduced.

1. Reads the finding file. A missing or blank file is an error. Validates
   `PLUMB_REPRO_TIMEOUT_SECS` and the guard settings before running anything.
2. Runs the repro command as `bash -c 'set -o pipefail; eval "$PLUMB_REPRO_CMD"'`
   in its own process group, with the config's variables in its environment.
   Stdout and stderr go to one file, so their order is kept.
3. Stops the whole process group after `PLUMB_REPRO_TIMEOUT_SECS` (default
   900, at most 2000000; `0` means no deadline), and again when the repro's
   shell exits, so processes it left behind do not outlive it. The repro does
   not start until its group id is recorded, so there is always a group to
   clean up. The supervisor also kills the group if it is itself signalled,
   and if it dies without reporting, plumb kills the recorded group. A process
   that moves itself into a new session or process group escapes this
   cleanup, and so does the repro if plumb and its supervisor are both killed
   with SIGKILL.
   Output is capped at 64 MiB. The cap is checked every 100 ms and when the
   repro exits, so a fast writer can overshoot it on disk before it is
   stopped. A run over the cap is inconclusive. Only the output's tail is read
   back.
4. Classifies the result:
   - **reproduced**: the verdict is `reproduced` and the repro exited
     non-zero.
   - **not-reproduced**: the verdict is `not-reproduced` and the repro exited
     0.
   - **inconclusive**: anything else. That covers no verdict, a verdict that
     disagrees with the exit status, an invalid verdict file, output over the
     cap, a timeout, a signal that ends the repro's shell, or a repro that
     could not start.
5. Appends one record to the findings log: the context, the repro command
   (first 300 bytes), its output (last 1500 bytes), the finding (first 1500
   bytes), and an `OUTCOME` line. These budgets keep the whole record inside
   the escalation's 4000-byte evidence window.
6. Only for **reproduced**, escalates under the given context name through
   the usual [guards](#escalation-guards). The evidence is this run's own
   record, so another confirmation writing to the findings log at the same
   time cannot replace it.

Write the repro to assert the behavior you expect, so it reports `reproduced`
while the defect exists and `not-reproduced` once it is fixed. A repro that
asserts the current behavior confirms nothing.

The finding text goes into the agent's prompt. Treat findings from untrusted
sources the way you would treat any log content you escalate.

## Escalation

An escalation hands a failure to the maintenance agent. It takes a context
name and a log file. The context name identifies the failure mode for the
guards and appears in the prompt; `plumb run` always uses `checks`.

The escalator runs synchronously. When it is allowed through the guards it:

1. Records the cooldown stamp and increments the day's counter.
2. Prepares the [agent workspace](#agent-workspace).
3. Takes the last 4000 bytes of the log file as evidence (`log unavailable` if
   it cannot be read).
4. Builds the [prompt](#agent-prompt-and-guardrails) and runs `AGENT_CMD` with
   it, appending the agent's output to the escalations log.

## Escalation guards

Three guards run before any expensive work, in this order. A guard that stops
an escalation appends a `SUPPRESS` line to the escalations log and does not
call the agent:

```text
2026-07-18T07:15:00.000Z SUPPRESS checks (within 21600s cooldown)
```

### Per-context lock

Only one escalation per context name runs at a time. The lock is a file,
`lock-<context>`, created exclusively in the state directory and removed when
the escalation finishes. A second escalation for the same context while the
lock is held is suppressed as `already running`. The lock file records the
process ID of the escalation that holds it. Because a hard-killed process
cannot remove its lock, a lock is treated as stale and reclaimed once it is
older than the cooldown and the recorded process is no longer running on this
machine. A lock whose process is still running is never reclaimed, so the lock
stays exclusive even with a cooldown of `0` or an agent that runs longer than
the cooldown. If the recorded process ID has since been reused by an unrelated
process, the lock is held until that process exits; delete the lock file to
clear it sooner. A lock holder in another PID namespace, such as a
different container sharing the state directory, looks dead, so its lock falls
back to the age check alone.

### Cooldown

After an escalation for a context, later escalations for the same context are
suppressed for `PLUMB_ESCALATE_COOLDOWN_SECS` seconds (default `21600`, six
hours). The time of the last escalation is stored in `last-<context>`. Distinct
context names have independent cooldowns.

### Daily cap

At most `PLUMB_ESCALATE_DAILY_CAP` escalations (default `8`) run per day,
across all contexts. The count lives in `count-YYYYMMDD`, keyed by the
machine's local date, and counter files older than three days are deleted.

Context names are encoded into file names without collisions, so names that
differ only in punctuation or case, such as `db-refresh`, `db_refresh`, and
`DB-refresh`, have separate locks and cooldowns. See
[Files written](reference.md#files-written) for the encoding.

## Agent workspace

The agent never works in the deployment checkout. Before each escalation,
plumb prepares `AGENT_WORKDIR`:

- If it has no `.git` directory, plumb clones `REPO_URL` into it.
- It runs `git fetch origin`, and if that succeeds,
  `git reset --hard origin/main`.

When the fetch succeeds, the agent starts from the repository's current
`main`, with any leftovers from a previous escalation discarded. When the fetch
fails, plumb skips the reset and the agent runs in the clone as it was left. Plumb removes inherited
`GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`, `GIT_PREFIX`, and
`GIT_COMMON_DIR` from the environment of these git commands, so running plumb
from inside a git hook does not redirect them.

The agent itself runs as `bash -lc 'cd <AGENT_WORKDIR> && <AGENT_CMD> <prompt>'`,
with the prompt passed as one quoted final argument and the config's variables
in its environment. A non-zero exit from the agent is an error: `plumb escalate`
reports it and exits 1, while `plumb run` ignores it.

## Agent prompt and guardrails

The prompt tells the agent it is the on-call maintenance agent, names the
failed context, includes the log evidence, and asks it to read `CONTEXT_DOCS`
first (or "the repo docs" when that key is unset). It allows inspecting
services, containers, and logs, and read-only database queries. It then sets
these guardrails:

- Never modify or delete production data; only `SELECT` against databases.
- Never commit to `main`, force-push, or touch secrets files.
- For a confident code or config fix, push a branch named
  `auto/fix-<short-name>` and open a pull request, without merging it.
- For an uncertain or environmental cause, file an issue titled
  `[auto] <context> failing`, or comment on an existing open issue with that
  title.
- End with a one-paragraph summary.

These guardrails are instructions in the prompt. Plumb does not enforce them
after the agent runs; the separate clone is the only boundary it controls.

## Run context and deploy provenance

`plumb run --context key=value` attaches one context to a run. The key must
start with a letter and contain only letters, digits, `_`, and `-`; the value
must be non-empty and single-line. A malformed context prints
`plumb: ignoring malformed context ...` to stderr and the run continues
without it.

Any valid context tags the log header. For keys other than `deploy`, the
prompt also gets a `Run context: key=value.` line; the guards are unchanged.

The `deploy` key carries deploy provenance. Its value must be a 7 to 64 digit
hexadecimal Git SHA and is stored in lowercase. On every deploy run, before
the checks run, plumb reads the previous SHA from `deploy-sha` in the state
directory and writes the new one. If the checks then fail:

- The prompt says the failure began right after this deploy.
- When a different previous SHA was recorded and both commits exist in the
  agent clone, the prompt includes the range `<previous>..<sha>` and its
  `git diff --stat`. If either commit cannot be found, it names the range
  without a diff. With no previous SHA, it says no range is available.
- The cooldown is keyed to the deploy SHA, so a new deploy can escalate even
  inside the cooldown of an earlier failure. The lock is still shared with
  plain `checks` runs, and the daily cap still applies.
- The plain `checks` cooldown stamp is also updated, so a following run
  without a deploy context does not immediately escalate again.

`deploy-sha` holds only the latest SHA. It is not a history of deploys.

## State and logs

Apart from the agent's clone in `AGENT_WORKDIR`, plumb keeps its files beside
`LOG_FILE` unless you move them:

- `LOG_FILE` gets every run's header and checks output.
- The escalations log, whose name is `LOG_FILE` with a trailing `.log`
  replaced by `-escalations.log`, gets agent output and `SUPPRESS` lines.
  Escalations from `plumb escalate` write here too, whatever log file they
  were given as evidence.
- The findings log, `LOG_FILE` with a trailing `.log` replaced by
  `-findings.log`, gets one record per `plumb confirm`.
- The state directory, `PLUMB_STATE_DIR` or a `state` directory beside
  `LOG_FILE`, holds the lock, cooldown, counter, and `deploy-sha` files.

Timestamps that plumb writes are UTC ISO 8601 strings ending in `Z`.

## CI incidents and worker leases

When a repository's default branch breaks in GitHub Actions, diagnosis and
repair may happen headlessly in CI or on an external worker (such as a local
Station host). `@kontourai/plumb/incident` and `@kontourai/plumb/lease` separate
incident collection from worker ownership so both hosts share one contract:

1. **Portable incident snapshot (`ci-incident/v1`)**: `collectGitHubCiIncident`
   queries the GitHub REST API (using `fetch`) for a failing workflow run,
   its failed jobs and failed steps, bounded UTF-8 log tails (never forwarding
   the API token across log download redirects and redacting it if echoed), the
   most recent preceding successful run SHA matching the same workflow, branch,
   repository, and event across paginated history with strict Git ancestry
   proven via GitHub Compare (or `lastGreenSha: null` when unprovable), and the
   compare commit range (`lastGreenSha...headSha`) with extracted PR numbers.
   Returned `CiIncident` objects are deeply frozen and bounded to fit inside a
   single GitHub issue body.
2. **Durable markers**: `formatCiIncidentMarker` serializes a validated
   `CiIncident` into a deterministic HTML-comment marker
   (`<!-- plumb:ci-incident/v1 ... -->`) with angle brackets escaped as JSON
   unicode escapes so log output can never prematurely close the comment.
   `extractCiIncidentFromText` scans arbitrary markdown and validates any marker
   against the full `ci-incident/v1` schema before returning a frozen incident.
3. **Episode keying**: `episodeKey` groups consecutive failures after the same
   `lastGreenSha` on `(repository, branch, workflowPath)` into a single repair
   episode instead of spawning duplicate issues on every push.
4. **TTL-bounded claim leases (`IncidentLeaseStore`)**: workers coordinate
   through `claim`, `heartbeat`, `release`, `status`, and `recordOutcome`:
   - `InMemoryIncidentLeaseStore` supports deterministic in-process testing.
   - `FileIncidentLeaseStore` uses exclusive lockfiles (`O_EXCL`) and atomic
     renames on local disk with TTL expiry takeover.
   - `GitHubIssueLeaseStore` creates or updates one durable tracking issue per
     `episodeKey` embedding the `ci-incident/v1` marker, coordinates claims,
     heartbeats, and releases via structured marker comments with post-write
     read-back conflict detection over monotonic comment IDs and GitHub server
     timestamps, enforces actor trust (defaulting to `OWNER`/`MEMBER`/`COLLABORATOR`
     and `github-actions[bot]`, ignoring untrusted commenters), and closes the
     tracking issue when an outcome is recorded as `verified-green`.
     Serialize intake, then bind workers to the visible issue using
     `expectedIssueNumber`. Manual closure without verifier evidence blocks
     further claims. Reopen the original issue to preserve its history. The
     store refuses visible duplicates and waits for issue indexing. GitHub
     does not guarantee linearizable reads. A delayed run cannot supersede a
     newer packet or remove earlier failed jobs from recovery requirements.
     If the direct issue read regresses from the index, no update is attempted.
     A partial job inventory requires manual review even if all retained log
     excerpts correspond to checks that now pass.
5. **Guarded incident escalation (`escalateCiIncident`)**: checks Plumb's
   deduplication (`episodeKey:headSha`), per-episode cooldown, and daily cap
   guards first; runs an optional `confirm` hook using the same
   `reproduced` / `not-reproduced` / `inconclusive` contract as `plumb confirm`
   (short-circuiting flakes without claiming a lease or consuming the daily
   cap); acquires a lease (honoring an optional claim wait window); and invokes
   the pluggable `executor(incident, lease)` or `fallback` if the claim window
   expires or the executor fails.
