// Read and write the Inbox preferences in the legacy browser storage format.

export const RAIL_VIEW_KEY = "build.inbox.view";
export const FOLDED_PROJECTS_KEY = "build.inbox.folded";

/** Stored values for Status and Project grouping. */
export const RAIL_VIEWS = ["inbox", "projects"];

const DEFAULT_RAIL_VIEW = "inbox";

/** The remembered face. Anything missing, unrecognised, or unreadable is the
 *  inbox — the one you had before you ever chose. */
export function loadRailView(storage) {
  try {
    const stored = storage.getItem(RAIL_VIEW_KEY);
    return RAIL_VIEWS.includes(stored) ? stored : DEFAULT_RAIL_VIEW;
  } catch {
    return DEFAULT_RAIL_VIEW;
  }
}

/** Remember a face. One that does not exist is not written, so a bad value can
 *  never be read back later. */
export function persistRailView(view, storage) {
  if (!RAIL_VIEWS.includes(view)) return;
  try {
    storage.setItem(RAIL_VIEW_KEY, view);
  } catch {
    /* storage disabled — the rail still works, it just forgets */
  }
}

/** What the user has said of each project's fold: project key → folded (the
 *  account-wide name, core/deviceKey.js). A project they have said nothing
 *  about is absent, and the face decides for it. Anything stored that is not
 *  that shape is nothing said, and so is anything an older client wrote under
 *  a bare project id — it names no project now, so no block ever asks for it. */
export function loadProjectFolds(storage) {
  try {
    const parsed = JSON.parse(storage.getItem(FOLDED_PROJECTS_KEY) || "{}");
    if (Array.isArray(parsed)) {
      return new Map(parsed.filter((id) => typeof id === "string").map((id) => [id, true]));
    }
    if (!parsed || typeof parsed !== "object") return new Map();
    return new Map(Object.entries(parsed).filter(([, folded]) => typeof folded === "boolean"));
  } catch {
    return new Map();
  }
}

export function persistProjectFolds(folds, storage) {
  try {
    storage.setItem(FOLDED_PROJECTS_KEY, JSON.stringify(Object.fromEntries(folds)));
  } catch {
    /* storage disabled — the folds last the session */
  }
}
