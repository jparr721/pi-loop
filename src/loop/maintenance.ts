import { constants, type Stats } from "node:fs";
import { type FileHandle, lstat, open } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";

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
  if (!isAbsolute(path) || resolve(path) !== path) {
    throw new MaintenancePromptError(path, `${field} must be a canonical absolute path`);
  }
}

async function readPrompt(path: string): Promise<string | undefined> {
  let pathStat: Stats;
  try {
    pathStat = await lstat(path);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    throw new MaintenancePromptError(path, "could not inspect maintenance prompt", {
      cause: error,
    });
  }
  if (pathStat.isSymbolicLink()) {
    throw new MaintenancePromptError(path, "maintenance prompt must not be a symbolic link");
  }
  if (!pathStat.isFile()) {
    throw new MaintenancePromptError(path, "maintenance prompt must be a regular file");
  }
  if (pathStat.size > MAINTENANCE_PROMPT_MAX_BYTES) {
    throw new MaintenancePromptError(
      path,
      `maintenance prompt must not exceed ${MAINTENANCE_PROMPT_MAX_BYTES.toLocaleString()} UTF-8 bytes`,
    );
  }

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
    if (!openedStat.isFile()) {
      throw new MaintenancePromptError(path, "maintenance prompt must be a regular file");
    }
    if (openedStat.size > MAINTENANCE_PROMPT_MAX_BYTES) {
      throw new MaintenancePromptError(
        path,
        `maintenance prompt must not exceed ${MAINTENANCE_PROMPT_MAX_BYTES.toLocaleString()} UTF-8 bytes`,
      );
    }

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
    return bytes.subarray(0, position).toString("utf8");
  } finally {
    await handle.close();
  }
}

/** Resolves live maintenance authority immediately before a dispatch is built. */
export async function resolveMaintenancePrompt(context: MaintenanceContext): Promise<string> {
  assertCanonicalAbsolutePath("projectDir", context.projectDir);
  assertCanonicalAbsolutePath("agentDir", context.agentDir);

  if (context.projectTrusted) {
    const projectPrompt = await readPrompt(join(context.projectDir, ".pi", "loop.md"));
    if (projectPrompt !== undefined) return projectPrompt;
  }

  const globalPrompt = await readPrompt(join(context.agentDir, "loop.md"));
  return globalPrompt ?? BUILT_IN_MAINTENANCE_PROMPT;
}
