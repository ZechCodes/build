// The words of a task notice's one line (#630): who did what to which task,
// or what happened to it when nobody is named.
//
// One sentence supplies both the text and the HTML, so the line, its hover
// text and the folded group's preview cannot drift apart.
//
// Pure: no DOM, no app imports.

import { actionPhrase, actorName, capitalised, columnName, quoted, shownName } from "./trackerLineWords.js";

const TO = " to ";
const MOVED = "moved";

/** What happened, apart from where it went: a phrase the bridge wrote can
 *  carry its own target ("moved to Done"). */
function splitPhrase(phrase) {
  const at = phrase.indexOf(TO);
  return at === -1 ? { verb: phrase, target: "" } : { verb: phrase.slice(0, at), target: phrase.slice(at + TO.length) };
}

const readingWith = (identity, reading) =>
  (identity ? { ...reading, identities: { ...reading.identities, [identity.agent_id]: identity } } : reading);

/** A name as the line shows it, and the whole of it for the hover. */
const named = (name) => ({ text: shownName(name), hover: name });

/** Where a move went, or whom an assignment went to. */
function targetOf(notice, verb, written, reading) {
  if (notice.to) return { text: quoted(columnName(notice.to)) };
  if (written) return verb === MOVED ? { text: quoted(written) } : named(written);
  return named(notice.assignee ? actorName(notice.assignee, readingWith(notice.assignee_identity, reading)) : "");
}

/** The sentence when somebody is named, where it is not "{who} verb {task}". */
const BY_SOMEBODY = Object.freeze({
  "changes requested": "{who} requested changes on {task}",
  "review requested": "{who} requested a review of {task}",
  "review updated": "{who} updated the review of {task}",
  "review completed": "{who} completed the review of {task}",
  "review verdict": "{who} reviewed {task}",
});

/** The sentence when nobody is, where it is not "{task} verb". */
const BY_NOBODY = Object.freeze({
  "commented on": "New comment on {task}",
  "changes requested": "Changes requested on {task}",
  "review requested": "Review requested on {task}",
  "review updated": "Review updated on {task}",
  "review completed": "Review completed on {task}",
  "review verdict": "Review verdict on {task}",
});

/** What Build reports itself, whoever the record names. */
const OUTCOMES = Object.freeze({
  "delivery failed": "{task} couldn’t be delivered",
  "agent failed": "{task}'s agent failed",
  "subtasks complete": "{task}'s sub-tasks are done",
  "task update": "{task} updated",
  "": "{task} updated",
});

const somebodyDid = (verb) => BY_SOMEBODY[verb]
  // A phrase from a later bridge reads on its own, not split round the number.
  || (/^\S+$|^commented on$/.test(verb) ? `{who} ${verb} {task}` : `{task}: {who} ${verb}`);
const sentenceFor = (verb, named) =>
  OUTCOMES[verb] || (named ? somebodyDid(verb) : BY_NOBODY[verb] || `{task} ${verb}`);

/**
 * The line in order, as `{ kind, text, hover }`: the words between, and the parts a
 * reader can press — `who` did it, the `task`, and the `target` it went to.
 */
export function noticeWords(notice, reading = {}) {
  const { verb, target: written } = splitPhrase(actionPhrase(notice?.action));
  const who = named(actorName(notice?.actor, reading));
  const parts = { task: { text: `#${notice?.number ?? ""}` }, who: { ...who, text: capitalised(who.text) },
    target: targetOf(notice || {}, verb, written, reading) };
  const sentence = `${sentenceFor(verb, Boolean(who.text))}${parts.target.text ? " to {target}" : ""}`;
  return sentence.split(/(\{(?:who|task|target)\})/).filter(Boolean).map((piece) => {
    const kind = /^\{(who|task|target)\}$/.exec(piece)?.[1];
    return kind ? { kind, ...parts[kind] } : { kind: "said", text: piece };
  });
}

/** The whole line as words: "Queue hardener moved #41 to “In review”". */
export const noticeLineText = (notice, reading) => noticeWords(notice, reading).map(({ text }) => text).join("");
