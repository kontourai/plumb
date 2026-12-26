# @kontourai/plumb

[![npm version](https://img.shields.io/npm/v/%40kontourai%2Fplumb)](https://www.npmjs.com/package/@kontourai/plumb)
[![CI](https://github.com/kontourai/plumb/actions/workflows/ci.yml/badge.svg)](https://github.com/kontourai/plumb/actions/workflows/ci.yml)
[![Docs](https://img.shields.io/badge/docs-kontourai.github.io-blue)](https://kontourai.github.io/plumb/)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

[Documentation](https://kontourai.github.io/plumb/)

*The surveyor's plumb line: checks that things are true — and calls in repairs
when they aren't.*

Plumb is a small, dependency-free TypeScript package that turns failed
deployment checks into agent-drafted repair proposals. You supply a shell
command that reports success or failure. Plumb logs
the result and, on failure, invokes a guardrailed AI agent in its own clean clone
to diagnose the problem and open a PR or issue. The deploy checkout and
production data remain outside the agent's working boundary.

Born inside a private application,
where its first live firing found two real deployment bugs.

## Install and run

```bash
npm install @kontourai/plumb
PLUMB_CONFIG=/path/to/deployment/plumb.config npx @kontourai/plumb run
```

With a local dependency, the same CLI is available directly:

```bash
plumb run
plumb escalate database-refresh /var/log/my-app/database-refresh.log
```

Once config loads, `plumb run` always exits zero. A failed `CHECKS_CMD`
triggers escalation as a side effect; suppression guards or agent outcomes do
not turn the scheduled check runner into a failing job. `plumb run` does exit
non-zero if config loading itself fails (for example, a required key is unset
or empty) or `LOG_FILE` cannot be written — that is a setup error, not a
checks result. If `PLUMB_CONFIG` is
unset, plumb falls back to `plumb.config` at the installed package's root,
which normally does not exist; keys already set in the environment still
count. Set `PLUMB_CONFIG` rather than relying on that fallback.

At the end of a deployment, attach the deployed commit:

```bash
plumb run --context deploy="$DEPLOY_SHA"
```

The optional context is a single `key=value` pair. It tags the run's log header
and is otherwise inert unless the key is `deploy` and the value is a 7–64 digit
hex Git SHA. Deploy SHAs are normalized to lowercase. A malformed context emits
a one-line warning and is ignored without changing `plumb run`'s zero exit.
A deploy failure tells the maintenance agent which commit just landed. When
plumb has seen a different deploy SHA previously, it also supplies the verified
Git range and diffstat from the clean agent clone.

## Configuration

Start from [`plumb.config.example`](plumb.config.example). It is a bash key/value
file, so quoting, comments, `$HOME` expansion, and existing shell expressions
continue to work. Plumb loads it by sourcing it in bash.

Your `plumb.config` belongs **with the deployment**, not inside the plumb
package or repository. Point `PLUMB_CONFIG` at that file in the environment or
in a systemd `Environment=` line:

```bash
export PLUMB_CONFIG="$HOME/infra/my-app/plumb.config"
```

The required keys are:

- `REPO_URL`: repository cloned for the maintenance agent.
- `CHECKS_CMD`: shell command that exits non-zero when any hard check fails.
- `AGENT_WORKDIR`: dedicated agent clone, never the deployment checkout.
- `AGENT_CMD`: headless agent command.
- `LOG_FILE`: append-only checks log; escalation output uses the corresponding
  `-escalations.log` file.
- `CONTEXT_DOCS`: optional docs the agent should read first.

Escalation guards are tunable through the config or environment:

- `PLUMB_ESCALATE_COOLDOWN_SECS` defaults to `21600` (6 hours) per context.
- `PLUMB_ESCALATE_DAILY_CAP` defaults to `8` across all contexts.
- `PLUMB_STATE_DIR` defaults to a `state` directory beside `LOG_FILE`.

Guard settings must be plain decimal digits. An empty or malformed value, such
as `""` or `1e3`, makes escalation fail with an error instead of silently
changing the guard; leave a key unset to use its default.

Deploy-context runs keep the latest valid SHA in `PLUMB_STATE_DIR/deploy-sha`.
This is only a one-value pointer for enriching the next deploy failure; it is
not a run-history store.

## Escalate from any job

`plumb escalate <context> <log>` is a standalone primitive. Any cron job,
timer, or deployment step can route its own failure evidence through the same
per-context lock, cooldown, global daily cap, clean clone, and guardrailed
agent. Give each failure mode a distinct context name so unrelated jobs do not
share cooldown state:

```bash
plumb escalate database-refresh /var/log/my-app/database-refresh.log
plumb escalate search-reindex /var/log/my-app/search-reindex.log
```

## Confirm a finding before escalating it

An exploratory tester or audit can report findings that are not real.
`plumb confirm <context> <finding-file> <repro-command>` runs the repro command
first. The repro writes its verdict, `reproduced` or `not-reproduced`, to
`$PLUMB_VERDICT_FILE`. Plumb escalates only a `reproduced` verdict with a
failing exit, so the agent sees the finding together with the failing repro
output. A missing verdict (as when the harness crashes before its assertion),
a timeout, or a verdict that disagrees with the exit status is
`inconclusive`. The verdict is the repro author's claim, so write it only
after the deciding assertion has run. Nothing is escalated for
`inconclusive` or `not-reproduced`.

```bash
plumb confirm board-delete findings/board-delete.md \
  './repro.sh tests/repro/board-delete.e2e.ts'
```

Write the repro to assert the intended behavior, so it reports `reproduced`
while the defect exists. See [Confirming findings](docs/concepts.md#confirming-findings).

See [`examples/job-with-escalation.sh`](examples/job-with-escalation.sh) for a
complete two-step cron-job pattern. If you'd rather run `plumb` on a timer
than from cron, [`systemd/plumb-checks.service`](systemd/plumb-checks.service)
and [`systemd/plumb-checks.timer`](systemd/plumb-checks.timer) are ready-made
units.

## CI incidents and worker leases

Beyond scheduled deployment checks, Plumb supports portable, host-agnostic
GitHub CI incidents (`ci-incident/v1`) and pluggable TTL-bounded claim leases so
any repository can self-heal a broken `main` branch either headlessly in GitHub
Actions or via a local worker claiming the lease:

```bash
# Collect a bounded incident snapshot from a failing workflow run
npx @kontourai/plumb incident collect \
  --repo owner/repo \
  --run-id "$GITHUB_RUN_ID" \
  --out incident.json

# Claim a lease or run the guarded confirm -> claim -> execute/fallback flow
npx @kontourai/plumb incident escalate \
  --incident incident.json \
  --worker-id "gha-${GITHUB_RUN_ID}" \
  --store github \
  --confirm-cmd './scripts/repro-ci.sh' \
  --exec-cmd './scripts/repair-ci.sh'
```

`plumb incident` commands do not require `PLUMB_CONFIG` and have zero runtime
dependencies. With `--store github`, Plumb maintains one durable tracking issue
per `episodeKey`, embeds the `ci-incident/v1` marker, coordinates lease claims,
heartbeats, and releases via structured comments with conflict detection, and
closes the issue when an outcome is recorded as `verified-green`. Reopen a
manually closed, unverified tracker before retrying. A replacement would lose
the existing lease and recovery evidence.

## Programmatic API

For check observations without deployment configuration or escalation, use
`@kontourai/plumb/checks`. Producers keep their domain adapters and policy;
Plumb records bounded findings and subject/file digests, confirms current basis,
and summarizes explicitly required checks. Missing output or uncertain basis
cannot pass. See [shared check observations](docs/shared-checks.md) for the
contract and integration boundaries.

For portable GitHub CI incident collection and pluggable lease stores without
deployment configuration, use `@kontourai/plumb/incident` and
`@kontourai/plumb/lease` (also re-exported from `@kontourai/plumb`):

```ts
import { collectGitHubCiIncident } from "@kontourai/plumb/incident";
import { GitHubIssueLeaseStore, escalateCiIncident } from "@kontourai/plumb/lease";

const incident = await collectGitHubCiIncident({
  repository: "owner/repo",
  runId: Number(process.env.GITHUB_RUN_ID),
  token: process.env.GITHUB_TOKEN,
});
const leaseStore = new GitHubIssueLeaseStore({
  repository: incident.repository,
  token: process.env.GITHUB_TOKEN!,
});
await escalateCiIncident(incident, {
  leaseStore,
  workerId: "gha-worker",
  workerKind: "github-actions",
  executor: async (inc, lease) => ({ outcome: "fix-proposed", summary: `Opened repair PR for ${inc.headSha}` }),
});
```

```ts
import { escalate, loadConfig, run } from "@kontourai/plumb";

const config = loadConfig(process.env.PLUMB_CONFIG);
run(config, { context: `deploy=${process.env.DEPLOY_SHA}` });
escalate("custom-job", "/var/log/custom-job.log", config);
```

## The contract

1. Checks may be written in any language. They should print useful evidence
   and exit non-zero if any hard check fails.
2. `plumb run` appends the check output and escalates failures. An optional
   `--context key=value` tags the log header; `deploy=<sha>` also carries deploy
   provenance into escalation.
3. The escalator resets a dedicated clone to `origin/main`, gives the last
   4000 log bytes to the configured agent, and enforces lock, cooldown, and
   daily-cap guards before expensive work. A new deploy SHA gets its own
   cooldown signature while remaining subject to the same base-context lock
   and global daily cap.
4. The agent prompt forbids production-data writes, commits to main,
   force-pushes, and secret-file changes. Confident fixes become unmerged PRs;
   uncertain or environmental diagnoses become issues.

## Why an agent and not a pager

A pager tells you at 7am that something broke. Plumb's agent has already read
the logs, bisected the cause, and opened a PR with a failing-case explanation —
or an issue explaining why it didn't act. You review diffs over coffee instead
of tailing logs in a bathrobe. The guardrails (own clone, no-main, no-prod-data,
PR-only) are designed so a wrong diagnosis costs you a closed PR. Today those
guardrails are prompt-level instructions to the agent; hard enforcement — a
post-run boundary audit and a sandboxed agent option — is tracked in the
backlog and should land before you point plumb at anything you cannot afford
to babysit.
