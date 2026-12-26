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

interface MockActor {
  user?: { login?: string; type?: string } | null;
  author_association?: string | null;
  performed_via_github_app?: { slug?: string; name?: string } | null;
}

interface MockCommentState extends MockActor {
  id: number;
  body: string;
  created_at: string;
}

interface MockIssueState extends MockActor {
  number: number;
  state: "open" | "closed";
  title: string;
  body: string;
  labels: string[];
  html_url: string;
  comments: MockCommentState[];
}

const DEFAULT_MAINTAINER_ACTOR: MockActor = {
  user: { login: "station-maintainer", type: "User" },
  author_association: "MEMBER",
  performed_via_github_app: null,
};

const GITHUB_ACTIONS_COMMENT_ACTOR: MockActor = {
  user: { login: "github-actions[bot]", type: "Bot" },
  author_association: "NONE",
  performed_via_github_app: { slug: "github-actions" },
};

const GITHUB_ACTIONS_ISSUE_ACTOR: MockActor = {
  user: { login: "github-actions[bot]", type: "Bot" },
  author_association: "CONTRIBUTOR",
  performed_via_github_app: null,
};

function createMockGitHubApi(options?: {
  now?: () => Date;
  actorForToken?: (token: string | null, kind: "issue" | "comment") => MockActor;
}) {
  const issues: MockIssueState[] = [];
  let nextIssueNumber = 1;
  let nextCommentId = 100;
  const serverNow = options?.now ?? (() => new Date());
  const actorForToken =
    options?.actorForToken ??
    (() => DEFAULT_MAINTAINER_ACTOR);
  let onBeforePostComment:
    | ((issue: MockIssueState, body: string, token: string | null) => void | Promise<void>)
    | undefined;
  let onAfterListComments:
    | ((issue: MockIssueState, token: string | null) => void | Promise<void>)
    | undefined;

  const fetchImpl: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers);
    const auth = headers.get("authorization");
    const token = auth?.startsWith("Bearer ") ? auth.slice("Bearer ".length) : null;
    const rawBody = typeof init?.body === "string" ? init.body : undefined;
    const jsonBody = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : undefined;

    if (method === "GET" && url.pathname === "/repos/kontourai/station/issues") {
      const label = url.searchParams.get("labels");
      const filtered = label ? issues.filter((issue) => issue.labels.includes(label)) : issues;
      return new Response(JSON.stringify(filtered), { status: 200 });
    }

    if (method === "POST" && url.pathname === "/repos/kontourai/station/issues") {
      const number = nextIssueNumber++;
      const actor = actorForToken(token, "issue");
      const issue: MockIssueState = {
        number,
        state: "open",
        title: String(jsonBody?.title ?? ""),
        body: String(jsonBody?.body ?? ""),
        labels: Array.isArray(jsonBody?.labels) ? (jsonBody.labels as string[]) : [],
        html_url: `https://github.com/kontourai/station/issues/${number}`,
        comments: [],
        ...actor,
      };
      issues.push(issue);
      return new Response(JSON.stringify(issue), { status: 201 });
    }

    const issueMatch = /^\/repos\/kontourai\/station\/issues\/(\d+)$/.exec(url.pathname);
    if (issueMatch && method === "GET") {
      const issue = issues.find(row => row.number === Number(issueMatch[1]));
      return issue ? Response.json(issue) : new Response("Not Found", { status:404 });
    }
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
      const snapshot = issue.comments.map((comment) => ({ ...comment }));
      await onAfterListComments?.(issue, token);
      return new Response(JSON.stringify(snapshot), { status: 200 });
    }

    if (commentsMatch && method === "POST") {
      const num = Number(commentsMatch[1]);
      const issue = issues.find((entry) => entry.number === num);
      if (!issue) return new Response("Not Found", { status: 404 });
      const body = String(jsonBody?.body ?? "");
      await onBeforePostComment?.(issue, body, token);
      const actor = actorForToken(token, "comment");
      const comment: MockCommentState = {
        id: nextCommentId++,
        body,
        created_at: serverNow().toISOString(),
        ...actor,
      };
      issue.comments.push(comment);
      return new Response(JSON.stringify(comment), { status: 201 });
    }

    throw new Error(`Unhandled mock GitHub request: ${method} ${url.pathname}`);
  };

  return {
    issues,
    fetch: fetchImpl,
    seedIssue(input: {
      title?: string;
      body: string;
      labels?: string[];
      state?: "open" | "closed";
      actor?: MockActor;
    }) {
      const number = nextIssueNumber++;
      const issue: MockIssueState = {
        number,
        state: input.state ?? "open",
        title: input.title ?? `[plumb] CI incident #${number}`,
        body: input.body,
        labels: input.labels ?? ["plumb:ci-incident"],
        html_url: `https://github.com/kontourai/station/issues/${number}`,
        comments: [],
        ...(input.actor ?? GITHUB_ACTIONS_ISSUE_ACTOR),
      };
      issues.push(issue);
      return issue;
    },
    injectComment(issueNumber: number, body: string, opts?: { actor?: MockActor; createdAt?: string }) {
      const issue = issues.find((entry) => entry.number === issueNumber);
      if (!issue) throw new Error(`No issue #${issueNumber}`);
      const comment: MockCommentState = {
        id: nextCommentId++,
        body,
        created_at: opts?.createdAt ?? serverNow().toISOString(),
        ...(opts?.actor ?? DEFAULT_MAINTAINER_ACTOR),
      };
      issue.comments.push(comment);
      return comment;
    },
    setOnBeforePostComment(
      hook: ((issue: MockIssueState, body: string, token: string | null) => void | Promise<void>) | undefined,
    ) {
      onBeforePostComment = hook;
    },
    setOnAfterListComments(hook: ((issue: MockIssueState, token: string | null) => void | Promise<void>) | undefined) {
      onAfterListComments = hook;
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
  let sharedClock: () => Date = () => new Date("2026-12-25T12:00:00.000Z");
  const api = createMockGitHubApi({ now: () => sharedClock(), actorForToken: () => GITHUB_ACTIONS_COMMENT_ACTOR });
  await runCommonLeaseStoreContract(
    "github",
    (clock) => {
      sharedClock = clock;
      return new GitHubIssueLeaseStore({
        repository: "kontourai/station",
        token: "ghp_test_token_1234",
        apiBaseUrl: "https://api.github.test",
        fetch: api.fetch,
        now: clock,
      });
    },
  );

  assert.equal(api.issues.length, 1, "one durable tracking issue per episodeKey");
  assert.equal(api.issues[0]!.state, "closed", "verified-green closes the tracking issue");
  const embedded = extractCiIncidentFromText(api.issues[0]!.body);
  assert.equal(embedded?.episodeKey, makeIncident().episodeKey);
});

test("GitHubIssueLeaseStore detects concurrent claim conflict via comment ordering", async () => {
  const now = new Date("2026-12-25T12:00:00.000Z");
  const api = createMockGitHubApi({ now: () => now });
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
      ttlSeconds: 60,
    };
    api.injectComment(
      issue.number,
      `Competing claim\n\n<!-- plumb:lease/v1 ${JSON.stringify(winnerPayload)} -->`,
      { createdAt: now.toISOString() },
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

test("two simultaneous GitHubIssueLeaseStore claims on the same pre-existing tracking issue yield strictly one winner even under severe clock skew", async () => {
  const serverNow = new Date("2026-12-25T12:00:00.000Z");
  const api = createMockGitHubApi({
    now: () => serverNow,
    actorForToken: (token, kind) => {
      if (token === "tok-gha") {
        return kind === "issue" ? GITHUB_ACTIONS_ISSUE_ACTOR : GITHUB_ACTIONS_COMMENT_ACTOR;
      }
      return DEFAULT_MAINTAINER_ACTOR;
    },
  });
  const incident = makeIncident({ runId: 801 });

  // Pre-existing open tracking issue for this episode (created by github-actions[bot]).
  api.seedIssue({
    body: `Pre-existing tracking issue\n\n<!-- plumb:episode/v1 ${JSON.stringify({ episodeKey: incident.episodeKey })} -->`,
    actor: GITHUB_ACTIONS_ISSUE_ACTOR,
  });
  assert.equal(api.issues.length, 1);

  // Synchronize both workers so both finish beforeComments GET before either POSTs.
  let arrived = 0;
  let releaseBarrier: (() => void) | undefined;
  const barrier = new Promise<void>((resolve) => {
    releaseBarrier = resolve;
  });
  api.setOnAfterListComments(async (issue) => {
    if (issue.comments.length === 0 && arrived < 2) {
      arrived += 1;
      if (arrived === 2) releaseBarrier?.();
      await barrier;
    }
  });

  // Worker B's local clock is skewed +5 minutes ahead of Worker A's 60s TTL;
  // server comment timestamps must prevent B from thinking A expired.
  const storeA = new GitHubIssueLeaseStore({
    repository: "kontourai/station",
    token: "tok-station",
    apiBaseUrl: "https://api.github.test",
    fetch: api.fetch,
    now: () => serverNow,
    generateToken: () => "lease-tok-a",
  });
  const storeB = new GitHubIssueLeaseStore({
    repository: "kontourai/station",
    token: "tok-gha",
    apiBaseUrl: "https://api.github.test",
    fetch: api.fetch,
    now: () => new Date(serverNow.getTime() + 5 * 60_000),
    generateToken: () => "lease-tok-b",
  });

  const [resA, resB] = await Promise.all([
    storeA.claim({
      incident,
      episodeKey: incident.episodeKey,
      workerId: "station-worker-a",
      workerKind: "station",
      ttlSeconds: 60,
    }),
    storeB.claim({
      incident,
      episodeKey: incident.episodeKey,
      workerId: "gha-worker-b",
      workerKind: "github-actions",
      ttlSeconds: 60,
    }),
  ]);

  assert.equal(api.issues.length, 1, "must reuse the single pre-existing tracking issue");
  assert.equal(api.issues[0]!.comments.length, 2, "both simultaneous claim comments landed");

  const winners = [resA, resB].filter((res) => res.acquired);
  const losers = [resA, resB].filter((res) => !res.acquired);
  assert.equal(winners.length, 1, "strictly one simultaneous claimant must win");
  assert.equal(losers.length, 1, "the other simultaneous claimant must lose");

  const winner = winners[0]!;
  const loser = losers[0]!;
  assert.equal(winner.acquired, true);
  assert.equal(loser.acquired, false);
  assert.equal(loser.reason, "conflict");
  assert.equal(loser.holder?.workerId, winner.lease.workerId);
  assert.equal(loser.holder?.leaseToken, winner.lease.leaseToken);
  assert.equal(winner.lease.claimedAt, serverNow.toISOString());
  assert.equal(winner.lease.expiresAt, new Date(serverNow.getTime() + 60_000).toISOString());

  // Both stores observe the exact same single holder via status().
  const statusA = await storeA.status(incident.episodeKey, serverNow);
  const statusB = await storeB.status(incident.episodeKey, serverNow);
  assert.equal(statusA.state, "claimed");
  assert.equal(statusA.lease?.leaseToken, winner.lease.leaseToken);
  assert.equal(statusB.state, "claimed");
  assert.equal(statusB.lease?.leaseToken, winner.lease.leaseToken);
});

test("two simultaneous escalateCiIncident calls on a pre-existing GitHub tracking issue execute only once", async () => {
  const serverNow = new Date("2026-12-25T13:00:00.000Z");
  const api = createMockGitHubApi({
    now: () => serverNow,
    actorForToken: (token, kind) =>
      token === "tok-gha"
        ? kind === "issue"
          ? GITHUB_ACTIONS_ISSUE_ACTOR
          : GITHUB_ACTIONS_COMMENT_ACTOR
        : DEFAULT_MAINTAINER_ACTOR,
  });
  const incident = makeIncident({ runId: 802 });

  api.seedIssue({
    body: `Pre-existing issue\n\n<!-- plumb:episode/v1 ${JSON.stringify({ episodeKey: incident.episodeKey })} -->`,
    actor: DEFAULT_MAINTAINER_ACTOR,
  });

  let arrived = 0;
  let releaseBarrier: (() => void) | undefined;
  const barrier = new Promise<void>((resolve) => {
    releaseBarrier = resolve;
  });
  api.setOnAfterListComments(async (issue) => {
    if (issue.comments.length === 0 && arrived < 2) {
      arrived += 1;
      if (arrived === 2) releaseBarrier?.();
      await barrier;
    }
  });

  const storeA = new GitHubIssueLeaseStore({
    repository: "kontourai/station",
    token: "tok-station",
    apiBaseUrl: "https://api.github.test",
    fetch: api.fetch,
    now: () => serverNow,
  });
  const storeB = new GitHubIssueLeaseStore({
    repository: "kontourai/station",
    token: "tok-gha",
    apiBaseUrl: "https://api.github.test",
    fetch: api.fetch,
    now: () => serverNow,
  });

  const executedBy: string[] = [];
  const [escA, escB] = await Promise.all([
    escalateCiIncident(incident, {
      leaseStore: storeA,
      workerId: "station-1",
      workerKind: "station",
      ttlSeconds: 60,
      now: () => serverNow,
      executor: (_inc, lease) => {
        executedBy.push(lease.workerId);
        return { outcome: "fix-proposed", summary: "opened repair PR" };
      },
    }),
    escalateCiIncident(incident, {
      leaseStore: storeB,
      workerId: "gha-1",
      workerKind: "github-actions",
      ttlSeconds: 60,
      now: () => serverNow,
      executor: (_inc, lease) => {
        executedBy.push(lease.workerId);
        return { outcome: "fix-proposed", summary: "opened repair PR" };
      },
    }),
  ]);

  assert.equal(executedBy.length, 1, "executor must run for strictly one winner");
  const statuses = [escA.status, escB.status].sort();
  assert.deepEqual(statuses, ["claimed-by-other", "executed"]);
});

test("GitHubIssueLeaseStore ignores untrusted comment and issue actors, trusts maintainers and github-actions[bot], and fails closed on untrusted self-writes", async () => {
  let currentMs = Date.parse("2026-12-25T14:00:00.000Z");
  const clock = () => new Date(currentMs);
  const api = createMockGitHubApi({
    now: clock,
    actorForToken: (token, kind) => {
      if (token === "tok-untrusted") {
        return { user: { login: "external-user", type: "User" }, author_association: "NONE" };
      }
      if (token === "tok-custom-bot") {
        return {
          user: { login: "station-worker[bot]", type: "Bot" },
          author_association: "NONE",
          performed_via_github_app: { slug: "station-worker" },
        };
      }
      if (token === "tok-gha") {
        return kind === "issue" ? GITHUB_ACTIONS_ISSUE_ACTOR : GITHUB_ACTIONS_COMMENT_ACTOR;
      }
      return DEFAULT_MAINTAINER_ACTOR;
    },
  });
  const incident = makeIncident({ runId: 803 });

  // 1. Spoofed tracking issue created by an untrusted user must be ignored.
  api.seedIssue({
    body: `Fake issue\n\n<!-- plumb:episode/v1 ${JSON.stringify({ episodeKey: incident.episodeKey })} -->`,
    actor: { user: { login: "random-stranger", type: "User" }, author_association: "NONE" },
  });

  // 2. Real tracking issue created by github-actions[bot] (with performed_via_github_app: null as on real GitHub).
  const realIssue = api.seedIssue({
    body: `Real issue\n\n<!-- plumb:episode/v1 ${JSON.stringify({ episodeKey: incident.episodeKey })} -->`,
    actor: GITHUB_ACTIONS_ISSUE_ACTOR,
  });

  // 3. Untrusted actors post spoofed claim comments BEFORE any legitimate worker claims.
  const spoofedActors: MockActor[] = [
    { user: { login: "driveby", type: "User" }, author_association: "NONE" },
    { user: { login: "old-pr-author", type: "User" }, author_association: "CONTRIBUTOR" },
    { user: { login: "newcomer", type: "User" }, author_association: "FIRST_TIME_CONTRIBUTOR" },
    { user: { login: "thirdparty[bot]", type: "Bot" }, author_association: "NONE" },
    { user: { login: "github-actions[bot]", type: "User" }, author_association: "NONE" },
    {
      user: { login: "github-actions[bot]", type: "Bot" },
      author_association: "NONE",
      performed_via_github_app: { slug: "impostor-app" },
    },
    { user: null, author_association: "NONE" },
  ];

  for (let i = 0; i < spoofedActors.length; i += 1) {
    api.injectComment(
      realIssue.number,
      `<!-- plumb:lease/v1 ${JSON.stringify({
        action: "claim",
        episodeKey: incident.episodeKey,
        workerId: `attacker-${i}`,
        workerKind: "local",
        claimedAt: clock().toISOString(),
        expiresAt: new Date(currentMs + 3_600_000).toISOString(),
        leaseToken: `evil-tok-${i}`,
        eventAt: clock().toISOString(),
        ttlSeconds: 3600,
      })} -->`,
      { actor: spoofedActors[i] },
    );
  }

  const ghaStore = new GitHubIssueLeaseStore({
    repository: "kontourai/station",
    token: "tok-gha",
    apiBaseUrl: "https://api.github.test",
    fetch: api.fetch,
    now: clock,
    generateToken: () => "legit-gha-tok",
  });

  // Legitimate github-actions[bot] ignores all spoofed claims and acquires the lease on realIssue.
  const statusBefore = await ghaStore.status(incident.episodeKey);
  assert.equal(statusBefore.state, "unclaimed");
  assert.equal(statusBefore.issueNumber, realIssue.number);

  const acquired = await ghaStore.claim({
    incident,
    episodeKey: incident.episodeKey,
    workerId: "gha-runner-1",
    workerKind: "github-actions",
    ttlSeconds: 60,
  });
  assert.equal(acquired.acquired, true);
  assert.equal(acquired.lease.leaseToken, "legit-gha-tok");

  // 4. Attacker copies the public leaseToken and tries to forge release, heartbeat, and verified-green outcome.
  api.injectComment(
    realIssue.number,
    `<!-- plumb:lease/v1 ${JSON.stringify({
      action: "release",
      ...acquired.lease,
      eventAt: clock().toISOString(),
    })} -->`,
    { actor: { user: { login: "attacker", type: "User" }, author_association: "CONTRIBUTOR" } },
  );
  api.injectComment(
    realIssue.number,
    `<!-- plumb:lease/v1 ${JSON.stringify({
      action: "heartbeat",
      ...acquired.lease,
      expiresAt: new Date(currentMs + 3_600_000).toISOString(),
      eventAt: clock().toISOString(),
      ttlSeconds: 3600,
    })} -->`,
    { actor: { user: { login: "attacker", type: "User" }, author_association: "NONE" } },
  );
  api.injectComment(
    realIssue.number,
    `<!-- plumb:outcome/v1 ${JSON.stringify({
      episodeKey: incident.episodeKey,
      kind: "verified-green",
      summary: "spoofed resolution",
      recordedAt: clock().toISOString(),
    })} -->`,
    { actor: { user: { login: "attacker", type: "User" }, author_association: "NONE" } },
  );

  // Lease is STILL held by gha-runner-1 with its original 60s expiry, NOT released, NOT extended, NOT resolved.
  const statusDuring = await ghaStore.status(incident.episodeKey);
  assert.equal(statusDuring.state, "claimed");
  assert.equal(statusDuring.lease?.leaseToken, "legit-gha-tok");
  assert.equal(statusDuring.lease?.expiresAt, new Date(currentMs + 60_000).toISOString());
  assert.equal(statusDuring.outcome, undefined);

  // 5. Untrusted external user token fails closed on self-write and does not poison the episode for trusted workers.
  currentMs += 61_000;
  const untrustedUserStore = new GitHubIssueLeaseStore({
    repository: "kontourai/station",
    token: "tok-untrusted",
    apiBaseUrl: "https://api.github.test",
    fetch: api.fetch,
    now: clock,
  });
  await assert.rejects(
    () =>
      untrustedUserStore.claim({
        episodeKey: incident.episodeKey,
        workerId: "external-worker",
        workerKind: "local",
        ttlSeconds: 60,
      }),
    /not trusted/,
  );

  // 6. Custom bot fails closed when omitted from trustedActors, and succeeds when explicitly trusted.
  const untrustedCustomBotStore = new GitHubIssueLeaseStore({
    repository: "kontourai/station",
    token: "tok-custom-bot",
    apiBaseUrl: "https://api.github.test",
    fetch: api.fetch,
    now: clock,
  });
  await assert.rejects(
    () =>
      untrustedCustomBotStore.claim({
        episodeKey: incident.episodeKey,
        workerId: "station-bot",
        workerKind: "station",
        ttlSeconds: 60,
      }),
    /not trusted/,
  );

  currentMs += 61_000;
  const trustedCustomBotStore = new GitHubIssueLeaseStore({
    repository: "kontourai/station",
    token: "tok-custom-bot",
    apiBaseUrl: "https://api.github.test",
    fetch: api.fetch,
    trustedActors: ["github-actions[bot]", "station-worker[bot]"],
    now: clock,
  });
  const botClaim = await trustedCustomBotStore.claim({
    episodeKey: incident.episodeKey,
    workerId: "station-bot",
    workerKind: "station",
    ttlSeconds: 60,
  });
  assert.equal(botClaim.acquired, true);
  assert.equal(botClaim.lease.workerId, "station-bot");
});

test("GitHubIssueLeaseStore heartbeat detects lost lease on read-back and listComments fails closed on pagination overflow or cross-origin Link", async () => {
  let currentMs = Date.parse("2026-12-25T15:00:00.000Z");
  const clock = () => new Date(currentMs);
  const api = createMockGitHubApi({ now: clock });
  const incident = makeIncident({ runId: 804 });

  const store = new GitHubIssueLeaseStore({
    repository: "kontourai/station",
    token: "tok-maintainer",
    apiBaseUrl: "https://api.github.test",
    fetch: api.fetch,
    now: clock,
  });

  const claimA = await store.claim({
    incident,
    episodeKey: incident.episodeKey,
    workerId: "worker-a",
    workerKind: "station",
    ttlSeconds: 60,
  });
  assert.equal(claimA.acquired, true);

  // Simulate worker A starting a heartbeat before expiry, stalling, and worker B taking over before A's POST lands.
  currentMs += 50_000;
  api.setOnBeforePostComment((issue) => {
    currentMs += 20_000; // A's lease expired at +60s; server is now at +70s.
    api.injectComment(
      issue.number,
      `<!-- plumb:lease/v1 ${JSON.stringify({
        action: "claim",
        episodeKey: incident.episodeKey,
        workerId: "worker-b",
        workerKind: "github-actions",
        claimedAt: clock().toISOString(),
        expiresAt: new Date(currentMs + 60_000).toISOString(),
        leaseToken: "tok-takeover-b",
        eventAt: clock().toISOString(),
        ttlSeconds: 60,
      })} -->`,
      { createdAt: clock().toISOString() },
    );
  });

  const lostHb = await store.heartbeat({
    episodeKey: incident.episodeKey,
    leaseToken: claimA.lease.leaseToken,
    ttlSeconds: 60,
  });
  assert.deepEqual(lostHb, { renewed: false, reason: "token-mismatch" });

  // Cross-origin pagination Link header fails closed without leaking token.
  const crossOriginUrls: string[] = [];
  const crossOriginStore = new GitHubIssueLeaseStore({
    repository: "kontourai/station",
    token: "ghp_secret_tok",
    apiBaseUrl: "https://api.github.test",
    fetch: async (input) => {
      const url = String(input);
      crossOriginUrls.push(url);
      if (url.includes("/issues?")) {
        return new Response(
          JSON.stringify([
            {
              number: 1,
              state: "open",
              body: `<!-- plumb:episode/v1 ${JSON.stringify({ episodeKey: incident.episodeKey })} -->`,
              ...DEFAULT_MAINTAINER_ACTOR,
            },
          ]),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { link: '<https://evil.test/comments?page=2>; rel="next"' },
      });
    },
  });
  await assert.rejects(() => crossOriginStore.status(incident.episodeKey), /cross-origin pagination Link/);
  assert.equal(crossOriginUrls.some((url) => url.includes("evil.test")), false);

  // Truncated comment history (>10 pages) fails closed.
  const overflowingStore = new GitHubIssueLeaseStore({
    repository: "kontourai/station",
    token: "ghp_secret_tok",
    apiBaseUrl: "https://api.github.test",
    fetch: async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/issues")) {
        return new Response(
          JSON.stringify([
            {
              number: 1,
              state: "open",
              body: `<!-- plumb:episode/v1 ${JSON.stringify({ episodeKey: incident.episodeKey })} -->`,
              ...DEFAULT_MAINTAINER_ACTOR,
            },
          ]),
          { status: 200 },
        );
      }
      const page = Number(url.searchParams.get("page") ?? "1");
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: {
          link: `<https://api.github.test/repos/kontourai/station/issues/1/comments?per_page=100&page=${page + 1}>; rel="next"`,
        },
      });
    },
  });
  await assert.rejects(() => overflowingStore.status(incident.episodeKey), /truncated comments/);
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

test("simultaneous first claims with delayed issue indexing cannot grant two leases", async () => {
  const now = new Date("2026-12-25T12:00:00Z");
  const api = createMockGitHubApi({ now: () => now });
  const incident = makeIncident();
  let hiddenReads = 4;
  const fetch: typeof globalThis.fetch = async (url, init) => {
    if (init?.method === "GET" && String(url).includes("/issues?") && hiddenReads-- > 0) {
      return Response.json([]);
    }
    return api.fetch(url, init);
  };
  const results = await Promise.allSettled(["alice", "bob"].map((workerId) =>
    new GitHubIssueLeaseStore({repository:incident.repository,token:"test",fetch,now:()=>now})
      .claim({ incident, episodeKey:incident.episodeKey,workerId,workerKind:"test",ttlSeconds:60 })
  ));
  assert.equal(api.issues.length, 2);
  assert.equal(results.filter(r=>r.status==="fulfilled" && r.value.acquired).length, 0);
  assert.ok(results.every(r=>r.status==="rejected" && /multiple open/i.test(String(r.reason))));
  assert.equal(api.issues.flatMap(i=>i.comments).length,0);
});

test("late failures preserve the newest run and all recovery job requirements", async () => {
  const api = createMockGitHubApi();
  const store = new GitHubIssueLeaseStore({repository:"kontourai/station",token:"test",fetch:api.fetch});
  const send = (incident: CiIncident) => store.claim({ incident, episodeKey:incident.episodeKey,workerId:"intake",workerKind:"test",ttlSeconds:60 });
  const old = makeIncident();
  const latest = makeIncident({runId:405, headSha:"b".repeat(40),failedJobs:[{...old.failedJobs[0]!,name:"build"}]});
  await send(old);
  await send(latest);
  await assert.rejects(send(old), /stale/i);
  const packet = extractCiIncidentFromText(api.issues[0]!.body)!;
  assert.equal(packet.runId,405);
  assert.deepEqual(packet.failedJobs.map(j=>j.name),["build"]);
  assert.deepEqual(Reflect.get(packet,"recoveryJobNames"),["build","test"]);
});

test("GitHub merges against direct read and refuses a PATCH not confirmed by direct read", async () => {
  const api = createMockGitHubApi();
  const original=makeIncident();
  let staleBody = "";
  let hidePatch = false;
  const fetch:typeof globalThis.fetch=async(input,init)=>{
    const url = String(input);
    if (init?.method==="GET" && staleBody && (url.includes("/issues?") || (hidePatch && url.endsWith("/issues/1")))){
      const issue = {...api.issues[0]!,body:staleBody};
      return Response.json(url.endsWith("/issues/1") ? issue : [issue]);
    }
    return api.fetch(input,init);
  };
  const store = new GitHubIssueLeaseStore({repository:original.repository,token:"test",fetch});
  const send=(incident:CiIncident)=>store.claim({episodeKey:incident.episodeKey,workerId:"intake",workerKind:"test",ttlSeconds:60,incident});
  await send(original);
  staleBody=api.issues[0]!.body;
  await send(makeIncident({runId:407, headSha:"b".repeat(40)}));
  await assert.rejects(send(makeIncident({runId:406,headSha:"c".repeat(40)})),/stale/i);
  assert.equal(extractCiIncidentFromText(api.issues[0]!.body)?.runId,407);
  staleBody = api.issues[0]!.body;
  hidePatch = true;
  await assert.rejects(send(makeIncident({runId:408,headSha:"d".repeat(40)})),/confirm/i);
});

test("a stale direct issue read cannot discard evidence visible in the index", async () => {
  const api = createMockGitHubApi();
  let directBody: string | undefined;
  const fetch:typeof globalThis.fetch=async(input,init)=>{
    if (init?.method==="GET" && directBody && String(input).endsWith("/issues/1")) {
      return Response.json({...api.issues[0]!,body:directBody});
    }
    return api.fetch(input,init);
  };
  const store = new GitHubIssueLeaseStore({repository:"kontourai/station",token:"test",fetch});
  const send=(incident:CiIncident)=>store.claim({episodeKey:incident.episodeKey,workerId:"intake",workerKind:"test",ttlSeconds:60,incident});
  const original=makeIncident();
  await send(original);
  const previous=api.issues[0]!.body;
  await send(makeIncident({runId:407,headSha:"b".repeat(40),failedJobs:[{...original.failedJobs[0]!,name:"build"}]}));
  const latest=api.issues[0]!.body;
  directBody=previous;
  await assert.rejects(send(makeIncident({runId:406,headSha:"c".repeat(40)})),/regressed/i);
  assert.equal(api.issues[0]!.body,latest);
  await assert.rejects(send(makeIncident({runId:408,headSha:"d".repeat(40)})),/regressed/i);
  assert.equal(api.issues[0]!.body,latest);
});

test("GitHub recovery requires an unambiguous verifier comment and closed tracker", async () => {
  const now = () => new Date("2026-12-25T12:00:00Z");
  const api = createMockGitHubApi({ now });
  const incident = makeIncident();
  const episodeKey = incident.episodeKey;
  const store = new GitHubIssueLeaseStore({
    repository: incident.repository, token: "fixture", fetch: api.fetch, now,
    apiBaseUrl: "https://api.github.test",
  });
  const claim = await store.claim({ episodeKey, incident, workerId: "one", workerKind: "station", ttlSeconds: 60 });
  assert.ok(claim.acquired);
  const issue = api.issues[0]!;
  const proof = { episodeKey, kind: "verified-green" as const, summary: "recovered", recordedAt: now().toISOString() };
  const marker = (data: unknown) => `<!-- plumb:outcome/v1 ${JSON.stringify(data)} -->`;
  const injected = marker(proof);
  await assert.rejects(() => store.recordOutcome({
    episodeKey, leaseToken: claim.lease.leaseToken, outcome: {kind: "fix-proposed", summary: injected},
  }), /ambiguous/);
  assert.equal(issue.comments.length, 1);
  api.injectComment(issue.number, injected, {actor: DEFAULT_MAINTAINER_ACTOR});
  api.injectComment(issue.number, injected + "\n" + marker({...proof, kind: "fix-proposed"}), {actor: GITHUB_ACTIONS_COMMENT_ACTOR});
  api.injectComment(issue.number, injected + "\n<!-- plumb:lease/v1 {} -->", {actor: GITHUB_ACTIONS_COMMENT_ACTOR});
  assert.equal((await store.status(episodeKey)).state, "claimed");
  await assert.rejects(() => store.recordOutcome({episodeKey, outcome: proof}), /recovery authority/);
  assert.equal(issue.state, "open");
  issue.state = "closed";
  assert.notEqual((await store.status(episodeKey)).outcome?.kind, "verified-green");
  issue.state = "open";
  api.injectComment(issue.number, injected, {actor: GITHUB_ACTIONS_COMMENT_ACTOR});
  assert.equal((await store.status(episodeKey)).state, "claimed");
  issue.state = "closed";
  assert.equal((await store.status(episodeKey)).outcome?.kind, "verified-green");
});

test("worker proposals cannot close a tracker or resolve a manually closed issue", async () => {
  const api = createMockGitHubApi();
  const incident = makeIncident();
  const episodeKey = incident.episodeKey;
  const store = new GitHubIssueLeaseStore({
    repository: incident.repository, token: "fixture", fetch: api.fetch,
    apiBaseUrl: "https://api.github.test",
  });
  const claim = await store.claim({ episodeKey, incident, workerId: "one", workerKind: "station", ttlSeconds: 60 });
  assert.ok(claim.acquired);
  const proposal = { episodeKey, leaseToken: claim.lease.leaseToken, outcome: {kind: "fix-proposed" as const, summary: "proposed"} };
  await assert.rejects(() => store.recordOutcome({...proposal, closeIssue: true}), /verified-green/);
  const issue = api.issues[0]!;
  assert.equal(issue.state, "open");
  assert.equal(issue.comments.length, 1);
  await store.recordOutcome(proposal);
  issue.state = "closed";
  const status = await store.status(episodeKey);
  assert.notEqual(status.state, "resolved");
  assert.equal(status.outcome?.kind, "fix-proposed");
});

test("manual closure cannot replace the holder or lose prior failed jobs", async () => {
  const api = createMockGitHubApi();
  const incident = makeIncident({ recoveryJobNames: ["earlier"] });
  const store = new GitHubIssueLeaseStore({
    repository: incident.repository, token: "fixture", fetch: api.fetch,
    apiBaseUrl: "https://api.github.test",
  });
  const request = { episodeKey: incident.episodeKey, workerId: "two", workerKind: "station", ttlSeconds: 60 };
  const first = await store.claim({ ...request, workerId: "one", incident });
  assert.ok(first.acquired);
  const issue = api.issues[0]!;
  const body = issue.body;
  issue.state = "closed";
  await assert.rejects(() => store.claim(request), /reopen/i);
  const next = makeIncident({runId: 405});
  await assert.rejects(() => store.claim({ ...request, incident: next }), /reopen/i);
  assert.equal(api.issues.length, 1);
  assert.equal(issue.body, body);
  assert.equal(issue.comments.length, 1);
  issue.state = "open";
  const competitor = await store.claim({ ...request, incident: next });
  assert.equal(competitor.acquired, false);
  assert.equal((await store.status(request.episodeKey)).lease?.workerId, "one");
  assert.deepEqual(extractCiIncidentFromText(issue.body)?.recoveryJobNames, ["earlier", "test"]);
});

test("a worker bound to a tracker cannot create or switch issues when the index changes", async () => {
  const api = createMockGitHubApi();
  const incident = makeIncident();
  const store = new GitHubIssueLeaseStore({
    repository: incident.repository, token: "fixture", fetch: api.fetch,
    apiBaseUrl: "https://api.github.test",
  });
  const request = { episodeKey: incident.episodeKey, workerId: "one", workerKind: "station", ttlSeconds: 60 };
  await assert.rejects(() => store.claim({ ...request, expectedIssueNumber: 1 }), /expected tracking issue/);
  assert.equal(api.issues.length, 0);
  const first = await store.claim({ ...request, incident });
  assert.ok(first.acquired);
  const issue = api.issues[0]!;
  await assert.rejects(() => store.claim({ ...request, expectedIssueNumber: issue.number + 1 }), /expected tracking issue/);
  const same = await store.claim({ ...request, expectedIssueNumber: issue.number });
  assert.deepEqual(same.acquired, false);
  assert.equal(issue.comments.length, 1);
  api.issues.push({ ...issue, number: issue.number + 1, state: "closed" });
  await assert.rejects(() => store.claim(request), /Multiple tracking issues/);
  await assert.rejects(() => store.status(request.episodeKey), /Multiple tracking issues/);
});
