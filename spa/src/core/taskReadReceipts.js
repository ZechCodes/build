// A recorded audience keeps its membership and read times. A current roster
// can rename a reader, while departed readers keep their recorded names.
import { esc } from "./text.js";

const stamp = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

function readerHtml({ name, read_at }) {
  const when = read_at ? `<time datetime="${esc(read_at)}">${esc(stamp.format(new Date(read_at)))}</time>` : "";
  return `<li><span>${esc(name)}</span>${when}</li>`;
}

const groupHtml = (title, readers) => readers.length
  ? `<strong>${title}</strong><ul>${readers.map(readerHtml).join("")}</ul>` : "";

function receiptHtml(readers, id) {
  const read = readers.filter(reader => reader.read_at);
  if (readers.length <= 1 && !read.length) return "";
  const label = readers.length === 1 ? "Read" : `Read ${read.length}/${readers.length}`;
  const waiting = readers.filter(reader => !reader.read_at);
  return `<button type="button" class="task-read-receipt" aria-describedby="${esc(id)}">${label}</button>
    <div class="task-reader-list" id="${esc(id)}" role="tooltip" popover="auto">
      ${groupHtml("Read", read)}${groupHtml("Not yet", waiting)}
    </div>`;
}

// A recorded but empty audience may still gain a reader. Reserve the space
// even before there is a label so the time and actions never move.
export function commentStampHtml({ readers, key }, time, { domId = "task", agentLabels = {} } = {}) {
  if (!readers) return time;
  const named = readers.map(reader => ({ ...reader, name: agentLabels[reader.agent_id] || reader.name }));
  const receipt = receiptHtml(named, `${domId}-readers-${key}`);
  return `<div class="task-comment-stamp">${time}<div class="task-receipt-slot" data-capacity="${readers.length}">${receipt}</div></div>`;
}

// Delegated so keyed row updates keep the trigger and open tooltip together.
// A native popover floats above the sticky header and handles Escape and taps
// outside the list. Touch pointerover precedes a tap and isn't a hover.
export function mountReadReceipts(host) {
  const controller = new host.ownerDocument.defaultView.AbortController();
  const options = { signal: controller.signal };
  const open = event => {
    const button = event.target.closest(".task-read-receipt");
    if (button) button.nextElementSibling.showPopover({ source: button });
  };
  const leave = event => {
    const stamp = event.target.closest(".task-comment-stamp");
    if (!stamp || stamp.contains(event.relatedTarget)) return;
    stamp.querySelector(".task-reader-list")?.hidePopover();
  };
  host.addEventListener("pointerover", event => {
    if (event.pointerType !== "touch") open(event);
  }, options);
  host.addEventListener("pointerout", event => {
    if (event.pointerType !== "touch") leave(event);
  }, options);
  host.addEventListener("focusin", event => {
    if (event.target.matches(":focus-visible")) open(event);
  }, options);
  host.addEventListener("focusout", leave, options);
  host.addEventListener("click", open, options);
  return () => controller.abort();
}
