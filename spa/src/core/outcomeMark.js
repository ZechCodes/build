import { esc } from "./text.js";

const MARK_GLYPHS = {
  ok: { glyph: "✓" },
  error: { glyph: "✕", tone: "blocked" },
  unanswered: { glyph: "⊘" },
  pending: { glyph: "○" },
  running: { glyph: "◐" },
  blocked: { glyph: "!", tone: "blocked" },
};

/// With no label the row's words already say it, and the mark is only drawn.
export function outcomeMarkHtml(markName, label = "") {
  const mark = MARK_GLYPHS[markName];
  if (!mark) return "";
  const spoken = label ? `role="img" aria-label="${esc(label)}"` : 'aria-hidden="true"';
  return `<span class="thread-activity-outcome ${mark.tone || ""}" data-outcome="${esc(markName)}"
    ${spoken}>${mark.glyph}</span>`;
}

/// The order a line says its troubles in.
const TROUBLES = ["blocked", "failed"];

/// A folded group's trouble, counted: "1 blocked", or "1 blocked, 2 failed".
/// Nothing at all for a group with none.
export function troubleMarkHtml(troubles) {
  const counts = TROUBLES
    .map((trouble) => ({ trouble, count: troubles.filter((one) => one === trouble).length }))
    .filter(({ count }) => count > 0)
    .map(({ trouble, count }) => `${count} ${trouble}`);
  if (!counts.length) return "";
  return `<span class="thread-activity-trouble" data-kinds="${counts.length}"><span aria-hidden="true">!</span>${counts.join(", ")}</span>`;
}
