import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

const execute = promisify(execFile);
const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const temporaryPaths: string[] = [];
const generatedTarballs: string[] = [];

interface PackResult {
  readonly filename: string;
  readonly files: Array<{ readonly path: string }>;
}

interface PiManifest {
  readonly extensions: string[];
  readonly skills: string[];
}

afterEach(async () => {
  await Promise.all(
    temporaryPaths.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
  await Promise.all(generatedTarballs.splice(0).map((path) => rm(path, { force: true })));
});

async function run(command: string, args: string[], cwd: string) {
  return execute(command, args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 10 * 1024 * 1024,
  });
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

describe("release package", () => {
  it("packs, installs, discovers, and loads the extension through Pi without a model call", async () => {
    const packed = await run("npm", ["pack", "--json"], projectRoot);
    const results = JSON.parse(packed.stdout) as PackResult[];
    expect(results).toHaveLength(1);
    const result = results[0] as PackResult;
    const tarball = join(projectRoot, result.filename);
    generatedTarballs.push(tarball);

    const paths = result.files.map(({ path }) => path).sort();
    expect(paths).toEqual(
      expect.arrayContaining([
        "CHANGELOG.md",
        "LICENSE",
        "README.md",
        "package.json",
        "skills/loop/SKILL.md",
        "src/index.ts",
      ]),
    );
    expect(
      paths.every((path) =>
        /^(?:CHANGELOG\.md|LICENSE|README\.md|package\.json|src\/|skills\/)/.test(path),
      ),
    ).toBe(true);
    expect(
      paths.some((path) => /(?:^|\/)(?:tests?|coverage|state|secrets?)(?:\/|$)/i.test(path)),
    ).toBe(false);
    expect(
      paths.some((path) =>
        /(?:^|\/)(?:\.env(?:\.|$)|\.pi(?:-subagents)?(?:\/|$)|\.superpowers(?:\/|$)|[^/]+\.(?:key|pem))/.test(
          path,
        ),
      ),
    ).toBe(false);

    const installRoot = await mkdtemp(join(tmpdir(), "pi-loop-package-"));
    temporaryPaths.push(installRoot);
    await writeFile(
      join(installRoot, "package.json"),
      `${JSON.stringify({ name: "pi-loop-smoke", private: true, type: "module" }, null, 2)}\n`,
    );
    await run(
      "npm",
      [
        "install",
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        "--no-package-lock",
        "--omit=dev",
        tarball,
        "@earendil-works/pi-ai@0.83.0",
        "@earendil-works/pi-coding-agent@0.83.0",
      ],
      installRoot,
    );

    const installedRoot = join(installRoot, "node_modules", "pi-loop");
    const manifest = JSON.parse(await readFile(join(installedRoot, "package.json"), "utf8")) as {
      engines: { node: string };
      pi: PiManifest;
    };
    expect(manifest.engines.node).toBe(">=22.19.0");
    for (const resource of [...manifest.pi.extensions, ...manifest.pi.skills]) {
      expect(resource).toMatch(/^\.\//);
      expect(await exists(resolve(installedRoot, resource))).toBe(true);
    }
    for (const packageName of ["@earendil-works/pi-ai", "@earendil-works/pi-coding-agent"]) {
      const peerManifest = JSON.parse(
        await readFile(join(installRoot, "node_modules", packageName, "package.json"), "utf8"),
      ) as { version: string };
      expect(peerManifest.version).toBe("0.83.0");
    }

    const projectDir = join(installRoot, "project");
    const agentDir = join(installRoot, "agent");
    const extensionsDir = join(agentDir, "extensions");
    await mkdir(projectDir);
    await mkdir(extensionsDir, { recursive: true });
    await symlink(installedRoot, join(extensionsDir, "pi-loop"), "dir");
    const loaded = await run(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        `
          import { discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";
          const result = await discoverAndLoadExtensions([], ${JSON.stringify(projectDir)}, ${JSON.stringify(agentDir)});
          if (result.errors.length > 0) throw new Error(JSON.stringify(result.errors));
          if (result.extensions.length !== 1) throw new Error(\`expected one extension, got \${result.extensions.length}\`);
          const extension = result.extensions[0];
          process.stdout.write(JSON.stringify({
            commands: [...extension.commands.keys()].sort(),
            tools: [...extension.tools.keys()].sort(),
          }));
        `,
      ],
      installRoot,
    );
    expect(JSON.parse(loaded.stdout)).toEqual({
      commands: ["loop"],
      tools: ["CronCreate", "CronDelete", "CronList", "ScheduleWakeup"],
    });
  }, 180_000);
});
