import { constants, type Stats } from "node:fs";
import {
  type FileHandle,
  lstat as nodeLstat,
  open as nodeOpen,
  realpath as nodeRealpath,
} from "node:fs/promises";
import { isAbsolute, join, resolve as resolvePath } from "node:path";
import { TextDecoder } from "node:util";

export const MAINTENANCE_PROMPT_MAX_BYTES = 25_000;

export const BUILT_IN_MAINTENANCE_PROMPT = `Continue maintenance work within the authority already granted by this conversation.

Work in this priority order:
1. Complete unfinished work already authorized by the conversation.
2. Maintain the current branch or pull request, including CI failures, reviews, and conflicts.
3. When no higher-priority work remains, perform bounded cleanup such as bug-finding or simplification.

Do not begin unrelated initiatives. These instructions do not authorize irreversible actions; take no irreversible action unless it is separately and explicitly authorized.`;

export interface MaintenanceFileSystem {
  lstat(path: string): Promise<Stats>;
  realpath(path: string): Promise<string>;
  open(path: string, flags: number): Promise<FileHandle>;
}

export interface MaintenanceContext {
  readonly projectDir: string;
  readonly projectTrusted: boolean;
  readonly agentDir: string;
  readonly fileSystem?: MaintenanceFileSystem;
}

export class MaintenancePromptError extends Error {
  readonly path: string;

  constructor(path: string, detail: string, options?: ErrorOptions) {
    super(`${path}: ${detail}`, options);
    this.name = "MaintenancePromptError";
    this.path = path;
  }
}

interface DirectoryIdentity {
  readonly path: string;
  readonly dev: number;
  readonly ino: number;
}

const nodeFileSystem: MaintenanceFileSystem = {
  lstat: (path) => nodeLstat(path),
  realpath: (path) => nodeRealpath(path),
  open: (path, flags) => nodeOpen(path, flags),
};

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  return typeof error.code === "string" ? error.code : undefined;
}

function assertCanonicalAbsolutePath(field: string, path: string): void {
  if (!isAbsolute(path) || resolvePath(path) !== path) {
    throw new MaintenancePromptError(path, `${field} must be a canonical absolute path`);
  }
}

async function pathStat(
  fileSystem: MaintenanceFileSystem,
  path: string,
): Promise<Stats | undefined> {
  try {
    return await fileSystem.lstat(path);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    throw new MaintenancePromptError(path, "could not inspect maintenance prompt path", {
      cause: error,
    });
  }
}

async function captureSafeDirectory(
  fileSystem: MaintenanceFileSystem,
  path: string,
  optional: boolean,
): Promise<DirectoryIdentity | undefined> {
  const stat = await pathStat(fileSystem, path);
  if (stat === undefined) {
    if (optional) return undefined;
    throw new MaintenancePromptError(path, "trusted maintenance root does not exist");
  }
  if (stat.isSymbolicLink()) {
    throw new MaintenancePromptError(path, "symbolic links are not allowed in maintenance paths");
  }
  if (!stat.isDirectory()) {
    throw new MaintenancePromptError(path, "maintenance path ancestor must be a directory");
  }

  let canonical: string;
  try {
    canonical = await fileSystem.realpath(path);
  } catch (error) {
    throw new MaintenancePromptError(path, "could not resolve maintenance path ancestor", {
      cause: error,
    });
  }
  if (canonical !== path) {
    throw new MaintenancePromptError(path, "maintenance path must not traverse symbolic links");
  }
  return { path, dev: stat.dev, ino: stat.ino };
}

async function captureSafeDirectoryChain(
  fileSystem: MaintenanceFileSystem,
  root: string,
  descendants: readonly string[],
): Promise<DirectoryIdentity[] | undefined> {
  const rootIdentity = await captureSafeDirectory(fileSystem, root, false);
  if (rootIdentity === undefined) {
    throw new MaintenancePromptError(root, "trusted maintenance root does not exist");
  }
  const identities = [rootIdentity];
  let current = root;
  for (const descendant of descendants) {
    current = join(current, descendant);
    const identity = await captureSafeDirectory(fileSystem, current, true);
    if (identity === undefined) return undefined;
    identities.push(identity);
  }
  return identities;
}

function assertSameDirectoryChain(
  path: string,
  before: readonly DirectoryIdentity[],
  after: readonly DirectoryIdentity[] | undefined,
): void {
  if (after === undefined || before.length !== after.length) {
    throw new MaintenancePromptError(path, "maintenance path ancestor changed during read");
  }
  for (let index = 0; index < before.length; index += 1) {
    const expected = before[index];
    const current = after[index];
    if (
      expected === undefined ||
      current === undefined ||
      expected.path !== current.path ||
      expected.dev !== current.dev ||
      expected.ino !== current.ino
    ) {
      throw new MaintenancePromptError(path, "maintenance path ancestor changed during read");
    }
  }
}

function assertRegularPrompt(path: string, stat: Stats): void {
  if (stat.isSymbolicLink()) {
    throw new MaintenancePromptError(path, "maintenance prompt must not be a symbolic link");
  }
  if (!stat.isFile()) {
    throw new MaintenancePromptError(path, "maintenance prompt must be a regular file");
  }
  if (stat.size > MAINTENANCE_PROMPT_MAX_BYTES) {
    throw new MaintenancePromptError(
      path,
      `maintenance prompt must not exceed ${MAINTENANCE_PROMPT_MAX_BYTES.toLocaleString()} UTF-8 bytes`,
    );
  }
}

async function assertOpenedPathIdentity(
  fileSystem: MaintenanceFileSystem,
  root: string,
  descendants: readonly string[],
  path: string,
  openedStat: Stats,
  ancestorIdentities: readonly DirectoryIdentity[],
): Promise<void> {
  const currentAncestors = await captureSafeDirectoryChain(fileSystem, root, descendants);
  assertSameDirectoryChain(path, ancestorIdentities, currentAncestors);

  const currentStat = await pathStat(fileSystem, path);
  if (currentStat === undefined) {
    throw new MaintenancePromptError(path, "maintenance prompt changed during read");
  }
  assertRegularPrompt(path, currentStat);
  if (currentStat.dev !== openedStat.dev || currentStat.ino !== openedStat.ino) {
    throw new MaintenancePromptError(path, "maintenance prompt changed during read");
  }

  let canonical: string;
  try {
    canonical = await fileSystem.realpath(path);
  } catch (error) {
    throw new MaintenancePromptError(path, "could not resolve maintenance prompt", {
      cause: error,
    });
  }
  if (canonical !== path) {
    throw new MaintenancePromptError(
      path,
      "maintenance prompt path must not traverse symbolic links",
    );
  }
}

function decodePrompt(path: string, bytes: Buffer): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (error) {
    throw new MaintenancePromptError(path, "maintenance prompt must contain valid UTF-8", {
      cause: error,
    });
  }
}

async function readPrompt(
  fileSystem: MaintenanceFileSystem,
  root: string,
  descendants: readonly string[],
): Promise<string | undefined> {
  const ancestorIdentities = await captureSafeDirectoryChain(fileSystem, root, descendants);
  if (ancestorIdentities === undefined) return undefined;
  const path = join(root, ...descendants, "loop.md");
  const initialStat = await pathStat(fileSystem, path);
  if (initialStat === undefined) return undefined;
  assertRegularPrompt(path, initialStat);

  let handle: FileHandle;
  try {
    handle = await fileSystem.open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    const detail =
      errorCode(error) === "ELOOP"
        ? "maintenance prompt must not be a symbolic link"
        : "could not safely open maintenance prompt";
    throw new MaintenancePromptError(path, detail, { cause: error });
  }

  try {
    const openedStat = await handle.stat();
    assertRegularPrompt(path, openedStat);
    await assertOpenedPathIdentity(
      fileSystem,
      root,
      descendants,
      path,
      openedStat,
      ancestorIdentities,
    );

    const limit = MAINTENANCE_PROMPT_MAX_BYTES + 1;
    const bytes = Buffer.allocUnsafe(limit);
    let position = 0;
    while (position < limit) {
      const { bytesRead } = await handle.read(bytes, position, limit - position, position);
      if (!Number.isSafeInteger(bytesRead) || bytesRead < 0 || bytesRead > limit - position) {
        throw new MaintenancePromptError(path, "maintenance prompt read was invalid");
      }
      if (bytesRead === 0) break;
      position += bytesRead;
    }
    if (position > MAINTENANCE_PROMPT_MAX_BYTES) {
      throw new MaintenancePromptError(
        path,
        `maintenance prompt must not exceed ${MAINTENANCE_PROMPT_MAX_BYTES.toLocaleString()} UTF-8 bytes`,
      );
    }
    return decodePrompt(path, bytes.subarray(0, position));
  } finally {
    await handle.close();
  }
}

/** Resolves live maintenance authority immediately before a dispatch is built. */
export async function resolveMaintenancePrompt(context: MaintenanceContext): Promise<string> {
  assertCanonicalAbsolutePath("projectDir", context.projectDir);
  assertCanonicalAbsolutePath("agentDir", context.agentDir);
  const fileSystem = context.fileSystem ?? nodeFileSystem;

  if (context.projectTrusted) {
    const projectPrompt = await readPrompt(fileSystem, context.projectDir, [".pi"]);
    if (projectPrompt !== undefined) return projectPrompt;
  }

  const globalPrompt = await readPrompt(fileSystem, context.agentDir, []);
  return globalPrompt ?? BUILT_IN_MAINTENANCE_PROMPT;
}
