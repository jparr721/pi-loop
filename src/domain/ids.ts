import { createHash, randomBytes } from "node:crypto";

export function newToken(bytes: number): string {
  if (!Number.isSafeInteger(bytes) || bytes <= 0) {
    throw new RangeError("Token byte count must be a positive safe integer");
  }
  return randomBytes(bytes).toString("hex");
}

export function newJobId(existing: ReadonlySet<string>): string {
  for (;;) {
    const id = newToken(4);
    if (!existing.has(id)) {
      return id;
    }
  }
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}
