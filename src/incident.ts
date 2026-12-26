import { createHash } from "node:crypto";

export const CI_INCIDENT_SCHEMA_VERSION = "ci-incident/v1" as const;
export const DEFAULT_MAX_LOG_TAIL_BYTES = 4_096;
export const MAX_LOG_TAIL_BYTES = 16_384;
export const MAX_FAILED_JOBS = 20;
export const MAX_FAILED_STEPS_PER_JOB = 32;
export const MAX_SUSPECT_COMMITS = 50;
export const MAX_INCIDENT_JSON_BYTES = 48 * 1024;
export const MAX_MARKER_BYTES = 60 * 1024;

const MAX_SHORT_TEXT = 256;
const MAX_PATH_TEXT = 512;
const MAX_URL_TEXT = 1_024;
const MAX_API_JSON_BYTES = 4 * 1024 * 1024;
const MAX_LOG_DOWNLOAD_BYTES = 16 * 1024 * 1024;
const MAX_LOG_ANALYSIS_WINDOW_BYTES = 512 * 1024;
const MAX_MARKER_SCAN_OCCURRENCES = 16;
const MAX_GREEN_RUN_PAGES = 10;
const MAX_COMPARE_PROBES = 15;
const ERROR_CONTEXT_BEFORE_LINES = 20;
const ERROR_CONTEXT_AFTER_LINES = 40;
const MAX_ANCHOR_ERROR_LOOKBACK_LINES = 60;

const GHA_TIMESTAMP_PREFIX = /^\uFEFF?(?:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\s+)?/;

const REPO_PATTERN = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const SHA_PATTERN = /^[0-9a-fA-F]{7,64}$/;
const FAILED_CONCLUSIONS = new Set(["failure", "timed_out", "startup_failure"]);

const MARKER_PREFIX = "<!-- plumb:ci-incident/v1 ";
const MARKER_SUFFIX = " -->";

export interface CiFailedJob {
  readonly id: number;
  readonly name: string;
  readonly conclusion: string;
  readonly failedSteps: readonly string[];
  readonly logTail: string;
}

export interface CiSuspectCommit {
  readonly sha: string;
  readonly subject: string;
  readonly prNumber?: number;
}

export interface CiIncident {
  readonly schemaVersion: typeof CI_INCIDENT_SCHEMA_VERSION;
  readonly id: string;
  readonly episodeKey: string;
  readonly repository: string;
  readonly branch: string;
  readonly headSha: string;
  readonly lastGreenSha: string | null;
  readonly workflowName: string;
  readonly workflowPath: string;
  readonly runId: number;
  readonly runAttempt: number;
  readonly runUrl: string;
  /** Union of outstanding failed job names across attempts in a tracking issue. */
  readonly recoveryJobNames?: readonly string[];
  readonly recoveryEvidenceIncomplete?: true;
  readonly failedJobs: readonly CiFailedJob[];
  readonly suspectCommits: readonly CiSuspectCommit[];
  readonly createdAt: string;
}

export interface CreateCiIncidentInput {
  readonly id?: string;
  readonly episodeKey?: string;
  readonly repository: string;
  readonly branch: string;
  readonly headSha: string;
  readonly lastGreenSha?: string | null;
  readonly workflowName: string;
  readonly workflowPath: string;
  readonly runId: number;
  readonly runAttempt?: number;
  readonly runUrl: string;
  readonly recoveryJobNames?: readonly string[];
  readonly recoveryEvidenceIncomplete?: true;
  readonly failedJobs: readonly {
    readonly id: number;
    readonly name: string;
    readonly conclusion: string;
    readonly failedSteps: readonly string[];
    readonly logTail: string;
  }[];
  readonly suspectCommits: readonly {
    readonly sha: string;
    readonly subject: string;
    readonly prNumber?: number;
  }[];
  readonly createdAt?: string | Date;
  readonly maxLogTailBytes?: number;
}

export interface CollectGitHubCiIncidentOptions {
  readonly repository: string;
  readonly runId: number;
  readonly token?: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly apiBaseUrl?: string;
  readonly maxLogTailBytes?: number;
  readonly maxFailedJobs?: number;
  readonly maxSuspectCommits?: number;
  readonly createdAt?: string | Date;
  readonly episodeKey?: string;
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

function assertSingleLineText(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== "string") throw new Error(`${field} must be a string`);
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength || /[\0\r\n]/.test(trimmed)) {
    throw new Error(`${field} must be a non-empty single-line string of at most ${maxLength} characters`);
  }
  return trimmed;
}

function assertRepository(value: unknown): string {
  const repository = assertSingleLineText(value, "repository", MAX_SHORT_TEXT);
  if (!REPO_PATTERN.test(repository)) {
    throw new Error(`repository must be in "owner/repo" format, got ${JSON.stringify(repository)}`);
  }
  const [owner, repo] = repository.split("/");
  if (owner === "." || owner === ".." || repo === "." || repo === "..") {
    throw new Error(`repository contains invalid path segment: ${JSON.stringify(repository)}`);
  }
  return repository;
}

function assertSha(value: unknown, field: string): string {
  if (typeof value !== "string" || !SHA_PATTERN.test(value)) {
    throw new Error(`${field} must be a 7-64 character hexadecimal Git SHA`);
  }
  return value.toLowerCase();
}

function assertPositiveInteger(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${field} must be a positive integer`);
  }
  return value;
}

function assertHttpUrl(value: unknown, field: string): string {
  const raw = assertSingleLineText(value, field, MAX_URL_TEXT);
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`${field} must be a valid http(s) URL`);
  }
  if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || parsed.username || parsed.password) {
    throw new Error(`${field} must be a valid credential-free http(s) URL`);
  }
  return raw;
}

function assertIsoTimestamp(value: unknown, field: string): string {
  const text = value instanceof Date ? value.toISOString() : assertSingleLineText(value, field, 64);
  const millis = Date.parse(text);
  if (!Number.isFinite(millis)) {
    throw new Error(`${field} must be a valid ISO-8601 timestamp`);
  }
  return new Date(millis).toISOString();
}

function sanitizeTextForJson(value: string, maxLength: number): string {
  const singleLine = value.replace(/[\0\r\n]+/g, " ").trim();
  if (singleLine.length <= maxLength) return singleLine;
  return singleLine.slice(0, maxLength);
}

/** Keeps the last `maxBytes` UTF-8 bytes without splitting a multi-byte character. */
function truncateUtf8Tail(text: string, maxBytes: number): string {
  const cleaned = text.replaceAll("\0", "");
  if (maxBytes <= 0) return "";
  const buffer = Buffer.from(cleaned, "utf8");
  if (buffer.length <= maxBytes) return cleaned;
  let start = buffer.length - maxBytes;
  while (start < buffer.length && (buffer[start]! & 0xc0) === 0x80) start += 1;
  return buffer.subarray(start).toString("utf8");
}

/** Keeps the first `maxBytes` UTF-8 bytes without splitting a multi-byte character. */
function truncateUtf8Head(text: string, maxBytes: number): string {
  const cleaned = text.replaceAll("\0", "");
  if (maxBytes <= 0) return "";
  const buffer = Buffer.from(cleaned, "utf8");
  if (buffer.length <= maxBytes) return cleaned;
  let end = maxBytes;
  if ((buffer[end]! & 0xc0) === 0x80) {
    while (end > 0 && (buffer[end - 1]! & 0xc0) === 0x80) end -= 1;
    if (end > 0) end -= 1;
  }
  return buffer.subarray(0, end).toString("utf8");
}

function stripGhaLinePrefix(line: string): string {
  return line.replace(GHA_TIMESTAMP_PREFIX, "").trimStart();
}

function isPostJobCleanupLine(stripped: string): boolean {
  return (
    /^##\[group\]Post\b/i.test(stripped) ||
    /^Post job cleanup\.?$/i.test(stripped) ||
    /^(?:##\[group\])?Complete job\.?$/i.test(stripped) ||
    /^Cleaning up orphan processes\.?$/i.test(stripped)
  );
}

function isStepStartLine(stripped: string): boolean {
  return /^##\[group\]Run\b/i.test(stripped);
}

function isGhaErrorLine(stripped: string): boolean {
  return /^##\[error\]/i.test(stripped);
}

function isGenericExitCodeErrorLine(stripped: string): boolean {
  return /^##\[error\]Process completed with exit code\b/i.test(stripped);
}

/**
 * Extracts a bounded UTF-8 failure excerpt from a job log.
 *
 * For GitHub Actions logs, strips trailing post-job cleanup sections when
 * earlier output exists and prioritizes the last `##[error]` region (with
 * preceding context and lines through the end of the failing step). Falls back
 * to the trailing `maxBytes` when no GitHub Actions markers are present.
 */
export function extractFailedLogExcerpt(rawLog: string, maxBytes: number): string {
  const cleaned = rawLog.replaceAll("\0", "");
  if (!cleaned || maxBytes <= 0) return "";

  const lines = cleaned.split(/\r?\n/);
  const stripped = lines.map(stripGhaLinePrefix);

  const cleanupStart = stripped.findIndex(isPostJobCleanupLine);
  let hasErrorBeforeCleanup = false;
  let hasErrorAtOrAfterCleanup = false;
  for (let i = 0; i < stripped.length; i += 1) {
    if (!isGhaErrorLine(stripped[i]!)) continue;
    if (cleanupStart >= 0 && i >= cleanupStart) {
      hasErrorAtOrAfterCleanup = true;
    } else {
      hasErrorBeforeCleanup = true;
    }
  }

  // Strip trailing post-job cleanup unless the only error occurred inside cleanup itself
  // or there is no meaningful output before cleanup started.
  const hasContentBeforeCleanup =
    cleanupStart > 0 && lines.slice(0, cleanupStart).some((line) => line.trim().length > 0);
  const stripCleanup =
    cleanupStart > 0 &&
    hasContentBeforeCleanup &&
    (hasErrorBeforeCleanup || !hasErrorAtOrAfterCleanup);

  const workLines = stripCleanup ? lines.slice(0, cleanupStart) : lines;
  const workStripped = stripCleanup ? stripped.slice(0, cleanupStart) : stripped;

  let lastErrorIndex = -1;
  for (let i = workStripped.length - 1; i >= 0; i -= 1) {
    if (isGhaErrorLine(workStripped[i]!)) {
      lastErrorIndex = i;
      break;
    }
  }

  if (lastErrorIndex < 0) {
    if (!stripCleanup) {
      return truncateUtf8Tail(cleaned, maxBytes);
    }
    let end = workLines.length;
    while (end > 0 && workLines[end - 1]!.trim().length === 0) end -= 1;
    return truncateUtf8Tail(workLines.slice(0, end).join("\n"), maxBytes);
  }

  // Locate the enclosing failing step boundaries around `lastErrorIndex`.
  let stepStart = 0;
  for (let i = lastErrorIndex - 1; i >= 0; i -= 1) {
    if (isStepStartLine(workStripped[i]!) || isPostJobCleanupLine(workStripped[i]!)) {
      stepStart = i;
      break;
    }
  }

  let stepEnd = workLines.length - 1;
  for (let i = lastErrorIndex + 1; i < workLines.length; i += 1) {
    if (isStepStartLine(workStripped[i]!) || isPostJobCleanupLine(workStripped[i]!)) {
      stepEnd = i - 1;
      break;
    }
  }
  while (stepEnd > lastErrorIndex && workLines[stepEnd]!.trim().length === 0) {
    stepEnd -= 1;
  }

  // If the last error is the generic runner exit-code footer, anchor on the
  // most recent substantive `##[error]` within the same step so the assertion
  // or root error message is prioritized alongside the exit-code line.
  let anchorErrorIndex = lastErrorIndex;
  if (isGenericExitCodeErrorLine(workStripped[lastErrorIndex]!)) {
    const lookbackFloor = Math.max(stepStart, lastErrorIndex - MAX_ANCHOR_ERROR_LOOKBACK_LINES);
    // Node's TAP reporter writes assertions as comments. Its summary can
    // push the actual error out of the footer's context window.
    for (let i = lastErrorIndex - 1; i >= lookbackFloor; i -= 1) {
      if (anchorErrorIndex === lastErrorIndex && /^#\s+AssertionError(?: \[ERR_ASSERTION\])?:/.test(workStripped[i]!)) {
        anchorErrorIndex = i;
      }
      if (isGhaErrorLine(workStripped[i]!) && !isGenericExitCodeErrorLine(workStripped[i]!)) {
        anchorErrorIndex = i;
        break;
      }
    }
  }

  const contextStart = Math.max(stepStart, anchorErrorIndex - ERROR_CONTEXT_BEFORE_LINES);
  const contextEnd = Math.min(stepEnd, lastErrorIndex + ERROR_CONTEXT_AFTER_LINES);

  const fullRegion = workLines.slice(contextStart, contextEnd + 1).join("\n");
  if (Buffer.byteLength(fullRegion, "utf8") <= maxBytes) {
    return fullRegion;
  }

  // Fit within `maxBytes` while guaranteeing the anchored error line survives.
  const anchorLine = workLines[anchorErrorIndex]!;
  if (Buffer.byteLength(anchorLine, "utf8") >= maxBytes) {
    return truncateUtf8Head(anchorLine, maxBytes);
  }

  const selected: string[] = [anchorLine];
  let usedBytes = Buffer.byteLength(anchorLine, "utf8");

  for (let i = anchorErrorIndex + 1; i <= contextEnd; i += 1) {
    const line = workLines[i]!;
    const addedBytes = 1 + Buffer.byteLength(line, "utf8");
    if (usedBytes + addedBytes > maxBytes) break;
    selected.push(line);
    usedBytes += addedBytes;
  }

  const prefix: string[] = [];
  for (let i = anchorErrorIndex - 1; i >= contextStart; i -= 1) {
    const line = workLines[i]!;
    const addedBytes = 1 + Buffer.byteLength(line, "utf8");
    if (usedBytes + addedBytes > maxBytes) break;
    prefix.push(line);
    usedBytes += addedBytes;
  }
  prefix.reverse();

  return [...prefix, ...selected].join("\n");
}

function redactSecret(text: string, secret: string | undefined): string {
  if (!secret || secret.length < 4) return text;
  return text.replaceAll(secret, "[REDACTED]");
}

export function extractPrNumber(subject: string): number | undefined {
  const squash = /\(#([1-9][0-9]*)\)/.exec(subject);
  if (squash) {
    const parsed = Number(squash[1]);
    if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
  }
  const merge = /^Merge pull request #([1-9][0-9]*)\b/.exec(subject);
  if (merge) {
    const parsed = Number(merge[1]);
    if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
  }
  return undefined;
}

export function deriveEpisodeKey(input: {
  readonly repository: string;
  readonly branch: string;
  readonly workflowPath: string;
  readonly lastGreenSha?: string | null;
  readonly headSha?: string;
}): string {
  const repository = assertRepository(input.repository);
  const branch = assertSingleLineText(input.branch, "branch", MAX_SHORT_TEXT);
  const workflowPath = assertSingleLineText(input.workflowPath, "workflowPath", MAX_PATH_TEXT);
  const anchor = input.lastGreenSha
    ? assertSha(input.lastGreenSha, "lastGreenSha").slice(0, 12)
    : "initial";
  const raw = `${repository}:${branch}:${workflowPath}:${anchor}`;
  if (raw.length <= 160) return raw;
  const digest = createHash("sha256")
    .update(`${repository}\0${branch}\0${workflowPath}\0${anchor}`, "utf8")
    .digest("hex")
    .slice(0, 24);
  return `${repository}:${anchor}:${digest}`;
}

function validateAndBuildIncident(
  candidate: Record<string, unknown>,
  options: { truncateLogs: boolean; maxLogTailBytes: number },
): CiIncident {
  if (candidate.schemaVersion !== CI_INCIDENT_SCHEMA_VERSION) {
    throw new Error(`Unsupported CI incident schemaVersion: ${JSON.stringify(candidate.schemaVersion)}`);
  }
  const repository = assertRepository(candidate.repository);
  const branch = assertSingleLineText(candidate.branch, "branch", MAX_SHORT_TEXT);
  const headSha = assertSha(candidate.headSha, "headSha");
  const lastGreenSha =
    candidate.lastGreenSha === null || candidate.lastGreenSha === undefined
      ? null
      : assertSha(candidate.lastGreenSha, "lastGreenSha");
  const workflowName = assertSingleLineText(candidate.workflowName, "workflowName", MAX_SHORT_TEXT);
  const workflowPath = assertSingleLineText(candidate.workflowPath, "workflowPath", MAX_PATH_TEXT);
  const runId = assertPositiveInteger(candidate.runId, "runId");
  const runAttempt = assertPositiveInteger(candidate.runAttempt, "runAttempt");
  const runUrl = assertHttpUrl(candidate.runUrl, "runUrl");
  const id = assertSingleLineText(candidate.id, "id", MAX_SHORT_TEXT);
  const episodeKey = assertSingleLineText(candidate.episodeKey, "episodeKey", MAX_SHORT_TEXT);
  const createdAt = assertIsoTimestamp(candidate.createdAt, "createdAt");

  if (!Array.isArray(candidate.failedJobs)) {
    throw new Error("failedJobs must be an array");
  }
  if (candidate.failedJobs.length > MAX_FAILED_JOBS) {
    throw new Error(`failedJobs exceeds maximum of ${MAX_FAILED_JOBS}`);
  }
  const failedJobs: CiFailedJob[] = candidate.failedJobs.map((entry, index) => {
    if (!entry || typeof entry !== "object") {
      throw new Error(`failedJobs[${index}] must be an object`);
    }
    const job = entry as Record<string, unknown>;
    const jobId = assertPositiveInteger(job.id, `failedJobs[${index}].id`);
    const name = assertSingleLineText(job.name, `failedJobs[${index}].name`, MAX_SHORT_TEXT);
    const conclusion = assertSingleLineText(job.conclusion, `failedJobs[${index}].conclusion`, 64);
    if (!Array.isArray(job.failedSteps)) {
      throw new Error(`failedJobs[${index}].failedSteps must be an array`);
    }
    if (job.failedSteps.length > MAX_FAILED_STEPS_PER_JOB) {
      throw new Error(`failedJobs[${index}].failedSteps exceeds maximum of ${MAX_FAILED_STEPS_PER_JOB}`);
    }
    const failedSteps = job.failedSteps.map((step, stepIndex) =>
      assertSingleLineText(step, `failedJobs[${index}].failedSteps[${stepIndex}]`, MAX_SHORT_TEXT),
    );
    if (typeof job.logTail !== "string" || job.logTail.includes("\0")) {
      throw new Error(`failedJobs[${index}].logTail must be a string without NUL bytes`);
    }
    let logTail = job.logTail;
    if (options.truncateLogs) {
      logTail = truncateUtf8Tail(logTail, options.maxLogTailBytes);
    } else if (Buffer.byteLength(logTail, "utf8") > MAX_LOG_TAIL_BYTES) {
      throw new Error(`failedJobs[${index}].logTail exceeds ${MAX_LOG_TAIL_BYTES} bytes`);
    }
    return { id: jobId, name, conclusion, failedSteps, logTail };
  });

  if (!Array.isArray(candidate.suspectCommits)) {
    throw new Error("suspectCommits must be an array");
  }
  if (candidate.suspectCommits.length > MAX_SUSPECT_COMMITS) {
    throw new Error(`suspectCommits exceeds maximum of ${MAX_SUSPECT_COMMITS}`);
  }
  const suspectCommits: CiSuspectCommit[] = candidate.suspectCommits.map((entry, index) => {
    if (!entry || typeof entry !== "object") {
      throw new Error(`suspectCommits[${index}] must be an object`);
    }
    const commit = entry as Record<string, unknown>;
    const sha = assertSha(commit.sha, `suspectCommits[${index}].sha`);
    const subject = assertSingleLineText(commit.subject, `suspectCommits[${index}].subject`, MAX_SHORT_TEXT);
    if (commit.prNumber !== undefined) {
      const prNumber = assertPositiveInteger(commit.prNumber, `suspectCommits[${index}].prNumber`);
      return { sha, subject, prNumber };
    }
    return { sha, subject };
  });

  let recoveryJobNames: string[] | undefined;
  if (candidate.recoveryJobNames !== undefined) {
    if (!Array.isArray(candidate.recoveryJobNames) || candidate.recoveryJobNames.length > 100)
      throw new Error("Invalid recovery job list");
    recoveryJobNames = candidate.recoveryJobNames.map((name) =>
      assertSingleLineText(name, "recoveryJobNames", MAX_SHORT_TEXT),
    );
  }
  const incident: CiIncident = {
    schemaVersion: CI_INCIDENT_SCHEMA_VERSION,
    id,
    episodeKey,
    repository,
    branch,
    headSha,
    lastGreenSha,
    workflowName,
    workflowPath,
    runId,
    runAttempt,
    runUrl,
    ...(recoveryJobNames ? { recoveryJobNames } : {}),
    ...(candidate.recoveryEvidenceIncomplete ? { recoveryEvidenceIncomplete: true } : {}),
    failedJobs,
    suspectCommits,
    createdAt,
  };

  let serializedBytes = Buffer.byteLength(JSON.stringify(incident), "utf8");
  if (serializedBytes > MAX_INCIDENT_JSON_BYTES) {
    if (!options.truncateLogs || failedJobs.length === 0) {
      throw new Error(`CI incident exceeds maximum serialized size of ${MAX_INCIDENT_JSON_BYTES} bytes`);
    }
    // Shrink log tails proportionally so the total incident fits cleanly within the hard cap.
    const emptyLogsIncident: CiIncident = {
      ...incident,
      failedJobs: failedJobs.map((job) => ({ ...job, logTail: "" })),
    };
    const overheadBytes = Buffer.byteLength(JSON.stringify(emptyLogsIncident), "utf8");
    if (overheadBytes >= MAX_INCIDENT_JSON_BYTES) {
      throw new Error(`CI incident exceeds maximum serialized size of ${MAX_INCIDENT_JSON_BYTES} bytes`);
    }
    const perJobBudget = Math.floor((MAX_INCIDENT_JSON_BYTES - overheadBytes) / failedJobs.length / 2);
    const boundedJobs = failedJobs.map((job) => ({
      ...job,
      logTail: truncateUtf8Tail(job.logTail, Math.max(0, perJobBudget)),
    }));
    const trimmed: CiIncident = { ...incident, failedJobs: boundedJobs };
    serializedBytes = Buffer.byteLength(JSON.stringify(trimmed), "utf8");
    if (serializedBytes > MAX_INCIDENT_JSON_BYTES) {
      throw new Error(`CI incident exceeds maximum serialized size of ${MAX_INCIDENT_JSON_BYTES} bytes`);
    }
    return deepFreeze(trimmed);
  }

  return deepFreeze(incident);
}

export function createCiIncident(input: CreateCiIncidentInput): CiIncident {
  if (!input || typeof input !== "object") {
    throw new Error("CI incident input must be an object");
  }
  const maxLogTailBytes = input.maxLogTailBytes ?? DEFAULT_MAX_LOG_TAIL_BYTES;
  if (!Number.isSafeInteger(maxLogTailBytes) || maxLogTailBytes < 0 || maxLogTailBytes > MAX_LOG_TAIL_BYTES) {
    throw new Error(`maxLogTailBytes must be an integer between 0 and ${MAX_LOG_TAIL_BYTES}`);
  }
  const repository = assertRepository(input.repository);
  const branch = assertSingleLineText(input.branch, "branch", MAX_SHORT_TEXT);
  const headSha = assertSha(input.headSha, "headSha");
  const lastGreenSha =
    input.lastGreenSha === null || input.lastGreenSha === undefined
      ? null
      : assertSha(input.lastGreenSha, "lastGreenSha");
  const workflowPath = assertSingleLineText(input.workflowPath, "workflowPath", MAX_PATH_TEXT);
  const runId = assertPositiveInteger(input.runId, "runId");
  const runAttempt = input.runAttempt === undefined ? 1 : assertPositiveInteger(input.runAttempt, "runAttempt");
  const id = input.id ?? `ci:${repository}:${runId}:${runAttempt}`;
  const episodeKey =
    input.episodeKey ?? deriveEpisodeKey({ repository, branch, workflowPath, lastGreenSha, headSha });
  const createdAt = input.createdAt ?? new Date().toISOString();

  return validateAndBuildIncident(
    {
      schemaVersion: CI_INCIDENT_SCHEMA_VERSION,
      id,
      episodeKey,
      repository,
      branch,
      headSha,
      lastGreenSha,
      workflowName: input.workflowName,
      workflowPath,
      runId,
      runAttempt,
      runUrl: input.runUrl,
      recoveryJobNames: input.recoveryJobNames,
      recoveryEvidenceIncomplete: input.recoveryEvidenceIncomplete,
      failedJobs: input.failedJobs,
      suspectCommits: input.suspectCommits,
      createdAt,
    },
    { truncateLogs: true, maxLogTailBytes },
  );
}

export function parseCiIncident(value: unknown): CiIncident {
  let candidate: unknown = value;
  if (typeof candidate === "string") {
    if (Buffer.byteLength(candidate, "utf8") > MAX_MARKER_BYTES) {
      throw new Error(`CI incident payload exceeds maximum size of ${MAX_MARKER_BYTES} bytes`);
    }
    try {
      candidate = JSON.parse(candidate);
    } catch {
      throw new Error("CI incident JSON is malformed");
    }
  }
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    throw new Error("CI incident must be an object");
  }
  return validateAndBuildIncident(candidate as Record<string, unknown>, {
    truncateLogs: false,
    maxLogTailBytes: MAX_LOG_TAIL_BYTES,
  });
}

/** Escapes angle brackets so HTML comments can never terminate early or inject markup. */
export function encodeMarkerJson(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e");
}

export function formatCiIncidentMarker(incident: CiIncident): string {
  const valid = parseCiIncident(incident);
  const marker = `${MARKER_PREFIX}${encodeMarkerJson(valid)}${MARKER_SUFFIX}`;
  if (Buffer.byteLength(marker, "utf8") > MAX_MARKER_BYTES) {
    throw new Error(`CI incident marker exceeds maximum size of ${MAX_MARKER_BYTES} bytes`);
  }
  return marker;
}

export function extractCiIncidentFromText(text: string): CiIncident | null {
  if (typeof text !== "string" || !text) return null;
  let searchFrom = 0;
  for (let count = 0; count < MAX_MARKER_SCAN_OCCURRENCES; count += 1) {
    const start = text.indexOf(MARKER_PREFIX, searchFrom);
    if (start < 0) return null;
    const payloadStart = start + MARKER_PREFIX.length;
    const end = text.indexOf(MARKER_SUFFIX, payloadStart);
    if (end < 0) return null;
    const payload = text.slice(payloadStart, end);
    searchFrom = end + MARKER_SUFFIX.length;
    if (Buffer.byteLength(payload, "utf8") > MAX_MARKER_BYTES) continue;
    try {
      return parseCiIncident(payload);
    } catch {
      // Ignore malformed or foreign marker blocks and keep scanning.
    }
  }
  return null;
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  if (response.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error(`Response body exceeded ${maxBytes} bytes`);
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength))).toString("utf8");
  }
  const text = await response.text();
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw new Error(`Response body exceeded ${maxBytes} bytes`);
  }
  return text;
}

async function readBoundedWindow(
  response: Response,
  windowBytes: number,
  maxDownloadBytes: number,
): Promise<string> {
  if (windowBytes <= 0) {
    await response.body?.cancel().catch(() => {});
    return "";
  }
  if (response.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let bufferedBytes = 0;
    let downloaded = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        const remaining = maxDownloadBytes - downloaded;
        if (remaining <= 0) {
          await reader.cancel().catch(() => {});
          break;
        }
        const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
        downloaded += slice.byteLength;
        if (slice.byteLength >= windowBytes) {
          chunks.length = 0;
          chunks.push(Buffer.from(slice.subarray(slice.byteLength - windowBytes)));
          bufferedBytes = windowBytes;
        } else {
          const chunk = Buffer.from(slice);
          chunks.push(chunk);
          bufferedBytes += chunk.length;
          while (bufferedBytes > windowBytes && chunks.length > 0) {
            const overflow = bufferedBytes - windowBytes;
            const head = chunks[0]!;
            if (head.length <= overflow) {
              chunks.shift();
              bufferedBytes -= head.length;
            } else {
              chunks[0] = head.subarray(overflow);
              bufferedBytes -= overflow;
            }
          }
        }
        if (downloaded >= maxDownloadBytes) {
          await reader.cancel().catch(() => {});
          break;
        }
      }
    } finally {
      reader.releaseLock();
    }
    const tail = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, bufferedBytes);
    let start = 0;
    while (start < tail.length && (tail[start]! & 0xc0) === 0x80) start += 1;
    return tail.subarray(start).toString("utf8");
  }
  const raw = await response.text();
  return truncateUtf8Tail(raw, windowBytes);
}

function githubHeaders(token: string | undefined): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "@kontourai/plumb",
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

interface GitHubWorkflowRun {
  id: number;
  name?: string;
  path?: string;
  workflow_id?: number;
  event?: string;
  head_branch?: string | null;
  head_sha?: string;
  head_repository?: {
    full_name?: string;
  } | null;
  run_attempt?: number;
  html_url?: string;
  status?: string | null;
  conclusion?: string | null;
  created_at?: string;
  head_commit?: {
    id?: string;
    message?: string;
  } | null;
}

interface GitHubJobStep {
  name?: string;
  conclusion?: string | null;
}

interface GitHubJob {
  id: number;
  name?: string;
  conclusion?: string | null;
  steps?: GitHubJobStep[];
}

interface GitHubCompareCommit {
  sha?: string;
  commit?: {
    message?: string;
  };
}

interface GitHubCompareResponse {
  status?: string;
  ahead_by?: number;
  behind_by?: number;
  total_commits?: number;
  commits?: GitHubCompareCommit[];
}

function parseSameOriginNextLink(
  linkHeader: string | null,
  apiBaseUrl: string,
  currentUrl: string,
): string | null {
  if (!linkHeader) return null;
  let baseOrigin: string;
  try {
    baseOrigin = new URL(apiBaseUrl).origin;
  } catch {
    return null;
  }
  for (const part of linkHeader.split(",")) {
    const match = /<([^>]+)>;\s*rel="next"/.exec(part);
    if (!match?.[1]) continue;
    let nextUrl: URL;
    try {
      nextUrl = new URL(match[1], currentUrl);
    } catch {
      return null;
    }
    if ((nextUrl.protocol !== "https:" && nextUrl.protocol !== "http:") || nextUrl.origin !== baseOrigin) {
      return null;
    }
    return nextUrl.toString();
  }
  return null;
}

function isStrictAncestorCompare(compare: GitHubCompareResponse): boolean {
  return (
    compare.status === "ahead" &&
    typeof compare.behind_by === "number" &&
    compare.behind_by === 0 &&
    typeof compare.ahead_by === "number" &&
    compare.ahead_by > 0
  );
}

async function fetchGitHubJson<T>(
  fetchImpl: typeof globalThis.fetch,
  url: string,
  token: string | undefined,
  label: string,
): Promise<{ status: number; data?: T; headers: Headers }> {
  const response = await fetchImpl(url, { headers: githubHeaders(token) });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    return { status: response.status, headers: response.headers };
  }
  const text = await readBoundedText(response, MAX_API_JSON_BYTES);
  try {
    return { status: response.status, data: JSON.parse(text) as T, headers: response.headers };
  } catch {
    throw new Error(`GitHub API returned invalid JSON for ${label}`);
  }
}

async function fetchJobLogTail(
  fetchImpl: typeof globalThis.fetch,
  apiBaseUrl: string,
  repository: string,
  jobId: number,
  token: string | undefined,
  maxTailBytes: number,
): Promise<string> {
  if (maxTailBytes <= 0) return "";
  const url = `${apiBaseUrl}/repos/${repository}/actions/jobs/${jobId}/logs`;
  const response = await fetchImpl(url, {
    headers: githubHeaders(token),
    redirect: "manual",
  });

  let finalResponse = response;
  if (response.status >= 300 && response.status < 400) {
    const location = response.headers.get("location");
    await response.body?.cancel().catch(() => {});
    if (!location) return "";
    let redirectUrl: URL;
    let baseOrigin: string;
    try {
      redirectUrl = new URL(location, url);
      baseOrigin = new URL(apiBaseUrl).origin;
    } catch {
      return "";
    }
    if (redirectUrl.protocol !== "https:" && redirectUrl.protocol !== "http:") return "";
    const redirectHeaders: Record<string, string> = { "User-Agent": "@kontourai/plumb" };
    // Never forward the GitHub API token to a different origin.
    if (token && redirectUrl.origin === baseOrigin) {
      redirectHeaders.Authorization = `Bearer ${token}`;
    }
    finalResponse = await fetchImpl(redirectUrl.toString(), { headers: redirectHeaders });
  }

  if (!finalResponse.ok) {
    await finalResponse.body?.cancel().catch(() => {});
    return "";
  }
  const analysisWindowBytes = Math.max(maxTailBytes, MAX_LOG_ANALYSIS_WINDOW_BYTES);
  const rawWindow = await readBoundedWindow(finalResponse, analysisWindowBytes, MAX_LOG_DOWNLOAD_BYTES);
  const redacted = redactSecret(rawWindow, token);
  return extractFailedLogExcerpt(redacted, maxTailBytes);
}

export async function collectGitHubCiIncident(options: CollectGitHubCiIncidentOptions): Promise<CiIncident> {
  if (!options || typeof options !== "object") {
    throw new Error("collectGitHubCiIncident options must be an object");
  }
  const repository = assertRepository(options.repository);
  const runId = assertPositiveInteger(options.runId, "runId");
  const token = options.token?.trim() || undefined;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    throw new Error("fetch implementation is required");
  }
  const apiBaseUrl = assertHttpUrl(options.apiBaseUrl ?? "https://api.github.com", "apiBaseUrl").replace(/\/+$/, "");
  const maxLogTailBytes = options.maxLogTailBytes ?? DEFAULT_MAX_LOG_TAIL_BYTES;
  if (!Number.isSafeInteger(maxLogTailBytes) || maxLogTailBytes < 0 || maxLogTailBytes > MAX_LOG_TAIL_BYTES) {
    throw new Error(`maxLogTailBytes must be an integer between 0 and ${MAX_LOG_TAIL_BYTES}`);
  }
  const maxFailedJobs = options.maxFailedJobs ?? MAX_FAILED_JOBS;
  if (!Number.isSafeInteger(maxFailedJobs) || maxFailedJobs < 1 || maxFailedJobs > MAX_FAILED_JOBS) {
    throw new Error(`maxFailedJobs must be an integer between 1 and ${MAX_FAILED_JOBS}`);
  }
  const maxSuspectCommits = options.maxSuspectCommits ?? MAX_SUSPECT_COMMITS;
  if (!Number.isSafeInteger(maxSuspectCommits) || maxSuspectCommits < 1 || maxSuspectCommits > MAX_SUSPECT_COMMITS) {
    throw new Error(`maxSuspectCommits must be an integer between 1 and ${MAX_SUSPECT_COMMITS}`);
  }

  // 1. Fetch workflow run details.
  const runRes = await fetchGitHubJson<GitHubWorkflowRun>(
    fetchImpl,
    `${apiBaseUrl}/repos/${repository}/actions/runs/${runId}`,
    token,
    "workflow run",
  );
  if (!runRes.data) {
    throw new Error(`Failed to fetch workflow run ${runId} for ${repository} (HTTP ${runRes.status})`);
  }
  const run = runRes.data;
  const branch = assertSingleLineText(run.head_branch, "run.head_branch", MAX_SHORT_TEXT);
  const headSha = assertSha(run.head_sha, "run.head_sha");
  const workflowName = sanitizeTextForJson(run.name || "CI", MAX_SHORT_TEXT) || "CI";
  const workflowPath = sanitizeTextForJson(run.path || workflowName, MAX_PATH_TEXT) || workflowName;
  const runAttempt = typeof run.run_attempt === "number" && Number.isSafeInteger(run.run_attempt) && run.run_attempt >= 1
    ? run.run_attempt
    : 1;
  const runUrl = assertHttpUrl(
    run.html_url ?? `https://github.com/${repository}/actions/runs/${runId}`,
    "run.html_url",
  );

  // 2. Fetch failed jobs and bounded log tails.
  type JobsPage = { total_count?: number; jobs?: GitHubJob[] };
  const runsUrl = `${apiBaseUrl}/repos/${repository}/actions/runs/${runId}`;
  let jobsUrl = runAttempt > 1 ? `${runsUrl}/attempts/${runAttempt}/jobs?per_page=100` : `${runsUrl}/jobs?per_page=100`;
  let jobsRes = await fetchGitHubJson<JobsPage>(fetchImpl, jobsUrl, token, "workflow run jobs");
  let incomplete = false;
  if (runAttempt > 1 && jobsRes.status === 404) {
    incomplete = true;
    jobsUrl = `${runsUrl}/jobs?per_page=100`;
    jobsRes = await fetchGitHubJson<JobsPage>(fetchImpl, jobsUrl, token, "workflow run jobs");
  }
  if (!Array.isArray(jobsRes.data?.jobs)) {
    throw new Error(`Failed to fetch jobs for workflow run ${runId} (HTTP ${jobsRes.status})`);
  }
  const allJobs = [...jobsRes.data.jobs];
  const total = jobsRes.data.total_count;
  for (let page = 2; total !== undefined && allJobs.length < total && page <= 10; page++) {
    const next = await fetchGitHubJson<JobsPage>(fetchImpl, `${jobsUrl}&page=${page}`, token, "workflow run jobs");
    if (!Array.isArray(next.data?.jobs) || !next.data.jobs.length || next.data.total_count !== total) break;
    allJobs.push(...next.data.jobs);
  }
  const failures = allJobs.filter(job => typeof job.conclusion === "string" && FAILED_CONCLUSIONS.has(job.conclusion));
  const names = [...new Set(failures.map(job => sanitizeTextForJson(job.name || "", MAX_SHORT_TEXT)))];
  incomplete ||= total !== allJobs.length || new Set(allJobs.map(job => job.id)).size !== allJobs.length ||
    failures.length === 0 || names.length > 100 || names.some(name => !name) ||
    failures.some(job => job.name !== sanitizeTextForJson(job.name || "", MAX_SHORT_TEXT));
  const rawFailedJobs = failures.slice(0, maxFailedJobs);

  const failedJobs: CiFailedJob[] = [];
  for (const job of rawFailedJobs) {
    const failedSteps = (job.steps ?? [])
      .filter((step) => typeof step.conclusion === "string" && FAILED_CONCLUSIONS.has(step.conclusion))
      .map((step) => sanitizeTextForJson(step.name || "unnamed step", MAX_SHORT_TEXT))
      .filter(Boolean)
      .slice(0, MAX_FAILED_STEPS_PER_JOB);
    const logTail = await fetchJobLogTail(fetchImpl, apiBaseUrl, repository, job.id, token, maxLogTailBytes);
    failedJobs.push({
      id: job.id,
      name: sanitizeTextForJson(job.name || `job-${job.id}`, MAX_SHORT_TEXT),
      conclusion: sanitizeTextForJson(job.conclusion || "failure", 64),
      failedSteps,
      logTail,
    });
  }

  // 3. Find the most recent preceding successful run on the same workflow, branch,
  // and event whose head SHA is proven to be a strict Git ancestor of headSha.
  // Fail closed (lastGreenSha = null) whenever chronology, metadata, or ancestry
  // cannot be proven.
  let lastGreenSha: string | null = null;
  let matchedCompare: GitHubCompareResponse | undefined;
  const runEvent = typeof run.event === "string" ? run.event.trim() : "";
  const runCreatedMs = typeof run.created_at === "string" ? Date.parse(run.created_at) : Number.NaN;
  const hasWorkflowId =
    typeof run.workflow_id === "number" && Number.isSafeInteger(run.workflow_id) && run.workflow_id > 0;
  const expectedHeadRepo = (
    typeof run.head_repository?.full_name === "string" && run.head_repository.full_name.trim()
      ? run.head_repository.full_name.trim()
      : repository
  ).toLowerCase();

  if (runEvent && Number.isFinite(runCreatedMs)) {
    const createdCutoff = new Date(Math.ceil(runCreatedMs / 1000) * 1000)
      .toISOString()
      .replace(/\.\d{3}Z$/, "Z");
    const query = new URLSearchParams({
      branch,
      event: runEvent,
      status: "success",
      created: `<=${createdCutoff}`,
      per_page: "100",
    });
    const basePath = hasWorkflowId
      ? `${apiBaseUrl}/repos/${repository}/actions/workflows/${run.workflow_id}/runs`
      : `${apiBaseUrl}/repos/${repository}/actions/runs`;
    let nextUrl: string | null = `${basePath}?${query.toString()}`;
    const checkedShas = new Set<string>();
    let compareProbes = 0;

    for (let page = 0; page < MAX_GREEN_RUN_PAGES && nextUrl && !lastGreenSha; page += 1) {
      const currentUrl = nextUrl;
      const greenRes = await fetchGitHubJson<{ workflow_runs?: GitHubWorkflowRun[] }>(
        fetchImpl,
        currentUrl,
        token,
        "previous green runs",
      );
      if (!greenRes.data || !Array.isArray(greenRes.data.workflow_runs)) break;

      const pageCandidates: Array<{ id: number; sha: string; createdMs: number }> = [];
      for (const candidate of greenRes.data.workflow_runs) {
        if (!candidate || typeof candidate !== "object") continue;
        if (typeof candidate.id !== "number" || !Number.isSafeInteger(candidate.id) || candidate.id >= runId) {
          continue;
        }
        if (candidate.status !== "completed" || candidate.conclusion !== "success") continue;
        if (candidate.event !== runEvent) continue;
        if (candidate.head_branch !== branch) continue;
        if (candidate.head_repository !== undefined) {
          const candidateRepo =
            typeof candidate.head_repository?.full_name === "string"
              ? candidate.head_repository.full_name.trim().toLowerCase()
              : "";
          if (candidateRepo !== expectedHeadRepo) continue;
        }
        if (hasWorkflowId) {
          if (candidate.workflow_id !== undefined && candidate.workflow_id !== run.workflow_id) continue;
        } else {
          const sameWorkflow = run.path
            ? candidate.path === workflowPath
            : (candidate.path && candidate.path === workflowPath) ||
              (candidate.name && candidate.name === workflowName);
          if (!sameWorkflow) continue;
        }
        if (typeof candidate.head_sha !== "string" || !SHA_PATTERN.test(candidate.head_sha)) continue;
        const candidateSha = candidate.head_sha.toLowerCase();
        if (candidateSha === headSha) continue;
        const candidateCreatedMs =
          typeof candidate.created_at === "string" ? Date.parse(candidate.created_at) : Number.NaN;
        if (!Number.isFinite(candidateCreatedMs) || candidateCreatedMs > runCreatedMs) continue;
        pageCandidates.push({ id: candidate.id, sha: candidateSha, createdMs: candidateCreatedMs });
      }

      pageCandidates.sort((a, b) => b.createdMs - a.createdMs || b.id - a.id);

      for (const candidate of pageCandidates) {
        if (checkedShas.has(candidate.sha)) continue;
        if (compareProbes >= MAX_COMPARE_PROBES) break;
        checkedShas.add(candidate.sha);
        compareProbes += 1;

        const compareRes = await fetchGitHubJson<GitHubCompareResponse>(
          fetchImpl,
          `${apiBaseUrl}/repos/${repository}/compare/${candidate.sha}...${headSha}`,
          token,
          "commit compare",
        );
        if (compareRes.data && isStrictAncestorCompare(compareRes.data)) {
          lastGreenSha = candidate.sha;
          matchedCompare = compareRes.data;
          break;
        }
      }

      if (lastGreenSha || compareProbes >= MAX_COMPARE_PROBES || greenRes.data.workflow_runs.length === 0) {
        break;
      }
      nextUrl = parseSameOriginNextLink(greenRes.headers.get("link"), apiBaseUrl, currentUrl);
    }
  }

  // 4. Collect suspect commits & PR numbers from the verified compare response,
  // or fall back to head_commit when no preceding green run could be proven.
  const suspectCommits: CiSuspectCommit[] = [];
  if (lastGreenSha && matchedCompare?.commits) {
    const commits = matchedCompare.commits.slice(-maxSuspectCommits);
    for (const item of commits) {
      if (typeof item.sha !== "string" || !SHA_PATTERN.test(item.sha)) continue;
      const firstLine = (item.commit?.message ?? "").split(/\r?\n/, 1)[0] ?? "";
      const subject = sanitizeTextForJson(firstLine || "(no commit message)", MAX_SHORT_TEXT);
      const prNumber = extractPrNumber(subject);
      suspectCommits.push(
        prNumber !== undefined
          ? { sha: item.sha.toLowerCase(), subject, prNumber }
          : { sha: item.sha.toLowerCase(), subject },
      );
    }
  } else if (!lastGreenSha && run.head_commit?.id && SHA_PATTERN.test(run.head_commit.id)) {
    const firstLine = (run.head_commit.message ?? "").split(/\r?\n/, 1)[0] ?? "";
    const subject = sanitizeTextForJson(firstLine || "(no commit message)", MAX_SHORT_TEXT);
    const prNumber = extractPrNumber(subject);
    suspectCommits.push(
      prNumber !== undefined
        ? { sha: run.head_commit.id.toLowerCase(), subject, prNumber }
        : { sha: run.head_commit.id.toLowerCase(), subject },
    );
  }

  return createCiIncident({
    repository,
    branch,
    headSha,
    lastGreenSha,
    workflowName,
    workflowPath,
    runId,
    runAttempt,
    runUrl,
    ...(incomplete ? {recoveryEvidenceIncomplete: true as const} : {}),
    ...(failures.length > maxFailedJobs ? { recoveryJobNames: names.filter(Boolean).slice(0,100) } : {}),
    failedJobs,
    suspectCommits,
    createdAt: options.createdAt ?? run.created_at ?? new Date().toISOString(),
    episodeKey: options.episodeKey,
    maxLogTailBytes,
  });
}
