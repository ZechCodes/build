// One file of a diff stack, as the keyed list draws it.
//
// A file's html is a function of three things and nothing else: what the shape
// says about it (path, status, weights, content key), the fold the reader put
// it in, and the body that is cached for it. So an unchanged file's entry is
// byte-identical from paint to paint and the reconciler leaves its element
// alone; a collapsed file costs a header and a peek whatever its diff weighs;
// and a file whose body has not arrived says so instead of drawing nothing.
//
// Two constructors make the view, and they are the only place the two sources
// of a stack differ: an uncommitted file comes from the status shape and wears
// the bridge's content_key, a git.show file comes from a parsed patch and wears
// a hash of its own rows.

import { fileKey, parseDiff } from "./diff.js";
import { diffStackEntries, fileContentHtml, fileFoldOf, fileFrameHtml, fileNoticeHtml, pagesNoticeHtml } from "./diffRender.js";
import { COLLAPSED_PREVIEW_ROWS } from "./diffWindow.js";
import { ambiguousPaths, bodyMatches } from "./fileDiffs.js";
import { hashFileRows } from "./reviewMemory.js";

/** How much of a collapsed file's diff is worth keeping in the document: a peek,
 *  not a diff. */
export { COLLAPSED_PREVIEW_ROWS };

const SHUT = "shut";

// The one word the stack shows for a file, from the letters git status uses.
const STATUS_WORD = { A: "ADD", "?": "ADD", D: "DEL" };

const statusWordOf = (statusFile) =>
  STATUS_WORD[statusFile.worktree_status] || STATUS_WORD[statusFile.index_status] || "EDIT";

/** One file of a `git.status` shape as the stack's view of it. Its rows are not
 *  in the shape — they arrive as a body, or never. */
export function fileViewFromStatus(statusFile) {
  return {
    path: statusFile.path,
    status: statusWordOf(statusFile),
    add: Number(statusFile.added) || 0,
    del: Number(statusFile.deleted) || 0,
    contentKey: statusFile.content_key,
    editedAt: statusFile.edited_at,
    rows: null,
  };
}

/** Every file of a `git.status` shape as the stack's views. Files that display
 *  as one path are `ambiguous`: each keeps a row of its own, numbered by `twin`,
 *  and none can be asked for its body. */
export function fileViewsFromStatus(files) {
  const ambiguous = ambiguousPaths({ files });
  const rowsSeen = new Map();
  return files.map((statusFile) => {
    const view = fileViewFromStatus(statusFile);
    if (!ambiguous.has(view.path)) return view;
    const twin = (rowsSeen.get(view.path) || 0) + 1;
    rowsSeen.set(view.path, twin);
    return { ...view, ambiguous: true, twin };
  });
}

// The one word the stack shows for a file, from the words a diff's file rows
// use. A rename reads as an edit here, which is what its hunks are.
const DIFF_STATUS_WORD = { Added: "ADD", Deleted: "DEL" };

/** One file of a diff's `files` shape as the stack's view of it — the shape a
 *  `git` push carries and a cold pass reads, which names every changed path
 *  and weighs it but says nothing about what any of them say.
 *
 *  Its rows are not in the shape either: they arrive as a body fetched for
 *  that one path, or never, exactly as an uncommitted file's do. */
export function fileViewFromDiffRow(row, editedAt = undefined) {
  return {
    path: row.path,
    status: DIFF_STATUS_WORD[row.status] || "EDIT",
    add: Number(row.additions) || 0,
    del: Number(row.deletions) || 0,
    contentKey: row.content_key,
    editedAt,
    rows: null,
  };
}

/** One file of a parsed patch (a `git.show` payload, the review aggregate) as
 *  the same view. Its content key is a hash of the rows it came with, so the
 *  re-review chip compares the same way on both stacks. */
export function fileViewFromParsedFile(parsedFile, editedAt = undefined) {
  return {
    path: parsedFile.path,
    status: parsedFile.status,
    add: parsedFile.add,
    del: parsedFile.del,
    contentKey: hashFileRows(parsedFile),
    editedAt,
    rows: parsedFile.rows,
  };
}

const AMBIGUOUS_LABEL = "More than one file displays as this name, so its diff can't be shown.";

/** Whether a file's body cannot be told from another's: the shape shows the
 *  path twice, or the bridge answered that it could not tell. */
const isAmbiguous = (view, body) => !view.rows && Boolean(view.ambiguous || body?.ambiguous);

/** The rows to draw: the view's own where a payload carried them, else the
 *  cached body's — and none at all while the body is missing or holds what the
 *  file said before its last edit. */
function rowsOf(view, body) {
  if (view.rows) return view.rows;
  if (isAmbiguous(view, body) || !bodyMatches(body, view.contentKey)) return null;
  if (body.parsed_rows) return body.parsed_rows;
  const parsed = parseDiff(body.patch)[0];
  body.parsed_rows = parsed ? parsed.rows : [];
  return body.parsed_rows;
}

/** The body cached for one file: the one a caller handed for this file, or the
 *  one the stack's `bodyOf` answers for its path. */
const cachedBody = (view, options) =>
  options.body || (options.bodyOf ? options.bodyOf(view.path) : undefined);

const TRUNCATED_LABEL = "diff truncated at 1 MiB";
const TRUNCATED_NOTICE = `<div class="ftrunc">${TRUNCATED_LABEL}</div>`;

/** What a file whose diff the daemon cut at 1 MiB says about itself, in either
 *  fold. The cap falls on one file's body — a status ships shape and no patch —
 *  so the file that was cut is where the reader is told, rather than a line over
 *  a changeset that says nothing about which diff is short. */
const truncatedNoticeHtml = (body) => (body && body.truncated ? TRUNCATED_NOTICE : "");

/** What a body kept in pages (#95) says after the rows it holds: nothing once
 *  every page is in; how much it holds where the whole's weight is known; and
 *  the truncation notice it always had where nothing has said (an answer a
 *  bridge cut and could not page). Either is marked for the viewport to read
 *  on at: what is drawn is the cache's, never a guess at what the bridge can
 *  do now, so a view painted before its bridge greets reads on after. */
function pagesNotice(file, pages) {
  if (pages.complete) return "";
  const cut = pages.total == null ? { label: TRUNCATED_LABEL, className: "ftrunc" } : {};
  return pagesNoticeHtml(pages, fileKey(file), cut);
}

const bodyNoticeHtml = (file, body) => (body && body.pages ? pagesNotice(file, body.pages) : truncatedNoticeHtml(body));

const foldedBodyHtml = (file, fold, body, options) =>
  `${fileContentHtml(file, fold, options)}${bodyNoticeHtml(file, body)}`;

/** A file that can only say why it has no diff. Its frame is never the capped
 *  one, which offers to expand a diff and fades out over the last line. */
const ambiguousFileHtml = (file, fold, options) =>
  fileFrameHtml(file, { ...options, fold: fold === "shut" ? fold : "open" }, fileNoticeHtml(AMBIGUOUS_LABEL));

/** One file's entry for the keyed list: its key, and the html of it in the fold
 *  it is in. The cached `{ content_key, patch, truncated, pages? }` is `options.body`
 *  for one file, or whatever `options.bodyOf` answers for its path on a stack;
 *  every other option is the stack's (folds, approved, changedSince, fileMenu…). */
export function fileEntry(view, options = {}) {
  const body = cachedBody(view, options);
  const file = { ...view, rows: rowsOf(view, body) };
  const fold = fileFoldOf(file, options);
  const html = isAmbiguous(file, body)
    ? ambiguousFileHtml(file, fold, options)
    : fileFrameHtml(file, options, foldedBodyHtml(file, fold, body, options));
  return { key: fileKey(file), html };
}

const noBodies = () => undefined;
const hydratedViews = new WeakMap();

function hydrateViews(views, bodyOf) {
  const previous = hydratedViews.get(views);
  const next = views.map((view) => {
    const body = bodyOf(view.path);
    return { ...view, rows: rowsOf(view, body), ambiguous: isAmbiguous(view, body) };
  });
  const unchanged = previous && next.every((view, index) =>
    view.rows === previous[index]?.rows && view.ambiguous === previous[index]?.ambiguous);
  if (unchanged) return previous;
  hydratedViews.set(views, next);
  return next;
}

/** A whole stack of views as the entries `patchList` paints: noise grouped and
 *  as ever, with every file drawn through the fold-aware entry.
 *  `bodyOf(path)` answers the body cached for a file, or undefined. */
export function fileStackEntries(views, options = {}) {
  const bodyOf = options.bodyOf || noBodies;
  const hydrated = hydrateViews(views, bodyOf);
  return diffStackEntries(hydrated, { ...options, renderFile: (file, fileOptions) => fileEntry(file, fileOptions).html });
}

/** The paths whose bodies are on screen — everything the reader has not folded
 *  shut. Those are the files worth fetching eagerly. */
export function openFilePaths(views, options = {}) {
  return new Set(views.filter((view) => fileFoldOf(view, options) !== SHUT).map((view) => view.path));
}
