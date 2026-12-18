// What the reader had selected in a task's draft, kept for the next time they
// open it (#1670, under #1661).
//
// A new mount's reply box starts empty and is given the task's draft from the
// cache, which leaves the caret at the end. The reader's selection (or caret,
// and how far a long draft was scrolled) is put back once, and only into a
// draft that reads exactly as it did when they left: an offset into other
// words would select something they never chose. A reader who is already in
// the box (a press, a key, a keystroke) is left where they are.

/** What says the reader is in the box themselves. Focus alone does not: the
 *  shell focuses the box for them. */
const TOUCHES = ["pointerdown", "keydown", "input"];

/** Select in `field` and leave focus where it is. WebKit focuses a text
 *  control whose selection is set (its bug 44219), which on a phone would
 *  raise the keyboard under a reader who only chose a task. */
function selectQuietly(field, { start, end, direction }) {
  const page = field.ownerDocument;
  const focused = page.activeElement;
  field.setSelectionRange(start, end, direction);
  if (focused === field || page.activeElement !== field) return;
  field.blur();
  focused?.focus?.({ preventScroll: true });
}

/** `session` is the task's memory (core/taskChatSession.js). */
export function createTaskChatSelection(field, session) {
  let returning = session.selection();
  const leave = () => { returning = null; };
  TOUCHES.forEach((type) => field.addEventListener(type, leave));

  return {
    /** The draft was just written into the box from elsewhere. A draft that
     *  does not match yet may still be on its way: the last keystroke is saved
     *  as the old mount goes, and a quick return can read the text before it. */
    drawn() {
      if (returning?.text !== field.value) return;
      selectQuietly(field, returning);
      field.scrollTop = returning.scrollTop;
      returning = null;
    },
    /** A visit that ended before it had put the selection back never had one
     *  of its own: what the reader left stays kept. */
    dispose() {
      TOUCHES.forEach((type) => field.removeEventListener(type, leave));
      if (returning) return;
      session.keepSelection(field.value ? {
        text: field.value, start: field.selectionStart, end: field.selectionEnd,
        direction: field.selectionDirection, scrollTop: field.scrollTop,
      } : null);
    },
  };
}
