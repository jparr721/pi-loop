import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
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
  it("packs, installs, imports pure code, and resolves every Pi resource without a model call", async () => {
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
        "--omit=peer",
        tarball,
      ],
      installRoot,
    );

    const installedRoot = join(installRoot, "node_modules", "pi-loop");
    const manifest = JSON.parse(await readFile(join(installedRoot, "package.json"), "utf8")) as {
      pi: PiManifest;
    };
    for (const resource of [...manifest.pi.extensions, ...manifest.pi.skills]) {
      expect(resource).toMatch(/^\.\//);
      expect(await exists(resolve(installedRoot, resource))).toBe(true);
    }

    const compiledRoot = join(installRoot, "compiled");
    await run(
      process.execPath,
      [
        join(projectRoot, "node_modules", "typescript", "bin", "tsc"),
        "--pretty",
        "false",
        "--target",
        "ES2022",
        "--module",
        "NodeNext",
        "--moduleResolution",
        "NodeNext",
        "--types",
        "node",
        "--typeRoots",
        join(projectRoot, "node_modules", "@types"),
        "--rootDir",
        join(installedRoot, "src"),
        "--outDir",
        compiledRoot,
        join(installedRoot, "src", "domain", "ids.ts"),
      ],
      installRoot,
    );
    const idsModule = pathToFileURL(join(compiledRoot, "domain", "ids.js")).href;
    const imported = await run(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        `const { sha256Hex } = await import(${JSON.stringify(idsModule)}); process.stdout.write(sha256Hex("pi-loop"));`,
      ],
      installRoot,
    );
    expect(imported.stdout).toBe(
      "c15b26be653185a4b709cb7a47b3a55c976aa24df69d2705091e9d30453f492d",
    );
  }, 120_000);
});
