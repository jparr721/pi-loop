import { constants } from "node:fs";
import { lstat, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  acquireDirectoryLock,
  FileSafetyError,
  LockOwnershipError,
  LockTimeoutError,
  nodeFileSystem,
  type FileSystem,
  type LockOwner,
} from "../../src/repositories/file-lock.js";
import {
  FileTaskRepository,
  RepairError,
  TASK_FILE_MAX_BYTES,
} from "../../src/repositories/file.js";
import {
  RepositoryConflictError,
  RepositoryLimitError,
  type AdvanceJob,
} from "../../src/repositories/contracts.js";
import { durableJob, readTaskFile, temporaryProject, writeJson } from "../helpers/fs.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

const removeAfterClaim: AdvanceJob = (job) => ({
  claimedJob: { ...job, runCount: job.runCount + 1 },
  persistedJob: null,
  dispatchPromptMode: job.promptMode,
});

async function fixture(sessionId = "session-1") {
  const project = await temporaryProject();
  cleanups.push(project.cleanup);
  const sessionFile = join(project.path, `${sessionId}.jsonl`);
  const repository = new FileTaskRepository({
    projectDir: project.path,
    sessionId,
    sessionFile,
    advance: removeAfterClaim,
  });
  return {
    ...project,
    sessionId,
    sessionFile,
    repository,
    piDir: join(project.path, ".pi"),
    primary: join(project.path, ".pi", "scheduled_tasks.json"),
    backup: join(project.path, ".pi", "scheduled_tasks.json.bak"),
    lock: join(project.path, ".pi", "scheduled_tasks.json.lock"),
  };
}

function owner(changes: Partial<LockOwner> = {}): LockOwner {
  return {
    version: 1,
    token: "a".repeat(32),
    pid: 999_999,
    processStartedAt: 1,
    acquiredAt: 1,
    ...changes,
  };
}

async function writeLock(lockPath: string, record: unknown): Promise<void> {
  await mkdir(lockPath, { mode: 0o700 });
  await writeJson(join(lockPath, "owner.json"), record);
}

function esrch(): NodeJS.ErrnoException {
  return Object.assign(new Error("missing"), { code: "ESRCH" });
}

function eperm(): NodeJS.ErrnoException {
  return Object.assign(new Error("denied"), { code: "EPERM" });
}

describe("FileTaskRepository durable transactions", () => {
  it("bootstraps at revision zero, skips the first backup, then rotates the validated primary", async () => {
    const paths = await fixture();
    expect(await paths.repository.list()).toEqual([]);

    await paths.repository.create(durableJob("00000001", paths.sessionFile));
    expect(await readTaskFile(paths.primary)).toMatchObject({ revision: 1 });
    await expect(lstat(paths.backup)).rejects.toMatchObject({ code: "ENOENT" });
    const firstBytes = await readFile(paths.primary);

    await paths.repository.create(durableJob("00000002", paths.sessionFile));
    expect(await readTaskFile(paths.primary)).toMatchObject({ revision: 2 });
    expect(await readFile(paths.backup)).toEqual(firstBytes);

    if (process.platform !== "win32") {
      expect((await lstat(paths.piDir)).mode & 0o777).toBe(0o700);
      expect((await lstat(paths.primary)).mode & 0o777).toBe(0o600);
      expect((await lstat(paths.backup)).mode & 0o777).toBe(0o600);
    }
  });

  it("flushes each temp before its rename and fences every rename", async () => {
    const paths = await fixture();
    await paths.repository.create(durableJob("00000001", paths.sessionFile));
    const events: string[] = [];
    const fileSystem: FileSystem = {
      ...nodeFileSystem,
      async open(path, flags, mode) {
        const handle = await nodeFileSystem.open(path, flags, mode);
        return {
          ...handle,
          async sync() {
            events.push(`sync:${path}`);
            await handle.sync();
          },
          async close() {
            if (path.endsWith("/owner.json")) events.push("owner-close");
            await handle.close();
          },
        };
      },
      async rename(from, to) {
        events.push(`rename:${from}->${to}`);
        await nodeFileSystem.rename(from, to);
      },
    };
    const repository = new FileTaskRepository({
      projectDir: paths.path,
      sessionId: paths.sessionId,
      sessionFile: paths.sessionFile,
      advance: removeAfterClaim,
      fileSystem,
    });

    await repository.create(durableJob("00000002", paths.sessionFile));
    const renames = events.filter((event) => event.startsWith("rename:"));
    expect(renames).toHaveLength(3); // backup, primary, and atomic lock release
    for (const rename of renames.slice(0, 2)) {
      const from = rename.slice("rename:".length).split("->")[0];
      expect(events.indexOf(`sync:${from}`)).toBeLessThan(events.indexOf(rename));
    }
    for (const rename of renames) {
      expect(events[events.indexOf(rename) - 1]).toBe("owner-close");
    }
  });

  it("filters every operation by canonical current-session identity", async () => {
    const paths = await fixture();
    const otherFile = join(paths.path, "other.jsonl");
    const other = new FileTaskRepository({
      projectDir: paths.path,
      sessionId: "session-2",
      sessionFile: otherFile,
      advance: removeAfterClaim,
    });
    await paths.repository.create(durableJob("00000001", paths.sessionFile));
    await other.create(
      durableJob("00000002", otherFile, { sessionId: "session-2", sessionFile: otherFile }),
    );

    expect((await paths.repository.list()).map(({ id }) => id)).toEqual(["00000001"]);
    expect(await paths.repository.get("00000002")).toBeUndefined();
    expect(await paths.repository.delete("00000002")).toBe(false);
    await expect(
      paths.repository.create(
        durableJob("00000003", otherFile, { sessionId: "session-2", sessionFile: otherFile }),
      ),
    ).rejects.toBeInstanceOf(RepositoryConflictError);
    expect((await other.list()).map(({ id }) => id)).toEqual(["00000002"]);
  });

  it("enforces 50 durable jobs per session under concurrent writers without lost updates", async () => {
    const paths = await fixture();
    const secondWriter = new FileTaskRepository({
      projectDir: paths.path,
      sessionId: paths.sessionId,
      sessionFile: paths.sessionFile,
      advance: removeAfterClaim,
    });
    const results = await Promise.allSettled(
      Array.from({ length: 51 }, (_, index) => {
        const repository = index % 2 === 0 ? paths.repository : secondWriter;
        return repository.create(
          durableJob(index.toString(16).padStart(8, "0"), paths.sessionFile),
        );
      }),
    );

    expect(results.filter(({ status }) => status === "fulfilled")).toHaveLength(50);
    expect(results.filter(({ status }) => status === "rejected")).toEqual([
      expect.objectContaining({ reason: expect.any(RepositoryLimitError) }),
    ]);
    expect(await paths.repository.list()).toHaveLength(50);
    expect((await readTaskFile(paths.primary)).revision).toBe(50);

    const otherFile = join(paths.path, "other-limit.jsonl");
    const otherSession = new FileTaskRepository({
      projectDir: paths.path,
      sessionId: "other-session",
      sessionFile: otherFile,
      advance: removeAfterClaim,
    });
    await otherSession.create(
      durableJob("ffffffff", otherFile, {
        sessionId: "other-session",
        sessionFile: otherFile,
      }),
    );
    expect(await otherSession.list()).toHaveLength(1);
  }, 15_000);

  it("implements atomic update, delete, claim, and clone boundaries", async () => {
    const paths = await fixture();
    const input = durableJob("00000001", paths.sessionFile);
    await paths.repository.create(input);
    input.prompt = "changed outside";
    const read = await paths.repository.get("00000001");
    expect(read?.prompt).toBe("Run the task");
    if (read) read.prompt = "changed result";

    await expect(
      paths.repository.update("00000001", (job) => {
        job.prompt = "changed then failed";
        throw new Error("failed");
      }),
    ).rejects.toThrow("failed");
    expect((await paths.repository.get("00000001"))?.prompt).toBe("Run the task");

    expect(
      await paths.repository.update("00000001", (job) => ({ ...job, prompt: "updated" })),
    ).toMatchObject({ prompt: "updated", durable: true });
    expect(await paths.repository.claimDue(999, "00000001")).toBeUndefined();
    expect(await paths.repository.claimDue(1_000, "00000001")).toMatchObject({
      claimedJob: { id: "00000001", runCount: 1 },
    });
    expect(await paths.repository.get("00000001")).toBeUndefined();
    expect(await paths.repository.delete("00000001")).toBe(false);
  });

  it.each([
    ["malformed JSON", "{not-json"],
    ["unknown schema", JSON.stringify({ version: 1, revision: 0, jobs: [], extra: true })],
    ["future schema", JSON.stringify({ version: 2, revision: 0, jobs: [] })],
    ["oversize", " ".repeat(TASK_FILE_MAX_BYTES + 1)],
  ])("fails closed on %s and never overwrites the invalid primary", async (_label, bytes) => {
    const paths = await fixture();
    await mkdir(paths.piDir, { mode: 0o700 });
    await writeFile(paths.primary, bytes, { mode: 0o600 });

    await expect(paths.repository.list()).rejects.toThrow();
    await expect(
      paths.repository.create(durableJob("00000001", paths.sessionFile)),
    ).rejects.toThrow();
    expect(await readFile(paths.primary, "utf8")).toBe(bytes);
    await expect(lstat(paths.backup)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("fails closed on duplicate IDs and externally supplied per-session limit violations", async () => {
    const paths = await fixture();
    await mkdir(paths.piDir, { mode: 0o700 });
    const stored = durableJob("00000001", paths.sessionFile);
    const { durable: _durable, ...first } = stored;
    await writeJson(paths.primary, { version: 1, revision: 1, jobs: [first, first] });
    await expect(paths.repository.list()).rejects.toThrow("duplicate job ID");

    const jobs = Array.from({ length: 51 }, (_, index) => {
      const { durable: _ignored, ...job } = durableJob(
        index.toString(16).padStart(8, "0"),
        paths.sessionFile,
      );
      return job;
    });
    await writeJson(paths.primary, { version: 1, revision: 1, jobs });
    await expect(paths.repository.list()).rejects.toThrow("session job limit exceeds 50");
  });

  it("repairs only an invalid primary from a validated backup with explicit confirmation", async () => {
    const paths = await fixture();
    await paths.repository.create(durableJob("00000001", paths.sessionFile));
    await paths.repository.create(durableJob("00000002", paths.sessionFile));
    const backupBytes = await readFile(paths.backup);
    await writeFile(paths.primary, "corrupt", { mode: 0o600 });

    const preview = await paths.repository.repairFromBackup(false);
    expect(preview).toMatchObject({
      repaired: false,
      sourcePath: paths.backup,
      destinationPath: paths.primary,
      diagnosticPath: null,
    });
    expect(await readFile(paths.primary, "utf8")).toBe("corrupt");

    const result = await paths.repository.repairFromBackup(true);
    expect(result).toMatchObject({
      repaired: true,
      sourcePath: paths.backup,
      destinationPath: paths.primary,
    });
    expect(result.diagnosticPath).toContain("scheduled_tasks.json.corrupt-");
    expect(await readFile(result.diagnosticPath ?? "", "utf8")).toBe("corrupt");
    expect(await readFile(paths.primary)).toEqual(backupBytes);
    expect(await paths.repository.list()).toHaveLength(1);
  });

  it("streams an oversized corrupt primary to diagnostics during explicit repair", async () => {
    const paths = await fixture();
    await paths.repository.create(durableJob("00000001", paths.sessionFile));
    await paths.repository.create(durableJob("00000002", paths.sessionFile));
    const oversized = Buffer.alloc(TASK_FILE_MAX_BYTES + 1, "x");
    await writeFile(paths.primary, oversized, { mode: 0o600 });

    const result = await paths.repository.repairFromBackup(true);
    expect(result.repaired).toBe(true);
    expect((await lstat(result.diagnosticPath ?? "")).size).toBe(oversized.byteLength);
    expect(await paths.repository.list()).toHaveLength(1);
  });

  it("keeps the corrupt primary and diagnostic when the final repair rename fails", async () => {
    const paths = await fixture();
    await paths.repository.create(durableJob("00000001", paths.sessionFile));
    await paths.repository.create(durableJob("00000002", paths.sessionFile));
    await writeFile(paths.primary, "corrupt", { mode: 0o600 });
    const fileSystem: FileSystem = {
      ...nodeFileSystem,
      async rename(from, to) {
        if (from.includes(".repair.tmp-") && to === paths.primary) {
          throw Object.assign(new Error("injected rename failure"), { code: "EIO" });
        }
        await nodeFileSystem.rename(from, to);
      },
    };
    const repository = new FileTaskRepository({
      projectDir: paths.path,
      sessionId: paths.sessionId,
      sessionFile: paths.sessionFile,
      advance: removeAfterClaim,
      fileSystem,
      now: () => 123,
    });

    await expect(repository.repairFromBackup(true)).rejects.toMatchObject({ code: "EIO" });
    expect(await readFile(paths.primary, "utf8")).toBe("corrupt");
    expect(await readFile(`${paths.primary}.corrupt-123`, "utf8")).toBe("corrupt");
  });

  it("does not classify primary I/O failures as repairable corruption", async () => {
    const paths = await fixture();
    await paths.repository.create(durableJob("00000001", paths.sessionFile));
    await paths.repository.create(durableJob("00000002", paths.sessionFile));
    await writeFile(paths.primary, "corrupt", { mode: 0o600 });
    const fileSystem: FileSystem = {
      ...nodeFileSystem,
      async open(path, flags, mode) {
        if (path === paths.primary && flags === (constants.O_RDONLY | constants.O_NOFOLLOW)) {
          throw Object.assign(new Error("injected read failure"), { code: "EIO" });
        }
        return nodeFileSystem.open(path, flags, mode);
      },
    };
    const repository = new FileTaskRepository({
      projectDir: paths.path,
      sessionId: paths.sessionId,
      sessionFile: paths.sessionFile,
      advance: removeAfterClaim,
      fileSystem,
    });

    await expect(repository.repairFromBackup(true)).rejects.toMatchObject({ code: "EIO" });
    expect(await readFile(paths.primary, "utf8")).toBe("corrupt");
  });

  it("refuses repair when primary is valid, backup is invalid, or backup is absent", async () => {
    const paths = await fixture();
    await paths.repository.create(durableJob("00000001", paths.sessionFile));
    await expect(paths.repository.repairFromBackup(true)).rejects.toBeInstanceOf(RepairError);

    await writeFile(paths.primary, "corrupt");
    await expect(paths.repository.repairFromBackup(true)).rejects.toBeInstanceOf(RepairError);
    await writeFile(paths.backup, "also corrupt");
    await expect(paths.repository.repairFromBackup(true)).rejects.toBeInstanceOf(RepairError);
  });
});

describe("filesystem path safety", () => {
  it("rejects a symlinked .pi directory", async () => {
    const paths = await fixture();
    const outside = join(paths.path, "outside");
    await mkdir(outside);
    await symlink(outside, paths.piDir, "dir");

    await expect(paths.repository.list()).rejects.toBeInstanceOf(FileSafetyError);
    await expect(
      paths.repository.create(durableJob("00000001", paths.sessionFile)),
    ).rejects.toBeInstanceOf(FileSafetyError);
  });

  it.each(["primary", "backup", "lock"] as const)("rejects a symlinked %s path", async (kind) => {
    const paths = await fixture();
    await mkdir(paths.piDir, { mode: 0o700 });
    const outside = join(paths.path, "outside");
    await writeFile(outside, "untouched");
    const target = paths[kind];
    await symlink(outside, target, kind === "lock" ? "dir" : "file");

    await expect(paths.repository.list()).rejects.toBeInstanceOf(FileSafetyError);
    await expect(
      paths.repository.create(durableJob("00000001", paths.sessionFile)),
    ).rejects.toBeInstanceOf(FileSafetyError);
    expect(await readFile(outside, "utf8")).toBe("untouched");
  });

  it("rejects a symlink injected at a generated temp target without following it", async () => {
    const paths = await fixture();
    const outside = join(paths.path, "outside");
    await writeFile(outside, "untouched");
    let attacked = false;
    const fileSystem: FileSystem = {
      ...nodeFileSystem,
      async open(path, flags, mode) {
        if (!attacked && path.includes(".tmp-") && (flags & constants.O_CREAT) !== 0) {
          attacked = true;
          await symlink(outside, path);
        }
        return nodeFileSystem.open(path, flags, mode);
      },
    };
    const repository = new FileTaskRepository({
      projectDir: paths.path,
      sessionId: paths.sessionId,
      sessionFile: paths.sessionFile,
      advance: removeAfterClaim,
      fileSystem,
      randomToken: () => "c".repeat(32),
    });

    await expect(
      repository.create(durableJob("00000001", paths.sessionFile)),
    ).rejects.toBeInstanceOf(FileSafetyError);
    expect(await readFile(outside, "utf8")).toBe("untouched");
  });

  it("rejects a symlink injected at a backup temp target", async () => {
    const paths = await fixture();
    await paths.repository.create(durableJob("00000001", paths.sessionFile));
    const outside = join(paths.path, "outside-backup");
    await writeFile(outside, "untouched");
    let attacked = false;
    const fileSystem: FileSystem = {
      ...nodeFileSystem,
      async open(path, flags, mode) {
        if (!attacked && path.includes(".backup.tmp-") && (flags & constants.O_CREAT) !== 0) {
          attacked = true;
          await symlink(outside, path);
        }
        return nodeFileSystem.open(path, flags, mode);
      },
    };
    const repository = new FileTaskRepository({
      projectDir: paths.path,
      sessionId: paths.sessionId,
      sessionFile: paths.sessionFile,
      advance: removeAfterClaim,
      fileSystem,
      randomToken: () => "d".repeat(32),
    });

    await expect(
      repository.create(durableJob("00000002", paths.sessionFile)),
    ).rejects.toBeInstanceOf(FileSafetyError);
    expect(await readFile(outside, "utf8")).toBe("untouched");
    expect((await readTaskFile(paths.primary)).revision).toBe(1);
  });

  it("rejects noncanonical project and session paths", async () => {
    const paths = await fixture();
    expect(
      () =>
        new FileTaskRepository({
          projectDir: `${paths.path}/`,
          sessionId: paths.sessionId,
          sessionFile: paths.sessionFile,
          advance: removeAfterClaim,
        }),
    ).toThrow(FileSafetyError);
    expect(
      () =>
        new FileTaskRepository({
          projectDir: paths.path,
          sessionId: paths.sessionId,
          sessionFile: `${paths.path}/sub/../session.jsonl`,
          advance: removeAfterClaim,
        }),
    ).toThrow(FileSafetyError);
  });
});

describe("acquireDirectoryLock", () => {
  it("creates a strict user-only owner record and releases idempotently", async () => {
    const paths = await fixture();
    await mkdir(paths.piDir, { mode: 0o700 });
    const handle = await acquireDirectoryLock({
      lockPath: paths.lock,
      now: () => 100,
      pid: 123,
      processStartedAt: 50,
      randomToken: () => "1".repeat(32),
    });

    expect(JSON.parse(await readFile(join(paths.lock, "owner.json"), "utf8"))).toEqual({
      version: 1,
      token: "1".repeat(32),
      pid: 123,
      processStartedAt: 50,
      acquiredAt: 100,
    });
    if (process.platform !== "win32") {
      expect((await lstat(paths.lock)).mode & 0o777).toBe(0o700);
      expect((await lstat(join(paths.lock, "owner.json"))).mode & 0o777).toBe(0o600);
    }
    await handle.assertOwner();
    await handle.release();
    await handle.release();
    await expect(lstat(paths.lock)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("times out after five injected seconds while live, EPERM, uncertain, or unreadable locks remain", async () => {
    for (const scenario of ["live", "eperm", "uncertain", "unreadable", "oversized"] as const) {
      const paths = await fixture(`session-${scenario}`);
      await mkdir(paths.piDir, { mode: 0o700 });
      await writeLock(
        paths.lock,
        scenario === "unreadable" ? "bad" : scenario === "oversized" ? "x".repeat(4_097) : owner(),
      );
      let now = 31_000;
      const pidProbe = vi.fn((_pid: number) => {
        if (scenario === "eperm") throw eperm();
        // A successful probe, including a different process start, is PID-reuse uncertainty.
      });

      await expect(
        acquireDirectoryLock({
          lockPath: paths.lock,
          now: () => now,
          sleep: async (milliseconds) => {
            now += milliseconds;
          },
          pid: 123,
          processStartedAt: scenario === "uncertain" ? 999 : 1,
          randomToken: () => "2".repeat(32),
          pidProbe,
        }),
      ).rejects.toBeInstanceOf(LockTimeoutError);
      expect(await lstat(paths.lock)).toBeDefined();
    }
  });

  it("recovers an old lock only after ESRCH proves the recorded PID absent", async () => {
    const paths = await fixture();
    await mkdir(paths.piDir, { mode: 0o700 });
    await writeLock(paths.lock, owner({ acquiredAt: 1 }));
    const pidProbe = vi.fn(() => {
      throw esrch();
    });

    const handle = await acquireDirectoryLock({
      lockPath: paths.lock,
      now: () => 31_001,
      sleep: async () => undefined,
      pid: 123,
      processStartedAt: 20,
      randomToken: () => "3".repeat(32),
      pidProbe,
    });
    expect(pidProbe).toHaveBeenCalledWith(999_999);
    expect(JSON.parse(await readFile(join(paths.lock, "owner.json"), "utf8"))).toMatchObject({
      token: "3".repeat(32),
      pid: 123,
    });
    await handle.release();
  });

  it("serializes concurrent stale recovery claimants without stealing the replacement lock", async () => {
    const paths = await fixture();
    await mkdir(paths.piDir, { mode: 0o700 });
    await writeLock(paths.lock, owner({ acquiredAt: 1 }));
    const now = 31_001;
    const acquire = (token: string) =>
      acquireDirectoryLock({
        lockPath: paths.lock,
        now: () => now,
        sleep: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
        retryMs: 1,
        timeoutMs: 1_000,
        pid: token === "7" ? 700 : 800,
        processStartedAt: 20,
        randomToken: () => token.repeat(32),
        pidProbe: () => {
          throw esrch();
        },
      });
    const firstPromise = acquire("7").then((handle) => ({ name: "first", handle }));
    const secondPromise = acquire("8").then((handle) => ({ name: "second", handle }));
    const winner = await Promise.race([firstPromise, secondPromise]);
    await winner.handle.assertOwner();
    await winner.handle.release();
    const loser = await (winner.name === "first" ? secondPromise : firstPromise);
    await loser.handle.assertOwner();
    await loser.handle.release();
  });

  it("does not recover a dead PID before the lock is 30 seconds old", async () => {
    const paths = await fixture();
    await mkdir(paths.piDir, { mode: 0o700 });
    await writeLock(paths.lock, owner({ acquiredAt: 1_001 }));
    let now = 30_000;
    const pidProbe = vi.fn(() => {
      throw esrch();
    });

    await expect(
      acquireDirectoryLock({
        lockPath: paths.lock,
        now: () => now,
        sleep: async (milliseconds) => {
          now += milliseconds;
        },
        pid: 123,
        processStartedAt: 20,
        randomToken: () => "4".repeat(32),
        pidProbe,
        timeoutMs: 500,
      }),
    ).rejects.toBeInstanceOf(LockTimeoutError);
    expect(pidProbe).not.toHaveBeenCalled();
  });

  it("fences assertOwner and release when the owner token changes", async () => {
    const paths = await fixture();
    await mkdir(paths.piDir, { mode: 0o700 });
    const handle = await acquireDirectoryLock({
      lockPath: paths.lock,
      now: () => 100,
      pid: 123,
      processStartedAt: 50,
      randomToken: () => "5".repeat(32),
    });
    await writeJson(join(paths.lock, "owner.json"), owner({ token: "6".repeat(32) }));

    await expect(handle.assertOwner()).rejects.toBeInstanceOf(LockOwnershipError);
    await handle.release();
    expect(await lstat(paths.lock)).toBeDefined();
  });

  it("rejects a symlink lock and refuses to recover symlinked or oversized owner records", async () => {
    const paths = await fixture();
    await mkdir(paths.piDir, { mode: 0o700 });
    const outside = join(paths.path, "outside");
    await mkdir(outside);
    await symlink(outside, paths.lock, "dir");
    await expect(acquireDirectoryLock({ lockPath: paths.lock })).rejects.toBeInstanceOf(
      FileSafetyError,
    );

    await nodeFileSystem.rm(paths.lock, { recursive: false, force: true });
    await mkdir(paths.lock, { mode: 0o700 });
    const outsideOwner = join(outside, "owner.json");
    await writeFile(outsideOwner, JSON.stringify(owner()));
    const ownerPath = join(paths.lock, "owner.json");
    await symlink(outsideOwner, ownerPath);

    const expectBlocked = async () => {
      let now = 31_000;
      await expect(
        acquireDirectoryLock({
          lockPath: paths.lock,
          now: () => now,
          sleep: async (milliseconds) => {
            now += milliseconds;
          },
          timeoutMs: 100,
        }),
      ).rejects.toBeInstanceOf(LockTimeoutError);
    };
    await expectBlocked();

    await nodeFileSystem.rm(ownerPath, { recursive: false, force: true });
    await writeFile(ownerPath, "x".repeat(4_097));
    await expectBlocked();
  });
});
