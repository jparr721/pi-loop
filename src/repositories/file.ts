import { constants } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { join, resolve } from "node:path";
import { parseTaskFile } from "../domain/schema.js";
import type { DurableJobV1, SchedulerJob, TaskFileV1 } from "../domain/types.js";
import { newToken } from "../domain/ids.js";
import {
  type AdvanceJob,
  type ClaimResult,
  MAX_JOBS_PER_REPOSITORY,
  RepositoryConflictError,
  RepositoryLimitError,
  type TaskRepository,
} from "./contracts.js";
import {
  acquireDirectoryLock,
  type FileStat,
  type FileSystem,
  type OpenFile,
  FileSafetyError,
  readFileBounded,
  type LockOptions,
  nodeFileSystem,
} from "./file-lock.js";

export const TASK_FILE_MAX_BYTES = 2 * 1024 * 1024;
const TASK_FILE_NAME = "scheduled_tasks.json";
const BACKUP_SUFFIX = ".bak";
const LOCK_SUFFIX = ".lock";
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;

export interface FileTaskRepositoryOptions {
  projectDir: string;
  sessionId: string;
  sessionFile: string;
  advance: AdvanceJob;
  now?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
  pid?: number;
  processStartedAt?: number;
  randomToken?: (bytes: number) => string;
  pidProbe?: LockOptions["pidProbe"];
  fileSystem?: FileSystem;
}

export interface RepairResult {
  repaired: boolean;
  sourcePath: string;
  destinationPath: string;
  diagnosticPath: string | null;
}

export class FileCorruptionError extends Error {
  readonly path: string;

  constructor(path: string, detail: string, options?: ErrorOptions) {
    super(`${path}: ${detail}`, options);
    this.name = "FileCorruptionError";
    this.path = path;
  }
}

export class RepairError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "RepairError";
  }
}

interface DirectoryIdentity {
  readonly path: string;
  readonly dev: number;
  readonly ino: number;
}

interface StorageIdentity {
  readonly project: DirectoryIdentity;
  readonly pi: DirectoryIdentity;
}

interface ReadFile {
  document: TaskFileV1;
  bytes: Buffer;
}

interface Mutation<T> {
  changed: boolean;
  jobs: DurableJobV1[];
  value: T;
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  return typeof error.code === "string" ? error.code : undefined;
}

async function setPrivateDirectoryMode(fileSystem: FileSystem, path: string): Promise<void> {
  try {
    await fileSystem.chmod(path, 0o700);
  } catch (error) {
    if (!["ENOSYS", "ENOTSUP", "EOPNOTSUPP"].includes(errorCode(error) ?? "")) throw error;
  }
}

function compareJobs(left: SchedulerJob, right: SchedulerJob): number {
  return (
    left.nextRunAt - right.nextRunAt ||
    left.createdAt - right.createdAt ||
    (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
  );
}

function toView(job: DurableJobV1): SchedulerJob {
  return structuredClone({ ...job, durable: true });
}

function toStored(job: SchedulerJob): DurableJobV1 {
  const { durable: _durable, ...stored } = structuredClone(job);
  if (stored.sessionFile === null) {
    throw new FileSafetyError("sessionFile", "durable jobs require a persisted session file");
  }
  return { ...stored, sessionFile: stored.sessionFile };
}

function emptyDocument(): TaskFileV1 {
  return { version: 1, revision: 0, jobs: [] };
}

function validateRepositoryDocument(document: TaskFileV1, path: string): TaskFileV1 {
  const ids = new Set<string>();
  const sessionCounts = new Map<string, number>();
  for (const job of document.jobs) {
    if (ids.has(job.id)) {
      throw new FileCorruptionError(path, `duplicate job ID ${job.id}`);
    }
    ids.add(job.id);
    const sessionKey = JSON.stringify([job.sessionId, job.sessionFile]);
    const count = (sessionCounts.get(sessionKey) ?? 0) + 1;
    if (count > MAX_JOBS_PER_REPOSITORY) {
      throw new FileCorruptionError(path, "session job limit exceeds 50");
    }
    sessionCounts.set(sessionKey, count);
  }
  return document;
}

function serializeDocument(document: TaskFileV1): Buffer {
  const bytes = Buffer.from(`${JSON.stringify(document)}\n`, "utf8");
  if (bytes.byteLength > TASK_FILE_MAX_BYTES) {
    throw new FileCorruptionError(TASK_FILE_NAME, "task file would exceed 2 MiB");
  }
  return bytes;
}

export class FileTaskRepository implements TaskRepository {
  readonly #projectDir: string;
  readonly #sessionId: string;
  readonly #sessionFile: string;
  readonly #advance: AdvanceJob;
  readonly #fileSystem: FileSystem;
  readonly #now: (() => number) | undefined;
  readonly #sleep: ((milliseconds: number) => Promise<void>) | undefined;
  readonly #pid: number | undefined;
  readonly #processStartedAt: number | undefined;
  readonly #randomToken: (bytes: number) => string;
  readonly #pidProbe?: LockOptions["pidProbe"];
  readonly #piDir: string;
  readonly #primaryPath: string;
  readonly #backupPath: string;
  readonly #lockPath: string;

  constructor(options: FileTaskRepositoryOptions) {
    if (!options.sessionId) {
      throw new FileSafetyError("sessionId", "must be nonempty");
    }
    if (resolve(options.projectDir) !== options.projectDir) {
      throw new FileSafetyError(options.projectDir, "project path must be absolute and canonical");
    }
    if (resolve(options.sessionFile) !== options.sessionFile) {
      throw new FileSafetyError(options.sessionFile, "session path must be absolute and canonical");
    }

    this.#projectDir = options.projectDir;
    this.#sessionId = options.sessionId;
    this.#sessionFile = options.sessionFile;
    this.#advance = options.advance;
    this.#fileSystem = options.fileSystem ?? nodeFileSystem;
    this.#now = options.now;
    this.#sleep = options.sleep;
    this.#pid = options.pid;
    this.#processStartedAt = options.processStartedAt;
    this.#randomToken = options.randomToken ?? newToken;
    this.#pidProbe = options.pidProbe;
    this.#piDir = join(this.#projectDir, ".pi");
    this.#primaryPath = join(this.#piDir, TASK_FILE_NAME);
    this.#backupPath = `${this.#primaryPath}${BACKUP_SUFFIX}`;
    this.#lockPath = `${this.#primaryPath}${LOCK_SUFFIX}`;
  }

  async list(): Promise<SchedulerJob[]> {
    const read = await this.#readCurrent(false);
    return read.document.jobs
      .filter((job) => this.#belongsToSession(job))
      .map(toView)
      .sort(compareJobs);
  }

  async get(id: string): Promise<SchedulerJob | undefined> {
    const read = await this.#readCurrent(false);
    const found = read.document.jobs.find((job) => job.id === id && this.#belongsToSession(job));
    return found === undefined ? undefined : toView(found);
  }

  async create(job: SchedulerJob): Promise<void> {
    this.#assertInputSession(job);
    const stored = toStored(job);
    await this.#mutate((document) => {
      if (document.jobs.some(({ id }) => id === stored.id)) {
        throw new RepositoryConflictError(stored.id);
      }
      if (
        document.jobs.filter((candidate) => this.#belongsToSession(candidate)).length >=
        MAX_JOBS_PER_REPOSITORY
      ) {
        throw new RepositoryLimitError();
      }
      return { changed: true, jobs: [...document.jobs, stored], value: undefined };
    });
  }

  update(
    id: string,
    mutate: (job: SchedulerJob) => SchedulerJob | null,
  ): Promise<SchedulerJob | undefined> {
    return this.#mutate((document) => {
      const index = document.jobs.findIndex((job) => job.id === id && this.#belongsToSession(job));
      if (index < 0) {
        return { changed: false, jobs: document.jobs, value: undefined };
      }
      const current = document.jobs[index];
      if (current === undefined) {
        return { changed: false, jobs: document.jobs, value: undefined };
      }
      const updated = mutate(toView(current));
      const jobs = [...document.jobs];
      if (updated === null) {
        jobs.splice(index, 1);
        return { changed: true, jobs, value: undefined };
      }
      this.#assertSameJob(id, updated);
      const stored = toStored(updated);
      jobs[index] = stored;
      return { changed: true, jobs, value: toView(stored) };
    });
  }

  delete(id: string): Promise<boolean> {
    return this.#mutate((document) => {
      const index = document.jobs.findIndex((job) => job.id === id && this.#belongsToSession(job));
      if (index < 0) return { changed: false, jobs: document.jobs, value: false };
      const jobs = [...document.jobs];
      jobs.splice(index, 1);
      return { changed: true, jobs, value: true };
    });
  }

  claimDue(claimTime: number, id: string, expectedJob: SchedulerJob): Promise<ClaimResult> {
    const expectedSnapshot = structuredClone(expectedJob);
    return this.#mutate((document) => {
      const index = document.jobs.findIndex((job) => job.id === id && this.#belongsToSession(job));
      const found = index < 0 ? undefined : document.jobs[index];
      if (
        found === undefined ||
        !isDeepStrictEqual(toView(found), expectedSnapshot) ||
        found.state !== "scheduled" ||
        (found.nextRunAt > claimTime &&
          !(found.kind === "cron" && found.recurring && found.expiresAt <= claimTime))
      ) {
        return { changed: false, jobs: document.jobs, value: undefined };
      }

      const result = this.#advance(toView(found), claimTime);
      this.#assertSameJob(id, result.claimedJob);
      const jobs = [...document.jobs];
      let persistedJob: SchedulerJob | null = null;
      if (result.persistedJob === null) {
        jobs.splice(index, 1);
      } else {
        this.#assertSameJob(id, result.persistedJob);
        const stored = toStored(result.persistedJob);
        jobs[index] = stored;
        persistedJob = toView(stored);
      }
      return {
        changed: true,
        jobs,
        value: structuredClone({
          claimedJob: result.claimedJob,
          persistedJob,
          dispatchPromptMode: result.dispatchPromptMode,
        }),
      };
    });
  }

  async repairFromBackup(confirm: boolean): Promise<RepairResult> {
    const storage = await this.#prepareStorage(true);
    if (storage === undefined) throw new FileSafetyError(this.#piDir, "storage disappeared");
    const lock = await this.#acquireLock();
    let restoreTemp: string | undefined;
    let diagnosticTemp: string | undefined;
    try {
      await this.#assertStorageIdentity(storage);
      await this.#assertProtectedPaths();
      const primaryStat = await this.#pathStat(this.#primaryPath);
      const primaryMissing = primaryStat === undefined;
      if (!primaryMissing) {
        this.#assertRegularStat(this.#primaryPath, primaryStat);
        let primaryInvalid = false;
        try {
          await this.#readDocument(this.#primaryPath, true);
        } catch (error) {
          if (!(error instanceof FileCorruptionError)) throw error;
          primaryInvalid = true;
        }
        if (!primaryInvalid) {
          throw new RepairError("repair is unavailable while the primary is valid");
        }
      }

      let backup: ReadFile;
      try {
        const found = await this.#readDocument(this.#backupPath, true);
        if (found === undefined) throw new RepairError("repair requires a backup file");
        backup = found;
      } catch (error) {
        if (error instanceof FileSafetyError || error instanceof RepairError) throw error;
        throw new RepairError("repair requires a valid backup file", { cause: error });
      }

      const preview: RepairResult = {
        repaired: false,
        sourcePath: this.#backupPath,
        destinationPath: this.#primaryPath,
        diagnosticPath: null,
      };
      await this.#assertStorageIdentity(storage);
      if (!confirm) return preview;

      restoreTemp = this.#temporaryPath("repair");
      await this.#writeTemp(restoreTemp, backup.bytes, storage);
      let diagnosticPath: string | null = null;
      if (!primaryMissing) {
        diagnosticTemp = this.#temporaryPath("diagnostic");
        await this.#assertStorageIdentity(storage);
        await this.#copyToTemp(this.#primaryPath, diagnosticTemp, storage);
        diagnosticPath = await this.#diagnosticPath();
        await this.#assertAbsentTarget(diagnosticPath);
        await this.#assertTempSource(diagnosticTemp);
        await lock.assertOwner();
        await this.#assertStorageIdentity(storage);
        await this.#fileSystem.rename(diagnosticTemp, diagnosticPath);
        diagnosticTemp = undefined;
      }
      if (primaryMissing) {
        await this.#assertAbsentTarget(this.#primaryPath);
      } else {
        await this.#assertReplaceTarget(this.#primaryPath, true);
      }
      await this.#assertTempSource(restoreTemp);
      await lock.assertOwner();
      await this.#assertStorageIdentity(storage);
      await this.#fileSystem.rename(restoreTemp, this.#primaryPath);
      restoreTemp = undefined;
      await this.#flushDirectoryBestEffort();
      return {
        repaired: true,
        sourcePath: this.#backupPath,
        destinationPath: this.#primaryPath,
        diagnosticPath,
      };
    } finally {
      if (restoreTemp !== undefined) await this.#cleanupTemp(restoreTemp);
      if (diagnosticTemp !== undefined) await this.#cleanupTemp(diagnosticTemp);
      await lock.release();
    }
  }

  #assertInputSession(job: SchedulerJob): void {
    if (job.sessionId !== this.#sessionId || job.sessionFile !== this.#sessionFile) {
      throw new RepositoryConflictError(job.id);
    }
  }

  #assertSameJob(id: string, job: SchedulerJob): void {
    if (job.id !== id) throw new RepositoryConflictError(job.id);
    this.#assertInputSession(job);
  }

  #belongsToSession(job: DurableJobV1): boolean {
    return job.sessionId === this.#sessionId && job.sessionFile === this.#sessionFile;
  }

  async #mutate<T>(operation: (document: TaskFileV1) => Mutation<T>): Promise<T> {
    const storage = await this.#prepareStorage(true);
    if (storage === undefined) throw new FileSafetyError(this.#piDir, "storage disappeared");
    const lock = await this.#acquireLock();
    let primaryTemp: string | undefined;
    let backupTemp: string | undefined;
    try {
      await this.#assertStorageIdentity(storage);
      await this.#assertProtectedPaths();
      const current = await this.#readCurrent(true, storage);
      const mutation = operation(structuredClone(current.document));
      if (!mutation.changed) return structuredClone(mutation.value);

      const next = validateRepositoryDocument(
        parseTaskFile({
          version: 1,
          revision: current.document.revision + 1,
          jobs: mutation.jobs,
        }),
        this.#primaryPath,
      );
      const nextBytes = serializeDocument(next);
      primaryTemp = this.#temporaryPath("primary");
      await this.#writeTemp(primaryTemp, nextBytes, storage);

      if (current.bytes.byteLength > 0) {
        backupTemp = this.#temporaryPath("backup");
        await this.#writeTemp(backupTemp, current.bytes, storage);
        await this.#assertReplaceTarget(this.#backupPath, false);
        await this.#assertTempSource(backupTemp);
        await lock.assertOwner();
        await this.#assertStorageIdentity(storage);
        await this.#fileSystem.rename(backupTemp, this.#backupPath);
        backupTemp = undefined;
      }

      if (current.bytes.byteLength > 0) {
        await this.#assertReplaceTarget(this.#primaryPath, true);
      } else {
        await this.#assertAbsentTarget(this.#primaryPath);
      }
      await this.#assertTempSource(primaryTemp);
      await lock.assertOwner();
      await this.#assertStorageIdentity(storage);
      await this.#fileSystem.rename(primaryTemp, this.#primaryPath);
      primaryTemp = undefined;
      await this.#flushDirectoryBestEffort();
      return structuredClone(mutation.value);
    } finally {
      if (primaryTemp !== undefined) await this.#cleanupTemp(primaryTemp);
      if (backupTemp !== undefined) await this.#cleanupTemp(backupTemp);
      await lock.release();
    }
  }

  async #readCurrent(underLock: boolean, expectedStorage?: StorageIdentity): Promise<ReadFile> {
    const storage = expectedStorage ?? (await this.#prepareStorage(underLock));
    if (storage === undefined) {
      return underLock
        ? { document: emptyDocument(), bytes: Buffer.alloc(0) }
        : this.#readAfterObservedAbsence();
    }
    await this.#assertStorageIdentity(storage);
    await this.#assertProtectedPaths();
    const primary = await this.#readDocument(this.#primaryPath, false);
    await this.#assertStorageIdentity(storage);
    if (primary !== undefined) return primary;
    if (!underLock) return this.#readAfterObservedAbsence();
    if ((await this.#pathStat(this.#backupPath)) !== undefined) {
      await this.#assertStorageIdentity(storage);
      throw new FileCorruptionError(this.#primaryPath, "primary is absent while a backup exists");
    }
    await this.#assertStorageIdentity(storage);
    return { document: emptyDocument(), bytes: Buffer.alloc(0) };
  }

  async #readAfterObservedAbsence(): Promise<ReadFile> {
    const storage = await this.#prepareStorage(true);
    if (storage === undefined) throw new FileSafetyError(this.#piDir, "storage disappeared");
    const lock = await this.#acquireLock();
    try {
      await this.#assertStorageIdentity(storage);
      return await this.#readCurrent(true, storage);
    } finally {
      await lock.release();
    }
  }

  async #readDocument(path: string, required: boolean): Promise<ReadFile | undefined> {
    const stat = await this.#pathStat(path);
    if (stat === undefined) {
      if (required) throw new FileCorruptionError(path, "file is missing");
      return undefined;
    }
    this.#assertRegularStat(path, stat);
    if (stat.size > TASK_FILE_MAX_BYTES) {
      throw new FileCorruptionError(path, "file exceeds 2 MiB");
    }

    let handle: OpenFile | undefined;
    try {
      handle = await this.#fileSystem.open(path, constants.O_RDONLY | NO_FOLLOW);
      const openedStat = await handle.stat();
      if (!openedStat.isFile()) throw new FileSafetyError(path, "expected a regular file");
      if (openedStat.size > TASK_FILE_MAX_BYTES) {
        throw new FileCorruptionError(path, "file exceeds 2 MiB");
      }
      const bytes = await readFileBounded(handle, TASK_FILE_MAX_BYTES);
      if (bytes.byteLength > TASK_FILE_MAX_BYTES) {
        throw new FileCorruptionError(path, "file exceeds 2 MiB");
      }
      let value: unknown;
      try {
        value = JSON.parse(bytes.toString("utf8"));
      } catch (error) {
        throw new FileCorruptionError(path, "malformed JSON", { cause: error });
      }
      try {
        return { document: validateRepositoryDocument(parseTaskFile(value), path), bytes };
      } catch (error) {
        if (error instanceof FileCorruptionError) throw error;
        throw new FileCorruptionError(path, "invalid task-file schema", { cause: error });
      }
    } catch (error) {
      if (!required && errorCode(error) === "ENOENT") return undefined;
      if (["ELOOP", "EISDIR", "ENOTDIR"].includes(errorCode(error) ?? "")) {
        throw new FileSafetyError(path, "symbolic links and non-regular files are not allowed");
      }
      throw error;
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }

  async #prepareStorage(create: boolean): Promise<StorageIdentity | undefined> {
    const project = await this.#captureDirectoryIdentity(this.#projectDir, true);
    if (project === undefined) {
      throw new FileSafetyError(this.#projectDir, "project directory does not exist");
    }

    let pi = await this.#captureDirectoryIdentity(this.#piDir, false);
    let createdPiDirectory = false;
    if (pi === undefined && create) {
      try {
        await this.#fileSystem.mkdir(this.#piDir, { mode: 0o700 });
        createdPiDirectory = true;
      } catch (error) {
        if (errorCode(error) !== "EEXIST") throw error;
      }
      pi = await this.#captureDirectoryIdentity(this.#piDir, true);
    }
    if (pi === undefined) {
      await this.#assertDirectoryIdentity(project);
      return undefined;
    }
    if (create) await setPrivateDirectoryMode(this.#fileSystem, this.#piDir);
    if (createdPiDirectory) await this.#flushDirectoryBestEffort(this.#projectDir);
    await this.#assertDirectoryIdentity(project);
    await this.#assertDirectoryIdentity(pi);
    return { project, pi };
  }

  async #captureDirectoryIdentity(
    path: string,
    required: boolean,
  ): Promise<DirectoryIdentity | undefined> {
    let stat: FileStat | undefined;
    try {
      stat = await this.#pathStat(path);
    } catch (error) {
      throw new FileSafetyError(path, `cannot inspect directory: ${String(error)}`);
    }
    if (stat === undefined) {
      if (required) throw new FileSafetyError(path, "directory does not exist");
      return undefined;
    }
    if (stat.isSymbolicLink()) {
      throw new FileSafetyError(path, "symbolic links are not allowed");
    }
    if (!stat.isDirectory()) throw new FileSafetyError(path, "expected a directory");

    let canonical: string;
    try {
      canonical = await this.#fileSystem.realpath(path);
    } catch (error) {
      throw new FileSafetyError(path, `cannot resolve directory: ${String(error)}`);
    }
    if (canonical !== path) {
      throw new FileSafetyError(path, "directory path must be real and canonical");
    }
    return { path, dev: stat.dev, ino: stat.ino };
  }

  async #assertDirectoryIdentity(expected: DirectoryIdentity): Promise<void> {
    const current = await this.#captureDirectoryIdentity(expected.path, true);
    if (current === undefined || current.dev !== expected.dev || current.ino !== expected.ino) {
      throw new FileSafetyError(expected.path, "directory identity changed during transaction");
    }
  }

  async #assertStorageIdentity(expected: StorageIdentity): Promise<void> {
    await this.#assertDirectoryIdentity(expected.project);
    await this.#assertDirectoryIdentity(expected.pi);
    await this.#assertDirectoryIdentity(expected.project);
  }

  async #assertProtectedPaths(): Promise<void> {
    for (const [path, kind] of [
      [this.#primaryPath, "file"],
      [this.#backupPath, "file"],
      [this.#lockPath, "directory"],
    ] as const) {
      const stat = await this.#pathStat(path);
      if (stat === undefined) continue;
      if (stat.isSymbolicLink()) {
        throw new FileSafetyError(path, "symbolic links are not allowed");
      }
      if (kind === "file" && !stat.isFile()) {
        throw new FileSafetyError(path, "expected a regular file");
      }
      if (kind === "directory" && !stat.isDirectory()) {
        throw new FileSafetyError(path, "expected a directory");
      }
    }
  }

  async #pathStat(path: string): Promise<FileStat | undefined> {
    try {
      return await this.#fileSystem.lstat(path);
    } catch (error) {
      if (errorCode(error) === "ENOENT") return undefined;
      throw error;
    }
  }

  #assertRegularStat(path: string, stat: FileStat): void {
    if (stat.isSymbolicLink()) throw new FileSafetyError(path, "symbolic links are not allowed");
    if (!stat.isFile()) throw new FileSafetyError(path, "expected a regular file");
  }

  async #assertReplaceTarget(path: string, mustExist: boolean): Promise<void> {
    const stat = await this.#pathStat(path);
    if (stat === undefined) {
      if (mustExist) throw new FileSafetyError(path, "replace target disappeared");
      return;
    }
    this.#assertRegularStat(path, stat);
  }

  async #assertAbsentTarget(path: string): Promise<void> {
    const stat = await this.#pathStat(path);
    if (stat?.isSymbolicLink()) {
      throw new FileSafetyError(path, "symbolic links are not allowed");
    }
    if (stat !== undefined) throw new FileSafetyError(path, "target already exists");
  }

  async #assertTempSource(path: string): Promise<void> {
    const stat = await this.#pathStat(path);
    if (stat === undefined) throw new FileSafetyError(path, "temporary file disappeared");
    this.#assertRegularStat(path, stat);
  }

  #temporaryPath(purpose: string): string {
    const token = this.#randomToken(16);
    if (!/^[0-9a-f]{32}$/.test(token)) {
      throw new FileSafetyError(this.#piDir, "random token must be 32 lowercase hex characters");
    }
    return join(this.#piDir, `.${TASK_FILE_NAME}.${purpose}.tmp-${token}`);
  }

  async #writeTemp(path: string, bytes: Buffer, storage: StorageIdentity): Promise<void> {
    await this.#assertStorageIdentity(storage);
    const existing = await this.#pathStat(path);
    if (existing?.isSymbolicLink()) {
      throw new FileSafetyError(path, "symbolic links are not allowed for temporary files");
    }
    if (existing !== undefined) throw new FileSafetyError(path, "temporary file already exists");

    let handle: OpenFile | undefined;
    try {
      await this.#assertStorageIdentity(storage);
      handle = await this.#fileSystem.open(
        path,
        constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | NO_FOLLOW,
        0o600,
      );
      await this.#assertStorageIdentity(storage);
      await handle.writeFile(bytes);
      await handle.sync();
    } catch (error) {
      if (["EEXIST", "ELOOP"].includes(errorCode(error) ?? "")) {
        throw new FileSafetyError(path, "temporary path exists or is a symbolic link");
      }
      throw error;
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }

  async #copyToTemp(
    sourcePath: string,
    destinationPath: string,
    storage: StorageIdentity,
  ): Promise<void> {
    await this.#assertStorageIdentity(storage);
    await this.#assertTempSource(sourcePath);
    await this.#assertAbsentTarget(destinationPath);
    let source: OpenFile | undefined;
    let destination: OpenFile | undefined;
    try {
      await this.#assertStorageIdentity(storage);
      source = await this.#fileSystem.open(sourcePath, constants.O_RDONLY | NO_FOLLOW);
      const sourceStat = await source.stat();
      if (!sourceStat.isFile()) {
        throw new FileSafetyError(sourcePath, "expected a regular file");
      }
      await this.#assertStorageIdentity(storage);
      destination = await this.#fileSystem.open(
        destinationPath,
        constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | NO_FOLLOW,
        0o600,
      );
      await this.#assertStorageIdentity(storage);
      const buffer = Buffer.allocUnsafe(64 * 1024);
      let position = 0;
      while (position < sourceStat.size) {
        const length = Math.min(buffer.byteLength, sourceStat.size - position);
        const { bytesRead } = await source.read(buffer, 0, length, position);
        if (bytesRead === 0) {
          throw new FileCorruptionError(sourcePath, "source changed while preserving diagnostic");
        }
        let written = 0;
        while (written < bytesRead) {
          const result = await destination.write(
            buffer,
            written,
            bytesRead - written,
            position + written,
          );
          if (result.bytesWritten <= 0) {
            throw new FileCorruptionError(destinationPath, "failed to copy diagnostic data");
          }
          written += result.bytesWritten;
        }
        position += bytesRead;
      }
      await destination.sync();
    } catch (error) {
      if (["EEXIST", "ELOOP"].includes(errorCode(error) ?? "")) {
        throw new FileSafetyError(destinationPath, "temporary path exists or is a symbolic link");
      }
      throw error;
    } finally {
      await source?.close().catch(() => undefined);
      await destination?.close().catch(() => undefined);
    }
  }

  async #cleanupTemp(path: string): Promise<void> {
    try {
      const stat = await this.#pathStat(path);
      if (stat === undefined || stat.isSymbolicLink() || !stat.isFile()) return;
      await this.#fileSystem.rm(path, { recursive: false, force: true });
    } catch {
      // Cleanup must not mask the transaction result, and never follows a replacement path.
    }
  }

  async #flushDirectoryBestEffort(path: string = this.#piDir): Promise<void> {
    let handle: OpenFile | undefined;
    try {
      handle = await this.#fileSystem.open(path, constants.O_RDONLY | NO_FOLLOW);
      await handle.sync();
    } catch {
      // Some supported filesystems cannot fsync directory handles.
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }

  async #diagnosticPath(): Promise<string> {
    const timestamp = this.#now?.() ?? Date.now();
    if (!Number.isSafeInteger(timestamp) || timestamp < 0) {
      throw new RepairError("clock returned an invalid diagnostic timestamp");
    }
    const initial = `${this.#primaryPath}.corrupt-${timestamp}`;
    const initialStat = await this.#pathStat(initial);
    if (initialStat === undefined) return initial;
    if (initialStat.isSymbolicLink()) {
      throw new FileSafetyError(initial, "symbolic links are not allowed");
    }
    const token = this.#randomToken(16);
    if (!/^[0-9a-f]{32}$/.test(token)) {
      throw new FileSafetyError(initial, "random token must be 32 lowercase hex characters");
    }
    const alternate = `${initial}-${token}`;
    const alternateStat = await this.#pathStat(alternate);
    if (alternateStat?.isSymbolicLink()) {
      throw new FileSafetyError(alternate, "symbolic links are not allowed");
    }
    if (alternateStat !== undefined) {
      throw new FileSafetyError(alternate, "diagnostic target already exists");
    }
    return alternate;
  }

  #acquireLock() {
    return acquireDirectoryLock({
      lockPath: this.#lockPath,
      fileSystem: this.#fileSystem,
      randomToken: this.#randomToken,
      ...(this.#now === undefined ? {} : { now: this.#now }),
      ...(this.#sleep === undefined ? {} : { sleep: this.#sleep }),
      ...(this.#pid === undefined ? {} : { pid: this.#pid }),
      ...(this.#processStartedAt === undefined ? {} : { processStartedAt: this.#processStartedAt }),
      ...(this.#pidProbe === undefined ? {} : { pidProbe: this.#pidProbe }),
    });
  }
}
