const REMEMBERED = 64;

/** Which chat was open when. Tells "this agent", said just before the user
 * switched chats, apart from the chat that is open once the call arrives. */
export function createOpenChats(openKey, now = () => performance.now()) {
  let history = [];

  function note() {
    const key = openKey();
    if (!history.length || history.at(-1).key !== key) history = [...history.slice(1 - REMEMBERED), { key, at: now() }];
  }
  note();

  return {
    note,
    /** Every chat open at some moment since `time`, when that is more than one
     * answer to "this one"; otherwise only the chat open now, if there is one. */
    since(time) {
      note();
      const first = Math.max(0, history.findLastIndex(({ at }) => at <= time));
      const { key: before } = history[first];
      const seen = history.slice(first).map(({ key }) => key);
      const open = seen.at(-1);
      const stayed = before === open && seen.every((key) => key === null || key === open);
      const chats = [...new Set(seen.filter((key) => key !== null))];
      return { changed: !stayed, chats };
    },
  };
}
