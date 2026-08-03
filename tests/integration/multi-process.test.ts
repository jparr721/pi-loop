import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { LeaseV1 } from "../../src/domain/types.js";

const projectDir = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const buildDir = join(projectDir, ".pi-subagents", `multi-process-${process.pid}`);
const workerPath = join(buildDir, "worker.mjs");
let agentDir: string;

interface WorkerResult {
  type: "result";
  lease?: LeaseV1;
  error?: string;
}

function waitForMessage<T>(
  child: ChildProcess,
  predicate: (value: unknown) => value is T,
): Promise<T> {
  return new Promise((resolveMessage, reject) => {
    const onMessage = (message: unknown) => {
      if (!predicate(message)) return;
      cleanup();
      resolveMessage(message);
    };
    const onExit = (code: number | null) => {
      cleanup();
      reject(new Error(`coordination worker exited before replying (code ${String(code)})`));
    };
    const cleanup = () => {
      child.off("message", onMessage);
      child.off("exit", onExit);
    };
    child.on("message", onMessage);
    child.on("exit", onExit);
  });
}

function isReady(value: unknown): value is { type: "ready" } {
  return typeof value === "object" && value !== null && "type" in value && value.type === "ready";
}

function isResult(value: unknown): value is WorkerResult {
  return typeof value === "object" && value !== null && "type" in value && value.type === "result";
}

function startWorker(processInstanceId: string): ChildProcess {
  const child = spawn(
    process.execPath,
    [workerPath, agentDir, join(agentDir, "session.jsonl"), processInstanceId],
    { stdio: ["ignore", "pipe", "pipe", "ipc"] },
  );
  let stderr = "";
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    stderr += chunk;
  });
  child.once("exit", (code) => {
    if (code !== 0 && stderr.length > 0) process.stderr.write(stderr);
  });
  return child;
}

beforeAll(async () => {
  await rm(buildDir, { recursive: true, force: true });
  await mkdir(buildDir, { recursive: true });
  const tsc = join(projectDir, "node_modules", "typescript", "bin", "tsc");
  const compile = spawn(
    process.execPath,
    [
      tsc,
      "--outDir",
      buildDir,
      "--rootDir",
      join(projectDir, "src"),
      "--module",
      "NodeNext",
      "--moduleResolution",
      "NodeNext",
      "--target",
      "ES2022",
      "--strict",
      "--skipLibCheck",
      "--declaration",
      "false",
      join(projectDir, "src", "coordination", "state-store.ts"),
      join(projectDir, "src", "coordination", "leader.ts"),
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let output = "";
  compile.stdout?.setEncoding("utf8");
  compile.stderr?.setEncoding("utf8");
  compile.stdout?.on("data", (chunk: string) => {
    output += chunk;
  });
  compile.stderr?.on("data", (chunk: string) => {
    output += chunk;
  });
  const code = await new Promise<number | null>((resolveExit) => compile.once("exit", resolveExit));
  if (code !== 0) throw new Error(`failed to compile coordination worker:\n${output}`);

  await writeFile(
    workerPath,
    `import { SessionStateStore } from "./coordination/state-store.js";
const [agentDir, sessionFile, processInstanceId] = process.argv.slice(2);
const owner = { processInstanceId, pid: process.pid };
const store = new SessionStateStore({
  agentDir,
  sessionId: "shared-session",
  sessionFile,
  sleep: async () => undefined,
});
process.on("message", async (message) => {
  if (message === "acquire") {
    try {
      const lease = await store.acquireOrRenewLease(owner, 1000);
      process.send?.({ type: "result", ...(lease === undefined ? {} : { lease }) });
    } catch (error) {
      process.send?.({ type: "result", error: String(error) });
    }
  }
  if (message === "exit") process.exit(0);
});
process.send?.({ type: "ready" });
`,
    { mode: 0o600 },
  );
  const canonicalTmp = await realpath(tmpdir());
  agentDir = await mkdtemp(join(canonicalTmp, "pi-loop-processes-"));
});

afterAll(async () => {
  if (agentDir !== undefined) await rm(agentDir, { recursive: true, force: true });
  await rm(buildDir, { recursive: true, force: true });
});

describe("multi-process session leadership", () => {
  it("allows exactly one live process to acquire a shared persisted-session lease", async () => {
    const first = startWorker("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
    const second = startWorker("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb");
    try {
      await Promise.all([waitForMessage(first, isReady), waitForMessage(second, isReady)]);
      const firstResult = waitForMessage(first, isResult);
      const secondResult = waitForMessage(second, isResult);
      first.send("acquire");
      second.send("acquire");
      const results = await Promise.all([firstResult, secondResult]);
      expect(results.map(({ error }) => error).filter(Boolean)).toEqual([]);
      const winners = results.filter(({ lease }) => lease !== undefined);
      expect(winners).toHaveLength(1);
      expect(winners[0]?.lease).toMatchObject({
        sessionId: "shared-session",
        acquiredAt: 1_000,
        expiresAt: 16_000,
      });
    } finally {
      if (first.connected) first.send("exit");
      if (second.connected) second.send("exit");
      await Promise.all(
        [first, second].map(
          (child) =>
            new Promise<void>((resolveExit) => {
              if (child.exitCode !== null) resolveExit();
              else child.once("exit", () => resolveExit());
            }),
        ),
      );
    }
  });
});
