// Only the text ranges and attachment entries a composer edited are written.
// A view can keep editing an old paint after another view has sent it.
import { joinDrafts } from "./draftJoin.js";
import { writeUiRecord, writeUiRecordIfNewer } from "./localUiStore.js";

const length = (part) => part.text.length;
const end = (part) => part.stop ?? part.start + length(part);
const span = (part) => ({ id: part.id, start: part.start, stop: end(part) });
const range = (part, start, stop) => ({ ...part, start, text: part.text.slice(start - part.start, stop - part.start) });

export function draftBodyParts(draft) {
  if (!draft?.body) return [];
  if (!draft.bodyRanges) return [{ id: "legacy", start: 0, text: draft.body }];
  let offset = 0;
  return draft.bodyRanges.map(({ id, start, length }) => {
    const text = draft.body.slice(offset, offset + length);
    offset += length;
    return { id, start, text };
  });
}

function compact(parts) {
  const result = [];
  for (const part of parts) {
    const last = result.at(-1);
    if (!part.text) continue;
    if (last?.id === part.id && end(last) === part.start) last.text += part.text;
    else result.push({ ...part });
  }
  return result;
}

function take(parts, from, to = Infinity) {
  let offset = 0;
  const result = [];
  for (const part of parts) {
    const start = Math.max(offset, from), stop = Math.min(offset + length(part), to);
    if (start < stop) result.push(range(part, part.start + start - offset, part.start + stop - offset));
    offset += length(part);
  }
  return result;
}

export function trackDraftInput(field) {
  let before;
  field.onbeforeinput = () => { before = { start: field.selectionStart, end: field.selectionEnd }; };
  return (event) => {
    const captured = before;
    before = undefined;
    return captured ?? (event && !event.inputType ? { replace: true } : undefined);
  };
}

function retainedText(previous, body) {
  let prefix = 0, suffix = 0;
  const shared = Math.min(previous.length, body.length);
  while (prefix < shared && previous[prefix] === body[prefix]) prefix++;
  if (splitsPair(previous, prefix) || splitsPair(body, prefix)) prefix--;
  while (prefix + suffix < shared && previous.at(-1 - suffix) === body.at(-1 - suffix)) suffix++;
  if (splitsPair(previous, previous.length - suffix) || splitsPair(body, body.length - suffix)) suffix--;
  return [prefix, suffix];
}

function splitsPair(text, at) {
  const left = text.charCodeAt(at - 1), right = text.charCodeAt(at);
  return left >= 0xd800 && left <= 0xdbff && right >= 0xdc00 && right <= 0xdfff;
}

function retainedSelection(previous, body, selection) {
  if (!selection) return;
  if (selection.replace) return [0, 0];
  const left = previous.slice(0, selection.start), right = previous.slice(selection.end);
  if (left.length + right.length <= body.length && body.startsWith(left) && body.endsWith(right)) {
    return [left.length, right.length];
  }
}

export function editDraftBody(parts, body, createPart, selection) {
  const previous = parts.map(part => part.text).join("");
  if (previous === body) return parts;
  const [prefix, suffix] = retainedSelection(previous, body, selection) ?? retainedText(previous, body);
  const insertion = body.slice(prefix, body.length - suffix);
  return compact([...take(parts, 0, prefix), ...(insertion ? [createPart(insertion)] : []),
    ...take(parts, previous.length - suffix)]);
}

const overlaps = (a, b) => a.id === b.id && a.start < end(b) && b.start < end(a);

function without(parts, removed) {
  return removed.reduce((remaining, cut) => remaining.flatMap(part => overlaps(part, cut)
    ? [range(part, part.start, Math.max(part.start, cut.start)), range(part, Math.min(end(part), end(cut)), end(part))]
      .filter(piece => piece.text)
    : [part]), parts);
}

function anchorOffset(parts, anchor, after) {
  if (!anchor) return undefined;
  let offset = 0, found;
  for (const part of parts) {
    if (overlaps(part, anchor)) {
      const point = after ? Math.min(end(part), end(anchor)) : Math.max(part.start, anchor.start);
      found = offset + point - part.start;
      if (!after || point === end(anchor)) return found;
    }
    offset += length(part);
  }
  return found;
}

const isGap = part => part.id.startsWith("gap:");

function trimGaps(parts) {
  while (parts.length && isGap(parts[0])) parts.shift();
  while (parts.length && isGap(parts.at(-1))) parts.pop();
  return parts;
}

// Every draft an older tab saves is one "legacy" part from 0, so its range alone
// does not say it holds the words a send took. The words have to agree too. An
// edit splits that part, so the pieces a send took are compared together.
const isLegacy = part => part.id === "legacy";
const sharedText = (part, other) =>
  range(part, Math.max(part.start, other.start), Math.min(end(part), end(other))).text;
const agrees = (part, cut) => !overlaps(part, cut) || sharedText(part, cut) === sharedText(cut, part);

function cutsThatApply(parts, taken) {
  const older = parts.filter(isLegacy);
  const cuts = taken.filter(cut => !isLegacy(cut) || older.every(part => agrees(part, cut)));
  return without(older, cuts).length ? cuts.filter(cut => !isLegacy(cut)) : cuts;
}

/** What a draft shows once the parts a send took are set aside. */
export const withoutDraftParts = (parts, taken) => {
  const cuts = cutsThatApply(parts, taken);
  return cuts.length ? compact(trimGaps(without(parts, cuts))) : parts;
};

/** A draft given back what a send took, ahead of what was typed since. The gap
 *  is the one the saved draft has between them. */
export const withDraftParts = (parts, taken) => (parts.length
  ? appendDraftBody(taken, parts, `${parts[0].id}:${parts[0].start}`) : taken);

export function appendDraftBody(held, incoming, gapId) {
  const added = without(incoming, held);
  if (!held.length || !added.length) return [...held, ...added];
  return [...held, { id: `gap:${gapId}`, start: 0, text: "\n\n" }, ...added];
}

function bodyEdit(before, after) {
  const removed = without(before, after).map(span);
  const added = after.flatMap((part, index) => without([part], before).map(piece => ({
    part: piece,
    left: part.start < piece.start ? span(range(part, part.start, piece.start)) : after[index - 1] && span(after[index - 1]),
    right: end(piece) < end(part) ? span(range(part, end(piece), end(part))) : after[index + 1] && span(after[index + 1]),
  })));
  return { removed, added };
}

function applyBodyEdit(parts, { removed, added }) {
  let held = without(parts, removed);
  for (const { part, left, right } of added) {
    if (held.some(piece => overlaps(piece, part))) continue;
    const at = anchorOffset(held, left, true) ?? anchorOffset(held, right, false);
    held = at === undefined
      ? appendDraftBody(held, [part], `${part.id}:${part.start}`)
      : [...take(held, 0, at), part, ...take(held, at)];
  }
  return compact(trimGaps(held));
}

function storedBody(parts) {
  return {
    body: parts.map(part => part.text).join(""),
    bodyRanges: parts.map(({ id, start, text }) => ({ id, start, length: text.length })),
  };
}

const attachmentKey = (entry) => entry.draftAttachmentId || entry.draftFileId
  || entry.descriptor?.path || entry.path || entry.name;
const secretKey = entry => entry.secret_id;

function collection(items, key) {
  const counts = new Map();
  return new Map((items || []).map(item => {
    const id = key(item);
    const index = counts.get(id) || 0;
    counts.set(id, index + 1);
    return [JSON.stringify([id, index]), item];
  }));
}

function collectionEdit(before, after, key = attachmentKey) {
  const from = collection(before, key), to = collection(after, key);
  return {
    remove: [...from.keys()].filter(id => !to.has(id)),
    put: [...to].filter(([id, item]) => JSON.stringify(from.get(id)) !== JSON.stringify(item))
      .map(([id, item]) => ({ id, item, update: from.has(id) })),
  };
}

function applyCollectionEdit(held, { remove, put }, key = attachmentKey) {
  const items = collection(held, key);
  for (const id of remove) items.delete(id);
  for (const { id, item, update } of put) {
    if (!update || items.has(id)) items.set(id, item);
  }
  return [...items.values()];
}

function scalarEdit(before = null, after = null) {
  return JSON.stringify(before) === JSON.stringify(after) ? null : { before, after };
}

function applyScalarEdit(held = null, edit) {
  if (!edit) return held;
  if (edit.after || JSON.stringify(edit.before) === JSON.stringify(held)) return edit.after;
  return held;
}

export function editConversationDraft(before, after, beforeParts, afterParts) {
  return {
    body: bodyEdit(beforeParts, afterParts),
    attachments: collectionEdit(before.attachments, after.attachments, attachmentKey),
    secrets: collectionEdit(before.secrets, after.secrets, secretKey),
    viewingContext: scalarEdit(before.viewing_context, after.viewing_context),
    reply: scalarEdit(before.reply, after.reply),
  };
}

export function applyDraftEdit(held, edit) {
  const body = storedBody(applyBodyEdit(draftBodyParts(held), edit.body));
  return {
    ...body,
    attachments: applyCollectionEdit(held.attachments, edit.attachments, attachmentKey),
    secrets: applyCollectionEdit(held.secrets, edit.secrets, secretKey),
    viewing_context: applyScalarEdit(held.viewing_context, edit.viewingContext),
    reply: applyScalarEdit(held.reply, edit.reply),
  };
}

function applyJoin(held, join) {
  const draft = joinDrafts({ body: "", attachments: held.attachments || [], secrets: held.secrets || [],
    viewing_context: held.viewing_context }, join.draft);
  // Recovery joins can race a new reply selection in another tab.
  const reply = join.once ? held.reply ?? join.draft.reply : join.draft.reply ?? held.reply;
  return { ...draft, reply: reply ?? null, ...storedBody(appendDraftBody(draftBodyParts(held), join.parts, join.id)) };
}

/** A second tab may catch up after the first already sent its carried draft.
 * Track the source ranges and files independently of the current draft. */
function applyGenerationJoin(held, join) {
  const recoveredParts = held.recoveredDraftParts || [];
  const recoveredFiles = new Set(held.recoveredDraftFiles || []);
  const liveFiles = new Set((held.attachments || []).map(attachmentKey));
  const parts = without(join.parts, recoveredParts);
  const attachments = join.draft.attachments.filter(file => {
    const key = attachmentKey(file);
    if (recoveredFiles.has(key)) return false;
    recoveredFiles.add(key);
    return !liveFiles.has(key);
  });
  const draft = parts.length || attachments.length ? applyJoin(held, { ...join, parts, draft: { ...join.draft, attachments } }) : held;
  return {
    ...draft,
    recoveredDraftParts: [...recoveredParts, ...parts.map(span)],
    recoveredDraftFiles: [...recoveredFiles],
  };
}

export function rejectedDraftJoin(operationId, draft) {
  const id = `restore:${operationId}`;
  const { body, attachments = [], secrets = [], ...rest } = draft;
  return {
    id, once: true,
    parts: body ? [{ id, start: 0, text: body }] : [],
    draft: { ...rest, secrets, attachments: attachments.map((file, index) => ({ ...file, draftAttachmentId: `${id}:${index}` })) },
  };
}

function mergeDraft(held = {}, value, clearedJoins) {
  if (!value.edits) return value;
  let draft = held;
  const applied = { ...held.appliedDraftEdits };
  for (const { owner, sequence, edit, join } of value.edits) {
    // Page-exit replay may include an edit already committed before the tab
    // left. Return only its successors, even if another view cleared its text.
    if ((applied[owner] || 0) >= sequence) continue;
    if (join) {
      if (!join.once || !applied[join.id]) {
        draft = { ...draft, ...mergeDraftJoin(draft, join, clearedJoins), owner };
      }
      if (join.once) applied[join.id] = 1;
    } else draft = { ...draft, ...applyDraftEdit(draft, edit), owner };
    applied[owner] = sequence;
  }
  return { ...draft, appliedDraftEdits: applied };
}

/** A join from a cleared conversation counts as applied, so its source can go,
 *  and adds nothing. */
function mergeDraftJoin(draft, join, clearedJoins) {
  if (clearedJoins?.has(join.id)) return draft;
  return join.generation ? applyGenerationJoin(draft, join) : applyJoin(draft, join);
}

/** The options a write needs to see whether the reader cleared a conversation
 *  its joins come from, in the transaction that would add their words. */
function clearedJoinCheck({ edits = [] }, merge) {
  const joins = edits.flatMap(({ join }) => (join?.clearMarker ? [join] : []));
  return {
    related: joins.map((join) => join.clearMarker),
    merge: (held, value, cleared) => merge(held, value,
      new Set(joins.filter((_, index) => cleared[index]).map((join) => join.id))),
  };
}

export function combineDraftEdits(previous, value) {
  return { edits: [...(previous?.edits || []), ...value.edits] };
}

export const editDraftFiles = collectionEdit;
export const applyDraftFileEdit = applyCollectionEdit;

export function createDraftStore(normalize = (draft, write) => write(draft)) {
  const merge = (held, value, clearedJoins) => normalize(held, draft => mergeDraft(draft, value, clearedJoins));
  const write = (address, value, options) => writeUiRecord(address, value, { ...options, ...clearedJoinCheck(value, merge) });
  return {
    write, retryEdits: true,
    replay(address, value, options) {
      if (value.edits) return write(address, value, options);
      return writeUiRecordIfNewer(address, value, options);
    },
    unstored: (held, value) => merge(held, value),
  };
}

export const conversationDraftStore = createDraftStore();
