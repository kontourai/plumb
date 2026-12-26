import { setTimeout as delay } from "node:timers/promises";
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import type { FindingOutcome } from "./confirm.js";
import {
  encodeMarkerJson,
  extractCiIncidentFromText,
  formatCiIncidentMarker,
  parseCiIncident,
  type CiIncident,
} from "./incident.js";

export const DEFAULT_LEASE_TTL_SECONDS = 1_800;
export const MAX_LEASE_TTL_SECONDS = 86_400;
export const DEFAULT_INCIDENT_COOLDOWN_SECONDS = 21_600;
export const DEFAULT_INCIDENT_DAILY_CAP = 8;
export const DEFAULT_INCIDENT_DEDUP_SECONDS = 86_400;
export const DEFAULT_GITHUB_INCIDENT_LABEL = "plumb:ci-incident";
export const DEFAULT_TRUSTED_GITHUB_AUTHOR_ASSOCIATIONS = Object.freeze([
  "OWNER",
  "MEMBER",
  "COLLABORATOR",
] as const);
export const DEFAULT_TRUSTED_GITHUB_ACTORS = Object.freeze([
  "github-actions[bot]",
] as const);

const MAX_SHORT_TEXT = 256;
const MAX_SUMMARY_BYTES = 4_096;
const MAX_COMMENT_MARKER_BYTES = 8_192;
const MAX_API_JSON_BYTES = 4 * 1024 * 1024;
const MAX_COMMENT_PAGES = 10;
const MAX_ISSUE_PAGES = 10;
const MUTEX_STALE_MS = 30_000;
const MUTEX_RETRY_ATTEMPTS = 25;
const REPO_PATTERN = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const SHA_PATTERN = /^[0-9a-fA-F]{7,64}$/;

const EPISODE_MARKER_PREFIX = "<!-- plumb:episode/v1 ";
const LEASE_MARKER_PREFIX = "<!-- plumb:lease/v1 ";
const OUTCOME_MARKER_PREFIX = "<!-- plumb:outcome/v1 ";
const MARKER_SUFFIX = " -->";

const VALID_OUTCOME_KINDS = new Set<IncidentOutcomeKind>([
  "verified-green",
  "fix-proposed",
  "not-reproduced",
  "inconclusive",
  "failed",
  "suppressed",
]);

const VALID_FINDING_OUTCOMES = new Set<FindingOutcome>([
  "reproduced",
  "not-reproduced",
  "inconclusive",
]);

export type WorkerKind = "github-actions" | "station" | "local" | (string & {});

export interface IncidentLease {
  readonly episodeKey: string;
  readonly workerId: string;
  readonly workerKind: string;
  readonly claimedAt: string;
  readonly expiresAt: string;
  readonly leaseToken: string;
}

export interface ClaimLeaseRequest {
  /** GitHub workers can bind to an existing tracker and prohibit creation. */
  readonly expectedIssueNumber?: number;
  readonly incident?: CiIncident;
  readonly episodeKey: string;
  readonly workerId: string;
  readonly workerKind: string;
  readonly ttlSeconds: number;
  readonly now?: Date;
}

export type LeaseClaimResult =
  | { readonly acquired: true; readonly lease: IncidentLease }
  | {
      readonly acquired: false;
      readonly reason: "already-claimed" | "conflict" | "already-resolved";
      readonly holder?: IncidentLease;
    };

export interface LeaseHeartbeatRequest {
  readonly episodeKey: string;
  readonly leaseToken: string;
  readonly ttlSeconds: number;
  readonly now?: Date;
}

export type LeaseHeartbeatResult =
  | { readonly renewed: true; readonly lease: IncidentLease }
  | { readonly renewed: false; readonly reason: "not-found" | "token-mismatch" | "expired" };

export interface LeaseReleaseRequest {
  readonly episodeKey: string;
  readonly leaseToken: string;
  readonly reason?: string;
  readonly now?: Date;
}

export type LeaseReleaseResult =
  | { readonly released: true }
  | { readonly released: false; readonly reason: "not-found" | "token-mismatch" };

export type IncidentOutcomeKind =
  | "verified-green"
  | "fix-proposed"
  | "not-reproduced"
  | "inconclusive"
  | "failed"
  | "suppressed";

export interface IncidentOutcome {
  readonly kind: IncidentOutcomeKind;
  readonly summary: string;
  readonly prUrl?: string;
  readonly fixSha?: string;
  readonly recordedAt: string;
  readonly workerId?: string;
}

export interface RecordOutcomeRequest {
  readonly episodeKey: string;
  readonly leaseToken?: string;
  readonly outcome: Omit<IncidentOutcome, "recordedAt"> & { readonly recordedAt?: string };
  readonly closeIssue?: boolean;
  readonly now?: Date;
}

export interface IncidentLeaseStatus {
  readonly episodeKey: string;
  readonly state: "unclaimed" | "claimed" | "expired" | "resolved";
  readonly lease?: IncidentLease;
  readonly outcome?: IncidentOutcome;
  readonly issueNumber?: number;
  readonly issueUrl?: string;
}

export interface IncidentLeaseStore {
  claim(request: ClaimLeaseRequest): Promise<LeaseClaimResult>;
  heartbeat(request: LeaseHeartbeatRequest): Promise<LeaseHeartbeatResult>;
  release(request: LeaseReleaseRequest): Promise<LeaseReleaseResult>;
  status(episodeKey: string, now?: Date): Promise<IncidentLeaseStatus>;
  recordOutcome(request: RecordOutcomeRequest): Promise<IncidentOutcome>;
}

export interface InMemoryIncidentLeaseStoreOptions {
  readonly now?: () => Date;
  readonly generateToken?: () => string;
}

export interface FileIncidentLeaseStoreOptions {
  readonly directory: string;
  readonly now?: () => Date;
  readonly generateToken?: () => string;
}

export interface GitHubIssueLeaseStoreOptions {
  readonly repository: string;
  readonly token: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly apiBaseUrl?: string;
  readonly label?: string;
  /** Explicit verifier logins, in addition to general trust. Defaults to GitHub Actions. */
  readonly recoveryActors?: readonly string[];
  readonly trustedActors?: readonly string[];
  readonly trustedAuthorAssociations?: readonly string[];
  readonly now?: () => Date;
  readonly generateToken?: () => string;
}

export interface IncidentGuardConfig {
  readonly stateDir?: string;
  readonly cooldownSeconds?: number;
  readonly dailyCap?: number;
  readonly dedupWindowSeconds?: number;
}

export interface IncidentGuardState {
  readonly dedup: Map<string, number>;
  readonly cooldown: Map<string, number>;
  readonly dailyCounts: Map<string, number>;
}

export interface IncidentConfirmResult {
  readonly outcome: FindingOutcome;
  readonly reason?: string;
  readonly detail?: string;
}

export interface IncidentExecutorResult {
  readonly outcome: IncidentOutcomeKind;
  readonly summary: string;
  readonly prUrl?: string;
  readonly fixSha?: string;
  readonly closeIssue?: boolean;
}

export interface IncidentFallbackContext {
  readonly reason: "claim-window-expired" | "executor-failed";
  readonly error?: string;
  readonly lease?: IncidentLease;
  readonly holder?: IncidentLease;
}

export interface EscalateCiIncidentOptions {
  readonly leaseStore: IncidentLeaseStore;
  readonly workerId: string;
  readonly workerKind: string;
  readonly ttlSeconds?: number;
  readonly guards?: IncidentGuardConfig;
  readonly guardState?: IncidentGuardState;
  readonly confirm?: (incident: CiIncident) => Promise<IncidentConfirmResult> | IncidentConfirmResult;
  readonly executor?: (
    incident: CiIncident,
    lease: IncidentLease,
  ) => Promise<IncidentExecutorResult> | IncidentExecutorResult;
  readonly fallback?: (
    incident: CiIncident,
    context: IncidentFallbackContext,
  ) => Promise<IncidentExecutorResult> | IncidentExecutorResult;
  readonly claimWaitMs?: number;
  readonly claimPollIntervalMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => Date;
  readonly recordOutcome?: boolean;
}

export type CiIncidentEscalationStatus =
  | "suppressed"
  | "not-reproduced"
  | "inconclusive"
  | "claimed-by-other"
  | "executed"
  | "fallback-executed"
  | "failed";

export interface CiIncidentEscalationResult {
  readonly status: CiIncidentEscalationStatus;
  readonly episodeKey: string;
  readonly incidentId: string;
  readonly reason?: string;
  readonly confirm?: IncidentConfirmResult;
  readonly lease?: IncidentLease;
  readonly holder?: IncidentLease;
  readonly outcome?: IncidentOutcome;
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

function assertSingleLine(value: unknown, field: string, maxLength = MAX_SHORT_TEXT): string {
  if (typeof value !== "string") throw new Error(`${field} must be a string`);
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength || /[\0\r\n]/.test(trimmed)) {
    throw new Error(`${field} must be a non-empty single-line string of at most ${maxLength} characters`);
  }
  return trimmed;
}

function assertTtlSeconds(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > MAX_LEASE_TTL_SECONDS) {
    throw new Error(`ttlSeconds must be an integer between 1 and ${MAX_LEASE_TTL_SECONDS}`);
  }
  return value;
}

function assertNonNegativeInt(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${field} must be a non-negative integer`);
  }
  return value;
}

function assertRepository(value: unknown): string {
  const repository = assertSingleLine(value, "repository", MAX_SHORT_TEXT);
  if (!REPO_PATTERN.test(repository)) {
    throw new Error(`repository must be in "owner/repo" format, got ${JSON.stringify(repository)}`);
  }
  const [owner, repo] = repository.split("/");
  if (owner === "." || owner === ".." || repo === "." || repo === "..") {
    throw new Error(`repository contains invalid path segment: ${JSON.stringify(repository)}`);
  }
  return repository;
}

function assertHttpUrl(value: unknown, field: string): string {
  const raw = assertSingleLine(value, field, 1_024);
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

function defaultGenerateToken(): string {
  return randomBytes(16).toString("hex");
}

function buildOutcome(
  input: Omit<IncidentOutcome, "recordedAt"> & { readonly recordedAt?: string },
  now: Date,
): IncidentOutcome {
  if (!input || typeof input !== "object") throw new Error("outcome must be an object");
  if (!VALID_OUTCOME_KINDS.has(input.kind)) {
    throw new Error(`Invalid incident outcome kind: ${JSON.stringify(input.kind)}`);
  }
  if (typeof input.summary !== "string" || input.summary.includes("\0")) {
    throw new Error("outcome.summary must be a string without NUL bytes");
  }
  let summary = input.summary.trim();
  if (!summary) throw new Error("outcome.summary must be non-empty");
  if (Buffer.byteLength(summary, "utf8") > MAX_SUMMARY_BYTES) {
    summary = Buffer.from(summary, "utf8").subarray(0, MAX_SUMMARY_BYTES).toString("utf8");
  }
  const recordedAtRaw = input.recordedAt ?? now.toISOString();
  const millis = Date.parse(recordedAtRaw);
  if (!Number.isFinite(millis)) throw new Error("outcome.recordedAt must be a valid ISO-8601 timestamp");
  const recordedAt = new Date(millis).toISOString();
  const result: {
    kind: IncidentOutcomeKind;
    summary: string;
    prUrl?: string;
    fixSha?: string;
    recordedAt: string;
    workerId?: string;
  } = { kind: input.kind, summary, recordedAt };
  if (input.prUrl !== undefined) result.prUrl = assertHttpUrl(input.prUrl, "outcome.prUrl");
  if (input.fixSha !== undefined) {
    if (typeof input.fixSha !== "string" || !SHA_PATTERN.test(input.fixSha)) {
      throw new Error("outcome.fixSha must be a 7-64 character hexadecimal Git SHA");
    }
    result.fixSha = input.fixSha.toLowerCase();
  }
  if (input.workerId !== undefined) result.workerId = assertSingleLine(input.workerId, "outcome.workerId");
  return deepFreeze(result);
}

function buildLease(params: {
  episodeKey: string;
  workerId: string;
  workerKind: string;
  claimedAt: string;
  expiresAt: string;
  leaseToken: string;
}): IncidentLease {
  return deepFreeze({
    episodeKey: assertSingleLine(params.episodeKey, "episodeKey"),
    workerId: assertSingleLine(params.workerId, "workerId"),
    workerKind: assertSingleLine(params.workerKind, "workerKind"),
    claimedAt: new Date(Date.parse(params.claimedAt)).toISOString(),
    expiresAt: new Date(Date.parse(params.expiresAt)).toISOString(),
    leaseToken: assertSingleLine(params.leaseToken, "leaseToken"),
  });
}

function isLeaseActive(lease: IncidentLease | undefined, nowMs: number): lease is IncidentLease {
  return lease !== undefined && Date.parse(lease.expiresAt) > nowMs;
}

function encodeStateSlug(key: string): string {
  const maxEncodedLength = 100;
  const truncatedPrefixLength = 70;
  let encoded = "";
  for (const byte of Buffer.from(key, "utf8")) {
    const isKept = (byte >= 0x61 && byte <= 0x7a) || (byte >= 0x30 && byte <= 0x39);
    encoded += isKept ? String.fromCharCode(byte) : `_${byte.toString(16).padStart(2, "0")}`;
  }
  if (encoded.length <= maxEncodedLength) return encoded;
  const digest = createHash("sha256").update(key, "utf8").digest("hex").slice(0, 24);
  return `${encoded.slice(0, truncatedPrefixLength)}-${digest}`;
}

interface StoredEpisodeRecord {
  incident?: CiIncident;
  lease?: IncidentLease;
  outcome?: IncidentOutcome;
}

export class InMemoryIncidentLeaseStore implements IncidentLeaseStore {
  private readonly records = new Map<string, StoredEpisodeRecord>();
  private readonly nowFn: () => Date;
  private readonly generateToken: () => string;

  constructor(options: InMemoryIncidentLeaseStoreOptions = {}) {
    this.nowFn = options.now ?? (() => new Date());
    this.generateToken = options.generateToken ?? defaultGenerateToken;
  }

  async claim(request: ClaimLeaseRequest): Promise<LeaseClaimResult> {
    const episodeKey = assertSingleLine(request.episodeKey, "episodeKey");
    const workerId = assertSingleLine(request.workerId, "workerId");
    const workerKind = assertSingleLine(request.workerKind, "workerKind");
    const ttlSeconds = assertTtlSeconds(request.ttlSeconds);
    const incident = request.incident ? parseCiIncident(request.incident) : undefined;
    if (incident && incident.episodeKey !== episodeKey) {
      throw new Error(`incident.episodeKey ${JSON.stringify(incident.episodeKey)} does not match episodeKey ${JSON.stringify(episodeKey)}`);
    }
    const now = request.now ?? this.nowFn();
    const nowMs = now.getTime();
    const record = this.records.get(episodeKey) ?? {};

    if (record.outcome?.kind === "verified-green") {
      return deepFreeze({ acquired: false, reason: "already-resolved" });
    }
    if (isLeaseActive(record.lease, nowMs)) {
      return deepFreeze({ acquired: false, reason: "already-claimed", holder: record.lease });
    }
    const lease = buildLease({
      episodeKey,
      workerId,
      workerKind,
      claimedAt: now.toISOString(),
      expiresAt: new Date(nowMs + ttlSeconds * 1000).toISOString(),
      leaseToken: this.generateToken(),
    });
    this.records.set(episodeKey, {
      incident: incident ?? record.incident,
      lease,
      outcome: record.outcome,
    });
    return deepFreeze({ acquired: true, lease });
  }

  async heartbeat(request: LeaseHeartbeatRequest): Promise<LeaseHeartbeatResult> {
    const episodeKey = assertSingleLine(request.episodeKey, "episodeKey");
    const leaseToken = assertSingleLine(request.leaseToken, "leaseToken");
    const ttlSeconds = assertTtlSeconds(request.ttlSeconds);
    const now = request.now ?? this.nowFn();
    const nowMs = now.getTime();
    const record = this.records.get(episodeKey);

    if (!record?.lease) {
      return deepFreeze({ renewed: false, reason: "not-found" });
    }
    if (record.lease.leaseToken !== leaseToken) {
      return deepFreeze({ renewed: false, reason: "token-mismatch" });
    }
    if (!isLeaseActive(record.lease, nowMs)) {
      return deepFreeze({ renewed: false, reason: "expired" });
    }
    const renewedLease = buildLease({
      ...record.lease,
      expiresAt: new Date(nowMs + ttlSeconds * 1000).toISOString(),
    });
    this.records.set(episodeKey, { ...record, lease: renewedLease });
    return deepFreeze({ renewed: true, lease: renewedLease });
  }

  async release(request: LeaseReleaseRequest): Promise<LeaseReleaseResult> {
    const episodeKey = assertSingleLine(request.episodeKey, "episodeKey");
    const leaseToken = assertSingleLine(request.leaseToken, "leaseToken");
    const record = this.records.get(episodeKey);

    if (!record?.lease) {
      return deepFreeze({ released: false, reason: "not-found" });
    }
    if (record.lease.leaseToken !== leaseToken) {
      return deepFreeze({ released: false, reason: "token-mismatch" });
    }
    this.records.set(episodeKey, { incident: record.incident, outcome: record.outcome });
    return deepFreeze({ released: true });
  }

  async status(episodeKeyInput: string, nowInput?: Date): Promise<IncidentLeaseStatus> {
    const episodeKey = assertSingleLine(episodeKeyInput, "episodeKey");
    const now = nowInput ?? this.nowFn();
    const nowMs = now.getTime();
    const record = this.records.get(episodeKey);
    if (!record) return deepFreeze({ episodeKey, state: "unclaimed" });
    if (record.outcome?.kind === "verified-green") {
      return deepFreeze({ episodeKey, state: "resolved", outcome: record.outcome });
    }
    if (record.lease) {
      return deepFreeze({
        episodeKey,
        state: isLeaseActive(record.lease, nowMs) ? "claimed" : "expired",
        lease: record.lease,
        ...(record.outcome ? { outcome: record.outcome } : {}),
      });
    }
    return deepFreeze({
      episodeKey,
      state: "unclaimed",
      ...(record.outcome ? { outcome: record.outcome } : {}),
    });
  }

  async recordOutcome(request: RecordOutcomeRequest): Promise<IncidentOutcome> {
    const episodeKey = assertSingleLine(request.episodeKey, "episodeKey");
    const now = request.now ?? this.nowFn();
    const nowMs = now.getTime();
    const record = this.records.get(episodeKey) ?? {};
    if (
      request.leaseToken !== undefined &&
      isLeaseActive(record.lease, nowMs) &&
      record.lease.leaseToken !== request.leaseToken
    ) {
      throw new Error(`Lease token mismatch while recording outcome for ${episodeKey}`);
    }
    const outcome = buildOutcome(request.outcome, now);
    const keepLease =
      outcome.kind !== "verified-green" &&
      record.lease &&
      record.lease.leaseToken !== request.leaseToken &&
      isLeaseActive(record.lease, nowMs)
        ? record.lease
        : undefined;
    this.records.set(episodeKey, {
      incident: record.incident,
      lease: keepLease,
      outcome,
    });
    return outcome;
  }
}

export class FileIncidentLeaseStore implements IncidentLeaseStore {
  private readonly directory: string;
  private readonly nowFn: () => Date;
  private readonly generateToken: () => string;

  constructor(options: FileIncidentLeaseStoreOptions) {
    if (!options || typeof options !== "object") {
      throw new Error("FileIncidentLeaseStore options must be an object");
    }
    this.directory = assertSingleLine(options.directory, "directory", 1_024);
    this.nowFn = options.now ?? (() => new Date());
    this.generateToken = options.generateToken ?? defaultGenerateToken;
  }

  private pathsFor(episodeKey: string): { statePath: string; mutexPath: string } {
    const slug = encodeStateSlug(episodeKey);
    return {
      statePath: path.join(this.directory, `lease-state-${slug}.json`),
      mutexPath: path.join(this.directory, `lease-mutex-${slug}.lock`),
    };
  }

  private readRecord(statePath: string): StoredEpisodeRecord {
    if (!existsSync(statePath)) return {};
    const raw = readFileSync(statePath, "utf8");
    const parsed = JSON.parse(raw) as StoredEpisodeRecord;
    const record: StoredEpisodeRecord = {};
    if (parsed.incident) record.incident = parseCiIncident(parsed.incident);
    if (parsed.lease) record.lease = buildLease(parsed.lease);
    if (parsed.outcome) record.outcome = buildOutcome(parsed.outcome, new Date(parsed.outcome.recordedAt));
    return record;
  }

  private writeRecord(statePath: string, record: StoredEpisodeRecord): void {
    const tmpPath = `${statePath}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`;
    writeFileSync(tmpPath, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmpPath, statePath);
  }

  private acquireMutex(mutexPath: string, token: string, nowMs: number): boolean {
    for (let attempt = 0; attempt < MUTEX_RETRY_ATTEMPTS; attempt += 1) {
      try {
        const fd = openSync(mutexPath, "wx", 0o600);
        try {
          writeSync(fd, token);
        } finally {
          closeSync(fd);
        }
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        try {
          const stat = statSync(mutexPath);
          if (nowMs - stat.mtimeMs > MUTEX_STALE_MS) {
            try {
              unlinkSync(mutexPath);
            } catch {
              // Another process may have already removed it.
            }
            continue;
          }
        } catch (statError) {
          if ((statError as NodeJS.ErrnoException).code === "ENOENT") continue;
          throw statError;
        }
        return false;
      }
    }
    return false;
  }

  private releaseMutex(mutexPath: string, token: string): void {
    try {
      if (readFileSync(mutexPath, "utf8") === token) unlinkSync(mutexPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  private withMutex<T>(episodeKey: string, nowMs: number, fn: (statePath: string) => T): { acquired: true; value: T } | { acquired: false } {
    mkdirSync(this.directory, { recursive: true });
    const { statePath, mutexPath } = this.pathsFor(episodeKey);
    const mutexToken = `${process.pid}:${nowMs}:${randomBytes(6).toString("hex")}`;
    if (!this.acquireMutex(mutexPath, mutexToken, nowMs)) {
      return { acquired: false };
    }
    try {
      return { acquired: true, value: fn(statePath) };
    } finally {
      this.releaseMutex(mutexPath, mutexToken);
    }
  }

  async claim(request: ClaimLeaseRequest): Promise<LeaseClaimResult> {
    const episodeKey = assertSingleLine(request.episodeKey, "episodeKey");
    const workerId = assertSingleLine(request.workerId, "workerId");
    const workerKind = assertSingleLine(request.workerKind, "workerKind");
    const ttlSeconds = assertTtlSeconds(request.ttlSeconds);
    const incident = request.incident ? parseCiIncident(request.incident) : undefined;
    if (incident && incident.episodeKey !== episodeKey) {
      throw new Error(`incident.episodeKey ${JSON.stringify(incident.episodeKey)} does not match episodeKey ${JSON.stringify(episodeKey)}`);
    }
    const now = request.now ?? this.nowFn();
    const nowMs = now.getTime();

    const locked = this.withMutex<LeaseClaimResult>(episodeKey, nowMs, (statePath) => {
      const record = this.readRecord(statePath);
      if (record.outcome?.kind === "verified-green") {
        return deepFreeze({ acquired: false, reason: "already-resolved" });
      }
      if (isLeaseActive(record.lease, nowMs)) {
        return deepFreeze({ acquired: false, reason: "already-claimed", holder: record.lease });
      }
      const lease = buildLease({
        episodeKey,
        workerId,
        workerKind,
        claimedAt: now.toISOString(),
        expiresAt: new Date(nowMs + ttlSeconds * 1000).toISOString(),
        leaseToken: this.generateToken(),
      });
      this.writeRecord(statePath, {
        incident: incident ?? record.incident,
        lease,
        outcome: record.outcome,
      });
      return deepFreeze({ acquired: true, lease });
    });

    if (!locked.acquired) {
      return deepFreeze({ acquired: false, reason: "conflict" });
    }
    return locked.value;
  }

  async heartbeat(request: LeaseHeartbeatRequest): Promise<LeaseHeartbeatResult> {
    const episodeKey = assertSingleLine(request.episodeKey, "episodeKey");
    const leaseToken = assertSingleLine(request.leaseToken, "leaseToken");
    const ttlSeconds = assertTtlSeconds(request.ttlSeconds);
    const now = request.now ?? this.nowFn();
    const nowMs = now.getTime();

    const locked = this.withMutex<LeaseHeartbeatResult>(episodeKey, nowMs, (statePath) => {
      const record = this.readRecord(statePath);
      if (!record.lease) return deepFreeze({ renewed: false, reason: "not-found" });
      if (record.lease.leaseToken !== leaseToken) return deepFreeze({ renewed: false, reason: "token-mismatch" });
      if (!isLeaseActive(record.lease, nowMs)) return deepFreeze({ renewed: false, reason: "expired" });
      const renewedLease = buildLease({
        ...record.lease,
        expiresAt: new Date(nowMs + ttlSeconds * 1000).toISOString(),
      });
      this.writeRecord(statePath, { ...record, lease: renewedLease });
      return deepFreeze({ renewed: true, lease: renewedLease });
    });

    if (!locked.acquired) {
      return deepFreeze({ renewed: false, reason: "token-mismatch" });
    }
    return locked.value;
  }

  async release(request: LeaseReleaseRequest): Promise<LeaseReleaseResult> {
    const episodeKey = assertSingleLine(request.episodeKey, "episodeKey");
    const leaseToken = assertSingleLine(request.leaseToken, "leaseToken");
    const now = request.now ?? this.nowFn();

    const locked = this.withMutex<LeaseReleaseResult>(episodeKey, now.getTime(), (statePath) => {
      const record = this.readRecord(statePath);
      if (!record.lease) return deepFreeze({ released: false, reason: "not-found" });
      if (record.lease.leaseToken !== leaseToken) return deepFreeze({ released: false, reason: "token-mismatch" });
      this.writeRecord(statePath, { incident: record.incident, outcome: record.outcome });
      return deepFreeze({ released: true });
    });

    if (!locked.acquired) {
      return deepFreeze({ released: false, reason: "token-mismatch" });
    }
    return locked.value;
  }

  async status(episodeKeyInput: string, nowInput?: Date): Promise<IncidentLeaseStatus> {
    const episodeKey = assertSingleLine(episodeKeyInput, "episodeKey");
    const now = nowInput ?? this.nowFn();
    const nowMs = now.getTime();
    const { statePath } = this.pathsFor(episodeKey);
    const record = this.readRecord(statePath);
    if (!record.lease && !record.outcome) return deepFreeze({ episodeKey, state: "unclaimed" });
    if (record.outcome?.kind === "verified-green") {
      return deepFreeze({ episodeKey, state: "resolved", outcome: record.outcome });
    }
    if (record.lease) {
      return deepFreeze({
        episodeKey,
        state: isLeaseActive(record.lease, nowMs) ? "claimed" : "expired",
        lease: record.lease,
        ...(record.outcome ? { outcome: record.outcome } : {}),
      });
    }
    return deepFreeze({
      episodeKey,
      state: "unclaimed",
      ...(record.outcome ? { outcome: record.outcome } : {}),
    });
  }

  async recordOutcome(request: RecordOutcomeRequest): Promise<IncidentOutcome> {
    const episodeKey = assertSingleLine(request.episodeKey, "episodeKey");
    const now = request.now ?? this.nowFn();
    const nowMs = now.getTime();

    const locked = this.withMutex<IncidentOutcome>(episodeKey, nowMs, (statePath) => {
      const record = this.readRecord(statePath);
      if (
        request.leaseToken !== undefined &&
        isLeaseActive(record.lease, nowMs) &&
        record.lease.leaseToken !== request.leaseToken
      ) {
        throw new Error(`Lease token mismatch while recording outcome for ${episodeKey}`);
      }
      const outcome = buildOutcome(request.outcome, now);
      const keepLease =
        outcome.kind !== "verified-green" &&
        record.lease &&
        record.lease.leaseToken !== request.leaseToken &&
        isLeaseActive(record.lease, nowMs)
          ? record.lease
          : undefined;
      this.writeRecord(statePath, {
        incident: record.incident,
        lease: keepLease,
        outcome,
      });
      return outcome;
    });

    if (!locked.acquired) {
      throw new Error(`Could not acquire file lock to record outcome for ${episodeKey}`);
    }
    return locked.value;
  }
}

interface GitHubActor {
  login?: string;
  type?: string;
}

interface GitHubAppInfo {
  slug?: string;
  name?: string;
}

interface GitHubIssue {
  number: number;
  state: "open" | "closed";
  title?: string;
  body?: string | null;
  html_url?: string;
  pull_request?: unknown;
  user?: GitHubActor | null;
  author_association?: string | null;
  performed_via_github_app?: GitHubAppInfo | null;
}

interface GitHubComment {
  id: number;
  body?: string | null;
  created_at?: string;
  user?: GitHubActor | null;
  author_association?: string | null;
  performed_via_github_app?: GitHubAppInfo | null;
}

interface GitHubActorTrustPolicy {
  readonly recoveryActors: ReadonlySet<string>;
  readonly trustedActors: ReadonlySet<string>;
  readonly trustedAuthorAssociations: ReadonlySet<string>;
}

interface LeaseMarkerPayload {
  action: "claim" | "heartbeat" | "release";
  episodeKey: string;
  workerId: string;
  workerKind: string;
  claimedAt: string;
  expiresAt: string;
  leaseToken: string;
  eventAt: string;
  ttlSeconds?: number;
  reason?: string;
}

interface OutcomeMarkerPayload {
  episodeKey: string;
  kind: IncidentOutcomeKind;
  summary: string;
  prUrl?: string;
  fixSha?: string;
  recordedAt: string;
  workerId?: string;
}

function formatScopedMarker(prefix: string, payload: unknown): string {
  const marker = `${prefix}${encodeMarkerJson(payload)}${MARKER_SUFFIX}`;
  if (Buffer.byteLength(marker, "utf8") > MAX_COMMENT_MARKER_BYTES) {
    throw new Error(`Structured marker exceeds maximum size of ${MAX_COMMENT_MARKER_BYTES} bytes`);
  }
  return marker;
}

function extractScopedMarker<T>(text: string | null | undefined, prefix: string): T | null {
  if (typeof text !== "string" || !text) return null;
  const start = text.indexOf(prefix);
  if (start < 0) return null;
  const payloadStart = start + prefix.length;
  const end = text.indexOf(MARKER_SUFFIX, payloadStart);
  if (end < 0) return null;
  const raw = text.slice(payloadStart, end);
  if (Buffer.byteLength(raw, "utf8") > MAX_COMMENT_MARKER_BYTES) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function extractEpisodeKeyFromIssueBody(body: string | null | undefined): string | null {
  if (!body) return null;
  const incident = extractCiIncidentFromText(body);
  if (incident) return incident.episodeKey;
  const marker = extractScopedMarker<{ episodeKey?: unknown }>(body, EPISODE_MARKER_PREFIX);
  if (marker && typeof marker.episodeKey === "string" && marker.episodeKey.trim()) {
    return marker.episodeKey.trim();
  }
  return null;
}

function renderTrackingIssueTitle(episodeKey: string, incident?: CiIncident): string {
  const title = incident
    ? `[plumb] CI incident: ${incident.workflowName} on ${incident.branch}`
    : `[plumb] CI incident: ${episodeKey}`;
  return title.slice(0, 200);
}

function renderTrackingIssueBody(episodeKey: string, incident?: CiIncident): string {
  const episodeMarker = formatScopedMarker(EPISODE_MARKER_PREFIX, { episodeKey });
  if (!incident) {
    return [
      "## Plumb CI Incident",
      "",
      `- **Episode**: \`${episodeKey}\``,
      "",
      episodeMarker,
    ].join("\n");
  }
  const failedJobLines = incident.failedJobs.length
    ? incident.failedJobs.map((job) => {
        const steps = job.failedSteps.length ? ` (steps: ${job.failedSteps.join(", ")})` : "";
        return `- **${job.name}** — \`${job.conclusion}\`${steps}`;
      })
    : ["- (none recorded)"];
  const suspectLines = incident.suspectCommits.length
    ? incident.suspectCommits.map((commit) => {
        const pr = commit.prNumber ? ` (#${commit.prNumber})` : "";
        return `- \`${commit.sha.slice(0, 12)}\` ${commit.subject}${pr}`;
      })
    : ["- (none recorded)"];
  return [
    "## Plumb CI Incident",
    "",
    `- **Episode**: \`${incident.episodeKey}\``,
    `- **Workflow**: ${incident.workflowName} (\`${incident.workflowPath}\`)`,
    `- **Branch**: \`${incident.branch}\``,
    `- **Head SHA**: \`${incident.headSha}\``,
    `- **Last Green SHA**: ${incident.lastGreenSha ? `\`${incident.lastGreenSha}\`` : "_unknown_"}`,
    `- **Run**: [Run #${incident.runId} (attempt ${incident.runAttempt})](${incident.runUrl})`,
    "",
    "### Failed Jobs",
    ...failedJobLines,
    "",
    "### Suspect Commits",
    ...suspectLines,
    "",
    episodeMarker,
    formatCiIncidentMarker(incident),
  ].join("\n");
}

function parseNextLink(
  linkHeader: string | null,
  apiBaseUrl: string,
  currentUrl: string,
): string | null {
  if (!linkHeader) return null;
  const baseOrigin = new URL(apiBaseUrl).origin;
  for (const part of linkHeader.split(",")) {
    const match = /<([^>]+)>;\s*rel="next"/.exec(part);
    if (!match?.[1]) continue;
    let nextUrl: URL;
    try {
      nextUrl = new URL(match[1], currentUrl);
    } catch {
      throw new Error("GitHub API returned malformed pagination Link header");
    }
    if ((nextUrl.protocol !== "https:" && nextUrl.protocol !== "http:") || nextUrl.origin !== baseOrigin) {
      throw new Error("GitHub API returned cross-origin pagination Link header");
    }
    return nextUrl.toString();
  }
  return null;
}

function normalizeTrustSet(
  values: readonly string[],
  field: string,
  normalize: (value: string) => string,
): Set<string> {
  if (!Array.isArray(values)) {
    throw new Error(`${field} must be an array of strings`);
  }
  const set = new Set<string>();
  for (let i = 0; i < values.length; i += 1) {
    set.add(normalize(assertSingleLine(values[i], `${field}[${i}]`, 100)));
  }
  return set;
}

function isTrustedGitHubActor(
  item: {
    user?: GitHubActor | null;
    author_association?: string | null;
    performed_via_github_app?: GitHubAppInfo | null;
  },
  policy: GitHubActorTrustPolicy,
): boolean {
  const login = typeof item.user?.login === "string" ? item.user.login.trim().toLowerCase() : "";
  if (!login) return false;
  const userType = typeof item.user?.type === "string" ? item.user.type : "";
  const association =
    typeof item.author_association === "string" ? item.author_association.trim().toUpperCase() : "";
  const appSlug =
    typeof item.performed_via_github_app?.slug === "string"
      ? item.performed_via_github_app.slug.trim().toLowerCase()
      : "";

  if (policy.trustedActors.has(login)) {
    if (login.endsWith("[bot]")) {
      if (userType !== "Bot") return false;
      if (appSlug && login === "github-actions[bot]" && appSlug !== "github-actions") {
        return false;
      }
    }
    return true;
  }

  if (association && policy.trustedAuthorAssociations.has(association)) {
    return true;
  }

  return false;
}

async function readBoundedJson<T>(response: Response, label: string): Promise<T> {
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
        if (total > MAX_API_JSON_BYTES) {
          await reader.cancel().catch(() => {});
          throw new Error(`GitHub API response for ${label} exceeded ${MAX_API_JSON_BYTES} bytes`);
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const text = Buffer.concat(
      chunks.map((chunk) => Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)),
    ).toString("utf8");
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new Error(`GitHub API returned invalid JSON for ${label}`);
    }
  }
  const text = await response.text();
  if (Buffer.byteLength(text, "utf8") > MAX_API_JSON_BYTES) {
    throw new Error(`GitHub API response for ${label} exceeded ${MAX_API_JSON_BYTES} bytes`);
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`GitHub API returned invalid JSON for ${label}`);
  }
}

function parseLeaseMarker(body: string | null | undefined, expectedEpisodeKey: string): LeaseMarkerPayload | null {
  const raw = extractScopedMarker<Partial<LeaseMarkerPayload>>(body, LEASE_MARKER_PREFIX);
  if (!raw || typeof raw !== "object") return null;
  if (raw.episodeKey !== expectedEpisodeKey) return null;
  if (raw.action !== "claim" && raw.action !== "heartbeat" && raw.action !== "release") return null;
  try {
    const lease = buildLease({
      episodeKey: raw.episodeKey,
      workerId: raw.workerId ?? "",
      workerKind: raw.workerKind ?? "",
      claimedAt: raw.claimedAt ?? "",
      expiresAt: raw.expiresAt ?? "",
      leaseToken: raw.leaseToken ?? "",
    });
    const eventAt =
      typeof raw.eventAt === "string" && Number.isFinite(Date.parse(raw.eventAt))
        ? new Date(Date.parse(raw.eventAt)).toISOString()
        : lease.claimedAt;
    const ttlSeconds =
      typeof raw.ttlSeconds === "number" &&
      Number.isSafeInteger(raw.ttlSeconds) &&
      raw.ttlSeconds >= 1 &&
      raw.ttlSeconds <= MAX_LEASE_TTL_SECONDS
        ? raw.ttlSeconds
        : undefined;
    return {
      action: raw.action,
      ...lease,
      eventAt,
      ...(ttlSeconds !== undefined ? { ttlSeconds } : {}),
      ...(typeof raw.reason === "string" ? { reason: raw.reason.slice(0, MAX_SHORT_TEXT) } : {}),
    };
  } catch {
    return null;
  }
}

function parseOutcomeMarker(body: string | null | undefined, expectedEpisodeKey: string): IncidentOutcome | null {
  const raw = extractScopedMarker<Partial<OutcomeMarkerPayload>>(body, OUTCOME_MARKER_PREFIX);
  if (!raw || typeof raw !== "object" || raw.episodeKey !== expectedEpisodeKey) return null;
  try {
    return buildOutcome(
      {
        kind: raw.kind as IncidentOutcomeKind,
        summary: raw.summary ?? "",
        prUrl: raw.prUrl,
        fixSha: raw.fixSha,
        recordedAt: raw.recordedAt,
        workerId: raw.workerId,
      },
      new Date(0),
    );
  } catch {
    return null;
  }
}

interface ReplayedComments {
  lease?: IncidentLease;
  outcome?: IncidentOutcome;
  lastAppliedCommentId?: number;
}

function resolveMarkerTtlMs(leaseEvent: LeaseMarkerPayload): number {
  if (
    typeof leaseEvent.ttlSeconds === "number" &&
    Number.isSafeInteger(leaseEvent.ttlSeconds) &&
    leaseEvent.ttlSeconds >= 1 &&
    leaseEvent.ttlSeconds <= MAX_LEASE_TTL_SECONDS
  ) {
    return leaseEvent.ttlSeconds * 1000;
  }
  const baseMs =
    leaseEvent.action === "heartbeat" ? Date.parse(leaseEvent.eventAt) : Date.parse(leaseEvent.claimedAt);
  const rawDiff = Date.parse(leaseEvent.expiresAt) - baseMs;
  if (!Number.isFinite(rawDiff) || rawDiff < 1_000) return 1_000;
  return Math.min(rawDiff, MAX_LEASE_TTL_SECONDS * 1000);
}

function canVerifyRecovery(comment: GitHubComment, policy: GitHubActorTrustPolicy): boolean {
  return isTrustedGitHubActor(comment, {
    ...policy, trustedActors: policy.recoveryActors, trustedAuthorAssociations: new Set(),
  });
}

function singleEvent(body: string | null | undefined): boolean {
  if (!body) return false;
  const markers = body.match(/<!-- plumb:(?:lease|outcome)\/v1 /g);
  return markers?.length === 1 && body.trimEnd().endsWith(MARKER_SUFFIX);
}

function replayIssueComments(
  comments: readonly GitHubComment[],
  episodeKey: string,
  trustPolicy: GitHubActorTrustPolicy,
  closed = false,
): ReplayedComments {
  const sorted = comments
    .filter(
      (comment) =>
        comment &&
        typeof comment.id === "number" &&
        Number.isSafeInteger(comment.id) &&
        isTrustedGitHubActor(comment, trustPolicy),
    )
    .sort((a, b) => a.id - b.id);
  let currentLease: IncidentLease | undefined;
  let latestOutcome: IncidentOutcome | undefined;
  let lastAppliedCommentId: number | undefined;

  for (const comment of sorted) {
    if (!singleEvent(comment.body)) continue;
    const serverCreatedMs =
      typeof comment.created_at === "string" ? Date.parse(comment.created_at) : Number.NaN;
    const leaseEvent = parseLeaseMarker(comment.body, episodeKey);
    if (leaseEvent) {
      const eventMs = Number.isFinite(serverCreatedMs) ? serverCreatedMs : Date.parse(leaseEvent.eventAt);
      if (Number.isFinite(eventMs)) {
        if (leaseEvent.action === "claim") {
          // Earlier trusted comment wins if its lease had not yet expired at this
          // comment's authoritative server creation timestamp.
          if (!currentLease || Date.parse(currentLease.expiresAt) <= eventMs) {
            const ttlMs = resolveMarkerTtlMs(leaseEvent);
            currentLease = buildLease({
              ...leaseEvent,
              claimedAt: new Date(eventMs).toISOString(),
              expiresAt: new Date(eventMs + ttlMs).toISOString(),
            });
            lastAppliedCommentId = comment.id;
          }
        } else if (leaseEvent.action === "heartbeat") {
          if (
            currentLease &&
            currentLease.leaseToken === leaseEvent.leaseToken &&
            Date.parse(currentLease.expiresAt) > eventMs
          ) {
            const ttlMs = resolveMarkerTtlMs(leaseEvent);
            currentLease = buildLease({
              ...currentLease,
              expiresAt: new Date(eventMs + ttlMs).toISOString(),
            });
            lastAppliedCommentId = comment.id;
          }
        } else if (leaseEvent.action === "release") {
          if (currentLease && currentLease.leaseToken === leaseEvent.leaseToken) {
            currentLease = undefined;
            lastAppliedCommentId = comment.id;
          }
        }
      }
    }

    const outcome = parseOutcomeMarker(comment.body, episodeKey);
    if (outcome) {
      if (outcome.kind === "verified-green" && (!closed || !canVerifyRecovery(comment, trustPolicy))) continue;
      latestOutcome = outcome;
      if (outcome.kind === "verified-green") {
        currentLease = undefined;
        lastAppliedCommentId = comment.id;
      }
    }
  }

  return { lease: currentLease, outcome: latestOutcome, lastAppliedCommentId };
}

export class GitHubIssueLeaseStore implements IncidentLeaseStore {
  private readonly repository: string;
  private readonly token: string;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly apiBaseUrl: string;
  private readonly label: string;
  private readonly trustPolicy: GitHubActorTrustPolicy;
  private readonly nowFn: () => Date;
  private readonly generateToken: () => string;

  constructor(options: GitHubIssueLeaseStoreOptions) {
    if (!options || typeof options !== "object") {
      throw new Error("GitHubIssueLeaseStore options must be an object");
    }
    this.repository = assertRepository(options.repository);
    this.token = assertSingleLine(options.token, "token", 512);
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    if (typeof this.fetchImpl !== "function") {
      throw new Error("fetch implementation is required");
    }
    this.apiBaseUrl = assertHttpUrl(options.apiBaseUrl ?? "https://api.github.com", "apiBaseUrl").replace(/\/+$/, "");
    this.label = assertSingleLine(options.label ?? DEFAULT_GITHUB_INCIDENT_LABEL, "label", 100);
    this.trustPolicy = {
      recoveryActors: normalizeTrustSet(
        options.recoveryActors ?? DEFAULT_TRUSTED_GITHUB_ACTORS,
        "recoveryActors",
        (value) => value.toLowerCase(),
      ),
      trustedActors: normalizeTrustSet(
        options.trustedActors ?? DEFAULT_TRUSTED_GITHUB_ACTORS,
        "trustedActors",
        (value) => value.toLowerCase(),
      ),
      trustedAuthorAssociations: normalizeTrustSet(
        options.trustedAuthorAssociations ?? DEFAULT_TRUSTED_GITHUB_AUTHOR_ASSOCIATIONS,
        "trustedAuthorAssociations",
        (value) => value.toUpperCase(),
      ),
    };
    this.nowFn = options.now ?? (() => new Date());
    this.generateToken = options.generateToken ?? defaultGenerateToken;
  }

  private assertTrustedWrittenActor(
    item: {
      user?: GitHubActor | null;
      author_association?: string | null;
      performed_via_github_app?: GitHubAppInfo | null;
    },
    label: string,
  ): void {
    if (isTrustedGitHubActor(item, this.trustPolicy)) return;
    const login = item.user?.login ?? "<unknown>";
    const association = item.author_association ?? "<none>";
    throw new Error(
      `GitHub actor "${login}" (author_association: ${association}) for ${label} is not trusted; configure trustedActors or use a maintainer or github-actions token`,
    );
  }

  private headers(): Record<string, string> {
    return {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "@kontourai/plumb",
      "Content-Type": "application/json",
      Authorization: `Bearer ${this.token}`,
    };
  }

  private async requestJson<T>(
    method: string,
    url: string,
    label: string,
    body?: unknown,
  ): Promise<{ data: T; headers: Headers }> {
    const response = await this.fetchImpl(url, {
      method,
      headers: this.headers(),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`GitHub API ${method} failed for ${label} (HTTP ${response.status})`);
    }
    const data = await readBoundedJson<T>(response, label);
    return { data, headers: response.headers };
  }

  private async findTrackingIssues(episodeKey: string): Promise<GitHubIssue[]> {
    const matching: GitHubIssue[] = [];
    let nextUrl: string | null =
      `${this.apiBaseUrl}/repos/${this.repository}/issues?state=all&labels=${encodeURIComponent(this.label)}&per_page=100&sort=updated&direction=desc`;
    for (let page = 0; page < MAX_ISSUE_PAGES && nextUrl; page += 1) {
      const currentUrl = nextUrl;
      const { data, headers } = await this.requestJson<GitHubIssue[]>("GET", currentUrl, "list incident issues");
      if (Array.isArray(data)) {
        for (const issue of data) {
          if (!issue || issue.pull_request) continue;
          if (!isTrustedGitHubActor(issue, this.trustPolicy)) continue;
          if (extractEpisodeKeyFromIssueBody(issue.body) === episodeKey) {
            matching.push(issue);
          }
        }
      }
      nextUrl = parseNextLink(headers.get("link"), this.apiBaseUrl, currentUrl);
    }
    if (nextUrl) throw new Error("Refusing to select a tracking issue from truncated history");
    if (matching.filter(issue => issue.state === "open").length > 1) {
      throw new Error("Multiple open tracking issues for this episode. Reconcile duplicates before claiming.");
    }
    if (matching.length > 1) {
      throw new Error("Multiple tracking issues for this episode. Reconcile the original evidence and leases first.");
    }
    return matching;
  }

  private async listComments(issueNumber: number): Promise<GitHubComment[]> {
    const all: GitHubComment[] = [];
    let nextUrl: string | null =
      `${this.apiBaseUrl}/repos/${this.repository}/issues/${issueNumber}/comments?per_page=100`;
    for (let page = 0; page < MAX_COMMENT_PAGES && nextUrl; page += 1) {
      const currentUrl = nextUrl;
      const { data, headers } = await this.requestJson<GitHubComment[]>(
        "GET",
        currentUrl,
        `issue #${issueNumber} comments`,
      );
      if (Array.isArray(data)) all.push(...data);
      nextUrl = parseNextLink(headers.get("link"), this.apiBaseUrl, currentUrl);
    }
    if (nextUrl) {
      throw new Error(
        `Issue #${issueNumber} exceeded maximum supported comment history (${MAX_COMMENT_PAGES} pages); refusing to compute lease state from truncated comments`,
      );
    }
    return all;
  }

  private async postComment(issueNumber: number, body: string): Promise<GitHubComment> {
    if (!singleEvent(body)) throw new Error("Refusing an ambiguous GitHub incident comment");
    const url = `${this.apiBaseUrl}/repos/${this.repository}/issues/${issueNumber}/comments`;
    const { data } = await this.requestJson<GitHubComment>("POST", url, `post comment on issue #${issueNumber}`, {
      body,
    });
    return data;
  }

  private async readOpenIssue(number: number, episodeKey: string): Promise<GitHubIssue> {
    const url = `${this.apiBaseUrl}/repos/${this.repository}/issues/${number}`;
    const { data } = await this.requestJson<GitHubIssue>("GET", url, `read issue #${number}`);
    if (data.number !== number || data.state !== "open" || data.pull_request ||
        !isTrustedGitHubActor(data, this.trustPolicy) || extractEpisodeKeyFromIssueBody(data.body) !== episodeKey) {
      throw new Error("Cannot confirm open tracking issue identity");
    }
    return data;
  }

  private async ensureTrackingIssue(
    episodeKey: string,
    incident: CiIncident | undefined,
    expectedIssueNumber?: number,
  ): Promise<{ issue: GitHubIssue; created: boolean; resolved: boolean }> {
    const matches = await this.findTrackingIssues(episodeKey);
    const openIssue = matches.find((issue) => issue.state === "open");
    if (expectedIssueNumber !== undefined && matches[0]?.number !== expectedIssueNumber) {
      throw new Error("Cannot confirm the expected tracking issue. Refresh status before claiming.");
    }
    if (openIssue) {
      if (!incident && expectedIssueNumber !== undefined) {
        const current = await this.readOpenIssue(openIssue.number, episodeKey);
        return { issue: current, created: false, resolved: false };
      }
      if (incident) {
        const current = await this.readOpenIssue(openIssue.number, episodeKey);
        const existing = extractCiIncidentFromText(current.body ?? "");
        const listed = extractCiIncidentFromText(openIssue.body ?? "");
        const known = new Set([
          ...(existing?.recoveryJobNames ?? []),
          ...(existing?.failedJobs ?? []).map(job => job.name),
        ]);
        if (listed && (!existing || existing.runId < listed.runId ||
            (existing.runId === listed.runId &&
              (existing.runAttempt < listed.runAttempt || existing.headSha !== listed.headSha)) ||
            existing.episodeKey !== listed.episodeKey || existing.repository !== listed.repository ||
            existing.workflowPath !== listed.workflowPath || existing.branch !== listed.branch ||
            (listed.recoveryEvidenceIncomplete && !existing.recoveryEvidenceIncomplete) ||
            listed.failedJobs.some(job => !known.has(job.name)) ||
            listed.recoveryJobNames?.some(name => !known.has(name)))) {
          throw new Error("Direct tracking issue read regressed from the indexed evidence");
        }
        if (existing && (existing.runId === incident.runId && existing.headSha !== incident.headSha ||
            existing.repository !== incident.repository || existing.workflowPath !== incident.workflowPath ||
            existing.branch !== incident.branch)) {
          throw new Error("Conflicting incident identity");
        }
        const stale = existing && (incident.runId < existing.runId ||
          (incident.runId === existing.runId && incident.runAttempt < existing.runAttempt));
        const latest = stale ? existing : incident;
        const recoveryJobNames = [...new Set([
          ...(existing?.recoveryJobNames ?? []),
          ...(existing?.failedJobs ?? []).map(job => job.name),
          ...(incident.recoveryJobNames ?? []),
          ...incident.failedJobs.map(job => job.name),
        ])].sort();
        const incomplete = existing?.recoveryEvidenceIncomplete || incident.recoveryEvidenceIncomplete ||
          recoveryJobNames.length > 100;
        const needsUpdate = !existing || (incomplete && !existing.recoveryEvidenceIncomplete) || existing.runId !== latest.runId ||
          existing.runAttempt !== latest.runAttempt ||
          recoveryJobNames.some(name => !(existing.recoveryJobNames ?? existing.failedJobs.map(job => job.name)).includes(name));
        if (needsUpdate) {
          const packet = parseCiIncident({
            ...latest, recoveryJobNames: recoveryJobNames.slice(0, 100),
            ...(incomplete ? { recoveryEvidenceIncomplete: true } : {}),
          });
          const url = `${this.apiBaseUrl}/repos/${this.repository}/issues/${openIssue.number}`;
          await this.requestJson<GitHubIssue>("PATCH", url, `update issue #${openIssue.number}`, {
            body: renderTrackingIssueBody(episodeKey, packet),
          });
          const data = await this.readOpenIssue(openIssue.number, episodeKey);
          if (JSON.stringify(extractCiIncidentFromText(data.body ?? "")) !== JSON.stringify(packet)) {
            throw new Error("Could not confirm persisted recovery requirements");
          }
          if (stale) throw new Error("Stale incident cannot acquire an execution lease");
          return { issue: data, created: false, resolved: false };
        }
        if (stale) throw new Error("Stale incident cannot acquire an execution lease");
      }
      return { issue: openIssue, created: false, resolved: false };
    }

    const closedIssue = matches[0];
    if (closedIssue) {
      const comments = await this.listComments(closedIssue.number);
      const replayed = replayIssueComments(comments, episodeKey, this.trustPolicy, true);
      if (replayed.outcome?.kind === "verified-green") {
        return { issue: closedIssue, created: false, resolved: true };
      }
      throw new Error("Closed tracker lacks verified recovery. Reopen the original issue before retrying.");
    }

    const url = `${this.apiBaseUrl}/repos/${this.repository}/issues`;
    const { data: createdIssue } = await this.requestJson<GitHubIssue>("POST", url, "create incident issue", {
      title: renderTrackingIssueTitle(episodeKey, incident),
      body: renderTrackingIssueBody(episodeKey, incident),
      labels: [this.label],
    });
    this.assertTrustedWrittenActor(createdIssue, "tracking issue");
    // An issue creation response proves existence, not canonical ownership.
    // Retry reads only. A competing issue or an invisible write grants no lease.
    for (const ms of [0, 250, 500, 1000, 2000, 4000, 8000, 8000]) {
      if (ms) await delay(ms);
      const canonical = (await this.findTrackingIssues(episodeKey)).find(issue => issue.state === "open");
      if (canonical?.number === createdIssue.number) {
        return { issue: canonical, created: true, resolved: false };
      }
    }
    throw new Error("Cannot verify tracking issue in the GitHub label index");
  }

  async claim(request: ClaimLeaseRequest): Promise<LeaseClaimResult> {
    const episodeKey = assertSingleLine(request.episodeKey, "episodeKey");
    const workerId = assertSingleLine(request.workerId, "workerId");
    const workerKind = assertSingleLine(request.workerKind, "workerKind");
    const ttlSeconds = assertTtlSeconds(request.ttlSeconds);
    const incident = request.incident ? parseCiIncident(request.incident) : undefined;
    if (incident && incident.episodeKey !== episodeKey) {
      throw new Error(`incident.episodeKey ${JSON.stringify(incident.episodeKey)} does not match episodeKey ${JSON.stringify(episodeKey)}`);
    }
    const now = request.now ?? this.nowFn();
    const nowMs = now.getTime();

    const { issue, resolved } = await this.ensureTrackingIssue(episodeKey, incident, request.expectedIssueNumber);
    if (resolved) {
      return deepFreeze({ acquired: false, reason: "already-resolved" });
    }

    const beforeComments = await this.listComments(issue.number);
    const beforeState = replayIssueComments(beforeComments, episodeKey, this.trustPolicy);
    if (beforeState.outcome?.kind === "verified-green") {
      return deepFreeze({ acquired: false, reason: "already-resolved" });
    }
    if (isLeaseActive(beforeState.lease, nowMs)) {
      return deepFreeze({ acquired: false, reason: "already-claimed", holder: beforeState.lease });
    }

    const lease = buildLease({
      episodeKey,
      workerId,
      workerKind,
      claimedAt: now.toISOString(),
      expiresAt: new Date(nowMs + ttlSeconds * 1000).toISOString(),
      leaseToken: this.generateToken(),
    });
    const markerPayload: LeaseMarkerPayload = {
      action: "claim",
      ...lease,
      eventAt: lease.claimedAt,
      ttlSeconds,
    };
    const commentBody = [
      `Claiming CI incident lease for worker \`${workerId}\` (\`${workerKind}\`), expires at \`${lease.expiresAt}\`.`,
      "",
      formatScopedMarker(LEASE_MARKER_PREFIX, markerPayload),
    ].join("\n");
    const posted = await this.postComment(issue.number, commentBody);
    this.assertTrustedWrittenActor(posted, "lease claim comment");

    // Post-write read-back conflict detection via monotonic GitHub comment ordering
    // and authoritative server timestamps across trusted comments only.
    const afterComments = await this.listComments(issue.number);
    const afterState = replayIssueComments(afterComments, episodeKey, this.trustPolicy);
    if (afterState.outcome?.kind === "verified-green") {
      return deepFreeze({ acquired: false, reason: "already-resolved" });
    }
    if (
      afterState.lease?.leaseToken === lease.leaseToken &&
      afterState.lastAppliedCommentId === posted.id &&
      (await this.findTrackingIssues(episodeKey)).find(candidate => candidate.state === "open")?.number === issue.number
    ) {
      return deepFreeze({ acquired: true, lease: afterState.lease });
    }
    return deepFreeze({
      acquired: false,
      reason: "conflict",
      ...(afterState.lease ? { holder: afterState.lease } : {}),
    });
  }

  async heartbeat(request: LeaseHeartbeatRequest): Promise<LeaseHeartbeatResult> {
    const episodeKey = assertSingleLine(request.episodeKey, "episodeKey");
    const leaseToken = assertSingleLine(request.leaseToken, "leaseToken");
    const ttlSeconds = assertTtlSeconds(request.ttlSeconds);
    const now = request.now ?? this.nowFn();
    const nowMs = now.getTime();

    const issues = await this.findTrackingIssues(episodeKey);
    const openIssue = issues.find((issue) => issue.state === "open");
    if (!openIssue) return deepFreeze({ renewed: false, reason: "not-found" });

    const comments = await this.listComments(openIssue.number);
    const state = replayIssueComments(comments, episodeKey, this.trustPolicy);
    if (!state.lease) return deepFreeze({ renewed: false, reason: "not-found" });
    if (state.lease.leaseToken !== leaseToken) return deepFreeze({ renewed: false, reason: "token-mismatch" });
    if (!isLeaseActive(state.lease, nowMs)) return deepFreeze({ renewed: false, reason: "expired" });

    const renewed = buildLease({
      ...state.lease,
      expiresAt: new Date(nowMs + ttlSeconds * 1000).toISOString(),
    });
    const markerPayload: LeaseMarkerPayload = {
      action: "heartbeat",
      ...renewed,
      eventAt: now.toISOString(),
      ttlSeconds,
    };
    const posted = await this.postComment(
      openIssue.number,
      [
        `Renewed lease for \`${renewed.workerId}\`, new expiry \`${renewed.expiresAt}\`.`,
        "",
        formatScopedMarker(LEASE_MARKER_PREFIX, markerPayload),
      ].join("\n"),
    );
    this.assertTrustedWrittenActor(posted, "lease heartbeat comment");

    const afterComments = await this.listComments(openIssue.number);
    const afterState = replayIssueComments(afterComments, episodeKey, this.trustPolicy);
    if (afterState.outcome?.kind === "verified-green") {
      return deepFreeze({ renewed: false, reason: "expired" });
    }
    if (!afterState.lease) {
      return deepFreeze({ renewed: false, reason: "not-found" });
    }
    if (afterState.lease.leaseToken !== leaseToken) {
      return deepFreeze({ renewed: false, reason: "token-mismatch" });
    }
    if ((afterState.lastAppliedCommentId ?? -1) < posted.id) {
      return deepFreeze({ renewed: false, reason: "expired" });
    }
    return deepFreeze({ renewed: true, lease: afterState.lease });
  }

  async release(request: LeaseReleaseRequest): Promise<LeaseReleaseResult> {
    const episodeKey = assertSingleLine(request.episodeKey, "episodeKey");
    const leaseToken = assertSingleLine(request.leaseToken, "leaseToken");
    const now = request.now ?? this.nowFn();

    const issues = await this.findTrackingIssues(episodeKey);
    const openIssue = issues.find((issue) => issue.state === "open");
    if (!openIssue) return deepFreeze({ released: false, reason: "not-found" });

    const comments = await this.listComments(openIssue.number);
    const state = replayIssueComments(comments, episodeKey, this.trustPolicy);
    if (!state.lease) return deepFreeze({ released: false, reason: "not-found" });
    if (state.lease.leaseToken !== leaseToken) return deepFreeze({ released: false, reason: "token-mismatch" });

    const reason = request.reason ? assertSingleLine(request.reason, "reason") : undefined;
    const markerPayload: LeaseMarkerPayload = {
      action: "release",
      ...state.lease,
      eventAt: now.toISOString(),
      ...(reason ? { reason } : {}),
    };
    const posted = await this.postComment(
      openIssue.number,
      [
        `Released lease for \`${state.lease.workerId}\`${reason ? ` (${reason})` : ""}.`,
        "",
        formatScopedMarker(LEASE_MARKER_PREFIX, markerPayload),
      ].join("\n"),
    );
    this.assertTrustedWrittenActor(posted, "lease release comment");
    return deepFreeze({ released: true });
  }

  async status(episodeKeyInput: string, nowInput?: Date): Promise<IncidentLeaseStatus> {
    const episodeKey = assertSingleLine(episodeKeyInput, "episodeKey");
    const now = nowInput ?? this.nowFn();
    const nowMs = now.getTime();

    const issues = await this.findTrackingIssues(episodeKey);
    const issue = issues[0];
    if (!issue) return deepFreeze({ episodeKey, state: "unclaimed" });

    const comments = await this.listComments(issue.number);
    const state = replayIssueComments(comments, episodeKey, this.trustPolicy, issue.state === "closed");
    const meta = {
      issueNumber: issue.number,
      ...(issue.html_url ? { issueUrl: issue.html_url } : {}),
    };

    if (state.outcome?.kind === "verified-green") {
      return deepFreeze({
        episodeKey,
        state: "resolved",
        outcome: state.outcome,
        ...meta,
      });
    }
    if (state.lease) {
      return deepFreeze({
        episodeKey,
        state: isLeaseActive(state.lease, nowMs) ? "claimed" : "expired",
        lease: state.lease,
        ...(state.outcome ? { outcome: state.outcome } : {}),
        ...meta,
      });
    }
    return deepFreeze({
      episodeKey,
      state: "unclaimed",
      ...(state.outcome ? { outcome: state.outcome } : {}),
      ...meta,
    });
  }

  async recordOutcome(request: RecordOutcomeRequest): Promise<IncidentOutcome> {
    const episodeKey = assertSingleLine(request.episodeKey, "episodeKey");
    const now = request.now ?? this.nowFn();
    const nowMs = now.getTime();

    const issues = await this.findTrackingIssues(episodeKey);
    const issue = issues[0];
    if (!issue) {
      throw new Error(`No tracking issue found for episodeKey ${JSON.stringify(episodeKey)}`);
    }

    const comments = await this.listComments(issue.number);
    const state = replayIssueComments(comments, episodeKey, this.trustPolicy);
    if (
      request.leaseToken !== undefined &&
      isLeaseActive(state.lease, nowMs) &&
      state.lease.leaseToken !== request.leaseToken
    ) {
      throw new Error(`Lease token mismatch while recording outcome for ${episodeKey}`);
    }

    const outcome = buildOutcome(request.outcome, now);
    if (request.closeIssue && outcome.kind !== "verified-green") {
      throw new Error("Only verified-green can close a GitHub incident");
    }
    const markerPayload: OutcomeMarkerPayload = {
      episodeKey,
      ...outcome,
    };
    const lines = [
      `Recorded incident outcome: **${outcome.kind}**`,
      "",
      outcome.summary,
    ];
    if (outcome.prUrl) lines.push("", `- **PR**: ${outcome.prUrl}`);
    if (outcome.fixSha) lines.push(`- **Fix SHA**: \`${outcome.fixSha}\``);
    lines.push("", formatScopedMarker(OUTCOME_MARKER_PREFIX, markerPayload));

    const posted = await this.postComment(issue.number, lines.join("\n"));
    this.assertTrustedWrittenActor(posted, "incident outcome comment");

    if (outcome.kind === "verified-green" && !canVerifyRecovery(posted, this.trustPolicy)) {
      throw new Error("GitHub comment author lacks recovery authority");
    }
    const shouldClose = outcome.kind === "verified-green" && request.closeIssue !== false;
    if (shouldClose && issue.state !== "closed") {
      const url = `${this.apiBaseUrl}/repos/${this.repository}/issues/${issue.number}`;
      await this.requestJson<GitHubIssue>("PATCH", url, `close issue #${issue.number}`, {
        state: "closed",
        state_reason: "completed",
      });
    }

    return outcome;
  }
}

export function createIncidentGuardState(): IncidentGuardState {
  return {
    dedup: new Map<string, number>(),
    cooldown: new Map<string, number>(),
    dailyCounts: new Map<string, number>(),
  };
}

function localDayKey(now: Date): string {
  return `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}`;
}

function pruneOldCountFiles(stateDir: string, nowMs: number): void {
  for (const name of readdirSync(stateDir)) {
    if (!name.startsWith("count-")) continue;
    const file = path.join(stateDir, name);
    try {
      if (nowMs - statSync(file).mtimeMs > 3 * 86_400_000) unlinkSync(file);
    } catch {
      // Best-effort counter pruning.
    }
  }
}

function checkGuards(
  incident: CiIncident,
  guards: IncidentGuardConfig | undefined,
  guardState: IncidentGuardState | undefined,
  now: Date,
): string | undefined {
  if (!guards && !guardState) return undefined;
  const cooldownSeconds = assertNonNegativeInt(
    guards?.cooldownSeconds ?? DEFAULT_INCIDENT_COOLDOWN_SECONDS,
    "cooldownSeconds",
  );
  const dailyCap = assertNonNegativeInt(
    guards?.dailyCap ?? DEFAULT_INCIDENT_DAILY_CAP,
    "dailyCap",
  );
  const dedupWindowSeconds = assertNonNegativeInt(
    guards?.dedupWindowSeconds ?? DEFAULT_INCIDENT_DEDUP_SECONDS,
    "dedupWindowSeconds",
  );
  const nowSeconds = Math.floor(now.getTime() / 1000);
  const dedupKey = `${incident.episodeKey}:${incident.headSha}`;
  const day = localDayKey(now);

  if (guardState) {
    if (dedupWindowSeconds > 0) {
      const seenAt = guardState.dedup.get(dedupKey);
      if (seenAt !== undefined && nowSeconds - seenAt < dedupWindowSeconds) {
        return "duplicate incident";
      }
    }
    if (cooldownSeconds > 0) {
      const last = guardState.cooldown.get(incident.episodeKey);
      if (last !== undefined && nowSeconds - last < cooldownSeconds) {
        return `within ${cooldownSeconds}s cooldown`;
      }
    }
    const count = guardState.dailyCounts.get(day) ?? 0;
    if (count >= dailyCap) {
      return `daily cap ${dailyCap} reached`;
    }
  }

  if (guards?.stateDir) {
    const stateDir = guards.stateDir;
    if (dedupWindowSeconds > 0) {
      const dedupPath = path.join(stateDir, `dedup-${encodeStateSlug(dedupKey)}`);
      if (existsSync(dedupPath)) {
        const seenAt = Number.parseInt(readFileSync(dedupPath, "utf8"), 10) || 0;
        if (nowSeconds - seenAt < dedupWindowSeconds) {
          return "duplicate incident";
        }
      }
    }
    if (cooldownSeconds > 0) {
      const stampPath = path.join(stateDir, `last-${encodeStateSlug(incident.episodeKey)}`);
      if (existsSync(stampPath)) {
        const last = Number.parseInt(readFileSync(stampPath, "utf8"), 10) || 0;
        if (nowSeconds - last < cooldownSeconds) {
          return `within ${cooldownSeconds}s cooldown`;
        }
      }
    }
    const countPath = path.join(stateDir, `count-${day}`);
    const count = existsSync(countPath) ? Number.parseInt(readFileSync(countPath, "utf8"), 10) || 0 : 0;
    if (count >= dailyCap) {
      return `daily cap ${dailyCap} reached`;
    }
  }

  return undefined;
}

function commitGuards(
  incident: CiIncident,
  guards: IncidentGuardConfig | undefined,
  guardState: IncidentGuardState | undefined,
  now: Date,
): void {
  if (!guards && !guardState) return;
  const nowSeconds = Math.floor(now.getTime() / 1000);
  const dedupKey = `${incident.episodeKey}:${incident.headSha}`;
  const day = localDayKey(now);

  if (guardState) {
    guardState.dedup.set(dedupKey, nowSeconds);
    guardState.cooldown.set(incident.episodeKey, nowSeconds);
    guardState.dailyCounts.set(day, (guardState.dailyCounts.get(day) ?? 0) + 1);
  }

  if (guards?.stateDir) {
    const stateDir = guards.stateDir;
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(path.join(stateDir, `dedup-${encodeStateSlug(dedupKey)}`), `${nowSeconds}\n`);
    writeFileSync(path.join(stateDir, `last-${encodeStateSlug(incident.episodeKey)}`), `${nowSeconds}\n`);
    const countPath = path.join(stateDir, `count-${day}`);
    const count = existsSync(countPath) ? Number.parseInt(readFileSync(countPath, "utf8"), 10) || 0 : 0;
    writeFileSync(countPath, `${count + 1}\n`);
    pruneOldCountFiles(stateDir, now.getTime());
  }
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeConfirmResult(raw: unknown): IncidentConfirmResult {
  if (!raw || typeof raw !== "object") {
    return deepFreeze({ outcome: "inconclusive", reason: "confirm hook returned invalid output" });
  }
  const candidate = raw as Partial<IncidentConfirmResult>;
  if (!candidate.outcome || !VALID_FINDING_OUTCOMES.has(candidate.outcome)) {
    return deepFreeze({
      outcome: "inconclusive",
      reason: `confirm hook returned invalid outcome ${JSON.stringify(candidate.outcome)}`,
    });
  }
  return deepFreeze({
    outcome: candidate.outcome,
    ...(typeof candidate.reason === "string" && candidate.reason.trim()
      ? { reason: candidate.reason.trim().slice(0, MAX_SHORT_TEXT) }
      : {}),
    ...(typeof candidate.detail === "string" && candidate.detail.trim()
      ? { detail: candidate.detail.trim().slice(0, MAX_SHORT_TEXT) }
      : {}),
  });
}

export async function escalateCiIncident(
  incidentInput: CiIncident,
  options: EscalateCiIncidentOptions,
): Promise<CiIncidentEscalationResult> {
  const incident = parseCiIncident(incidentInput);
  if (!options || typeof options !== "object") {
    throw new Error("escalateCiIncident options must be an object");
  }
  const workerId = assertSingleLine(options.workerId, "workerId");
  const workerKind = assertSingleLine(options.workerKind, "workerKind");
  const ttlSeconds = assertTtlSeconds(options.ttlSeconds ?? DEFAULT_LEASE_TTL_SECONDS);
  const claimWaitMs = assertNonNegativeInt(options.claimWaitMs ?? 0, "claimWaitMs");
  const claimPollIntervalMs = Math.max(1, assertNonNegativeInt(options.claimPollIntervalMs ?? 1_000, "claimPollIntervalMs"));
  const nowFn = options.now ?? (() => new Date());
  const sleep = options.sleep ?? defaultSleep;
  const shouldRecordOutcome = options.recordOutcome !== false;

  // 1. Check Plumb escalation guards (dedup / cooldown / daily cap).
  const suppressionReason = checkGuards(incident, options.guards, options.guardState, nowFn());
  if (suppressionReason) {
    return deepFreeze({
      status: "suppressed",
      episodeKey: incident.episodeKey,
      incidentId: incident.id,
      reason: suppressionReason,
    });
  }

  // 2. Run optional confirm hook (matches plumb confirm verdict contract).
  let confirmResult: IncidentConfirmResult | undefined;
  if (options.confirm) {
    try {
      confirmResult = normalizeConfirmResult(await options.confirm(incident));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      confirmResult = deepFreeze({
        outcome: "inconclusive",
        reason: `confirm hook threw: ${message.slice(0, MAX_SHORT_TEXT)}`,
      });
    }
    if (confirmResult.outcome === "not-reproduced") {
      return deepFreeze({
        status: "not-reproduced",
        episodeKey: incident.episodeKey,
        incidentId: incident.id,
        reason: confirmResult.reason ?? "failure did not reproduce",
        confirm: confirmResult,
      });
    }
    if (confirmResult.outcome === "inconclusive") {
      return deepFreeze({
        status: "inconclusive",
        episodeKey: incident.episodeKey,
        incidentId: incident.id,
        reason: confirmResult.reason ?? "confirmation was inconclusive",
        confirm: confirmResult,
      });
    }
  }

  // 3. Attempt lease claim, honoring optional claimWaitMs window.
  const waitStartMs = nowFn().getTime();
  let claimResult = await options.leaseStore.claim({
    incident,
    episodeKey: incident.episodeKey,
    workerId,
    workerKind,
    ttlSeconds,
    now: nowFn(),
  });

  while (!claimResult.acquired && claimResult.reason !== "already-resolved" && claimWaitMs > 0) {
    const elapsedMs = nowFn().getTime() - waitStartMs;
    if (elapsedMs >= claimWaitMs) break;
    await sleep(Math.min(claimPollIntervalMs, claimWaitMs - elapsedMs));
    claimResult = await options.leaseStore.claim({
      incident,
      episodeKey: incident.episodeKey,
      workerId,
      workerKind,
      ttlSeconds,
      now: nowFn(),
    });
  }

  if (!claimResult.acquired) {
    if (claimResult.reason === "already-resolved") {
      return deepFreeze({
        status: "suppressed",
        episodeKey: incident.episodeKey,
        incidentId: incident.id,
        reason: "already-resolved",
        ...(confirmResult ? { confirm: confirmResult } : {}),
      });
    }

    if (options.fallback) {
      commitGuards(incident, options.guards, options.guardState, nowFn());
      try {
        const fallbackResult = await options.fallback(incident, {
          reason: "claim-window-expired",
          holder: claimResult.holder,
        });
        const outcome = buildOutcome(
          {
            kind: fallbackResult.outcome,
            summary: fallbackResult.summary,
            prUrl: fallbackResult.prUrl,
            fixSha: fallbackResult.fixSha,
            workerId,
          },
          nowFn(),
        );
        return deepFreeze({
          status: "fallback-executed",
          episodeKey: incident.episodeKey,
          incidentId: incident.id,
          reason: "claim-window-expired",
          ...(confirmResult ? { confirm: confirmResult } : {}),
          ...(claimResult.holder ? { holder: claimResult.holder } : {}),
          outcome,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return deepFreeze({
          status: "failed",
          episodeKey: incident.episodeKey,
          incidentId: incident.id,
          reason: message,
          ...(confirmResult ? { confirm: confirmResult } : {}),
          ...(claimResult.holder ? { holder: claimResult.holder } : {}),
        });
      }
    }

    return deepFreeze({
      status: "claimed-by-other",
      episodeKey: incident.episodeKey,
      incidentId: incident.id,
      reason: claimResult.reason,
      ...(confirmResult ? { confirm: confirmResult } : {}),
      ...(claimResult.holder ? { holder: claimResult.holder } : {}),
    });
  }

  // 4. Lease acquired: commit guard stamps and invoke executor (or hand back lease).
  const lease = claimResult.lease;
  commitGuards(incident, options.guards, options.guardState, nowFn());

  if (!options.executor) {
    return deepFreeze({
      status: "executed",
      episodeKey: incident.episodeKey,
      incidentId: incident.id,
      ...(confirmResult ? { confirm: confirmResult } : {}),
      lease,
    });
  }

  let executorError: string | undefined;
  let execResult: IncidentExecutorResult | undefined;
  try {
    execResult = await options.executor(incident, lease);
    if (execResult.outcome === "failed") {
      executorError = execResult.summary;
    }
  } catch (error) {
    executorError = error instanceof Error ? error.message : String(error);
  }

  try {
    if (executorError !== undefined) {
      if (options.fallback) {
        try {
          const fallbackResult = await options.fallback(incident, {
            reason: "executor-failed",
            error: executorError,
            lease,
          });
          const outcome = shouldRecordOutcome
            ? await options.leaseStore.recordOutcome({
                episodeKey: incident.episodeKey,
                leaseToken: lease.leaseToken,
                outcome: {
                  kind: fallbackResult.outcome,
                  summary: fallbackResult.summary,
                  prUrl: fallbackResult.prUrl,
                  fixSha: fallbackResult.fixSha,
                  workerId,
                },
                closeIssue: fallbackResult.closeIssue,
                now: nowFn(),
              })
            : buildOutcome(
                {
                  kind: fallbackResult.outcome,
                  summary: fallbackResult.summary,
                  prUrl: fallbackResult.prUrl,
                  fixSha: fallbackResult.fixSha,
                  workerId,
                },
                nowFn(),
              );
          return deepFreeze({
            status: "fallback-executed",
            episodeKey: incident.episodeKey,
            incidentId: incident.id,
            reason: "executor-failed",
            ...(confirmResult ? { confirm: confirmResult } : {}),
            lease,
            outcome,
          });
        } catch (fallbackErr) {
          const fallbackMessage = fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr);
          const failureOutcome = shouldRecordOutcome
            ? await options.leaseStore
                .recordOutcome({
                  episodeKey: incident.episodeKey,
                  leaseToken: lease.leaseToken,
                  outcome: { kind: "failed", summary: fallbackMessage, workerId },
                  closeIssue: false,
                  now: nowFn(),
                })
                .catch(() => undefined)
            : undefined;
          return deepFreeze({
            status: "failed",
            episodeKey: incident.episodeKey,
            incidentId: incident.id,
            reason: fallbackMessage,
            ...(confirmResult ? { confirm: confirmResult } : {}),
            lease,
            ...(failureOutcome ? { outcome: failureOutcome } : {}),
          });
        }
      }

      const failureOutcome = shouldRecordOutcome
        ? await options.leaseStore
            .recordOutcome({
              episodeKey: incident.episodeKey,
              leaseToken: lease.leaseToken,
              outcome: { kind: "failed", summary: executorError, workerId },
              closeIssue: false,
              now: nowFn(),
            })
            .catch(() => undefined)
        : undefined;
      return deepFreeze({
        status: "failed",
        episodeKey: incident.episodeKey,
        incidentId: incident.id,
        reason: executorError,
        ...(confirmResult ? { confirm: confirmResult } : {}),
        lease,
        ...(failureOutcome ? { outcome: failureOutcome } : {}),
      });
    }

    const finalExec = execResult!;
    const outcome = shouldRecordOutcome
      ? await options.leaseStore.recordOutcome({
          episodeKey: incident.episodeKey,
          leaseToken: lease.leaseToken,
          outcome: {
            kind: finalExec.outcome,
            summary: finalExec.summary,
            prUrl: finalExec.prUrl,
            fixSha: finalExec.fixSha,
            workerId,
          },
          closeIssue: finalExec.closeIssue,
          now: nowFn(),
        })
      : buildOutcome(
          {
            kind: finalExec.outcome,
            summary: finalExec.summary,
            prUrl: finalExec.prUrl,
            fixSha: finalExec.fixSha,
            workerId,
          },
          nowFn(),
        );
    return deepFreeze({
      status: "executed",
      episodeKey: incident.episodeKey,
      incidentId: incident.id,
      ...(confirmResult ? { confirm: confirmResult } : {}),
      lease,
      outcome,
    });
  } finally {
    await options.leaseStore
      .release({
        episodeKey: incident.episodeKey,
        leaseToken: lease.leaseToken,
        reason: "escalation finished",
        now: nowFn(),
      })
      .catch(() => {});
  }
}
