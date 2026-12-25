import assert from "node:assert/strict";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createCiIncident, extractCiIncidentFromText, type CiIncident } from "../src/incident.js";
import {
  FileIncidentLeaseStore,
  GitHubIssueLeaseStore,
  InMemoryIncidentLeaseStore,
  createIncidentGuardState,
  escalateCiIncident,
  type IncidentLeaseStore,
} from "../src/lease.js";

function makeIncident(overrides: Partial<Parameters<typeof createCiIncident>[0]> = {}): CiIncident {
  return createCiIncident({
    repository: "kontourai/station",
    branch: "main",
    headSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    lastGreenSha: "1111111111111111111111111111111111111111",
    workflowName: "CI",
    workflowPath: ".github/workflows/ci.yml",
    runId: 404,
    runAttempt: 1,
    runUrl: "https://github.com/kontourai/station/actions/runs/404",
    failedJobs: [
      {
        id: 1,
        name: "test",
        conclusion: "failure",
        failedSteps: ["vitest"],
        logTail: "FAIL test.ts",
      },
    ],
    suspectCommits: [{ sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", subject: "feat: break (#99)", prNumber: 99 }],
    createdAt: "2026-12-25T10:00:00.000Z",
    ...overrides,
  });
}

interface MockIssueState {
  number: number;
  state: "open" | "closed";
  title: string;
  body: string;
  labels: string[];
  html_url: string;
  comments: Array<{ id: number; body: string; created_at: string }>;
}

function createMockGitHubApi() {
  const issues: MockIssueState[] = [];
  let nextIssueNumber = 1;
  let nextCommentId = 100;
  let onBeforePostComment: ((issue: MockIssueState, body: string) => void) | undefined;

  const fetchImpl: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = (init?.method ?? "GET").toUpperCase();
    const rawBody = typeof init?.body === "string" ? init.body : undefined;
    const jsonBody = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : undefined;

    if (method === "GET" && url.pathname === "/repos/kontourai/station/issues") {
      const label = url.searchParams.get("labels");
      const filtered = label ? issues.filter((issue) => issue.labels.includes(label)) : issues;
      return new Response(JSON.stringify(filtered), { status: 200 });
    }

    if (method === "POST" && url.pathname === "/repos/kontourai/station/issues") {
      const number = nextIssueNumber++;
      const issue: MockIssueState = {
        number,
        state: "open",
        title: String(jsonBody?.title ?? ""),
        body: String(jsonBody?.body ?? ""),
        labels: Array.isArray(jsonBody?.labels) ? (jsonBody.labels as string[]) : [],
        html_url: `https://github.com/kontourai/station/issues/${number}`,
        comments: [],
      };
      issues.push(issue);
      return new Response(JSON.stringify(issue), { status: 201 });
    }

    const issueMatch = /^\/repos\/kontourai\/station\/issues\/(\d+)$/.exec(url.pathname);
    if (issueMatch && method === "PATCH") {
      const num = Number(issueMatch[1]);
      const issue = issues.find((entry) => entry.number === num);
      if (!issue) return new Response("Not Found", { status: 404 });
      if (typeof jsonBody?.body === "string") issue.body = jsonBody.body;
      if (jsonBody?.state === "closed" || jsonBody?.state === "open") issue.state = jsonBody.state;
      return new Response(JSON.stringify(issue), { status: 200 });
    }

    const commentsMatch = /^\/repos\/kontourai\/station\/issues\/(\d+)\/comments$/.exec(url.pathname);
    if (commentsMatch && method === "GET") {
      const num = Number(commentsMatch[1]);
      const issue = issues.find((entry) => entry.number === num);
      if (!issue) return new Response("Not Found", { status: 404 });
      return new Response(JSON.stringify(issue.comments), { status: 200 });
    }

    if (commentsMatch && method === "POST") {
      const num = Number(commentsMatch[1]);
      const issue = issues.find((entry) => entry.number === num);
      if (!issue) return new Response("Not Found", { status: 404 });
      const body = String(jsonBody?.body ?? "");
      onBeforePostComment?.(issue, body);
      const comment = {
        id: nextCommentId++,
        body,
        created_at: new Date().toISOString(),
      };
      issue.comments.push(comment);
      return new Response(JSON.stringify(comment), { status: 201 });
    }

    throw new Error(`Unhandled mock GitHub request: ${method} ${url.pathname}`);
  };

  return {
    issues,
    fetch: fetchImpl,
    injectComment(issueNumber: number, body: string) {
      const issue = issues.find((entry) => entry.number === issueNumber);
      if (!issue) throw new Error(`No issue #${issueNumber}`);
      issue.comments.push({ id: nextCommentId++, body, created_at: new Date().toISOString() });
    },
    setOnBeforePostComment(hook: ((issue: MockIssueState, body: string) => void) | undefined) {
      onBeforePostComment = hook;
    },
  };
}

test("public @kontourai/plumb/lease subpath exports stores and escalateCiIncident", async () => {
  const api = await import("@kontourai/plumb/lease");
  assert.equal(api.InMemoryIncidentLeaseStore, InMemoryIncidentLeaseStore);
  assert.equal(api.FileIncidentLeaseStore, FileIncidentLeaseStore);
  assert.equal(api.GitHubIssueLeaseStore, GitHubIssueLeaseStore);
  assert.equal(api.escalateCiIncident, escalateCiIncident);
});

async function runCommonLeaseStoreContract(
  label: string,
  createStore: (clock: () => Date) => IncidentLeaseStore,
) {
  let currentMs = Date.parse("2026-12-25T12:00:00.000Z");
  const clock = () => new Date(currentMs);
  const store = createStore(clock);
  const incident = makeIncident();

  // Initial status is unclaimed.
  const initialStatus = await store.status(incident.episodeKey);
  assert.equal(initialStatus.state, "unclaimed", `${label}: initial unclaimed`);

  // Worker A claims lease.
  const claimA = await store.claim({
    incident,
    episodeKey: incident.episodeKey,
    workerId: "station-1",
    workerKind: "station",
    ttlSeconds: 60,
  });
  assert.equal(claimA.acquired, true, `${label}: claimA acquired`);
  assert.ok(Object.isFrozen(claimA.lease));

  // Worker B cannot claim while active.
  const claimB = await store.claim({
    incident,
    episodeKey: incident.episodeKey,
    workerId: "gha-1",
    workerKind: "github-actions",
    ttlSeconds: 60,
  });
  assert.equal(claimB.acquired, false, `${label}: claimB denied`);
  assert.equal(claimB.reason, "already-claimed");
  assert.equal(claimB.holder?.workerId, "station-1");

  // Wrong token cannot heartbeat or release.
  const badHb = await store.heartbeat({
    episodeKey: incident.episodeKey,
    leaseToken: "wrong-token",
    ttlSeconds: 60,
  });
  assert.deepEqual(badHb, { renewed: false, reason: "token-mismatch" });

  const badRel = await store.release({
    episodeKey: incident.episodeKey,
    leaseToken: "wrong-token",
  });
  assert.deepEqual(badRel, { released: false, reason: "token-mismatch" });

  // Heartbeat extends TTL.
  currentMs += 30_000;
  const hb = await store.heartbeat({
    episodeKey: incident.episodeKey,
    leaseToken: claimA.lease.leaseToken,
    ttlSeconds: 60,
  });
  assert.equal(hb.renewed, true, `${label}: heartbeat renewed`);
  assert.equal(hb.lease.expiresAt, "2026-12-25T12:01:30.000Z");

  // Past renewed expiry -> status is expired, heartbeat fails, Worker B takes over.
  currentMs += 61_000;
  const expiredStatus = await store.status(incident.episodeKey);
  assert.equal(expiredStatus.state, "expired", `${label}: expired status`);

  const expiredHb = await store.heartbeat({
    episodeKey: incident.episodeKey,
    leaseToken: claimA.lease.leaseToken,
    ttlSeconds: 60,
  });
  assert.deepEqual(expiredHb, { renewed: false, reason: "expired" });

  const takeover = await store.claim({
    incident,
    episodeKey: incident.episodeKey,
    workerId: "gha-1",
    workerKind: "github-actions",
    ttlSeconds: 60,
  });
  assert.equal(takeover.acquired, true, `${label}: takeover acquired`);
  assert.equal(takeover.lease.workerId, "gha-1");

  // Explicit release allows immediate claim.
  const released = await store.release({
    episodeKey: incident.episodeKey,
    leaseToken: takeover.lease.leaseToken,
    reason: "done",
  });
  assert.deepEqual(released, { released: true });

  const claimC = await store.claim({
    incident,
    episodeKey: incident.episodeKey,
    workerId: "station-2",
    workerKind: "station",
    ttlSeconds: 60,
  });
  assert.equal(claimC.acquired, true, `${label}: claim after release`);

  // Recording verified-green resolves episode and blocks further claims.
  const outcome = await store.recordOutcome({
    episodeKey: incident.episodeKey,
    leaseToken: claimC.lease.leaseToken,
    outcome: {
      kind: "verified-green",
      summary: "Fix merged and main CI is green",
      fixSha: "2222222222222222222222222222222222222222",
      prUrl: "https://github.com/kontourai/station/pull/555",
      workerId: "station-2",
    },
  });
  assert.equal(outcome.kind, "verified-green");

  const resolvedStatus = await store.status(incident.episodeKey);
  assert.equal(resolvedStatus.state, "resolved", `${label}: resolved status`);
  assert.equal(resolvedStatus.outcome?.kind, "verified-green");

  const postResolvedClaim = await store.claim({
    incident,
    episodeKey: incident.episodeKey,
    workerId: "gha-2",
    workerKind: "github-actions",
    ttlSeconds: 60,
  });
  assert.equal(postResolvedClaim.acquired, false);
  assert.equal(postResolvedClaim.reason, "already-resolved");
}

test("InMemoryIncidentLeaseStore satisfies full lease lifecycle contract", async () => {
  await runCommonLeaseStoreContract("in-memory", (clock) => new InMemoryIncidentLeaseStore({ now: clock }));
});

test("FileIncidentLeaseStore satisfies full lease lifecycle contract and reclaims stale mutex locks", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "plumb-file-lease-"));
  try {
    await runCommonLeaseStoreContract("file", (clock) => new FileIncidentLeaseStore({ directory: dir, now: clock }));

    // Fresh store instance sees persisted state on disk.
    const secondInstance = new FileIncidentLeaseStore({ directory: dir });
    const status = await secondInstance.status(makeIncident().episodeKey);
    assert.equal(status.state, "resolved");

    // Stale mutex file left by a crashed process is reclaimed cleanly.
    const episodeKey = "kontourai/station:main:ci.yml:stale-mutex";
    const freshStore = new FileIncidentLeaseStore({ directory: dir });
    const first = await freshStore.claim({
      episodeKey,
      workerId: "w1",
      workerKind: "local",
      ttlSeconds: 30,
    });
    assert.equal(first.acquired, true);
    await freshStore.release({ episodeKey, leaseToken: first.lease.leaseToken });

    // Create a stale mutex file and ensure claim still succeeds.
    const files = await import("node:fs").then((fs) => fs.readdirSync(dir));
    const stateFile = files.find((f) => f.includes("stale_2dmutex"))!;
    const mutexFile = path.join(dir, stateFile.replace("lease-state-", "lease-mutex-").replace(".json", ".lock"));
    writeFileSync(mutexFile, "999999:stale");
    const staleDate = new Date(Date.now() - 60_000);
    utimesSync(mutexFile, staleDate, staleDate);

    const reclaimed = await freshStore.claim({
      episodeKey,
      workerId: "w2",
      workerKind: "local",
      ttlSeconds: 30,
    });
    assert.equal(reclaimed.acquired, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("GitHubIssueLeaseStore manages one durable issue per episode, updates on new runs, handles conflict detection, and closes on verified-green", async () => {
  const api = createMockGitHubApi();
  await runCommonLeaseStoreContract(
    "github",
    (clock) =>
      new GitHubIssueLeaseStore({
        repository: "kontourai/station",
        token: "ghp_test_token_1234",
        apiBaseUrl: "https://api.github.test",
        fetch: api.fetch,
        now: clock,
      }),
  );

  assert.equal(api.issues.length, 1, "one durable tracking issue per episodeKey");
  assert.equal(api.issues[0]!.state, "closed", "verified-green closes the tracking issue");
  const embedded = extractCiIncidentFromText(api.issues[0]!.body);
  assert.equal(embedded?.episodeKey, makeIncident().episodeKey);
});

test("GitHubIssueLeaseStore detects concurrent claim conflict via comment ordering", async () => {
  const api = createMockGitHubApi();
  const now = new Date("2026-12-25T12:00:00.000Z");
  const incident = makeIncident({ runId: 777 });

  let tokenSeq = 0;
  const store = new GitHubIssueLeaseStore({
    repository: "kontourai/station",
    token: "ghp_test_token_1234",
    apiBaseUrl: "https://api.github.test",
    fetch: api.fetch,
    now: () => now,
    generateToken: () => `tok-${++tokenSeq}`,
  });

  // Inject a winning concurrent worker's claim comment with an earlier comment ID right before worker B's POST lands.
  let injected = false;
  api.setOnBeforePostComment((issue) => {
    if (injected) return;
    injected = true;
    const winnerPayload = {
      action: "claim",
      episodeKey: incident.episodeKey,
      workerId: "station-winner",
      workerKind: "station",
      claimedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 60_000).toISOString(),
      leaseToken: "tok-winner",
      eventAt: now.toISOString(),
    };
    api.injectComment(
      issue.number,
      `Competing claim\n\n<!-- plumb:lease/v1 ${JSON.stringify(winnerPayload)} -->`,
    );
  });

  const result = await store.claim({
    incident,
    episodeKey: incident.episodeKey,
    workerId: "gha-loser",
    workerKind: "github-actions",
    ttlSeconds: 60,
  });

  assert.equal(result.acquired, false);
  assert.equal(result.reason, "conflict");
  assert.equal(result.holder?.workerId, "station-winner");
  assert.equal(result.holder?.leaseToken, "tok-winner");

  // Updating with a newer runId updates the existing open issue body rather than creating a second issue.
  api.setOnBeforePostComment(undefined);
  const nextRunIncident = makeIncident({ runId: 778, headSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" });
  const denied = await store.claim({
    incident: nextRunIncident,
    episodeKey: nextRunIncident.episodeKey,
    workerId: "gha-next",
    workerKind: "github-actions",
    ttlSeconds: 60,
  });
  assert.equal(denied.acquired, false);
  assert.equal(api.issues.length, 1);
  assert.equal(extractCiIncidentFromText(api.issues[0]!.body)?.runId, 778);
});

test("escalateCiIncident short-circuits flakes on not-reproduced and inconclusive without claiming lease or burning daily cap", async () => {
  const store = new InMemoryIncidentLeaseStore();
  const guardState = createIncidentGuardState();
  const incident = makeIncident();
  let executorCalled = false;

  const flake = await escalateCiIncident(incident, {
    leaseStore: store,
    workerId: "worker-1",
    workerKind: "github-actions",
    guardState,
    guards: { dailyCap: 1, cooldownSeconds: 600 },
    confirm: () => ({ outcome: "not-reproduced", reason: "rerun passed cleanly" }),
    executor: () => {
      executorCalled = true;
      return { outcome: "fix-proposed", summary: "should not run" };
    },
  });

  assert.equal(flake.status, "not-reproduced");
  assert.equal(executorCalled, false);
  assert.ok(Object.isFrozen(flake));
  assert.equal((await store.status(incident.episodeKey)).state, "unclaimed");
  assert.equal(guardState.dailyCounts.size, 0, "flake must not consume daily cap");

  // Throwing confirm hook fails closed as inconclusive.
  const crashed = await escalateCiIncident(incident, {
    leaseStore: store,
    workerId: "worker-1",
    workerKind: "github-actions",
    guardState,
    guards: { dailyCap: 1, cooldownSeconds: 600 },
    confirm: () => {
      throw new Error("harness crashed");
    },
    executor: () => {
      executorCalled = true;
      return { outcome: "fix-proposed", summary: "should not run" };
    },
  });
  assert.equal(crashed.status, "inconclusive");
  assert.match(crashed.reason ?? "", /harness crashed/);
  assert.equal(executorCalled, false);

  // Subsequent confirmed reproduction still has dailyCap=1 available!
  const reproduced = await escalateCiIncident(incident, {
    leaseStore: store,
    workerId: "worker-1",
    workerKind: "github-actions",
    guardState,
    guards: { dailyCap: 1, cooldownSeconds: 600 },
    confirm: () => ({ outcome: "reproduced" }),
    executor: () => ({ outcome: "fix-proposed", summary: "opened repair PR" }),
  });
  assert.equal(reproduced.status, "executed");
  assert.equal(reproduced.outcome?.kind, "fix-proposed");
});

test("escalateCiIncident enforces dedup, cooldown, and daily cap guards", async () => {
  const now = new Date("2026-12-25T15:00:00.000Z");
  const store = new InMemoryIncidentLeaseStore({ now: () => now });
  const guardState = createIncidentGuardState();
  const inc1 = makeIncident({ headSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" });
  const inc2SameEpisode = makeIncident({ headSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", runId: 405 });
  const inc3DifferentEpisode = makeIncident({
    lastGreenSha: "9999999999999999999999999999999999999999",
    headSha: "cccccccccccccccccccccccccccccccccccccccc",
    runId: 406,
  });
  const inc4ThirdEpisode = makeIncident({
    lastGreenSha: "8888888888888888888888888888888888888888",
    headSha: "dddddddddddddddddddddddddddddddddddddddd",
    runId: 407,
  });

  const opts = {
    leaseStore: store,
    workerId: "w1",
    workerKind: "local",
    guardState,
    guards: { cooldownSeconds: 3600, dailyCap: 2, dedupWindowSeconds: 86_400 },
    now: () => now,
    executor: () => ({ outcome: "fix-proposed" as const, summary: "opened PR" }),
  };

  // First succeeds.
  assert.equal((await escalateCiIncident(inc1, opts)).status, "executed");

  // Same (episodeKey, headSha) suppressed by dedup.
  const dup = await escalateCiIncident(inc1, opts);
  assert.equal(dup.status, "suppressed");
  assert.equal(dup.reason, "duplicate incident");

  // Different headSha on same episode suppressed by cooldown.
  const cooled = await escalateCiIncident(inc2SameEpisode, opts);
  assert.equal(cooled.status, "suppressed");
  assert.equal(cooled.reason, "within 3600s cooldown");

  // Different episode succeeds (count = 2).
  assert.equal((await escalateCiIncident(inc3DifferentEpisode, opts)).status, "executed");

  // Third episode hits daily cap = 2.
  const capped = await escalateCiIncident(inc4ThirdEpisode, opts);
  assert.equal(capped.status, "suppressed");
  assert.equal(capped.reason, "daily cap 2 reached");
});

test("escalateCiIncident invokes fallback when claim window expires or executor fails", async () => {
  let currentMs = Date.parse("2026-12-25T16:00:00.000Z");
  const now = () => new Date(currentMs);
  const store = new InMemoryIncidentLeaseStore({ now });
  const incident = makeIncident();

  // Another worker holds the lease for 60s.
  const held = await store.claim({
    incident,
    episodeKey: incident.episodeKey,
    workerId: "station-busy",
    workerKind: "station",
    ttlSeconds: 60,
  });
  assert.equal(held.acquired, true);

  let polls = 0;
  const fallbackOnClaim = await escalateCiIncident(incident, {
    leaseStore: store,
    workerId: "gha-fallback",
    workerKind: "github-actions",
    claimWaitMs: 5_000,
    claimPollIntervalMs: 2_000,
    now,
    sleep: async (ms) => {
      polls += 1;
      currentMs += ms;
    },
    executor: () => ({ outcome: "fix-proposed", summary: "primary" }),
    fallback: (_inc, ctx) => {
      assert.equal(ctx.reason, "claim-window-expired");
      assert.equal(ctx.holder?.workerId, "station-busy");
      return { outcome: "fix-proposed", summary: "fallback ran after claim wait expired" };
    },
  });
  assert.equal(fallbackOnClaim.status, "fallback-executed");
  assert.equal(fallbackOnClaim.reason, "claim-window-expired");
  assert.ok(polls >= 2);

  // Release busy lease, then test fallback when executor throws.
  await store.release({ episodeKey: incident.episodeKey, leaseToken: held.lease.leaseToken });

  const fallbackOnExecError = await escalateCiIncident(incident, {
    leaseStore: store,
    workerId: "gha-primary",
    workerKind: "github-actions",
    now,
    executor: () => {
      throw new Error("primary executor crashed");
    },
    fallback: (_inc, ctx) => {
      assert.equal(ctx.reason, "executor-failed");
      assert.match(ctx.error ?? "", /primary executor crashed/);
      assert.ok(ctx.lease?.leaseToken);
      return { outcome: "verified-green", summary: "fallback fixed and verified" };
    },
  });

  assert.equal(fallbackOnExecError.status, "fallback-executed");
  assert.equal(fallbackOnExecError.reason, "executor-failed");
  assert.equal(fallbackOnExecError.outcome?.kind, "verified-green");
  assert.equal((await store.status(incident.episodeKey)).state, "resolved");
});
