// Minimal, safe markdown → HTML: the ONE way the SPA renders markdown (#229).
// Everything is HTML-escaped; only the small vocabulary below is rendered.
//
// Every surface that shows something an agent or a person wrote — a chat
// message, a task body, a comment, a plan doc, a file preview, a one-line
// preview — calls `markdownHtml`, and nothing else in this file is exported.
// So the escaping, the vocabulary and the references (core/markdownRefs.js)
// are the same everywhere, and a reference resolves against the one index
// every surface shares (core/referenceIndex.js). A surface's own shape — a
// line, a block, a preview — is a `mode`, not a renderer of its own.
// spa/test/markdownEntry.test.js fails a module that reaches around it.

import { blocksHtml } from "./markdownBlocks.js";
import { plainReferences } from "./markdownLinks.js";
import { inlineHtml } from "./markdownInline.js";
import { plainPreview } from "./previewText.js";
import { referenceResolver } from "./referenceIndex.js";

// A rendered document is its own fragment namespace even if the same HTML
// is mounted again or several surfaces share a pane.
function anchorDocument(html, tag) {
  if (!html.includes(' data-md-heading="') && !html.includes('class="md-anchor"')) return html;
  return `<${tag} class="md-document">${html}</${tag}>`;
}

/// A link's address that names a task and could name a heading too.
const NUMBER_ADDRESS = /^#(\d+)$/;

/**
 * A document's blocks. `[words](#42)` is task 42 unless this text has a heading
 * called "42" (#483), which may come after the link. So links are drawn as
 * tasks, and a text that turns out to have such a heading is drawn once more
 * knowing it. The second drawing collects no checklist markers: the first did.
 */
function documentHtml(text, links, options) {
  const draw = (hasHeading, drawOptions) =>
    blocksHtml(text, (line, inlineOptions) => inlineHtml(line, links, { ...inlineOptions, hasHeading }), drawOptions);
  const numbers = new Set();
  const html = draw((address) => {
    const number = NUMBER_ADDRESS.exec(address)?.[1];
    if (number) numbers.add(number);
    return false;
  }, options);
  const headings = new Set([...numbers].filter((number) => html.includes(` data-md-heading="${number}"`)).map((number) => `#${number}`));
  return headings.size ? draw((address) => headings.has(address), { ...options, taskMarkers: undefined }) : html;
}

/** The shapes a surface can ask for. `block` is a document: paragraphs,
 *  headings, lists, tables, fences. `inline` is one line of the inline
 *  vocabulary with its lines joined, for a row or a card that holds no blocks.
 *  `plain` is text, not HTML: one line with the marks taken off and each
 *  reference read as its words (core/previewText.js), cut at `limit`. */
const MODES = {
  block: (text, links, limit, options) => anchorDocument(documentHtml(text, links, options), "div"),
  inline: (text, links, limit, options) => anchorDocument(inlineHtml(text.trim().replace(/\s*\n\s*/g, " "), links, options), "span"),
  plain: (text, links, limit) => plainPreview(plainReferences(text, links), limit),
};

/**
 * Markdown for a surface to show — the one entry point (#229).
 *
 * `place` is where the reader stands (`{ deviceId, projectId }`): the project a
 * bare `#42` is read in, and the one a name is looked for first. Without one,
 * references that name something account-wide — a workspace, an agent, a
 * project — still resolve. `identities` is what the surface knows about agents
 * beyond the feed (a task carries every actor on it). `mode` is one of
 * `MODES`; `limit` caps a plain preview. List checklist inputs are disabled
 * unless `taskItems` is true. `taskMarkers` collects their original source
 * offsets for the source-edit helper; it follows the same block traversal.
 * `taskLabelScope` is a stable, unique name for this rendered document. Task
 * bodies, comments and chat messages supply one to scope checkbox labels and
 * footnote destinations without changing ids during a cached repaint. Unscoped
 * callers derive checkbox names from their text and footnote ids from source.
 * `legacyHeadingKeys` also emits the keys used by existing stage breadcrumbs.
 *
 * Every HTTP(S) image waits for activation, including same-origin sources
 * which may redirect elsewhere. Trusted attachments use their own renderer.
 *
 * Answers HTML for `block` and `inline`, and plain text for `plain`.
 */
export function markdownHtml(text, { place = null, identities = null, mode = "block", limit, taskItems = false, taskMarkers, taskLabelScope, legacyHeadingKeys = false } = {}) {
  const links = referenceResolver({ place, identities: identities || {} });
  return (MODES[mode] || MODES.block)(String(text || ""), links, limit, { taskItems, taskMarkers, taskLabelScope, legacyHeadingKeys });
}
