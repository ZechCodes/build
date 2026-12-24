let listener;
const SLOT = "[data-voice-toolbar]";

export function watchToolbarVoiceHost(attach) {
  listener = attach;
  listener(document.querySelector(`#toolbar ${SLOT}`));
  return () => {
    if (listener === attach) listener = undefined;
  };
}

export const detachToolbarVoice = () => listener?.(null);

/** Redraw the bar around its trailing voice slot. The slot never leaves the
 *  page: removing it would close an open voice dialog and end a held press. */
export function replaceToolbarHtml(toolbar, html) {
  const slot = toolbar.querySelector(SLOT);
  if (slot) redrawAround(slot, html);
  else toolbar.innerHTML = html;
  listener?.(toolbar.querySelector(SLOT));
}

function redrawAround(slot, html) {
  const template = document.createElement("template");
  template.innerHTML = html;
  const drawn = template.content.firstElementChild;
  drawn.querySelector(SLOT).remove();
  for (const node of [...slot.parentElement.childNodes]) if (node !== slot) node.remove();
  slot.before(...drawn.childNodes);
}
