import { randomBytes } from "node:crypto";

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43,256}$/u;

/**
 * Reject values that cannot be 32 or more random bytes in base64url.
 *
 * The structural checks only catch placeholders and hand-typed values such as a
 * repeated character or an alphabet run; they are not a randomness proof. A
 * value from generateCompanionToken fails them with probability below 1e-8.
 * The companion plugin applies the same rules. Messages never contain the token.
 */
export function assertHighEntropyToken(token: unknown, label = "DSH Companion token"): asserts token is string {
  if (typeof token !== "string" || !TOKEN_PATTERN.test(token) || token.length % 4 === 1) {
    throw new Error(`${label} must be at least 256 random bits encoded as base64url`);
  }
  const counts = new Map<string, number>();
  for (const character of token) counts.set(character, (counts.get(character) ?? 0) + 1);
  let sequentialPairs = 0;
  for (let index = 1; index < token.length; index += 1) {
    if (Math.abs(token.charCodeAt(index) - token.charCodeAt(index - 1)) <= 1) sequentialPairs += 1;
  }
  let periodic = false;
  for (let period = 1; period <= token.length / 2 && !periodic; period += 1) {
    periodic = true;
    for (let index = period; index < token.length; index += 1) {
      if (token[index] !== token[index - period]) { periodic = false; break; }
    }
  }
  if (counts.size < 16 || Math.max(...counts.values()) > token.length / 4 ||
      sequentialPairs > token.length / 3 || periodic) {
    throw new Error(`${label} is not random enough; generate a new one with the companion:token command`);
  }
}

/** 32 bytes from the OS generator, base64url. Redrawn in the (practically impossible) case the checks object. */
export function generateCompanionToken(): string {
  for (;;) {
    const token = randomBytes(32).toString("base64url");
    try {
      assertHighEntropyToken(token);
      return token;
    } catch { /* draw again */ }
  }
}
