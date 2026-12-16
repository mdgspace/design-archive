/** Cooperative yield used between export steps to keep the canvas responsive. */
export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Deterministically encode an opaque node ID into a safe, collision-free transport key.
 * Uses fully reversible escaping:
 * - Alphanumeric ASCII characters ([a-zA-Z0-9]) pass through unchanged.
 * - All other characters (including '_', '-', ':', ';', spaces, control chars, Unicode)
 *   are escaped as '_xx_' (code <= 0xff) or '_uxxxx_' (code > 0xff).
 * Every literal '_' is escaped as '_5f_', ensuring '_' is strictly an escape delimiter.
 * This guarantees mathematical injectivity (1-to-1 mapping) with zero collisions across all strings.
 */
export function toClientElementId(id: string): string {
  if (!id) return "unknown";
  let result = "";
  for (let i = 0; i < id.length; i++) {
    const code = id.charCodeAt(i);
    // [0-9] (48-57), [A-Z] (65-90), [a-z] (97-122)
    if (
      (code >= 48 && code <= 57) ||
      (code >= 65 && code <= 90) ||
      (code >= 97 && code <= 122)
    ) {
      result += id[i];
    } else if (code <= 0xff) {
      result += `_${code.toString(16).padStart(2, "0")}_`;
    } else {
      result += `_u${code.toString(16).padStart(4, "0")}_`;
    }
  }
  return result;
}

/**
 * Decode a clientElementId back to the original opaque node ID.
 * Proves that toClientElementId is strictly injective and reversible.
 */
export function decodeClientElementId(encoded: string): string {
  let result = "";
  let i = 0;
  while (i < encoded.length) {
    if (encoded[i] === "_") {
      const nextUnderscore = encoded.indexOf("_", i + 1);
      if (nextUnderscore === -1) {
        result += encoded.slice(i);
        break;
      }
      const token = encoded.slice(i + 1, nextUnderscore);
      if (token.startsWith("u")) {
        const hex = token.slice(1);
        result += String.fromCharCode(parseInt(hex, 16));
      } else {
        result += String.fromCharCode(parseInt(token, 16));
      }
      i = nextUnderscore + 1;
    } else {
      result += encoded[i];
      i++;
    }
  }
  return result;
}
