// Local heading targets use document data attributes, outside the page's ID
// namespace and the SPA's hash routes. Author input never becomes a selector.
import { slugifyHeading } from "./anchors.js";
import { esc, unesc } from "./text.js";

const SLUG = /^[\p{L}\p{M}\p{N}_-]+$/u;
const NON_SLUG = /[^\p{L}\p{M}\p{N}_-]/gu;

export function localFragment(href) {
  if (!href?.startsWith("#")) return null;
  try {
    const fragment = decodeURIComponent(href.slice(1));
    return SLUG.test(fragment) ? fragment.toLowerCase() : null;
  } catch {
    return null;
  }
}

function headingSlug(html) {
  // Inline output is escaped. Decode its literal punctuation after removing
  // the renderer's tags so link destinations and formatting cannot add words.
  const text = html.replace(/<[^>]*>/g, "").replace(/&#(\d{1,3});/g, (_, code) => String.fromCharCode(Number(code)));
  return unesc(text).trim().toLowerCase().replaceAll(" ", "-").replace(NON_SLUG, "");
}

export function headingAttributes(legacyHeadingKeys) {
  const occupied = new Set();
  const suffixes = new Map();
  return (raw, html) => {
    const base = headingSlug(html);
    const legacy = legacyHeadingKeys ? slugifyHeading(raw) : "";
    const legacyAttr = legacy ? ` data-md-legacy-heading="${legacy}"` : "";
    if (!base) return legacyAttr;

    let slug = base;
    let suffix = suffixes.get(base) || 0;
    while (occupied.has(slug)) slug = `${base}-${++suffix}`;
    suffixes.set(base, suffix);
    occupied.add(slug);
    return ` data-md-heading="${esc(slug)}"${legacyAttr}`;
  };
}
