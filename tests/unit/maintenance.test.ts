import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BUILT_IN_MAINTENANCE_PROMPT,
  type MaintenanceContext,
  resolveMaintenancePrompt,
} from "../../src/loop/maintenance.js";
import { temporaryProject } from "../helpers/fs.js";

let cleanup: (() => Promise<void>) | undefined;
let context: MaintenanceContext;

beforeEach(async () => {
  const temporary = await temporaryProject();
  cleanup = temporary.cleanup;
  const projectDir = join(temporary.path, "project");
  const agentDir = join(temporary.path, "agent");
  await Promise.all([mkdir(join(projectDir, ".pi"), { recursive: true }), mkdir(agentDir)]);
  context = { projectDir, projectTrusted: true, agentDir };
});

afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
});

describe("maintenance prompt resolution", () => {
  it("uses trusted project, then global, then built-in precedence", async () => {
    await writeFile(join(context.agentDir, "loop.md"), "global instructions");
    await writeFile(join(context.projectDir, ".pi", "loop.md"), "project instructions");
    expect(await resolveMaintenancePrompt(context)).toBe("project instructions");

    const untrusted = { ...context, projectTrusted: false };
    expect(await resolveMaintenancePrompt(untrusted)).toBe("global instructions");

    const withoutFiles = await temporaryProject();
    try {
      const projectDir = join(withoutFiles.path, "project");
      const agentDir = join(withoutFiles.path, "agent");
      await Promise.all([mkdir(projectDir), mkdir(agentDir)]);
      expect(await resolveMaintenancePrompt({ projectDir, projectTrusted: true, agentDir })).toBe(
        BUILT_IN_MAINTENANCE_PROMPT,
      );
    } finally {
      await withoutFiles.cleanup();
    }
  });

  it("re-reads the selected file before every dispatch", async () => {
    const path = join(context.projectDir, ".pi", "loop.md");
    await writeFile(path, "first version");
    expect(await resolveMaintenancePrompt(context)).toBe("first version");

    await writeFile(path, "second version");
    expect(await resolveMaintenancePrompt(context)).toBe("second version");
  });

  it("rejects symlinked and non-regular prompt files instead of following or ignoring them", async () => {
    const globalPath = join(context.agentDir, "loop.md");
    await writeFile(globalPath, "global fallback");
    const target = join(context.projectDir, "target.md");
    await writeFile(target, "linked content");
    await symlink(target, join(context.projectDir, ".pi", "loop.md"));

    await expect(resolveMaintenancePrompt(context)).rejects.toThrow("symbolic link");

    const other = await temporaryProject();
    try {
      const projectDir = join(other.path, "project");
      const agentDir = join(other.path, "agent");
      await Promise.all([
        mkdir(join(projectDir, ".pi", "loop.md"), { recursive: true }),
        mkdir(agentDir),
      ]);
      await expect(
        resolveMaintenancePrompt({ projectDir, projectTrusted: true, agentDir }),
      ).rejects.toThrow("regular file");
    } finally {
      await other.cleanup();
    }
  });

  it("rejects malformed UTF-8, including malformed content at the byte boundary", async () => {
    const path = join(context.projectDir, ".pi", "loop.md");
    await writeFile(path, Buffer.from([0xff]));
    await expect(resolveMaintenancePrompt(context)).rejects.toThrow("valid UTF-8");

    await writeFile(path, Buffer.concat([Buffer.alloc(24_999, 0x61), Buffer.from([0xff])]));
    await expect(resolveMaintenancePrompt(context)).rejects.toThrow("valid UTF-8");
  });

  it("rejects symlinked trusted-root descendants and global roots", async () => {
    const outsidePi = join(context.projectDir, "outside-pi");
    await mkdir(outsidePi);
    await writeFile(join(outsidePi, "loop.md"), "outside project instructions");
    await rm(join(context.projectDir, ".pi"), { recursive: true });
    await symlink(outsidePi, join(context.projectDir, ".pi"), "dir");
    await expect(resolveMaintenancePrompt(context)).rejects.toThrow("symbolic link");

    const other = await temporaryProject();
    try {
      const projectDir = join(other.path, "project");
      const agentDir = join(other.path, "agent");
      const outsideAgent = join(other.path, "outside-agent");
      await Promise.all([mkdir(projectDir), mkdir(outsideAgent)]);
      await writeFile(join(outsideAgent, "loop.md"), "outside global instructions");
      await symlink(outsideAgent, agentDir, "dir");
      await expect(
        resolveMaintenancePrompt({ projectDir, projectTrusted: false, agentDir }),
      ).rejects.toThrow("symbolic link");
    } finally {
      await other.cleanup();
    }
  });

  it("enforces the 25,000-byte cap by UTF-8 bytes", async () => {
    const path = join(context.projectDir, ".pi", "loop.md");
    const atLimit = `${"a".repeat(24_998)}é`;
    await writeFile(path, atLimit);
    expect(await resolveMaintenancePrompt(context)).toBe(atLimit);

    await writeFile(path, `${atLimit}x`);
    await expect(resolveMaintenancePrompt(context)).rejects.toThrow("25,000 UTF-8 bytes");
  });

  it("requires canonical absolute project and agent paths", async () => {
    await expect(
      resolveMaintenancePrompt({ ...context, projectDir: `${context.projectDir}/../project` }),
    ).rejects.toThrow("canonical absolute path");
    await expect(resolveMaintenancePrompt({ ...context, agentDir: "relative" })).rejects.toThrow(
      "canonical absolute path",
    );
  });
});

describe("built-in maintenance authority", () => {
  it("covers authorized work and explicitly limits its authority", () => {
    expect(BUILT_IN_MAINTENANCE_PROMPT).toMatch(/unfinished work.+authorized/is);
    expect(BUILT_IN_MAINTENANCE_PROMPT).toMatch(/pull request/is);
    expect(BUILT_IN_MAINTENANCE_PROMPT).toMatch(/CI/is);
    expect(BUILT_IN_MAINTENANCE_PROMPT).toMatch(/reviews/is);
    expect(BUILT_IN_MAINTENANCE_PROMPT).toMatch(/conflicts/is);
    expect(BUILT_IN_MAINTENANCE_PROMPT).toMatch(/bounded cleanup/is);
    expect(BUILT_IN_MAINTENANCE_PROMPT).toMatch(/bug-finding/is);
    expect(BUILT_IN_MAINTENANCE_PROMPT).toMatch(/simplification/is);
    expect(BUILT_IN_MAINTENANCE_PROMPT).toMatch(/do not begin unrelated/is);
    expect(BUILT_IN_MAINTENANCE_PROMPT).toMatch(/do not authorize irreversible/is);
  });
});
