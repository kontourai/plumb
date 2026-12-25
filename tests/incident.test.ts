import assert from "node:assert/strict";
import test from "node:test";
import {
  CI_INCIDENT_SCHEMA_VERSION,
  MAX_LOG_TAIL_BYTES,
  collectGitHubCiIncident,
  createCiIncident,
  deriveEpisodeKey,
  extractCiIncidentFromText,
  extractPrNumber,
  formatCiIncidentMarker,
  parseCiIncident,
} from "../src/incident.js";

function sampleInput() {
  return {
    repository: "kontourai/station",
    branch: "main",
    headSha: "AABBCCDDEEFF00112233445566778899AABBCCDD",
    lastGreenSha: "11223344556677889900AABBCCDDEEFF11223344",
    workflowName: "CI",
    workflowPath: ".github/workflows/ci.yml",
    runId: 987654,
    runAttempt: 1,
    runUrl: "https://github.com/kontourai/station/actions/runs/987654",
    failedJobs: [
      {
        id: 101,
        name: "unit-tests",
        conclusion: "failure",
        failedSteps: ["Run vitest"],
        logTail: "FAIL src/auth.test.ts\nAssertionError: expected 200 to equal 500\n",
      },
    ],
    suspectCommits: [
      {
        sha: "AABBCCDDEEFF00112233445566778899AABBCCDD",
        subject: "fix: tighten token parser (#412)",
        prNumber: 412,
      },
    ],
    createdAt: "2026-12-25T10:00:00.000Z",
  };
}

test("public @kontourai/plumb/incident subpath exports the incident API", async () => {
  const api = await import("@kontourai/plumb/incident");
  assert.equal(api.createCiIncident, createCiIncident);
  assert.equal(api.parseCiIncident, parseCiIncident);
  assert.equal(api.formatCiIncidentMarker, formatCiIncidentMarker);
  assert.equal(api.extractCiIncidentFromText, extractCiIncidentFromText);
  assert.equal(api.collectGitHubCiIncident, collectGitHubCiIncident);
});

test("createCiIncident produces a deeply frozen, normalized, bounded incident", () => {
  const incident = createCiIncident(sampleInput());
  assert.equal(incident.schemaVersion, CI_INCIDENT_SCHEMA_VERSION);
  assert.equal(incident.headSha, "aabbccddeeff00112233445566778899aabbccdd");
  assert.equal(incident.lastGreenSha, "11223344556677889900aabbccddeeff11223344");
  assert.equal(incident.id, "ci:kontourai/station:987654:1");
  assert.equal(
    incident.episodeKey,
    deriveEpisodeKey({
      repository: "kontourai/station",
      branch: "main",
      workflowPath: ".github/workflows/ci.yml",
      lastGreenSha: "11223344556677889900aabbccddeeff11223344",
    }),
  );
  assert.ok(Object.isFrozen(incident));
  assert.ok(Object.isFrozen(incident.failedJobs));
  assert.ok(Object.isFrozen(incident.failedJobs[0]));
  assert.ok(Object.isFrozen(incident.failedJobs[0]!.failedSteps));
  assert.ok(Object.isFrozen(incident.suspectCommits));
  assert.ok(Object.isFrozen(incident.suspectCommits[0]));
});

test("createCiIncident truncates logTail cleanly on UTF-8 boundaries and bounds total size", () => {
  const emojiChunk = "🔥".repeat(200); // 800 bytes
  const incident = createCiIncident({
    ...sampleInput(),
    maxLogTailBytes: 10,
    failedJobs: [
      {
        id: 101,
        name: "utf8-job",
        conclusion: "failure",
        failedSteps: ["step"],
        logTail: `prefix-${emojiChunk}`,
      },
    ],
  });
  const tail = incident.failedJobs[0]!.logTail;
  assert.ok(Buffer.byteLength(tail, "utf8") <= 10);
  assert.equal(tail.includes("\uFFFD"), false, "no broken UTF-8 replacement chars");

  // Many jobs with max-sized logs still stay inside the overall JSON budget.
  const manyJobs = Array.from({ length: 12 }, (_, idx) => ({
    id: idx + 1,
    name: `job-${idx + 1}`,
    conclusion: "failure",
    failedSteps: ["test"],
    logTail: `line-${idx}-` + "x".repeat(MAX_LOG_TAIL_BYTES),
  }));
  const largeIncident = createCiIncident({
    ...sampleInput(),
    maxLogTailBytes: MAX_LOG_TAIL_BYTES,
    failedJobs: manyJobs,
  });
  assert.ok(Buffer.byteLength(JSON.stringify(largeIncident), "utf8") <= 48 * 1024);
  assert.deepEqual(parseCiIncident(largeIncident), largeIncident);
});

test("parseCiIncident fails closed on malformed, wrong-version, or oversized inputs", () => {
  const valid = createCiIncident(sampleInput());
  assert.deepEqual(parseCiIncident(JSON.stringify(valid)), valid);

  assert.throws(() => parseCiIncident({ ...valid, schemaVersion: "ci-incident/v2" }), /schemaVersion/);
  assert.throws(() => parseCiIncident({ ...valid, repository: "../escape" }), /repository/);
  assert.throws(() => parseCiIncident({ ...valid, headSha: "not-a-sha" }), /headSha/);
  assert.throws(() => parseCiIncident({ ...valid, runUrl: "javascript:alert(1)" }), /runUrl/);
  assert.throws(() => parseCiIncident({ ...valid, runUrl: "https://user:pass@github.com/a/b" }), /runUrl/);
  assert.throws(
    () =>
      parseCiIncident({
        ...valid,
        failedJobs: [{ ...valid.failedJobs[0]!, logTail: "x".repeat(MAX_LOG_TAIL_BYTES + 1) }],
      }),
    /logTail exceeds/,
  );
  assert.throws(() => parseCiIncident("{not valid json"), /malformed/);
});

test("formatCiIncidentMarker and extractCiIncidentFromText round-trip deterministically and escape HTML comment sequences", () => {
  const incident = createCiIncident({
    ...sampleInput(),
    failedJobs: [
      {
        id: 77,
        name: "lint",
        conclusion: "failure",
        failedSteps: ["check"],
        logTail: "unexpected <!-- html --> token --> end",
      },
    ],
  });
  const marker1 = formatCiIncidentMarker(incident);
  const marker2 = formatCiIncidentMarker(incident);
  assert.equal(marker1, marker2);
  // Inner JSON must not contain raw --> or <!--
  const inner = marker1.slice("<!-- plumb:ci-incident/v1 ".length, -" -->".length);
  assert.equal(inner.includes("-->"), false);
  assert.equal(inner.includes("<!--"), false);

  const issueBody = [
    "## Incident summary",
    "",
    "Some broken prose <!-- plumb:ci-incident/v1 {bad json} -->",
    "",
    marker1,
    "",
    "Trailing notes",
  ].join("\n");

  const extracted = extractCiIncidentFromText(issueBody);
  assert.deepEqual(extracted, incident);
  assert.ok(Object.isFrozen(extracted));

  assert.equal(extractCiIncidentFromText("no marker here"), null);
  assert.equal(extractCiIncidentFromText("<!-- plumb:ci-incident/v1 {\"schemaVersion\":\"wrong\"} -->"), null);
});

test("extractPrNumber recognizes squash and merge PR formats", () => {
  assert.equal(extractPrNumber("feat: add leases (#42)"), 42);
  assert.equal(extractPrNumber("Merge pull request #1234 from kontourai/fix"), 1234);
  assert.equal(extractPrNumber("chore: plain commit"), undefined);
});

test("collectGitHubCiIncident collects run, failed jobs, cross-origin redirected log tails, last green SHA, and suspect commits without leaking tokens", async () => {
  const secretToken = "ghp_super_secret_token_999999";
  const requests: Array<{ url: string; auth: string | null }> = [];
  const mockFetch: typeof globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(init?.headers);
    requests.push({ url, auth: headers.get("authorization") });

    if (url === "https://api.github.test/repos/kontourai/station/actions/runs/500") {
      return new Response(
        JSON.stringify({
          id: 500,
          name: "CI",
          path: ".github/workflows/ci.yml",
          workflow_id: 99,
          head_branch: "main",
          head_sha: "DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD",
          run_attempt: 2,
          html_url: "https://github.com/kontourai/station/actions/runs/500",
          conclusion: "failure",
          created_at: "2026-12-25T12:00:00Z",
        }),
        { status: 200 },
      );
    }

    if (url === "https://api.github.test/repos/kontourai/station/actions/runs/500/attempts/2/jobs?per_page=100") {
      return new Response(
        JSON.stringify({
          jobs: [
            { id: 1, name: "lint", conclusion: "success", steps: [{ name: "Lint", conclusion: "success" }] },
            { id: 2, name: "cancelled-job", conclusion: "cancelled", steps: [] },
            {
              id: 3,
              name: "test-suite",
              conclusion: "failure",
              steps: [
                { name: "Install", conclusion: "success" },
                { name: "Run tests", conclusion: "failure" },
              ],
            },
            {
              id: 4,
              name: "e2e",
              conclusion: "timed_out",
              steps: [{ name: "Playwright", conclusion: "timed_out" }],
            },
          ],
        }),
        { status: 200 },
      );
    }

    if (url === "https://api.github.test/repos/kontourai/station/actions/jobs/3/logs") {
      return new Response(null, {
        status: 302,
        headers: { location: "https://logs.cdn.test/job-3.txt?sig=abc" },
      });
    }

    if (url === "https://logs.cdn.test/job-3.txt?sig=abc") {
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode("0".repeat(200) + "\n"));
          controller.enqueue(encoder.encode(`leaked=${secretToken}\nFINAL ERROR LINE\n`));
          controller.close();
        },
      });
      return new Response(stream, { status: 200 });
    }

    if (url === "https://api.github.test/repos/kontourai/station/actions/jobs/4/logs") {
      return new Response("Not Found", { status: 404 });
    }

    if (
      url ===
      "https://api.github.test/repos/kontourai/station/actions/workflows/99/runs?branch=main&status=success&per_page=20"
    ) {
      return new Response(
        JSON.stringify({
          workflow_runs: [
            {
              id: 490,
              head_sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
              conclusion: "success",
              created_at: "2026-12-25T11:00:00Z",
            },
          ],
        }),
        { status: 200 },
      );
    }

    if (
      url ===
      "https://api.github.test/repos/kontourai/station/compare/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa...dddddddddddddddddddddddddddddddddddddddd"
    ) {
      return new Response(
        JSON.stringify({
          commits: [
            {
              sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
              commit: { message: "feat: wire lease store (#701)\n\nDetailed body" },
            },
            {
              sha: "dddddddddddddddddddddddddddddddddddddddd",
              commit: { message: "Merge pull request #702 from kontourai/fix-race" },
            },
          ],
        }),
        { status: 200 },
      );
    }

    throw new Error(`Unexpected fetch URL: ${url}`);
  };

  const incident = await collectGitHubCiIncident({
    repository: "kontourai/station",
    runId: 500,
    token: secretToken,
    apiBaseUrl: "https://api.github.test",
    maxLogTailBytes: 120,
    fetch: mockFetch,
  });

  assert.equal(incident.schemaVersion, "ci-incident/v1");
  assert.equal(incident.runId, 500);
  assert.equal(incident.runAttempt, 2);
  assert.equal(incident.headSha, "dddddddddddddddddddddddddddddddddddddddd");
  assert.equal(incident.lastGreenSha, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
  assert.equal(incident.failedJobs.length, 2);
  assert.deepEqual(incident.failedJobs[0]!.failedSteps, ["Run tests"]);
  assert.match(incident.failedJobs[0]!.logTail, /FINAL ERROR LINE/);
  assert.equal(incident.failedJobs[0]!.logTail.includes(secretToken), false, "token must be redacted from logs");
  assert.match(incident.failedJobs[0]!.logTail, /\[REDACTED\]/);
  assert.equal(incident.failedJobs[1]!.logTail, "");
  assert.deepEqual(incident.suspectCommits, [
    {
      sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      subject: "feat: wire lease store (#701)",
      prNumber: 701,
    },
    {
      sha: "dddddddddddddddddddddddddddddddddddddddd",
      subject: "Merge pull request #702 from kontourai/fix-race",
      prNumber: 702,
    },
  ]);

  const cdnRequest = requests.find((req) => req.url.startsWith("https://logs.cdn.test/"));
  assert.ok(cdnRequest, "redirected log URL should be fetched");
  assert.equal(cdnRequest.auth, null, "Authorization header must never be sent to cross-origin redirect target");
});

test("collectGitHubCiIncident falls back to head_commit when no prior green run exists", async () => {
  const mockFetch: typeof globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/actions/runs/10")) {
      return new Response(
        JSON.stringify({
          id: 10,
          name: "Nightly",
          path: ".github/workflows/nightly.yml",
          workflow_id: 5,
          head_branch: "main",
          head_sha: "1234567890abcdef1234567890abcdef12345678",
          run_attempt: 1,
          html_url: "https://github.com/kontourai/plumb/actions/runs/10",
          head_commit: {
            id: "1234567890abcdef1234567890abcdef12345678",
            message: "chore: initial workflow (#1)",
          },
        }),
        { status: 200 },
      );
    }
    if (url.endsWith("/actions/runs/10/jobs?per_page=100")) {
      return new Response(JSON.stringify({ jobs: [] }), { status: 200 });
    }
    if (url.includes("/workflows/5/runs")) {
      return new Response(JSON.stringify({ workflow_runs: [] }), { status: 200 });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const incident = await collectGitHubCiIncident({
    repository: "kontourai/plumb",
    runId: 10,
    apiBaseUrl: "https://api.github.test",
    fetch: mockFetch,
  });
  assert.equal(incident.lastGreenSha, null);
  assert.deepEqual(incident.suspectCommits, [
    {
      sha: "1234567890abcdef1234567890abcdef12345678",
      subject: "chore: initial workflow (#1)",
      prNumber: 1,
    },
  ]);
});
