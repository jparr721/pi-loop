import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { newToken, sha256Hex } from "../domain/ids.js";
import { parseBarrier, parseLease } from "../domain/schema.js";
import type { DispatchBarrierV1, LeaseV1 } from "../domain/types.js";
import {
  acquireDirectoryLock,
  type FileStat,
  type FileSystem,
  FileSafetyError,
  type LockOptions,
  nodeFileSystem,
  type OpenFile,
  readFileBounded,
} from "../repositories/file-lock.js";

export const LEASE_DURATION_MS = 15_000;
export const LEASE_RENEWAL_MS = 5_000;
export const BARRIER_QUARANTINE_MS = 5_000;
export const STATE_RECORD_MAX_BYTES = 8 * 1024;
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;
const PROCESS_INSTANCE_SYMBOL = Symbol.for("pi-loop.process-instance");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const OWNER_TOKEN = /^[0-9a-f]{32}$/;
const OCCURRENCE_TOKEN = /^[0-9a-f]{16}$/;

export interface ProcessIdentity {
  processInstanceId: string;
  pid: number;
}

export interface BarrierInput {
  readonly leaseToken?: string;
  readonly owner: ProcessIdentity;
  readonly taskId: string;
  readonly occurrenceToken: string;
  readonly envelopedPrompt: string;
  readonly createdAt: number;
}

export interface BarrierStartInput {
  readonly leaseToken?: string;
  readonly owner: ProcessIdentity;
  readonly occurrenceToken: string;
  readonly envelopedPrompt: string;
  readonly startedAt: number;
}

export interface TranscriptMessage {
  readonly role: "user" | "assistant";
  readonly content: string;
  readonly terminal?: boolean;
}

export type BarrierClearProof =
  | {
      readonly kind: "settled-event";
      readonly owner: ProcessIdentity;
      readonly envelopedPrompt: string;
    }
  | {
      readonly kind: "terminal-transcript";
      readonly piIdle: boolean;
      readonly messages: readonly TranscriptMessage[];
    }
  | {
      readonly kind: "dead-owner";
      readonly requester: ProcessIdentity;
    }
  | {
      readonly kind: "claim-failed";
      readonly owner: ProcessIdentity;
    }
  | {
      readonly kind: "dispatch-abandoned";
      readonly owner: ProcessIdentity;
    };

export type BarrierClassification = "pending" | "quarantined" | "running";

export interface SessionStateStoreOptions {
  readonly agentDir: string;
  readonly sessionId: string;
  readonly sessionFile: string | null;
  readonly pid?: number;
  readonly processStartedAt?: number;
  readonly now?: () => number;
  readonly sleep?: (milliseconds: number) => Promise<void>;
  readonly pidProbe?: LockOptions["pidProbe"];
  readonly randomToken?: (bytes: number) => string;
  readonly fileSystem?: FileSystem;
}

export class CoordinationCorruptionError extends Error {
  readonly path: string;

  constructor(path: string, detail: string, options?: ErrorOptions) {
    super(`${path}: ${detail}`, options);
    this.name = "CoordinationCorruptionError";
    this.path = path;
  }
}

export class LeaseOwnershipError extends Error {
  constructor(message = "the current session lease is not owned by this process and token") {
    super(message);
    this.name = "LeaseOwnershipError";
  }
}

export class BarrierConflictError extends Error {
  constructor() {
    super("a dispatch barrier is already active for this session");
    this.name = "BarrierConflictError";
  }
}

export class BarrierTokenError extends Error {
  constructor() {
    super("the dispatch barrier occurrence token does not match");
    this.name = "BarrierTokenError";
  }
}

export class BarrierProofError extends Error {
  constructor(message = "the dispatch barrier clear proof is insufficient or ambiguous") {
    super(message);
    this.name = "BarrierProofError";
  }
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  return typeof error.code === "string" ? error.code : undefined;
}

function isTimestamp(value: unknown): value is number {
  return Number.isSafeInteger(value) && typeof value === "number" && value >= 0;
}

function assertTimestamp(value: number, path: string): void {
  if (!isTimestamp(value))
    throw new FileSafetyError(path, "timestamp must be a non-negative safe integer");
}

function assertProcessIdentity(owner: ProcessIdentity): void {
  if (!UUID.test(owner.processInstanceId) || !Number.isSafeInteger(owner.pid) || owner.pid <= 0) {
    throw new FileSafetyError("process identity", "requires a valid UUID and positive safe PID");
  }
}

function sameOwner(record: ProcessIdentity, owner: ProcessIdentity): boolean {
  return record.processInstanceId === owner.processInstanceId && record.pid === owner.pid;
}

async function pathStat(fileSystem: FileSystem, path: string): Promise<FileStat | undefined> {
  try {
    return await fileSystem.lstat(path);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    throw error;
  }
}

async function setPrivateDirectoryMode(fileSystem: FileSystem, path: string): Promise<void> {
  try {
    await fileSystem.chmod(path, 0o700);
  } catch (error) {
    if (!["ENOSYS", "ENOTSUP", "EOPNOTSUPP"].includes(errorCode(error) ?? "")) throw error;
  }
}

async function flushDirectoryBestEffort(fileSystem: FileSystem, path: string): Promise<void> {
  let handle: OpenFile | undefined;
  try {
    handle = await fileSystem.open(path, constants.O_RDONLY | NO_FOLLOW);
    await handle.sync();
  } catch {
    // Directory fsync is unavailable on some supported filesystems.
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function isDemonstrablyDead(probe: NonNullable<LockOptions["pidProbe"]>, pid: number) {
  try {
    await probe(pid);
    return false;
  } catch (error) {
    return errorCode(error) === "ESRCH";
  }
}

function defaultPidProbe(pid: number): void {
  process.kill(pid, 0);
}

export function getProcessInstanceId(create: () => string = randomUUID): string {
  const globals = globalThis as typeof globalThis & Record<symbol, unknown>;
  const existing = globals[PROCESS_INSTANCE_SYMBOL];
  if (existing !== undefined) {
    if (typeof existing !== "string" || !UUID.test(existing)) {
      throw new FileSafetyError("process instance", "global process identity is invalid");
    }
    return existing;
  }

  const generated = create();
  if (!UUID.test(generated)) {
    throw new FileSafetyError("process instance", "UUID generator returned an invalid identity");
  }
  globals[PROCESS_INSTANCE_SYMBOL] = generated;
  return generated;
}

export function currentProcessIdentity(): ProcessIdentity {
  return { processInstanceId: getProcessInstanceId(), pid: process.pid };
}

export function matchesBarrierEnvelope(
  barrier: DispatchBarrierV1,
  occurrenceToken: string,
  envelopedPrompt: string,
): boolean {
  return (
    barrier.occurrenceToken === occurrenceToken &&
    barrier.envelopedPromptSha256 === sha256Hex(envelopedPrompt)
  );
}

export function classifyBarrier(barrier: DispatchBarrierV1, now: number): BarrierClassification {
  assertTimestamp(now, "barrier classification");
  if (barrier.state === "running") return "running";
  return now - barrier.createdAt >= BARRIER_QUARANTINE_MS ? "quarantined" : "pending";
}

function transcriptContainsTerminalPair(
  barrier: DispatchBarrierV1,
  messages: readonly TranscriptMessage[],
): boolean {
  for (let userIndex = 0; userIndex < messages.length; userIndex += 1) {
    const user = messages[userIndex];
    if (user?.role !== "user" || barrier.envelopedPromptSha256 !== sha256Hex(user.content)) {
      continue;
    }
    for (let index = userIndex + 1; index < messages.length; index += 1) {
      const message = messages[index];
      if (message?.role === "user") break;
      if (message?.role === "assistant" && message.terminal === true) return true;
    }
  }
  return false;
}

export class SessionStateStore {
  readonly sessionKey: string;
  readonly sessionHash: string;
  readonly leasePath: string | undefined;
  readonly barrierPath: string;
  readonly lockPath: string;
  readonly #agentDir: string;
  readonly #sessionId: string;
  readonly #sessionFile: string | null;
  readonly #fileSystem: FileSystem;
  readonly #pid: number;
  readonly #processStartedAt: number | undefined;
  readonly #now: (() => number) | undefined;
  readonly #sleep: ((milliseconds: number) => Promise<void>) | undefined;
  readonly #pidProbe: NonNullable<LockOptions["pidProbe"]>;
  readonly #randomToken: (bytes: number) => string;
  readonly #stateDir: string;
  readonly #rootDir: string;
  readonly #leaseDir: string;
  readonly #barrierDir: string;
  readonly #lockDir: string;

  constructor(options: SessionStateStoreOptions) {
    if (resolve(options.agentDir) !== options.agentDir) {
      throw new FileSafetyError(options.agentDir, "agent directory must be absolute and canonical");
    }
    if (options.sessionId.length === 0) {
      throw new FileSafetyError("sessionId", "must be nonempty");
    }
    if (options.sessionFile !== null && resolve(options.sessionFile) !== options.sessionFile) {
      throw new FileSafetyError(options.sessionFile, "session file must be absolute and canonical");
    }

    this.#agentDir = options.agentDir;
    this.#sessionId = options.sessionId;
    this.#sessionFile = options.sessionFile;
    this.#fileSystem = options.fileSystem ?? nodeFileSystem;
    this.#pid = options.pid ?? process.pid;
    if (!Number.isSafeInteger(this.#pid) || this.#pid <= 0) {
      throw new FileSafetyError("process identity", "store PID must be a positive safe integer");
    }
    this.#processStartedAt = options.processStartedAt;
    this.#now = options.now;
    this.#sleep = options.sleep;
    this.#pidProbe = options.pidProbe ?? defaultPidProbe;
    this.#randomToken = options.randomToken ?? newToken;
    this.sessionKey =
      options.sessionFile === null
        ? `ephemeral:${options.sessionId}`
        : `file:${options.sessionFile}`;
    this.sessionHash = sha256Hex(this.sessionKey);
    this.#stateDir = join(this.#agentDir, "state");
    this.#rootDir = join(this.#stateDir, "pi-loop");
    this.#leaseDir = join(this.#rootDir, "leases");
    this.#barrierDir = join(this.#rootDir, "barriers");
    this.#lockDir = join(this.#rootDir, "locks");
    this.leasePath =
      options.sessionFile === null ? undefined : join(this.#leaseDir, `${this.sessionHash}.json`);
    this.barrierPath = join(this.#barrierDir, `${this.sessionHash}.json`);
    this.lockPath = join(this.#lockDir, `${this.sessionHash}.lock`);
  }

  get persisted(): boolean {
    return this.#sessionFile !== null;
  }

  async readLease(): Promise<LeaseV1 | undefined> {
    await this.#prepareStorage();
    if (this.leasePath === undefined) return undefined;
    return this.#readLeaseRecord();
  }

  async acquireOrRenewLease(owner: ProcessIdentity, now: number): Promise<LeaseV1 | undefined> {
    this.#assertLocalOwner(owner);
    assertTimestamp(now, "lease");
    const leasePath = this.leasePath;
    if (leasePath === undefined) {
      await this.#prepareStorage();
      return undefined;
    }
    const expiresAt = now + LEASE_DURATION_MS;
    if (!Number.isSafeInteger(expiresAt)) {
      throw new FileSafetyError(leasePath, "lease expiry exceeds the safe timestamp range");
    }

    return this.#withLock(async (lock) => {
      const current = await this.#readLeaseRecord();
      let lease: LeaseV1;
      if (current === undefined) {
        lease = this.#newLease(owner, now, expiresAt);
      } else if (sameOwner(current, owner)) {
        lease = parseLease({ ...current, expiresAt });
      } else {
        if (now < current.expiresAt) return undefined;
        if (!(await isDemonstrablyDead(this.#pidProbe, current.pid))) return undefined;
        lease = this.#newLease(owner, now, expiresAt);
      }
      await this.#writeRecord(leasePath, lease, lock);
      return structuredClone(lease);
    });
  }

  async releaseLease(token: string): Promise<void> {
    if (this.leasePath === undefined) {
      await this.#prepareStorage();
      return;
    }
    if (!OWNER_TOKEN.test(token)) return;
    await this.#withLock(async (lock) => {
      const current = await this.#readLeaseRecord();
      if (current?.token !== token) return;
      await this.#removeRecord(this.leasePath as string, "release", lock);
    });
  }

  async readBarrier(): Promise<DispatchBarrierV1 | undefined> {
    await this.#prepareStorage();
    return this.#readBarrierRecord();
  }

  async createBarrier(input: BarrierInput): Promise<DispatchBarrierV1> {
    this.#assertLocalOwner(input.owner);
    assertTimestamp(input.createdAt, "barrier");
    if (!OCCURRENCE_TOKEN.test(input.occurrenceToken)) {
      throw new FileSafetyError("occurrenceToken", "must be 16 lowercase hex characters");
    }

    return this.#withLock(async (lock) => {
      if ((await this.#readBarrierRecord()) !== undefined) throw new BarrierConflictError();
      if (this.leasePath !== undefined) {
        const lease = await this.#readLeaseRecord();
        if (
          lease === undefined ||
          lease.token !== input.leaseToken ||
          !sameOwner(lease, input.owner) ||
          lease.expiresAt <= input.createdAt
        ) {
          throw new LeaseOwnershipError();
        }
      }

      const barrier = parseBarrier({
        version: 1,
        sessionKey: this.sessionKey,
        sessionId: this.#sessionId,
        sessionFile: this.#sessionFile,
        taskId: input.taskId,
        occurrenceToken: input.occurrenceToken,
        envelopedPromptSha256: sha256Hex(input.envelopedPrompt),
        processInstanceId: input.owner.processInstanceId,
        pid: input.owner.pid,
        state: "pending",
        createdAt: input.createdAt,
        startedAt: null,
      });
      await this.#writeRecord(this.barrierPath, barrier, lock);
      return structuredClone(barrier);
    });
  }

  async markRunning(input: BarrierStartInput): Promise<void> {
    this.#assertLocalOwner(input.owner);
    assertTimestamp(input.startedAt, "barrier start");
    await this.#withLock(async (lock) => {
      const barrier = await this.#requireBarrierToken(input.occurrenceToken);
      if (
        !sameOwner(barrier, input.owner) ||
        barrier.envelopedPromptSha256 !== sha256Hex(input.envelopedPrompt)
      ) {
        throw new BarrierProofError("the running event does not match the pending barrier");
      }
      if (this.leasePath !== undefined) {
        const lease = await this.#readLeaseRecord();
        if (
          lease === undefined ||
          lease.token !== input.leaseToken ||
          !sameOwner(lease, input.owner) ||
          lease.expiresAt <= input.startedAt
        ) {
          throw new LeaseOwnershipError();
        }
      }
      if (input.startedAt < barrier.createdAt) {
        throw new FileSafetyError("barrier start", "cannot precede barrier creation");
      }
      if (barrier.state === "running") {
        if (barrier.startedAt !== input.startedAt) {
          throw new BarrierProofError("the barrier already has a different start timestamp");
        }
        return;
      }
      const running = parseBarrier({ ...barrier, state: "running", startedAt: input.startedAt });
      await this.#writeRecord(this.barrierPath, running, lock);
    });
  }

  async clearBarrier(token: string, proof: BarrierClearProof): Promise<void> {
    await this.#withLock(async (lock) => {
      const barrier = await this.#requireBarrierToken(token);
      if (!(await this.#validClearProof(barrier, proof))) throw new BarrierProofError();
      await this.#removeRecord(this.barrierPath, "clear", lock);
    });
  }

  #assertLocalOwner(owner: ProcessIdentity): void {
    assertProcessIdentity(owner);
    if (owner.pid !== this.#pid) {
      throw new FileSafetyError("process identity", "owner PID does not match this state store");
    }
  }

  #newLease(owner: ProcessIdentity, acquiredAt: number, expiresAt: number): LeaseV1 {
    if (this.#sessionFile === null)
      throw new LeaseOwnershipError("ephemeral sessions have no lease");
    return parseLease({
      version: 1,
      token: this.#validatedRandomToken(),
      processInstanceId: owner.processInstanceId,
      pid: owner.pid,
      sessionId: this.#sessionId,
      sessionFile: this.#sessionFile,
      acquiredAt,
      expiresAt,
    });
  }

  #validatedRandomToken(): string {
    const token = this.#randomToken(16);
    if (!OWNER_TOKEN.test(token)) {
      throw new FileSafetyError(this.#rootDir, "random token must be 32 lowercase hex characters");
    }
    return token;
  }

  async #validClearProof(barrier: DispatchBarrierV1, proof: BarrierClearProof): Promise<boolean> {
    switch (proof.kind) {
      case "settled-event":
        this.#assertLocalOwner(proof.owner);
        return (
          barrier.state === "running" &&
          sameOwner(barrier, proof.owner) &&
          barrier.envelopedPromptSha256 === sha256Hex(proof.envelopedPrompt)
        );
      case "terminal-transcript":
        return proof.piIdle && transcriptContainsTerminalPair(barrier, proof.messages);
      case "dead-owner":
        this.#assertLocalOwner(proof.requester);
        if (
          proof.requester.pid === barrier.pid ||
          proof.requester.processInstanceId === barrier.processInstanceId
        ) {
          return false;
        }
        return isDemonstrablyDead(this.#pidProbe, barrier.pid);
      case "claim-failed":
      case "dispatch-abandoned":
        this.#assertLocalOwner(proof.owner);
        return barrier.state === "pending" && sameOwner(barrier, proof.owner);
    }
  }

  async #requireBarrierToken(token: string): Promise<DispatchBarrierV1> {
    const barrier = await this.#readBarrierRecord();
    if (barrier === undefined || barrier.occurrenceToken !== token) throw new BarrierTokenError();
    return barrier;
  }

  async #readLeaseRecord(): Promise<LeaseV1 | undefined> {
    if (this.leasePath === undefined) return undefined;
    const value = await this.#readRecord(this.leasePath, "lease");
    if (value === undefined) return undefined;
    let lease: LeaseV1;
    try {
      lease = parseLease(value);
    } catch (error) {
      throw new CoordinationCorruptionError(this.leasePath, "invalid lease schema", {
        cause: error,
      });
    }
    if (lease.sessionId !== this.#sessionId || lease.sessionFile !== this.#sessionFile) {
      throw new CoordinationCorruptionError(
        this.leasePath,
        "lease session identity does not match",
      );
    }
    return lease;
  }

  async #readBarrierRecord(): Promise<DispatchBarrierV1 | undefined> {
    const value = await this.#readRecord(this.barrierPath, "barrier");
    if (value === undefined) return undefined;
    let barrier: DispatchBarrierV1;
    try {
      barrier = parseBarrier(value);
    } catch (error) {
      throw new CoordinationCorruptionError(this.barrierPath, "invalid barrier schema", {
        cause: error,
      });
    }
    if (
      barrier.sessionKey !== this.sessionKey ||
      barrier.sessionId !== this.#sessionId ||
      barrier.sessionFile !== this.#sessionFile
    ) {
      throw new CoordinationCorruptionError(
        this.barrierPath,
        "barrier session identity does not match",
      );
    }
    return barrier;
  }

  async #readRecord(path: string, kind: string): Promise<unknown | undefined> {
    const stat = await pathStat(this.#fileSystem, path);
    if (stat === undefined) return undefined;
    this.#assertRegular(path, stat);
    if (stat.size > STATE_RECORD_MAX_BYTES) {
      throw new CoordinationCorruptionError(path, `${kind} record exceeds 8 KiB`);
    }

    let handle: OpenFile | undefined;
    try {
      handle = await this.#fileSystem.open(path, constants.O_RDONLY | NO_FOLLOW);
      const opened = await handle.stat();
      this.#assertRegular(path, opened);
      if (opened.size > STATE_RECORD_MAX_BYTES) {
        throw new CoordinationCorruptionError(path, `${kind} record exceeds 8 KiB`);
      }
      const bytes = await readFileBounded(handle, STATE_RECORD_MAX_BYTES);
      if (bytes.byteLength > STATE_RECORD_MAX_BYTES) {
        throw new CoordinationCorruptionError(path, `${kind} record exceeds 8 KiB`);
      }
      try {
        return JSON.parse(bytes.toString("utf8"));
      } catch (error) {
        throw new CoordinationCorruptionError(path, `malformed ${kind} JSON`, { cause: error });
      }
    } catch (error) {
      if (errorCode(error) === "ENOENT") return undefined;
      if (["ELOOP", "EISDIR", "ENOTDIR"].includes(errorCode(error) ?? "")) {
        throw new FileSafetyError(path, "symbolic links and non-regular files are not allowed");
      }
      throw error;
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }

  async #writeRecord(
    path: string,
    record: LeaseV1 | DispatchBarrierV1,
    lock: { assertOwner(): Promise<void> },
  ) {
    const bytes = Buffer.from(`${JSON.stringify(record)}\n`, "utf8");
    if (bytes.byteLength > STATE_RECORD_MAX_BYTES) {
      throw new CoordinationCorruptionError(path, "state record exceeds 8 KiB");
    }
    const tempPath = `${path}.tmp-${this.#validatedRandomToken()}`;
    let tempCreated = false;
    try {
      await this.#assertAbsent(tempPath);
      let handle: OpenFile | undefined;
      try {
        handle = await this.#fileSystem.open(
          tempPath,
          constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | NO_FOLLOW,
          0o600,
        );
        tempCreated = true;
        await handle.writeFile(bytes);
        await handle.sync();
      } catch (error) {
        if (["EEXIST", "ELOOP"].includes(errorCode(error) ?? "")) {
          throw new FileSafetyError(tempPath, "temporary path exists or is a symbolic link");
        }
        throw error;
      } finally {
        await handle?.close().catch(() => undefined);
      }

      const target = await pathStat(this.#fileSystem, path);
      if (target !== undefined) this.#assertRegular(path, target);
      const temp = await pathStat(this.#fileSystem, tempPath);
      if (temp === undefined) throw new FileSafetyError(tempPath, "temporary file disappeared");
      this.#assertRegular(tempPath, temp);
      await lock.assertOwner();
      await this.#fileSystem.rename(tempPath, path);
      tempCreated = false;
      await flushDirectoryBestEffort(this.#fileSystem, dirname(path));
    } finally {
      if (tempCreated) {
        await this.#fileSystem
          .rm(tempPath, { recursive: false, force: true })
          .catch(() => undefined);
      }
    }
  }

  async #removeRecord(
    path: string,
    purpose: string,
    lock: { assertOwner(): Promise<void> },
  ): Promise<void> {
    const current = await pathStat(this.#fileSystem, path);
    if (current === undefined) return;
    this.#assertRegular(path, current);
    const retiredPath = `${path}.${purpose}-${this.#validatedRandomToken()}`;
    await this.#assertAbsent(retiredPath);
    await lock.assertOwner();
    try {
      await this.#fileSystem.rename(path, retiredPath);
    } catch (error) {
      if (errorCode(error) === "ENOENT") return;
      throw error;
    }
    await this.#fileSystem
      .rm(retiredPath, { recursive: false, force: true })
      .catch(() => undefined);
    await flushDirectoryBestEffort(this.#fileSystem, dirname(path));
  }

  async #assertAbsent(path: string): Promise<void> {
    const stat = await pathStat(this.#fileSystem, path);
    if (stat?.isSymbolicLink()) throw new FileSafetyError(path, "symbolic links are not allowed");
    if (stat !== undefined) throw new FileSafetyError(path, "target already exists");
  }

  #assertRegular(path: string, stat: FileStat): void {
    if (stat.isSymbolicLink()) throw new FileSafetyError(path, "symbolic links are not allowed");
    if (!stat.isFile()) throw new FileSafetyError(path, "expected a regular file");
  }

  async #prepareStorage(): Promise<void> {
    const agentStat = await pathStat(this.#fileSystem, this.#agentDir);
    if (agentStat === undefined || agentStat.isSymbolicLink() || !agentStat.isDirectory()) {
      throw new FileSafetyError(this.#agentDir, "agent path must be a real directory");
    }

    for (const path of [
      this.#stateDir,
      this.#rootDir,
      this.#leaseDir,
      this.#barrierDir,
      this.#lockDir,
    ]) {
      let stat = await pathStat(this.#fileSystem, path);
      let created = false;
      if (stat === undefined) {
        try {
          await this.#fileSystem.mkdir(path, { mode: 0o700 });
          created = true;
        } catch (error) {
          if (errorCode(error) !== "EEXIST") throw error;
        }
        stat = await pathStat(this.#fileSystem, path);
      }
      if (stat === undefined || stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new FileSafetyError(path, "coordination descendants must be real directories");
      }
      await setPrivateDirectoryMode(this.#fileSystem, path);
      if (created) await flushDirectoryBestEffort(this.#fileSystem, dirname(path));
    }

    for (const path of [this.leasePath, this.barrierPath]) {
      if (path === undefined) continue;
      const stat = await pathStat(this.#fileSystem, path);
      if (stat !== undefined) this.#assertRegular(path, stat);
    }
  }

  async #withLock<T>(
    operation: (lock: { assertOwner(): Promise<void> }) => Promise<T>,
  ): Promise<T> {
    await this.#prepareStorage();
    const lock = await acquireDirectoryLock({
      lockPath: this.lockPath,
      fileSystem: this.#fileSystem,
      randomToken: this.#randomToken,
      pidProbe: this.#pidProbe,
      pid: this.#pid,
      ...(this.#processStartedAt === undefined ? {} : { processStartedAt: this.#processStartedAt }),
      ...(this.#now === undefined ? {} : { now: this.#now }),
      ...(this.#sleep === undefined ? {} : { sleep: this.#sleep }),
    });
    try {
      return await operation(lock);
    } finally {
      await lock.release();
    }
  }
}
