import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runCli } from "../src/cli.js";
import { createCiIncident, extractCiIncidentFromText } from "../src/incident.js";

function captureStreams() {
  let out = "";
  let err = "";
  return {
    stdout: {
      write(chunk: string | Uint8Array) {
        out += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
        return true;
      },
    },
    stderr: {
      write(chunk: string | Uint8Array) {
        err += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
        return true;
      },
    },
    get out() {
      return out;
    },
    get err() {
      return err;
    },
  };
}

function makeMockCollectFetch(): typeof globalThis.fetch {
  return async (input) => {
    const url = String(input);
    if (url.endsWith("/actions/runs/900")) {
      return new Response(
        JSON.stringify({
          id: 900,
          name: "CI",
          path: ".github/workflows/ci.yml",
          workflow_id: 1,
          event: "push",
          head_branch: "main",
          head_sha: "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
          head_repository: { full_name: "kontourai/plumb" },
          run_attempt: 1,
          status: "completed",
          conclusion: "failure",
          html_url: "https://github.com/kontourai/plumb/actions/runs/900",
          created_at: "2026-12-25T10:00:00Z",
        }),
        { status: 200 },
      );
    }
    if (url.endsWith("/actions/runs/900/jobs?per_page=100")) {
      return new Response(
        JSON.stringify({
          jobs: [
            {
              id: 55,
              name: "verify",
              conclusion: "failure",
              steps: [{ name: "npm run verify", conclusion: "failure" }],
            },
          ],
        }),
        { status: 200 },
      );
    }
    if (url.endsWith("/actions/jobs/55/logs")) {
      return new Response("FAIL tests/cli.test.ts\n", { status: 200 });
    }
    if (url.includes("/workflows/1/runs")) {
      return new Response(
        JSON.stringify({
          workflow_runs: [
            {
              id: 950,
              workflow_id: 1,
              event: "push",
              head_branch: "main",
              head_repository: { full_name: "kontourai/plumb" },
              head_sha: "ffffffffffffffffffffffffffffffffffffffff",
              status: "completed",
              conclusion: "success",
              created_at: "2026-12-25T11:00:00Z",
            },
            {
              id: 899,
              workflow_id: 1,
              event: "push",
              head_branch: "main",
              head_repository: { full_name: "kontourai/plumb" },
              head_sha: "1111111111111111111111111111111111111111",
              status: "completed",
              conclusion: "success",
              created_at: "2026-12-25T09:00:00Z",
            },
          ],
        }),
        { status: 200 },
      );
    }
    if (url.endsWith("/compare/1111111111111111111111111111111111111111...eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee")) {
      return new Response(
        JSON.stringify({
          status: "ahead",
          ahead_by: 1,
          behind_by: 0,
          commits: [
            {
              sha: "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
              commit: { message: "feat: incident cli (#12)" },
            },
          ],
        }),
        { status: 200 },
      );
    }
    return new Response("Not Found", { status: 404 });
  };
}

test("plumb incident collect outputs JSON or marker and redacts tokens on error", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "plumb-inc-cli-"));
  try {
    const outFile = path.join(dir, "incident.json");
    const streams = captureStreams();
    const code = await runCli(
      [
        "incident",
        "collect",
        "--repo",
        "kontourai/plumb",
        "--run-id",
        "900",
        "--api-url",
        "https://api.github.test",
        "--out",
        outFile,
      ],
      { fetch: makeMockCollectFetch(), stdout: streams.stdout, stderr: streams.stderr, env: {} },
    );
    assert.equal(code, 0, streams.err);
    const parsed = JSON.parse(readFileSync(outFile, "utf8"));
    assert.equal(parsed.schemaVersion, "ci-incident/v1");
    assert.equal(parsed.runId, 900);
    assert.equal(parsed.lastGreenSha, "1111111111111111111111111111111111111111");
    assert.equal(parsed.suspectCommits[0].prNumber, 12);

    const markerStreams = captureStreams();
    const markerCode = await runCli(
      [
        "incident",
        "collect",
        "--repo",
        "kontourai/plumb",
        "--run-id",
        "900",
        "--api-url",
        "https://api.github.test",
        "--format",
        "marker",
      ],
      { fetch: makeMockCollectFetch(), stdout: markerStreams.stdout, stderr: markerStreams.stderr, env: {} },
    );
    assert.equal(markerCode, 0, markerStreams.err);
    assert.equal(extractCiIncidentFromText(markerStreams.out)?.runId, 900);

    // Token is redacted if an error message ever echoes it.
    const errStreams = captureStreams();
    const errCode = await runCli(
      [
        "incident",
        "collect",
        "--repo",
        "kontourai/plumb",
        "--run-id",
        "999",
        "--token",
        "secret_tok_abc",
        "--api-url",
        "https://api.github.test",
      ],
      {
        fetch: async () => {
          throw new Error("boom secret_tok_abc");
        },
        stdout: errStreams.stdout,
        stderr: errStreams.stderr,
        env: {},
      },
    );
    assert.equal(errCode, 1);
    assert.equal(errStreams.err.includes("secret_tok_abc"), false);
    assert.match(errStreams.err, /\[REDACTED\]/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("plumb incident claim exits 0 on acquire and 2 when already claimed", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "plumb-claim-cli-"));
  try {
    const incidentFile = path.join(dir, "incident.json");
    const stateDir = path.join(dir, "state");
    const incident = createCiIncident({
      repository: "kontourai/plumb",
      branch: "main",
      headSha: "1234567890abcdef1234567890abcdef12345678",
      lastGreenSha: "abcdef1234567890abcdef1234567890abcdef12",
      workflowName: "CI",
      workflowPath: ".github/workflows/ci.yml",
      runId: 123,
      runAttempt: 1,
      runUrl: "https://github.com/kontourai/plumb/actions/runs/123",
      failedJobs: [],
      suspectCommits: [],
      createdAt: "2026-12-25T10:00:00.000Z",
    });
    writeFileSync(incidentFile, JSON.stringify(incident));

    const first = captureStreams();
    const firstCode = await runCli(
      [
        "incident",
        "claim",
        "--incident",
        incidentFile,
        "--worker-id",
        "station-a",
        "--worker-kind",
        "station",
        "--ttl",
        "120",
        "--store",
        "file",
        "--state-dir",
        stateDir,
      ],
      { stdout: first.stdout, stderr: first.stderr, env: {} },
    );
    assert.equal(firstCode, 0, first.err);
    assert.equal(JSON.parse(first.out).acquired, true);

    const second = captureStreams();
    const secondCode = await runCli(
      [
        "incident",
        "claim",
        "--incident",
        incidentFile,
        "--worker-id",
        "gha-b",
        "--worker-kind",
        "github-actions",
        "--ttl",
        "120",
        "--store",
        "file",
        "--state-dir",
        stateDir,
      ],
      { stdout: second.stdout, stderr: second.stderr, env: {} },
    );
    assert.equal(secondCode, 2, second.err);
    const secondBody = JSON.parse(second.out);
    assert.equal(secondBody.acquired, false);
    assert.equal(secondBody.holder.workerId, "station-a");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("plumb incident escalate handles confirm short-circuit, executor outcome, and fallback", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "plumb-esc-cli-"));
  try {
    const incidentFile = path.join(dir, "incident.json");
    const stateDir = path.join(dir, "state");
    const incident = createCiIncident({
      repository: "kontourai/plumb",
      branch: "main",
      headSha: "1234567890abcdef1234567890abcdef12345678",
      lastGreenSha: "abcdef1234567890abcdef1234567890abcdef12",
      workflowName: "CI",
      workflowPath: ".github/workflows/ci.yml",
      runId: 321,
      runAttempt: 1,
      runUrl: "https://github.com/kontourai/plumb/actions/runs/321",
      failedJobs: [],
      suspectCommits: [],
      createdAt: "2026-12-25T10:00:00.000Z",
    });
    writeFileSync(incidentFile, JSON.stringify(incident));

    // 1. Flake (not-reproduced) exits 2 without burning guards.
    const flake = captureStreams();
    const flakeCode = await runCli(
      [
        "incident",
        "escalate",
        "--incident",
        incidentFile,
        "--worker-id",
        "w1",
        "--store",
        "file",
        "--state-dir",
        stateDir,
        "--confirm-cmd",
        'printf "not-reproduced\\n" > "$PLUMB_VERDICT_FILE"; exit 0',
        "--exec-cmd",
        "exit 1",
      ],
      { stdout: flake.stdout, stderr: flake.stderr, env: { PATH: process.env.PATH } },
    );
    assert.equal(flakeCode, 2, flake.err);
    assert.equal(JSON.parse(flake.out).status, "not-reproduced");

    // 2. Inconclusive (missing verdict) exits 3.
    const inc = captureStreams();
    const incCode = await runCli(
      [
        "incident",
        "escalate",
        "--incident",
        incidentFile,
        "--worker-id",
        "w1",
        "--store",
        "file",
        "--state-dir",
        stateDir,
        "--confirm-cmd",
        "exit 1",
      ],
      { stdout: inc.stdout, stderr: inc.stderr, env: { PATH: process.env.PATH } },
    );
    assert.equal(incCode, 3, inc.err);
    assert.equal(JSON.parse(inc.out).status, "inconclusive");

    // 3. Confirmed + executor fails -> fallback runs and exits 0.
    const fb = captureStreams();
    const fbCode = await runCli(
      [
        "incident",
        "escalate",
        "--incident",
        incidentFile,
        "--worker-id",
        "w1",
        "--store",
        "file",
        "--state-dir",
        stateDir,
        "--confirm-cmd",
        'printf "reproduced\\n" > "$PLUMB_VERDICT_FILE"; exit 1',
        "--exec-cmd",
        "exit 1",
        "--fallback-cmd",
        'printf \'{"outcome":"fix-proposed","summary":"fallback opened PR"}\' > "$PLUMB_OUTCOME_FILE"; exit 0',
      ],
      { stdout: fb.stdout, stderr: fb.stderr, env: { PATH: process.env.PATH } },
    );
    assert.equal(fbCode, 0, fb.err);
    const fbResult = JSON.parse(fb.out);
    assert.equal(fbResult.status, "fallback-executed");
    assert.equal(fbResult.outcome.summary, "fallback opened PR");

    // 4. Duplicate run on same incident is suppressed (exit 0).
    const dup = captureStreams();
    const dupCode = await runCli(
      [
        "incident",
        "escalate",
        "--incident",
        incidentFile,
        "--worker-id",
        "w2",
        "--store",
        "file",
        "--state-dir",
        stateDir,
      ],
      { stdout: dup.stdout, stderr: dup.stderr, env: { PATH: process.env.PATH } },
    );
    assert.equal(dupCode, 0, dup.err);
    assert.equal(JSON.parse(dup.out).status, "suppressed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("plumb incident --help exits 0 and unknown subcommand exits 1", async () => {
  const help = captureStreams();
  assert.equal(await runCli(["incident", "--help"], { stdout: help.stdout, stderr: help.stderr }), 0);
  assert.match(help.out, /plumb incident collect/);

  const bad = captureStreams();
  assert.equal(await runCli(["incident", "unknown"], { stdout: bad.stdout, stderr: bad.stderr }), 1);
  assert.match(bad.err, /plumb incident collect/);
});
