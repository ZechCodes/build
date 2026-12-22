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
    caret: () => (document.activeElement === input ? { start: input.selectionStart, end: input.selectionEnd } : null),
    dispose: () => control?.dispose(),
  };
}

/** Put what was written for this agent in its own composer, now that it has
 *  one. The words stand in the box at once; the draft saved for the agent is
 *  read a moment later and goes in front of them. Until then they are still
 *  held, so a composer replaced meanwhile loses nothing. */
export async function handOverAwaitedWords(input, { agentKey, caret, controller }) {
  if (caret) input.focus();
  const words = wordsByAgent.get(agentKey);
  if (!words) return;
  input.value = words;
  if (caret) input.setSelectionRange(caret.start, caret.end);
  let written = false;
  const onInput = () => {
    written = true;
    wordsByAgent.delete(agentKey);
  };
  input.addEventListener("input", onInput, { once: true });
  await controller.draftLoaded();
  if (written || !input.isConnected) return;
  const saved = controller.readDraft().body;
  const before = saved ? `${saved}\n\n` : "";
  const { selectionStart, selectionEnd } = input;
  input.value = `${before}${words}`;
  input.setSelectionRange(before.length + selectionStart, before.length + selectionEnd);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

export const resetAwaitedWords = () => wordsByAgent.clear();
