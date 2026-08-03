import { constants, type Stats } from "node:fs";
import { type FileHandle, lstat, open, realpath } from "node:fs/promises";
import { isAbsolute, join, resolve as resolvePath } from "node:path";
import { TextDecoder } from "node:util";

export const MAINTENANCE_PROMPT_MAX_BYTES = 25_000;

export const BUILT_IN_MAINTENANCE_PROMPT = `Continue maintenance work within the authority already granted by this conversation.

Work in this priority order:
1. Complete unfinished work already authorized by the conversation.
2. Maintain the current branch or pull request, including CI failures, reviews, and conflicts.
3. When no higher-priority work remains, perform bounded cleanup such as bug-finding or simplification.

Do not begin unrelated initiatives. These instructions do not authorize irreversible actions; take no irreversible action unless it is separately and explicitly authorized.`;

export interface MaintenanceContext {
  readonly projectDir: string;
  readonly projectTrusted: boolean;
  readonly agentDir: string;
}

export class MaintenancePromptError extends Error {
  readonly path: string;

  constructor(path: string, detail: string, options?: ErrorOptions) {
    super(`${path}: ${detail}`, options);
    this.name = "MaintenancePromptError";
    this.path = path;
  }
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  return typeof error.code === "string" ? error.code : undefined;
}

function assertCanonicalAbsolutePath(field: string, path: string): void {
  if (!isAbsolute(path) || resolvePath(path) !== path) {
    throw new MaintenancePromptError(path, `${field} must be a canonical absolute path`);
  }
}

async function pathStat(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    throw new MaintenancePromptError(path, "could not inspect maintenance prompt path", {
      cause: error,
    });
  }
}

async function assertSafeDirectory(path: string, optional: boolean): Promise<boolean> {
  const stat = await pathStat(path);
  if (stat === undefined) {
    if (optional) return false;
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
    canonical = await realpath(path);
  } catch (error) {
    throw new MaintenancePromptError(path, "could not resolve maintenance path ancestor", {
      cause: error,
    });
  }
  if (canonical !== path) {
    throw new MaintenancePromptError(path, "maintenance path must not traverse symbolic links");
  }
  return true;
}

async function assertSafeDirectoryChain(
  root: string,
  descendants: readonly string[],
): Promise<boolean> {
  await assertSafeDirectory(root, false);
  let current = root;
  for (const descendant of descendants) {
    current = join(current, descendant);
    if (!(await assertSafeDirectory(current, true))) return false;
  }
  return true;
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
  root: string,
  descendants: readonly string[],
  path: string,
  openedStat: Stats,
): Promise<void> {
  if (!(await assertSafeDirectoryChain(root, descendants))) {
    throw new MaintenancePromptError(path, "maintenance path ancestor changed during read");
  }
  const currentStat = await pathStat(path);
  if (currentStat === undefined) {
    throw new MaintenancePromptError(path, "maintenance prompt changed during read");
  }
  assertRegularPrompt(path, currentStat);
  if (currentStat.dev !== openedStat.dev || currentStat.ino !== openedStat.ino) {
    throw new MaintenancePromptError(path, "maintenance prompt changed during read");
  }

  let canonical: string;
  try {
    canonical = await realpath(path);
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
  root: string,
  descendants: readonly string[],
): Promise<string | undefined> {
  if (!(await assertSafeDirectoryChain(root, descendants))) return undefined;
  const path = join(root, ...descendants, "loop.md");
  const initialStat = await pathStat(path);
  if (initialStat === undefined) return undefined;
  assertRegularPrompt(path, initialStat);

  let handle: FileHandle;
  try {
    handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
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
    await assertOpenedPathIdentity(root, descendants, path, openedStat);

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

  if (context.projectTrusted) {
    const projectPrompt = await readPrompt(context.projectDir, [".pi"]);
    if (projectPrompt !== undefined) return projectPrompt;
  }

  const globalPrompt = await readPrompt(context.agentDir, []);
  return globalPrompt ?? BUILT_IN_MAINTENANCE_PROMPT;
}
