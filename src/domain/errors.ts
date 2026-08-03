const MAX_VALIDATION_ERROR_BYTES = 2_000;

function truncateUtf8(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) {
    return value;
  }

  const suffix = "…";
  const available = maxBytes - Buffer.byteLength(suffix, "utf8");
  let bytes = 0;
  let result = "";
  for (const character of value) {
    const characterBytes = Buffer.byteLength(character, "utf8");
    if (bytes + characterBytes > available) {
      break;
    }
    result += character;
    bytes += characterBytes;
  }
  return `${result}${suffix}`;
}

export class LoopValidationError extends Error {
  readonly fieldPath: string;

  constructor(fieldPath: string, detail: string) {
    const normalizedPath = fieldPath || "value";
    const message = truncateUtf8(`${normalizedPath}: ${detail}`, MAX_VALIDATION_ERROR_BYTES);
    super(message);
    this.name = "LoopValidationError";
    this.fieldPath = truncateUtf8(normalizedPath, MAX_VALIDATION_ERROR_BYTES);
  }
}
