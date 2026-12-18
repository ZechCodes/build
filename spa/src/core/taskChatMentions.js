// The reply box's "@" menu (#1665, under #1661).
//
// A mention in a task comment is the reference the bridge already reads,
// `@agent:<id>`, so choosing a name writes that token at the caret and the
// rest is ordinary typing. The menu lists only who the task's own record
// names (core/taskChatRender.js); it is filled when it opens, so it is never
// a second copy of the record to keep in step.

import { taskChatMentionMenuHtml } from "./taskChatRender.js";

const OPTION = "[data-task-chat-mention-option]";
const STEPS = Object.freeze({ ArrowDown: 1, ArrowUp: -1 });

/** `value` with `token` and a space in place of the selection, and where the
 *  caret goes after it. */
function withToken(field, token) {
  const start = field.selectionStart ?? field.value.length;
  const end = field.selectionEnd ?? start;
  const inserted = `${token} `;
  return { value: `${field.value.slice(0, start)}${inserted}${field.value.slice(end)}`, caret: start + inserted.length };
}

/**
 * `options()` answers the people who can be named right now. `onInsert()` is
 * told after the field's value changed, the way an `input` event would say.
 */
export function mountTaskChatMentions(form, { field, options, onInsert }) {
  const press = form.querySelector("[data-task-chat-mention]");
  const menu = form.querySelector("[data-task-chat-mention-menu]");
  const doc = form.ownerDocument;
  const choices = () => [...menu.querySelectorAll(OPTION)];

  function show(open) {
    menu.hidden = !open;
    press.setAttribute("aria-expanded", String(open));
  }

  function open() {
    // The menu's own markup, from escaped names and fixed tags.
    menu.innerHTML = taskChatMentionMenuHtml(options());
    show(true);
    choices()[0]?.focus({ preventScroll: true });
  }

  function close({ refocus = false } = {}) {
    if (menu.hidden) return;
    show(false);
    if (refocus) field.focus({ preventScroll: true });
  }

  function choose(token) {
    const next = withToken(field, token);
    field.value = next.value;
    close();
    field.focus({ preventScroll: true });
    field.setSelectionRange(next.caret, next.caret);
    onInsert();
  }

  function step(by) {
    const all = choices();
    if (!all.length) return;
    const at = all.indexOf(doc.activeElement);
    all[(at + by + all.length) % all.length].focus({ preventScroll: true });
  }

  press.onclick = () => (menu.hidden ? open() : close({ refocus: true }));
  menu.onclick = (event) => {
    const option = event.target.closest(OPTION);
    if (option) choose(option.dataset.taskChatMentionOption);
  };
  const onKeydown = (event) => {
    if (menu.hidden) return;
    if (event.key === "Escape") {
      event.preventDefault();
      close({ refocus: true });
    } else if (STEPS[event.key]) {
      event.preventDefault();
      step(STEPS[event.key]);
    }
  };
  const mentionArea = press.parentElement;
  mentionArea.addEventListener("keydown", onKeydown);
  const onPointerDown = (event) => {
    if (!mentionArea.contains(event.target)) close();
  };
  doc.addEventListener("pointerdown", onPointerDown, true);

  return {
    close,
    dispose() {
      mentionArea.removeEventListener("keydown", onKeydown);
      doc.removeEventListener("pointerdown", onPointerDown, true);
    },
  };
}
