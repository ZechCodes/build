const REMEMBERED = 64;

/** Which chat, project, task or workspace was open when. Tells "this agent", said just before the
 * user switched chats, apart from the chat that is open once the call arrives. */
export function createOpenHistory(openKey, now = () => performance.now()) {
  let history = [];

  function note() {
    const key = openKey();
    if (!history.length || history.at(-1).key !== key) history = [...history.slice(1 - REMEMBERED), { key, at: now() }];
  }
  note();

  return {
    note,
    /** Every key open at some moment since `time`, and whether that is more than
     * one answer to "this one". `seen` are the keys in the order they were open,
     * with null where nothing was. `nothingBefore` says that nothing was open at
     * `time` itself, which isn't known of a time before everything remembered. */
    since(time) {
      note();
      const first = Math.max(0, history.findLastIndex(({ at }) => at <= time));
      const { key: before, at } = history[first];
      const seen = history.slice(first).map(({ key }) => key);
      const open = seen.at(-1);
      const stayed = before === open && seen.every((key) => key === null || key === open);
      const keys = [...new Set(seen.filter((key) => key !== null))];
      return { changed: !stayed, keys, seen, nothingBefore: before === null && at <= time };
    },
  };
}
