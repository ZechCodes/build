// Draw the mark with Lucide while keeping the original text in selections
// and accessible names. A host that already hides its mark hides both parts.
import { bareIcon, ICON_ARROW_UP, ICON_COMMENT, ICON_REPLY, ICON_SCOPE_OUT } from "./icons.js";

const mark = (icon) => `<span class="text-icon" aria-hidden="true">${bareIcon(icon)}</span>`;

export const COMMENT_MARK = `${mark(ICON_COMMENT)}<span class="sr-only">💬</span>`;
export const REPLY_MARK = `${mark(ICON_REPLY)}<span class="sr-only">↩</span>`;
export const UP_MARK = `${mark(ICON_ARROW_UP)}<span class="sr-only">⬆</span>`;
export const OPEN_MARK = `${mark(ICON_SCOPE_OUT)}<span class="sr-only">↗</span>`;
