/** Decode with the same forgiving alphabet and padding as atob. */
export function bytesOfBase64(value) {
  const text = `${value || ""}`;
  if (typeof Uint8Array.fromBase64 === "function") {
    try {
      return Uint8Array.fromBase64(text);
    } catch (error) {
      // Preserve atob's InvalidCharacterError for callers that report it.
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

/** Encode bytes, in turns that fit an argument list where there is no native call. */
export function base64OfBytes(bytes) {
  if (typeof bytes.toBase64 === "function") return bytes.toBase64();
  let binary = "";
  for (let at = 0; at < bytes.length; at += 0x8000) binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(binary);
}

/** Count valid base64 bytes without allocating the decoded string or array. */
export function base64ByteLength(value) {
  const text = `${value}`;
  const compact = text.replace(/[\t\n\f\r ]/g, "");
  const suffixStart = compact.search(/[^A-Za-z0-9+/]/);
  if (suffixStart === -1 && compact.length % 4 !== 1) return Math.floor(compact.length * 3 / 4);
  if (suffixStart !== -1 && compact.length % 4 === 0) {
    const suffix = compact.slice(suffixStart);
    if (suffix === "=" || suffix === "==") return Math.floor(suffixStart * 3 / 4);
  }
  // Let atob report the original error for malformed input.
  return atob(text).length;
}
