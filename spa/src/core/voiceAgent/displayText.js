/** The start of a text, within a byte limit and never ending inside a character. */
export function displayText(text, limit = 120) {
  if (typeof text !== "string") return "";
  let remaining = limit;
  let result = "";
  for (const char of text) {
    const point = char.codePointAt(0);
    remaining -= point < 0x80 ? 1 : point < 0x800 ? 2 : point < 0x10000 ? 3 : 4;
    if (remaining < 0) break;
    result += char;
  }
  return result;
}

/** A name on one line that the bridge takes. */
export const nameText = (name, limit) => displayText(name.replace(/\p{Cc}+/gu, " ").toWellFormed(), limit);
