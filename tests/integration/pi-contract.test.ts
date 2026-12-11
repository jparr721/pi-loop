import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { SessionStateStore, type ProcessIdentity } from "../../src/coordination/state-store.js";
import loopExtension from "../../src/index.js";

interface FakeUI {
  notifications: Array<{ message: string; type: string | undefined }>;
  statuses: Array<{ key: string; text: string | undefined }>;
  selections: string[];
  confirmations: boolean[];
  notify(message: string, type?: "info" | "warning" | "error"): void;
  setStatus(key: string, text: string | undefined): void;
  select(title: string, options: string[]): Promise<string | undefined>;
  confirm(title: string, message: string): Promise<boolean>;
}

function fakeUI(): FakeUI {
  return {
    notifications: [],
    statuses: [],
    selections: [],
    confirmations: [],
    notify(message, type) {
      this.notifications.push({ message, type });
    },
    setStatus(key, text) {
      this.statuses.push({ key, text });
    },
    async select(_title, options) {
      const selected = this.selections.shift();
      return selected === "first" ? options[0] : selected;
    },
    async confirm() {
      return this.confirmations.shift() ?? false;
    },
  };
}

class FakeExtensionAPI {
  readonly tools: ToolDefinition[] = [];
  readonly commands = new Map<
    string,
    { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }
  >();
  readonly handlers = new Map<
    string,
    Array<(event: Record<string, unknown>, ctx: ExtensionContext) => unknown>
  >();
  readonly sent: string[] = [];

  registerTool(tool: ToolDefinition): void {
    this.tools.push(tool);
  }

  registerCommand(
    name: string,
    command: { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> },
  ): void {
    this.commands.set(name, command);
  }

  on(
    event: string,
    handler: (event: Record<string, unknown>, ctx: ExtensionContext) => unknown,
  ): void {
    const handlers = this.handlers.get(event) ?? [];
    handlers.push(handler);
    this.handlers.set(event, handlers);
  }

  sendUserMessage(content: string): void {
    this.sent.push(content);
  }

  async emit(
    event: string,
    value: Record<string, unknown>,
    ctx: ExtensionContext,
  ): Promise<unknown[]> {
    const results: unknown[] = [];
    for (const handler of this.handlers.get(event) ?? []) {
      results.push(await handler({ type: event, ...value }, ctx));
    }
    return results;
  }
}

interface Fixture {
  root: string;
  projectDir: string;
  agentDir: string;
  sessionFile: string | undefined;
  ui: FakeUI;
  ctx: ExtensionContext;
  api: FakeExtensionAPI;
  branch: unknown[];
}

const roots: string[] = [];
const children: ChildProcess[] = [];

async function fixture(
  options: {
    persisted?: boolean;
    trusted?: boolean;
    hasUI?: boolean;
    sessionFileExists?: boolean;
    sessionDirExists?: boolean;
  } = {},
): Promise<Fixture> {
  const root = join(tmpdir(), `pi-loop-contract-${randomUUID()}`);
  const projectDir = join(root, "project");
  const agentDir = join(root, "agent");
  await mkdir(projectDir, { recursive: true });
  await mkdir(agentDir, { recursive: true });
  const sessionFile =
    options.persisted === false
      ? undefined
      : options.sessionDirExists === false
        ? join(root, "sessions", "--project--", "session.jsonl")
        : join(root, "session.jsonl");
  const fileOnDisk = options.sessionFileExists !== false && options.sessionDirExists !== false;
  if (sessionFile !== undefined && fileOnDisk) {
    await writeFile(sessionFile, "", "utf8");
  }
  roots.push(root);
  process.env.PI_CODING_AGENT_DIR = agentDir;

  const ui = fakeUI();
  const branch: unknown[] = [];
  const sessionManager = {
    getSessionId: () => "contract-session",
    getSessionFile: () => sessionFile,
    getBranch: () => branch,
  };
  const ctx = {
    cwd: projectDir,
    mode: options.hasUI === false ? "print" : "tui",
    hasUI: options.hasUI !== false,
    ui,
    sessionManager,
    isIdle: () => true,
    isProjectTrusted: () => options.trusted !== false,
  } as unknown as ExtensionContext;
  const api = new FakeExtensionAPI();
  loopExtension(api as unknown as ExtensionAPI);
  return { root, projectDir, agentDir, sessionFile, ui, ctx, api, branch };
}

async function start(value: Fixture, reason = "startup"): Promise<void> {
  await value.api.emit("session_start", { reason }, value.ctx);
}

async function shutdown(value: Fixture): Promise<void> {
  await value.api.emit("session_shutdown", { reason: "quit" }, value.ctx);
}

async function settleLastDispatch(value: Fixture): Promise<void> {
  const envelope = value.api.sent.at(-1);
  if (envelope === undefined) throw new Error("missing dispatch");
  await value.api.emit("input", { source: "extension", text: envelope }, value.ctx);
  await value.api.emit(
    "before_agent_start",
    { prompt: envelope, systemPrompt: "base", systemPromptOptions: {} },
    value.ctx,
  );
  value.branch.push({
    type: "message",
    message: {
      role: "user",
      content: [
        { type: "image", data: "ignored" },
        { type: "text", text: envelope },
      ],
    },
  });
  await value.api.emit("agent_settled", {}, value.ctx);
}

function tool(value: Fixture, name: string): ToolDefinition {
  const found = value.api.tools.find((candidate) => candidate.name === name);
  if (found === undefined) throw new Error(`missing tool ${name}`);
  return found;
}

interface FakeToolResult {
  content: Array<{ type: string; text?: string }>;
  details: Record<string, unknown>;
}

async function execute(
  value: Fixture,
  name: string,
  params: Record<string, unknown>,
): Promise<FakeToolResult> {
  return (await tool(value, name).execute(
    "call",
    params,
    undefined,
    undefined,
    value.ctx,
  )) as FakeToolResult;
}

function resultJobs(result: FakeToolResult): Array<Record<string, unknown>> {
  const jobs = result.details.jobs;
  if (!Array.isArray(jobs)) throw new Error("tool result has no jobs array");
  return jobs as Array<Record<string, unknown>>;
}

async function seedBarrier(
  value: Fixture,
  owner: ProcessIdentity,
  envelope: string,
): Promise<void> {
  if (value.sessionFile === undefined) throw new Error("seed barrier requires a persisted session");
  const createdAt = Date.now() - 20_000;
  const store = new SessionStateStore({
    agentDir: await realpath(value.agentDir),
    sessionId: "contract-session",
    sessionFile: await realpath(value.sessionFile),
    pid: owner.pid,
    processStartedAt: 0,
  });
  const lease = await store.acquireOrRenewLease(owner, createdAt);
  if (lease === undefined) throw new Error("could not seed lease");
  await store.createBarrier({
    leaseToken: lease.token,
    owner,
    taskId: "00000001",
    occurrenceToken: "1".repeat(16),
    envelopedPrompt: envelope,
    createdAt,
  });
}

async function command(value: Fixture, args: string): Promise<void> {
  const found = value.api.commands.get("loop");
  if (found === undefined) throw new Error("missing /loop");
  await found.handler(args, value.ctx as unknown as ExtensionCommandContext);
}

afterEach(async () => {
  delete process.env.PI_CODING_AGENT_DIR;
  for (const child of children.splice(0)) child.kill("SIGKILL");
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe.sequential("Pi extension contract", () => {
  it("registers exactly four case-sensitive strict TypeBox tools and /loop", async () => {
    const value = await fixture();

    expect(value.api.tools.map(({ name }) => name)).toEqual([
      "CronCreate",
      "CronList",
      "CronDelete",
      "ScheduleWakeup",
    ]);
    expect([...value.api.commands.keys()]).toEqual(["loop"]);
    const schemas = value.api.tools.map(
      ({ parameters }) =>
        parameters as unknown as { additionalProperties: boolean; properties: object },
    );
    expect(schemas.map(({ additionalProperties }) => additionalProperties)).toEqual([
      false,
      false,
      false,
      false,
    ]);
    expect(Object.keys(schemas[0]?.properties ?? {})).toEqual([
      "cron",
      "prompt",
      "recurring",
      "durable",
    ]);
    expect(Object.keys(schemas[1]?.properties ?? {})).toEqual([]);
    expect(Object.keys(schemas[2]?.properties ?? {})).toEqual(["id"]);
    expect(Object.keys(schemas[3]?.properties ?? {})).toEqual([
      "delaySeconds",
      "reason",
      "prompt",
      "stop",
    ]);
    expect(value.api.handlers.has("session_start")).toBe(true);
    expect(value.api.sent).toEqual([]);
  });

  it("starts a fresh persisted session before Pi creates its session file", async () => {
    const value = await fixture({ sessionFileExists: false });
    await start(value);

    await command(value, "5m fresh persisted loop");
    expect(value.api.sent).toHaveLength(1);
    expect(resultJobs(await execute(value, "CronList", {}))[0]?.durable).toBe(true);
    await shutdown(value);
  });

  it("starts a fresh persisted session before Pi creates its session directory", async () => {
    const value = await fixture({ sessionDirExists: false });
    await start(value);

    await command(value, "5m fresh loop in an unsaved session");
    expect(value.api.sent).toHaveLength(1);
    expect(resultJobs(await execute(value, "CronList", {}))[0]?.durable).toBe(true);
    await shutdown(value);
  });

  it("rejects an existing symlink or non-regular final session path", async () => {
    const linked = await fixture();
    if (linked.sessionFile === undefined) throw new Error("missing session path");
    const target = join(linked.root, "target.jsonl");
    await writeFile(target, "", "utf8");
    await rm(linked.sessionFile);
    await symlink(target, linked.sessionFile);
    await expect(start(linked)).rejects.toThrow(/symbolic link/i);

    const directory = await fixture();
    if (directory.sessionFile === undefined) throw new Error("missing session path");
    await rm(directory.sessionFile);
    await mkdir(directory.sessionFile);
    await expect(start(directory)).rejects.toThrow(/regular file/i);
  });

  it("creates, lists in schedule order with redaction, and deletes session-only cron jobs", async () => {
    const value = await fixture();
    await start(value);

    const secret = `deploy ${"secret-".repeat(30)}`;
    const created = await execute(value, "CronCreate", { cron: "*/5 * * * *", prompt: secret });
    expect(created.details).toMatchObject({
      cron: "*/5 * * * *",
      humanSchedule: "every 5 minutes",
      recurring: true,
      durable: false,
    });
    expect(created.details).toHaveProperty("id");
    expect(created.details).toHaveProperty("nextScheduledAt");
    expect(created.details).toHaveProperty("nextRunAt");
    expect(created.details).toHaveProperty("jitterMs");
    expect(created.details).toHaveProperty("expiresAt");

    const listed = await execute(value, "CronList", {});
    const jobs = resultJobs(listed);
    expect(jobs).toHaveLength(1);
    expect(listed.content[0]?.type).toBe("text");
    expect(listed.content[0]?.text).not.toContain(secret);
    expect(jobs[0]?.prompt).not.toBe(secret);

    const createdId = String(created.details.id);
    const deleted = await execute(value, "CronDelete", { id: createdId });
    expect(deleted.details).toEqual({ id: createdId, deleted: true });
    await expect(execute(value, "CronDelete", { id: "not-an-id" })).rejects.toThrow(/id/i);
    await shutdown(value);
  });

  it("redacts even short prompts from default list UI rendering", async () => {
    const value = await fixture({ persisted: false });
    await start(value);
    const secret = "s3cr3t";
    await execute(value, "CronCreate", { cron: "*/5 * * * *", prompt: secret });

    const listed = await execute(value, "CronList", {});
    const renderResult = tool(value, "CronList").renderResult;
    if (renderResult === undefined) throw new Error("CronList has no result renderer");
    const component = renderResult(
      listed as never,
      { expanded: false, isPartial: false },
      {} as never,
      {} as never,
    );
    expect(component.render(1_000).join("\n")).not.toContain(secret);
    expect(component.render(1_000).join("\n")).toContain("[redacted]");

    await command(value, "list");
    expect(value.ui.notifications.at(-1)?.message).not.toContain(secret);
    expect(value.ui.notifications.at(-1)?.message).toContain("[redacted]");
    await shutdown(value);
  });

  it("uses direct CronCreate defaults and throws validation/storage errors", async () => {
    const value = await fixture({ persisted: false });
    await start(value);

    await expect(
      execute(value, "CronCreate", { cron: "* * * * *", prompt: "x", durable: true }),
    ).rejects.toThrow(/persisted session/i);
    await expect(execute(value, "CronCreate", { cron: "* * *", prompt: "x" })).rejects.toThrow(
      /five fields/i,
    );
    await expect(execute(value, "ScheduleWakeup", { delaySeconds: 59 })).rejects.toThrow(/active/i);
    await shutdown(value);
  });

  it("parses fixed, self-paced, maintenance, control, and full-token duration forms", async () => {
    const value = await fixture({ persisted: false });
    await start(value);

    await command(value, "5m check deploy");
    expect(value.api.sent.at(-1)).toContain("\ncheck deploy");
    await settleLastDispatch(value);
    await command(value, "cancel");

    await command(value, "check deploy");
    expect(value.api.sent.at(-1)).toContain("\ncheck deploy");
    await settleLastDispatch(value);
    await command(value, "cancel");

    await command(value, "15m");
    expect(value.api.sent.at(-1)).toContain("Continue maintenance work");
    await settleLastDispatch(value);
    await command(value, "cancel");

    await command(value, "");
    expect(value.api.sent.at(-1)).toContain("Continue maintenance work");
    await settleLastDispatch(value);
    await command(value, "cancel");

    await command(value, "5mx is natural language");
    expect(value.api.sent.at(-1)).toContain("\n5mx is natural language");
    await command(value, "status");
    await command(value, "list");
    expect(value.ui.notifications.some(({ message }) => message.includes("active"))).toBe(true);
    await shutdown(value);
  });

  it("defaults /loop to durable and warns when an ephemeral session falls back", async () => {
    const durable = await fixture();
    await start(durable);
    await command(durable, "5m durable loop");
    const durableList = await execute(durable, "CronList", {});
    expect(resultJobs(durableList)[0]?.durable).toBe(true);
    await shutdown(durable);

    const ephemeral = await fixture({ persisted: false });
    await start(ephemeral);
    await command(ephemeral, "5m session loop");
    expect(ephemeral.ui.notifications.some(({ message }) => /session-only/i.test(message))).toBe(
      true,
    );
    const memoryList = await execute(ephemeral, "CronList", {});
    expect(resultJobs(memoryList)[0]?.durable).toBe(false);
    await shutdown(ephemeral);

    const untrusted = await fixture({ trusted: false });
    await start(untrusted);
    await command(untrusted, "5m rejected loop");
    expect(untrusted.ui.notifications.at(-1)).toMatchObject({ type: "error" });
    expect(untrusted.ui.notifications.at(-1)?.message).toMatch(/project trust/i);
    expect(resultJobs(await execute(untrusted, "CronList", {}))).toEqual([]);
    expect(untrusted.api.sent).toEqual([]);
    await shutdown(untrusted);
  });

  it("delivers slash-leading scheduled prompts literally", async () => {
    const value = await fixture({ persisted: false });
    await start(value);
    await command(value, "5m /status");
    expect(value.api.sent.at(-1)).toMatch(
      /^\[pi-loop task [0-9a-f]{8} occurrence [0-9a-f]{16}\]\n\/status$/,
    );
    await shutdown(value);
  });

  it("resolves maintenance content immediately before each envelope without storing it", async () => {
    const value = await fixture({ persisted: false });
    await mkdir(join(value.projectDir, ".pi"), { recursive: true });
    await writeFile(join(value.projectDir, ".pi", "loop.md"), "first live maintenance", "utf8");
    await start(value);

    await command(value, "5m");
    expect(value.api.sent.at(-1)).toContain("\nfirst live maintenance");
    await settleLastDispatch(value);
    await command(value, "cancel");

    await writeFile(join(value.projectDir, ".pi", "loop.md"), "second live maintenance", "utf8");
    await command(value, "5m");
    expect(value.api.sent.at(-1)).toContain("\nsecond live maintenance");
    const jobs = resultJobs(await execute(value, "CronList", {}));
    expect(jobs[0]?.prompt).toBe("[maintenance prompt resolved at dispatch]");
    await shutdown(value);
  });

  it("correlates extension input, exact before-start, self-paced decisions, and settlement", async () => {
    const value = await fixture({ persisted: false });
    await start(value);
    await command(value, "self-paced work");
    const envelope = value.api.sent.at(-1);
    if (envelope === undefined) throw new Error("missing dispatch");

    await value.api.emit("input", { source: "interactive", text: envelope }, value.ctx);
    const unrelated = await value.api.emit(
      "before_agent_start",
      { prompt: envelope, systemPrompt: "base", systemPromptOptions: {} },
      value.ctx,
    );
    expect(unrelated.every((result) => result === undefined)).toBe(true);

    await value.api.emit("input", { source: "extension", text: envelope }, value.ctx);
    const injected = await value.api.emit(
      "before_agent_start",
      { prompt: envelope, systemPrompt: "base", systemPromptOptions: {} },
      value.ctx,
    );
    expect(JSON.stringify(injected)).toContain("ScheduleWakeup");

    const decision = await execute(value, "ScheduleWakeup", {
      delaySeconds: 60,
      reason: "waiting for deployment",
      prompt: "next",
    });
    expect(decision.details).toMatchObject({
      decision: "scheduled",
      delaySeconds: 60,
      reason: "waiting for deployment",
    });
    expect(resultJobs(await execute(value, "CronList", {}))[0]?.wakeupReason).toBe(
      "waiting for deployment",
    );
    await expect(execute(value, "ScheduleWakeup", { prompt: "invalid" })).rejects.toThrow();

    value.branch.push({
      type: "message",
      message: { role: "user", content: [{ type: "text", text: envelope }] },
    });
    await value.api.emit("agent_settled", {}, value.ctx);
    await shutdown(value);
  });

  it("clears a restored completed barrier only from idle terminal transcript proof", async () => {
    const value = await fixture();
    const envelope = `[pi-loop task 00000001 occurrence ${"1".repeat(16)}]\ncompleted work`;
    await seedBarrier(
      value,
      { processInstanceId: "11111111-1111-4111-8111-111111111111", pid: 999_999 },
      envelope,
    );
    value.branch.push(
      {
        type: "message",
        message: { role: "user", content: [{ type: "text", text: envelope }] },
      },
      {
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "done" }],
          stopReason: "stop",
        },
      },
    );

    await start(value);
    await command(value, "new work after transcript recovery");
    expect(value.api.sent).toHaveLength(1);
    await shutdown(value);
  });

  it("clears a restored barrier only after distinct-process ESRCH proof", async () => {
    const value = await fixture();
    const envelope = `[pi-loop task 00000001 occurrence ${"1".repeat(16)}]\nowner died`;
    await seedBarrier(
      value,
      { processInstanceId: "22222222-2222-4222-8222-222222222222", pid: 999_998 },
      envelope,
    );

    await start(value);
    await command(value, "new work after dead owner");
    expect(value.api.sent).toHaveLength(1);
    await shutdown(value);
  });

  it("keeps ambiguous and live restored owners paused with non-idle status", async () => {
    const ambiguous = await fixture();
    const ambiguousEnvelope = `[pi-loop task 00000001 occurrence ${"1".repeat(16)}]\nambiguous`;
    await seedBarrier(
      ambiguous,
      { processInstanceId: "33333333-3333-4333-8333-333333333333", pid: process.pid },
      ambiguousEnvelope,
    );
    await start(ambiguous);
    expect(ambiguous.ui.statuses.at(-1)?.text).toContain("paused");
    expect(ambiguous.ui.statuses.at(-1)?.text).not.toContain("· idle");
    await command(ambiguous, "blocked ambiguous work");
    expect(ambiguous.api.sent).toEqual([]);
    await shutdown(ambiguous);

    const live = await fixture();
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
    children.push(child);
    await new Promise<void>((resolveSpawn, reject) => {
      child.once("spawn", resolveSpawn);
      child.once("error", reject);
    });
    if (child.pid === undefined) throw new Error("child has no PID");
    const liveEnvelope = `[pi-loop task 00000001 occurrence ${"1".repeat(16)}]\nlive`;
    await seedBarrier(
      live,
      { processInstanceId: "44444444-4444-4444-8444-444444444444", pid: child.pid },
      liveEnvelope,
    );
    await start(live);
    expect(live.ui.statuses.at(-1)?.text).toContain("paused");
    await command(live, "blocked live work");
    expect(live.api.sent).toEqual([]);
    await shutdown(live);
  });

  it("reconstructs a pending durable dispatch across reload without duplicate delivery", async () => {
    const value = await fixture();
    await start(value);
    await command(value, "5m durable reload check");
    const envelope = value.api.sent.at(-1);
    if (envelope === undefined) throw new Error("missing dispatch");

    await value.api.emit("session_shutdown", { reason: "reload" }, value.ctx);
    await start(value, "reload");
    expect(value.api.sent).toEqual([envelope]);

    await value.api.emit("input", { source: "extension", text: envelope }, value.ctx);
    await value.api.emit(
      "before_agent_start",
      { prompt: envelope, systemPrompt: "base", systemPromptOptions: {} },
      value.ctx,
    );
    value.branch.push({
      type: "message",
      message: { role: "user", content: [{ type: "text", text: envelope }] },
    });
    await value.api.emit("agent_settled", {}, value.ctx);
    await command(value, "new self-paced work");
    expect(value.api.sent).toHaveLength(2);
    await shutdown(value);
  });

  it("reconstructs durable state on reload, drops memory state, refreshes tree references, and cleans status idempotently", async () => {
    const value = await fixture();
    await start(value);
    await execute(value, "CronCreate", { cron: "0 * * * *", prompt: "durable", durable: true });
    await execute(value, "CronCreate", { cron: "15 * * * *", prompt: "memory" });
    expect(resultJobs(await execute(value, "CronList", {}))).toHaveLength(2);

    await value.api.emit("session_shutdown", { reason: "reload" }, value.ctx);
    await value.api.emit("session_shutdown", { reason: "reload" }, value.ctx);
    await start(value, "reload");
    expect(resultJobs(await execute(value, "CronList", {}))).toHaveLength(1);

    const before = resultJobs(await execute(value, "CronList", {}));
    await value.api.emit("session_tree", { newLeafId: "leaf", oldLeafId: null }, value.ctx);
    expect(resultJobs(await execute(value, "CronList", {}))).toEqual(before);
    await shutdown(value);
    expect(value.ui.statuses.at(-1)).toEqual({ key: "pi-loop", text: undefined });
    await expect(execute(value, "CronList", {})).rejects.toThrow(/session_start|unavailable/i);
  });

  it("supports a UI selector for ambiguous cancel", async () => {
    const value = await fixture();
    await start(value);
    await execute(value, "CronCreate", { cron: "0 * * * *", prompt: "one" });
    await execute(value, "CronCreate", { cron: "15 * * * *", prompt: "two" });
    value.ui.selections.push("first");
    await command(value, "cancel");
    expect(resultJobs(await execute(value, "CronList", {}))).toHaveLength(1);
    await shutdown(value);
  });

  it("requires an id for ambiguous non-UI cancel and --yes for non-UI repair", async () => {
    const value = await fixture({ persisted: false, hasUI: false });
    await start(value);
    await execute(value, "CronCreate", { cron: "0 * * * *", prompt: "one" });
    await execute(value, "CronCreate", { cron: "15 * * * *", prompt: "two" });
    await command(value, "cancel");
    expect(value.ui.notifications.at(-1)?.message).toMatch(/id/i);
    await command(value, "repair");
    expect(value.ui.notifications.at(-1)?.message).toMatch(/--yes/i);
    await shutdown(value);
  });

  it("previews and confirms repair in UI mode", async () => {
    const value = await fixture();
    const piDir = join(value.projectDir, ".pi");
    const primary = join(piDir, "scheduled_tasks.json");
    await mkdir(piDir, { recursive: true });
    await writeFile(primary, "not json\n", "utf8");
    await writeFile(`${primary}.bak`, '{"version":1,"revision":0,"jobs":[]}\n', "utf8");
    await start(value);

    value.ui.confirmations.push(true);
    await command(value, "repair");
    expect(JSON.parse(await readFile(primary, "utf8"))).toEqual({
      version: 1,
      revision: 0,
      jobs: [],
    });
    expect(value.ui.notifications.at(-1)?.message).toMatch(/repaired/i);
    await shutdown(value);
  });
});
