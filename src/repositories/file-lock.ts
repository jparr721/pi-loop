import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import { newToken } from "../domain/ids.js";

export const LOCK_OWNER_MAX_BYTES = 4 * 1024;
export const LOCK_TIMEOUT_MS = 5_000;
export const LOCK_STALE_MS = 30_000;
const DEFAULT_RETRY_MS = 25;
const OWNER_FILE = "owner.json";
const RECOVERY_PREFIX = ".recovery-";
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;
const PROCESS_STARTED_AT = Math.max(0, Math.trunc(Date.now() - process.uptime() * 1_000));

export interface FileStat {
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
  readonly mode: number;
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

export interface OpenFile {
  stat(): Promise<FileStat>;
  readFile(): Promise<Buffer>;
  writeFile(data: string | Uint8Array): Promise<void>;
  read(
    buffer: Buffer,
    offset: number,
    length: number,
    position: number,
  ): Promise<{ bytesRead: number }>;
  write(
    buffer: Buffer,
    offset: number,
    length: number,
    position: number,
  ): Promise<{ bytesWritten: number }>;
  sync(): Promise<void>;
  close(): Promise<void>;
}

export async function readFileBounded(handle: OpenFile, maxBytes: number): Promise<Buffer> {
  const limit = maxBytes + 1;
  const buffer = Buffer.allocUnsafe(limit);
  let position = 0;
  while (position < limit) {
    const { bytesRead } = await handle.read(buffer, position, limit - position, position);
    if (!Number.isSafeInteger(bytesRead) || bytesRead < 0 || bytesRead > limit - position) {
      throw new FileSafetyError("file handle", "read returned an invalid byte count");
    }
    if (bytesRead === 0) break;
    position += bytesRead;
  }
  return buffer.subarray(0, position);
}

export interface FileSystem {
  lstat(path: string): Promise<FileStat>;
  realpath(path: string): Promise<string>;
  mkdir(path: string, options: { mode: number }): Promise<void>;
  chmod(path: string, mode: number): Promise<void>;
  open(path: string, flags: number, mode?: number): Promise<OpenFile>;
  rename(from: string, to: string): Promise<void>;
  rm(path: string, options: { recursive: boolean; force: boolean }): Promise<void>;
}

export const nodeFileSystem: FileSystem = {
  lstat: (path) => fs.lstat(path),
  realpath: (path) => fs.realpath(path),
  async mkdir(path, options) {
    await fs.mkdir(path, options);
  },
  async chmod(path, mode) {
    await fs.chmod(path, mode);
  },
  async open(path, flags, mode) {
    const handle = await fs.open(path, flags, mode);
    return {
      stat: () => handle.stat(),
      readFile: () => handle.readFile(),
      async writeFile(data) {
        await handle.writeFile(data);
      },
      async read(buffer, offset, length, position) {
        const { bytesRead } = await handle.read(buffer, offset, length, position);
        return { bytesRead };
      },
      async write(buffer, offset, length, position) {
        const { bytesWritten } = await handle.write(buffer, offset, length, position);
        return { bytesWritten };
      },
      async sync() {
        await handle.sync();
      },
      async close() {
        await handle.close();
      },
    };
  },
  async rename(from, to) {
    await fs.rename(from, to);
  },
  async rm(path, options) {
    await fs.rm(path, options);
  },
};

export interface LockOwner {
  version: 1;
  token: string;
  pid: number;
  processStartedAt: number;
  acquiredAt: number;
}

export type PidProbe = (pid: number) => void | Promise<void>;

export interface LockOptions {
  lockPath: string;
  now?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
  pid?: number;
  processStartedAt?: number;
  randomToken?: (bytes: number) => string;
  pidProbe?: PidProbe;
  fileSystem?: FileSystem;
  timeoutMs?: number;
  staleMs?: number;
  retryMs?: number;
}

export interface LockHandle {
  readonly token: string;
  assertOwner(): Promise<void>;
  release(): Promise<void>;
}

export class FileSafetyError extends Error {
  readonly path: string;

  constructor(path: string, detail: string) {
    super(`${path}: ${detail}`);
    this.name = "FileSafetyError";
    this.path = path;
  }
}

export class LockTimeoutError extends Error {
  readonly lockPath: string;

  constructor(lockPath: string) {
    super(`timed out acquiring lock ${lockPath}`);
    this.name = "LockTimeoutError";
    this.lockPath = lockPath;
  }
}

export class LockOwnershipError extends Error {
  readonly lockPath: string;

  constructor(lockPath: string) {
    super(`lock ownership was lost for ${lockPath}`);
    this.name = "LockOwnershipError";
    this.lockPath = lockPath;
  }
}

function defaultProcessStartedAt(): number {
  return PROCESS_STARTED_AT;
}

function defaultSleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function defaultPidProbe(pid: number): void {
  process.kill(pid, 0);
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return undefined;
  }
  return typeof error.code === "string" ? error.code : undefined;
}

function isSafeIntegerAtLeast(value: unknown, minimum: number): value is number {
  return Number.isSafeInteger(value) && typeof value === "number" && value >= minimum;
}

async function setPrivateDirectoryMode(fileSystem: FileSystem, path: string): Promise<void> {
  try {
    await fileSystem.chmod(path, 0o700);
  } catch (error) {
    if (!["ENOSYS", "ENOTSUP", "EOPNOTSUPP"].includes(errorCode(error) ?? "")) throw error;
  }
}

function parseOwner(value: unknown): LockOwner | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (
    Object.keys(record).length !== 5 ||
    record.version !== 1 ||
    typeof record.token !== "string" ||
    !/^[0-9a-f]{32}$/.test(record.token) ||
    !isSafeIntegerAtLeast(record.pid, 1) ||
    !isSafeIntegerAtLeast(record.processStartedAt, 0) ||
    !isSafeIntegerAtLeast(record.acquiredAt, 0)
  ) {
    return undefined;
  }
  return {
    version: 1,
    token: record.token,
    pid: record.pid,
    processStartedAt: record.processStartedAt,
    acquiredAt: record.acquiredAt,
  };
}

async function pathStat(fileSystem: FileSystem, path: string): Promise<FileStat | undefined> {
  try {
    return await fileSystem.lstat(path);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    throw error;
  }
}

async function lockDirectoryExists(fileSystem: FileSystem, path: string): Promise<boolean> {
  const stat = await pathStat(fileSystem, path);
  if (stat === undefined) return false;
  if (stat.isSymbolicLink()) {
    throw new FileSafetyError(path, "symbolic links are not allowed");
  }
  if (!stat.isDirectory()) {
    throw new FileSafetyError(path, "expected a directory");
  }
  return true;
}

async function readOwner(fileSystem: FileSystem, lockPath: string): Promise<LockOwner | undefined> {
  const ownerPath = `${lockPath}/${OWNER_FILE}`;
  let stat: FileStat | undefined;
  try {
    stat = await pathStat(fileSystem, ownerPath);
  } catch {
    return undefined;
  }
  if (
    stat === undefined ||
    stat.isSymbolicLink() ||
    !stat.isFile() ||
    stat.size > LOCK_OWNER_MAX_BYTES
  ) {
    return undefined;
  }

  let handle: OpenFile | undefined;
  try {
    handle = await fileSystem.open(ownerPath, constants.O_RDONLY | NO_FOLLOW);
    const openedStat = await handle.stat();
    if (!openedStat.isFile() || openedStat.size > LOCK_OWNER_MAX_BYTES) return undefined;
    const bytes = await readFileBounded(handle, LOCK_OWNER_MAX_BYTES);
    if (bytes.byteLength > LOCK_OWNER_MAX_BYTES) return undefined;
    return parseOwner(JSON.parse(bytes.toString("utf8")));
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function assertAbsentOrRejectSymlink(fileSystem: FileSystem, path: string): Promise<void> {
  const stat = await pathStat(fileSystem, path);
  if (stat?.isSymbolicLink()) {
    throw new FileSafetyError(path, "symbolic links are not allowed");
  }
  if (stat !== undefined) {
    throw new FileSafetyError(path, "temporary lock path already exists");
  }
}

async function writeOwner(
  fileSystem: FileSystem,
  lockPath: string,
  record: LockOwner,
): Promise<void> {
  const ownerPath = `${lockPath}/${OWNER_FILE}`;
  const bytes = Buffer.from(`${JSON.stringify(record)}\n`, "utf8");
  if (bytes.byteLength > LOCK_OWNER_MAX_BYTES) {
    throw new FileSafetyError(ownerPath, "owner record exceeds 4 KiB");
  }

  let handle: OpenFile | undefined;
  try {
    handle = await fileSystem.open(
      ownerPath,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | NO_FOLLOW,
      0o600,
    );
    await handle.writeFile(bytes);
    await handle.sync();
  } catch (error) {
    if (errorCode(error) === "EEXIST" || errorCode(error) === "ELOOP") {
      throw new FileSafetyError(ownerPath, "owner path already exists or is a symbolic link");
    }
    throw error;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function isDemonstrablyAbsent(probe: PidProbe, pid: number): Promise<boolean> {
  try {
    await probe(pid);
    return false;
  } catch (error) {
    return errorCode(error) === "ESRCH";
  }
}

interface RecoveryClaim {
  path: string;
  token: string;
}

type RecoveryOptions = Required<
  Pick<
    LockOptions,
    | "lockPath"
    | "now"
    | "pidProbe"
    | "fileSystem"
    | "staleMs"
    | "pid"
    | "processStartedAt"
    | "randomToken"
  >
>;

async function retireAbandonedRecoveryClaim(
  options: RecoveryOptions,
  claimPath: string,
): Promise<boolean> {
  const claim = await readOwner(options.fileSystem, claimPath);
  if (claim === undefined) return false;
  const observedAt = options.now();
  if (!isSafeIntegerAtLeast(observedAt, 0)) {
    throw new FileSafetyError(options.lockPath, "clock returned an invalid timestamp");
  }
  if (observedAt - claim.acquiredAt < options.staleMs) return false;
  if (!(await isDemonstrablyAbsent(options.pidProbe, claim.pid))) return false;

  const retiredPath = `${options.lockPath}/${RECOVERY_PREFIX}retired-${claim.token}`;
  const retiredStat = await pathStat(options.fileSystem, retiredPath);
  if (retiredStat?.isSymbolicLink()) {
    throw new FileSafetyError(retiredPath, "symbolic links are not allowed");
  }
  if (retiredStat !== undefined) return false;
  const confirmed = await readOwner(options.fileSystem, claimPath);
  if (confirmed?.token !== claim.token) return false;
  try {
    // The immediately preceding claim-owner re-read fences this retirement.
    await options.fileSystem.rename(claimPath, retiredPath);
    return true;
  } catch (error) {
    if (["ENOENT", "EEXIST", "ENOTEMPTY", "EISDIR"].includes(errorCode(error) ?? "")) {
      return false;
    }
    throw error;
  }
}

async function acquireRecoveryClaim(
  options: RecoveryOptions,
  observedOwner: LockOwner,
): Promise<RecoveryClaim | undefined> {
  const claimPath = `${options.lockPath}/${RECOVERY_PREFIX}${observedOwner.token}`;
  for (;;) {
    const current = await readOwner(options.fileSystem, options.lockPath);
    if (current?.token !== observedOwner.token) return undefined;

    const token = options.randomToken(16);
    if (!/^[0-9a-f]{32}$/.test(token)) {
      throw new FileSafetyError(claimPath, "random token must be 32 lowercase hex characters");
    }
    const stagingPath = `${options.lockPath}/${RECOVERY_PREFIX}stage-${observedOwner.token}-${token}`;
    let staged = false;
    try {
      await options.fileSystem.mkdir(stagingPath, { mode: 0o700 });
      staged = true;
      await setPrivateDirectoryMode(options.fileSystem, stagingPath);
      const acquiredAt = options.now();
      if (!isSafeIntegerAtLeast(acquiredAt, 0)) {
        throw new FileSafetyError(stagingPath, "clock returned an invalid timestamp");
      }
      await writeOwner(options.fileSystem, stagingPath, {
        version: 1,
        token,
        pid: options.pid,
        processStartedAt: options.processStartedAt,
        acquiredAt,
      });

      const confirmedOwner = await readOwner(options.fileSystem, options.lockPath);
      if (confirmedOwner?.token !== observedOwner.token) return undefined;
      const existingClaim = await pathStat(options.fileSystem, claimPath);
      if (existingClaim?.isSymbolicLink()) {
        throw new FileSafetyError(claimPath, "symbolic links are not allowed");
      }
      if (existingClaim !== undefined) {
        if (!(await retireAbandonedRecoveryClaim(options, claimPath))) return undefined;
        continue;
      }
      const confirmedClaim = await readOwner(options.fileSystem, stagingPath);
      if (confirmedClaim?.token !== token) return undefined;
      try {
        // The immediately preceding staged-claim owner re-read fences publication.
        await options.fileSystem.rename(stagingPath, claimPath);
        staged = false;
        return { path: claimPath, token };
      } catch (error) {
        if (["EEXIST", "ENOTEMPTY", "EISDIR"].includes(errorCode(error) ?? "")) {
          if (!(await retireAbandonedRecoveryClaim(options, claimPath))) return undefined;
          continue;
        }
        throw error;
      }
    } finally {
      if (staged) {
        await options.fileSystem
          .rm(stagingPath, { recursive: true, force: true })
          .catch(() => undefined);
      }
    }
  }
}

async function releaseRecoveryClaim(
  fileSystem: FileSystem,
  lockPath: string,
  claim: RecoveryClaim,
): Promise<void> {
  const current = await readOwner(fileSystem, claim.path);
  if (current?.token !== claim.token) return;
  const releasedPath = `${lockPath}/${RECOVERY_PREFIX}released-${claim.token}`;
  const releasedStat = await pathStat(fileSystem, releasedPath);
  if (releasedStat !== undefined) return;
  const confirmed = await readOwner(fileSystem, claim.path);
  if (confirmed?.token !== claim.token) return;
  try {
    // The immediately preceding claim-owner re-read fences this cleanup.
    await fileSystem.rename(claim.path, releasedPath);
  } catch (error) {
    if (["ENOENT", "EEXIST", "ENOTEMPTY"].includes(errorCode(error) ?? "")) return;
    throw error;
  }
  await fileSystem.rm(releasedPath, { recursive: true, force: true }).catch(() => undefined);
}

async function tryRecoverStaleLock(options: RecoveryOptions): Promise<boolean> {
  const { fileSystem, lockPath } = options;
  if (!(await lockDirectoryExists(fileSystem, lockPath))) return true;
  const observed = await readOwner(fileSystem, lockPath);
  const observedAt = options.now();
  if (!isSafeIntegerAtLeast(observedAt, 0)) {
    throw new FileSafetyError(lockPath, "clock returned an invalid timestamp");
  }
  if (observed === undefined || observedAt - observed.acquiredAt < options.staleMs) {
    return false;
  }
  if (!(await isDemonstrablyAbsent(options.pidProbe, observed.pid))) {
    return false;
  }

  const claim = await acquireRecoveryClaim(options, observed);
  if (claim === undefined) return false;
  let moved = false;
  try {
    const stalePath = `${lockPath}.stale-${observed.token}`;
    await assertAbsentOrRejectSymlink(fileSystem, stalePath);
    const confirmed = await readOwner(fileSystem, lockPath);
    if (confirmed?.token !== observed.token) return false;
    try {
      // The immediately preceding owner re-read is the fence for this rename.
      await fileSystem.rename(lockPath, stalePath);
      moved = true;
    } catch (error) {
      if (["ENOENT", "EEXIST", "ENOTEMPTY"].includes(errorCode(error) ?? "")) return false;
      throw error;
    }
    await fileSystem.rm(stalePath, { recursive: true, force: true }).catch(() => undefined);
    return true;
  } finally {
    if (!moved) await releaseRecoveryClaim(fileSystem, lockPath, claim);
  }
}

class DirectoryLockHandle implements LockHandle {
  readonly token: string;
  readonly #lockPath: string;
  readonly #fileSystem: FileSystem;
  #released = false;

  constructor(lockPath: string, token: string, fileSystem: FileSystem) {
    this.#lockPath = lockPath;
    this.token = token;
    this.#fileSystem = fileSystem;
  }

  async assertOwner(): Promise<void> {
    if (
      this.#released ||
      (await readOwner(this.#fileSystem, this.#lockPath))?.token !== this.token
    ) {
      throw new LockOwnershipError(this.#lockPath);
    }
  }

  async release(): Promise<void> {
    if (this.#released) return;
    const current = await readOwner(this.#fileSystem, this.#lockPath);
    if (current?.token !== this.token) return;

    const releasedPath = `${this.#lockPath}.release-${this.token}`;
    await assertAbsentOrRejectSymlink(this.#fileSystem, releasedPath);
    const confirmed = await readOwner(this.#fileSystem, this.#lockPath);
    if (confirmed?.token !== this.token) return;
    try {
      // The immediately preceding owner re-read is the fence for this rename.
      await this.#fileSystem.rename(this.#lockPath, releasedPath);
    } catch (error) {
      if (errorCode(error) === "ENOENT") return;
      throw error;
    }
    this.#released = true;
    await this.#fileSystem
      .rm(releasedPath, { recursive: true, force: true })
      .catch(() => undefined);
  }
}

export async function acquireDirectoryLock(options: LockOptions): Promise<LockHandle> {
  const fileSystem = options.fileSystem ?? nodeFileSystem;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const pidProbe = options.pidProbe ?? defaultPidProbe;
  const timeoutMs = options.timeoutMs ?? LOCK_TIMEOUT_MS;
  const staleMs = options.staleMs ?? LOCK_STALE_MS;
  const retryMs = options.retryMs ?? DEFAULT_RETRY_MS;
  const pid = options.pid ?? process.pid;
  const processStartedAt = options.processStartedAt ?? defaultProcessStartedAt();
  const randomToken = options.randomToken ?? newToken;

  if (!isSafeIntegerAtLeast(pid, 1) || !isSafeIntegerAtLeast(processStartedAt, 0)) {
    throw new FileSafetyError(options.lockPath, "invalid process identity");
  }
  const startedAt = now();
  if (!isSafeIntegerAtLeast(startedAt, 0)) {
    throw new FileSafetyError(options.lockPath, "clock returned an invalid timestamp");
  }
  if (
    !isSafeIntegerAtLeast(timeoutMs, 0) ||
    !isSafeIntegerAtLeast(staleMs, 0) ||
    !isSafeIntegerAtLeast(retryMs, 1)
  ) {
    throw new FileSafetyError(options.lockPath, "invalid lock timing configuration");
  }
  const deadline = startedAt + timeoutMs;
  if (!Number.isSafeInteger(deadline)) {
    throw new FileSafetyError(options.lockPath, "lock deadline exceeds the safe timestamp range");
  }

  for (;;) {
    let created = false;
    try {
      await fileSystem.mkdir(options.lockPath, { mode: 0o700 });
      created = true;
      await setPrivateDirectoryMode(fileSystem, options.lockPath);
      const token = randomToken(16);
      if (!/^[0-9a-f]{32}$/.test(token)) {
        throw new FileSafetyError(
          options.lockPath,
          "random token must be 32 lowercase hex characters",
        );
      }
      const acquiredAt = now();
      if (!isSafeIntegerAtLeast(acquiredAt, 0)) {
        throw new FileSafetyError(options.lockPath, "clock returned an invalid timestamp");
      }
      await writeOwner(fileSystem, options.lockPath, {
        version: 1,
        token,
        pid,
        processStartedAt,
        acquiredAt,
      });
      return new DirectoryLockHandle(options.lockPath, token, fileSystem);
    } catch (error) {
      if (created) {
        await fileSystem
          .rm(options.lockPath, { recursive: true, force: true })
          .catch(() => undefined);
        throw error;
      }
      if (errorCode(error) !== "EEXIST") throw error;
    }

    const retryAt = now();
    if (!isSafeIntegerAtLeast(retryAt, 0)) {
      throw new FileSafetyError(options.lockPath, "clock returned an invalid timestamp");
    }
    if (retryAt >= deadline) throw new LockTimeoutError(options.lockPath);

    if (
      await tryRecoverStaleLock({
        fileSystem,
        lockPath: options.lockPath,
        now,
        pidProbe,
        staleMs,
        pid,
        processStartedAt,
        randomToken,
      })
    ) {
      continue;
    }

    const currentTime = now();
    if (!isSafeIntegerAtLeast(currentTime, 0)) {
      throw new FileSafetyError(options.lockPath, "clock returned an invalid timestamp");
    }
    const remaining = deadline - currentTime;
    if (remaining <= 0) throw new LockTimeoutError(options.lockPath);
    await sleep(Math.min(retryMs, remaining));
  }
}
