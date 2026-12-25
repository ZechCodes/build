// The composer of an agent the rail has not read yet (#296).
//
// A link can name an agent no cached roster holds. Its composer is drawn at
// once, so there is somewhere to write, but nothing can leave it: the id alone
// does not confirm who would receive the message. What is written is kept under
// the agent's id and joins its own draft when the agent arrives. No other
// conversation is offered it.

import { composerPartIds } from "./composer.js";
import { wireThreadComposer } from "./thread.js";

const wordsByAgent = new Map();

const holdControls = (panel, ids) => {
  const parts = composerPartIds(ids.input);
  for (const part of [parts.attach, parts.mic]) {
    panel.querySelectorAll(`button#${part}, #${part} button`).forEach((button) => { button.disabled = true; });
  }
};

/** Where the reader is writing in `input`, to give back with `placeCaret`.
 *  Null when they are not: the focus is elsewhere. */
export const caretIn = (input) => (document.activeElement === input
  ? { start: input.selectionStart, end: input.selectionEnd, direction: input.selectionDirection } : null);

const placeCaret = (input, { start, end, direction }) => input.setSelectionRange(start, end, direction);

/** Wire the box in `panel` for the agent `agentKey` names: typing works, and
 *  Send, attaching and recording wait. */
export function mountAwaitedComposer(panel, { ids, agentKey }) {
  const control = wireThreadComposer(panel, {
    ids,
    readDraft: () => wordsByAgent.get(agentKey) || "",
    writeDraft: (words) => { wordsByAgent.set(agentKey, words); },
    onSubmit: () => { throw new Error("This agent is still loading"); },
  });
  control?.setBlocked(true, "Loading this agent…");
  holdControls(panel, ids);
  const input = panel.querySelector(`#${ids.input}`);
  return {
    agentKey,
    /** The caret, while the reader is writing here: the box is about to be
     *  replaced by the agent's own. Null when they are not. */
    caret: () => caretIn(input),
    dispose: () => control?.dispose(),
  };
}

const show = (input, body, caret) => {
  input.value = body;
  // Setting a selection can take the focus, so only a box that has it gets one.
  if (caret && document.activeElement === input) placeCaret(input, caret);
  input.dispatchEvent(new Event("input", { bubbles: true }));
};

const caretAfter = (length, caret) => ({ ...caret, start: length + caret.start, end: length + caret.end });

/** Put what was written for this agent in its own composer, now that it has
 *  one. The words stand in the box at once and belong to the agent's draft
 *  from here on. The draft saved for it may still be on its way: it goes in
 *  front of whatever the box holds when it arrives. `onFilesJoined` hears that
 *  files were attached meanwhile, which the tray cannot join by itself. */
export function handOverAwaitedWords(input, { agentKey, caret, controller, onFilesJoined = () => {} }) {
  const words = wordsByAgent.get(agentKey) || "";
  wordsByAgent.delete(agentKey);
  if (caret) input.focus();
  const { body } = controller.joinDraft(words);
  if (words) show(input, body, caret && caretAfter(body.length - words.length, caret));
  else if (caret) placeCaret(input, caret);
  controller.onceDraftJoined(({ before, body: joined, bothHeldFiles }) => {
    if (!input.isConnected || input.value !== before) return;
    const writingAt = caretIn(input);
    show(input, joined, writingAt && caretAfter(joined.length - before.length, writingAt));
    if (bothHeldFiles) onFilesJoined();
  });
}

export const hasAwaitedWords = (agentKey) => Boolean(wordsByAgent.get(agentKey));

export const resetAwaitedWords = () => wordsByAgent.clear();
