import { paintBubble } from "./attentionBubble.js";
import { selectedConversationKey, selectedTask, subscribeConversation } from "./conversationHost.js";
import { feedHoldsDevice } from "./feedMerge.js";
import { followTasks } from "./followTasks.js";
import { subscribeUnreadConversations } from "./inboxAttention.js";
import { agentRowForKey } from "./inboxConversations.js";
import { layoutFloats, layoutState, revealFace, subscribeLayout, togglePanel } from "./layoutController.js";
import { chosenChat } from "./shell.js";
import { subscribeFeed } from "./taskFeed.js";

// The plain tray is already in index.html. Keep it for Back, and change only
// the artwork when the panel switches between the list, a chat and a task.
// The corner is left open in the tray path so the gap works on any background.
// At 17 px, a one-pixel line centred on a half pixel has two crisp edges.
const tray = '<path stroke-width="1.25" d="M14.5 6.5 13 3.7Q12.6 3 11.7 3H5.3Q4.4 3 4 3.7L1.5 8.5v4.3q0 1.7 1.7 1.7h3M1.5 8.5h4l1.2 2"/>';
const corner = mark => `<svg viewBox="0 0 17 17">${tray}<g stroke-width="1">${mark}</g></svg>`;

const artwork = {
  agent: corner(`<path d="M12.5 10.5v-3h-2"/>
    <rect x="8.5" y="10.5" width="8" height="6" rx="1.5"/>
    <path d="M11 13v1m3-1v1" stroke-width="1.7"/>`),
  task: corner(`<rect x="8.5" y="8.5" width="8" height="8" rx="1.5"/>
    <path d="m10.5 12.5 1.5 1.5 2.5-3" stroke-width="1.25"/>`),
};

function openerIcon(slot) {
  const plainTray = slot.firstElementChild;
  let shown = "inbox";
  return kind => {
    if (shown === kind) return;
    if (kind === "inbox") slot.replaceChildren(plainTray);
    else slot.innerHTML = artwork[kind];
    shown = kind;
  };
}

const unreadWords = count => `${count} unread conversation${count === 1 ? "" : "s"}`;
const inbox = { kind: "inbox", name: "the inbox" };

function taskDestination(row, record) {
  // Restoring the panel already checked the task. Keep its number while the
  // live list is loading, including when the user doesn't watch this task.
  const task = record?.tasks ? record.tasks.find(item => item.id === row.taskId) : row;
  if (!task) return { ...inbox, missing: true };
  return { kind: "task", name: task.number ? `task #${task.number}` : "the task" };
}

function agentDestination(feed, previous) {
  const chat = chosenChat();
  if (!chat) return inbox;
  if (chat.route.newAgent) return { kind: "agent", name: "the new agent form" };
  const key = selectedConversationKey();
  const agent = key && agentRowForKey(feed, key);
  if (agent) return { kind: "agent", name: `the chat with ${agent.name}`, key };
  // A link or a newly created agent can precede the roster. Only treat a
  // previously listed chat as removed. Restore validates saved IDs separately.
  if (key && previous.key === key) {
    return feedHoldsDevice(feed, chat.route.deviceId) ? { ...inbox, key, missing: true } : previous;
  }
  return { kind: "agent", name: "the agent chat" };
}

/** A closed panel still has a face. Back leaves the chat mounted behind the
 *  list, so selection alone can't tell us what a press will open. */
export function mountInboxOpener(open) {
  const icon = openerIcon(open.querySelector(".inbox-open-icon"));
  const tasks = followTasks(sync);
  let attention = null;
  let destination = inbox;
  let feed = {};

  function labelOpener() {
    const action = layoutState().open ? "Close" : "Open";
    const label = `${action} ${destination.name}${attention ? `, ${attention.label}` : ""}`;
    if (open.title !== label) {
      open.setAttribute("aria-label", label);
      open.title = label;
    }
  }

  function sync() {
    open.hidden = !layoutFloats();
    if (open.hidden) return tasks.dispose();
    const detail = layoutState().face === "detail";
    const row = detail && selectedTask();
    if (row) destination = taskDestination(row, tasks.of(row));
    else {
      tasks.dispose();
      destination = detail ? agentDestination(feed, destination) : inbox;
    }
    icon(destination.kind);
    labelOpener();
  }

  subscribeFeed(next => {
    feed = next;
    if (layoutFloats() && layoutState().face === "detail" && !selectedTask()) sync();
  });
  subscribeConversation(sync);
  subscribeLayout(sync);
  subscribeUnreadConversations((count, alerts) => {
    attention = paintBubble(open.querySelector(".inbox-open-count"), { ...alerts, unread: count }, {
      className: "inbox-open-count", keepClass: true, compact: "99", countOnly: true, unreadLabel: unreadWords,
    });
    open.classList.toggle("has-attention", Boolean(attention));
    labelOpener();
  });
  sync();
  open.onclick = () => {
    // A cached removal can leave a stale detail pane mounted while closed.
    if (!layoutState().open && destination.missing) revealFace("list");
    else togglePanel();
  };
}
