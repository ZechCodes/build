import { fuzzyScore } from "../fuzzy.js";

const folded = (value) => String(value ?? "").normalize("NFC").trim().toLowerCase();

function identity(row) {
  const { deviceId, projectId, workspaceId, taskId, entityId, conversationId, threadId, threadGeneration } = row.target;
  return JSON.stringify([row.kind, row.key, deviceId, projectId, workspaceId, taskId,
    entityId, conversationId, threadId, threadGeneration, row.requestId, row.snapshotId]);
}

export const sameVoiceTarget = (first, next) => identity(first) === identity(next);

export function voiceHandles() {
  const byHandle = new Map();
  const byTarget = new Map();
  let next = 0;
  let scope;
  function advance(revision) {
    if (scope === revision) return;
    scope = revision;
    byHandle.clear();
    byTarget.clear();
  }
  return {
    hold(row, revision) {
      advance(revision);
      const key = identity(row);
      const known = byTarget.get(key);
      if (known) return known;
      if (byHandle.size >= 512) return null;
      const handle = `v${++next}`;
      byHandle.set(handle, row);
      byTarget.set(key, handle);
      return handle;
    },
    read(handle, revision) {
      advance(revision);
      return byHandle.get(handle);
    },
    issued: (value) => /^v[1-9]\d{0,8}$/u.test(value) && Number(value.slice(1)) <= next,
  };
}

const NUMBER_SIGN = /(?<![\p{L}\p{M}\p{N}+#])#(?=\p{N})/gu;
/** Punctuation never tells two names apart, except the "+" and "#" of C++ and C#. */
const wordsOf = (value) => folded(value).replace(NUMBER_SIGN, "").match(/[\p{L}\p{M}\p{N}]+[+#]*|[+#]+/gu) ?? [];
const joined = (words, value) => words.join("") || folded(value);

/** A name as it can be said, so "the smarter dev project" finds smarter-dev. */
function spokenForms(value, kind) {
  const words = wordsOf(value);
  const bare = words[0] === "the" ? words.slice(1) : words;
  const forms = [words, bare];
  if (bare.length > 1 && bare.at(-1) === kind) forms.push(bare.slice(0, -1));
  if (bare.length > 1 && bare[0] === kind) forms.push(bare.slice(1));
  return new Set(forms.map((form) => joined(form, value)));
}

function sameName(row, value) {
  const spoken = spokenForms(value, row.kind);
  return [row.name, row.qualified, row.number].some((part) => part && spoken.has(joined(wordsOf(part), part)));
}

const NOUNS = Object.freeze({ projects: "project", workspaces: "workspace", tasks: "task", agents: "agent", requests: "request" });
const POINTING = /^(?:the )?(?:this|current|open|currently open)(?: (\p{L}+))?$/u;

/** The kinds that "this project" or "the current one" can mean, and none for a name. */
export function pointedKinds(value, kinds) {
  const pointing = POINTING.exec(wordsOf(value).join(" "));
  if (!pointing) return [];
  const [, noun] = pointing;
  return !noun || noun === "one" ? kinds : kinds.filter((kind) => NOUNS[kind] === noun);
}

/** `value` is whatever the model called the target: a name, a #number, or a
 * handle from an earlier answer. Only a single certain match becomes a row.
 * `open` is the row on screen, when the value may point at it. */
export function resolveVoiceTarget(value, { rows, complete = true, handles, revision, open, pointing }) {
  const name = folded(value);
  const named = name ? rows.filter((row) => sameName(row, name)) : [];
  const pointed = pointing && (open || !named.length);
  if (!name || name === "it" || pointed) return resolveOpen(open, named);
  if (handles.issued(name)) return resolveHeld(name, { rows, named, handles, revision });
  return resolveNamed(name, { rows, named, complete });
}

function resolveNamed(name, { rows, named, complete }) {
  if (named.length === 1 && complete) return { row: named[0] };
  if (named.length) return { code: complete ? "ambiguous" : "incomplete", choices: named.slice(0, 5) };
  return { code: complete ? "no_exact_match" : "incomplete",
    choices: rows.filter((row) => fuzzyScore(row.name, name) !== null).slice(0, 5) };
}

function resolveOpen(open, named) {
  const others = named.filter((row) => !open || !sameVoiceTarget(row, open));
  if (others.length) return { code: "ambiguous", choices: [open, ...others].filter(Boolean).slice(0, 5) };
  return open ? { row: open } : { code: "missing_target", choices: [] };
}

function resolveHeld(handle, { rows, named, handles, revision }) {
  const held = handles.read(handle, revision);
  const row = held && rows.find((candidate) => sameVoiceTarget(candidate, held));
  if (!row) return { code: "stale", choices: named.slice(0, 5) };
  const others = named.filter((candidate) => candidate !== row);
  return others.length ? { code: "ambiguous", choices: [row, ...others].slice(0, 5) } : { row };
}

const nextStep = Object.freeze({
  missing_target: (noun) => `Ask which ${noun} they mean, by name.`,
  no_exact_match: (noun) => `No ${noun} has that name. Ask which ${noun} they mean, by name.`,
  ambiguous: (noun) => `More than one matches. Ask which ${noun} they mean, by name, then use that choice.`,
  incomplete: (noun) => `Build has not loaded every ${noun} yet. Ask which ${noun} they mean, by name.`,
  request_unavailable: () => "That task has no open request Build can use.",
  request_not_read: () => "Build could not read what that task is asking just now.",
  request_changed: () => "Nothing was done, because the user has not heard what that task is asking now. Read the request to them, then wait for their answer.",
  stale: (noun) => noun === NOUNS.requests
    ? "That request may have changed since that answer. Read the request to the user again before answering it."
    : "The page changed since that answer. Try again with the name.",
});

/** What the model hears instead of a row: why, what to do next, and names to offer. */
export function voiceTargetRefusal({ code, choices = [] }, kinds) {
  const noun = kinds.length === 1 ? NOUNS[kinds[0]] : "one";
  return { error: code, hint: nextStep[code](noun), choices };
}
