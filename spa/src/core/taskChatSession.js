// What a task's conversation remembers of a reader who left it (#1670, under
// #1661).
//
// The inbox takes the chat down when the reader chooses another task and
// stands a new one up when they come back (core/conversationHost.js). Two
// things of the reader's go with the old mount and belong to the task rather
// than to the mount: where they were reading (core/taskChatPlace.js) and what
// they had selected in the draft (core/taskChatSelection.js). They are kept
// here for the next mount of the same task.
//
// It is the page's memory and nothing more: not saved, not synced, gone on a
// reload, where the conversation opens the way it always has. It is bounded:
// at most `MOST_TASKS_REMEMBERED` tasks, the one left longest ago forgotten
// first, and no draft text longer than `LONGEST_DRAFT_REMEMBERED`.

export const MOST_TASKS_REMEMBERED = 32;
export const LONGEST_DRAFT_REMEMBERED = 20000;

const NOTHING = Object.freeze({ place: null, selection: null });
const remembered = new Map();

// Three ids as one key. JSON keeps them apart whatever characters they hold.
const keyOf = ({ deviceId, projectId, taskId }) => JSON.stringify([deviceId, projectId, taskId]);

function forgetOldest() {
  while (remembered.size > MOST_TASKS_REMEMBERED) remembered.delete(remembered.keys().next().value);
}

/** Write one part of a task's memory, and count the task as the latest left. */
function keep(key, part) {
  const next = { ...(remembered.get(key) || NOTHING), ...part };
  remembered.delete(key);
  if (!next.place && !next.selection) return;
  remembered.set(key, next);
  forgetOldest();
}

const fits = (selection) => typeof selection?.text === "string" && selection.text.length <= LONGEST_DRAFT_REMEMBERED;

/**
 * The memory of one task on one device and project.
 *
 * A place is `{ atEnd, rowKey, offset, through }`; a selection is
 * `{ text, start, end, direction, scrollTop }`. Keeping `null` forgets that
 * part.
 */
export function taskChatSession(owner) {
  const key = keyOf(owner);
  const held = () => remembered.get(key) || NOTHING;
  return {
    place: () => held().place,
    selection: () => held().selection,
    keepPlace: (place) => keep(key, { place: place || null }),
    keepSelection: (selection) => keep(key, { selection: fits(selection) ? selection : null }),
  };
}
