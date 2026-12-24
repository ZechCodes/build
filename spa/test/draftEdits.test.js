import { describe, expect, it } from "vitest";
import { conversationDraftStore, draftBodyParts, editConversationDraft, editDraftBody, rejectedDraftJoin, withoutDraftParts } from "../src/core/draftEdits.js";

const words = record => record?.body?.match(/w\d+/g) || [];

function exerciseDraft(seed) {
  const views = [{}, {}], pending = [], attempts = [], authored = [], deleted = new Set();
  let held = {}, textId = 0, sequence = 0, sent = 0;
  const pick = n => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed / 2 ** 32 * n);
  };
  const commit = (owner, edit) => {
    held = conversationDraftStore.unstored(held, { edits: [{ owner, sequence: ++sequence, ...edit }] });
  };
  const change = (before, body, owner) => {
    const parts = draftBodyParts(before);
    const after = editDraftBody(parts, body, text => ({ id: `text-${++textId}`, start: 0, text }));
    return { owner, edit: editConversationDraft({}, {}, parts, after) };
  };
  const restore = (attempt, owner) => commit(owner, { join: rejectedDraftJoin(attempt.id, { body: attempt.body }) });
  for (let step = 0; step < 90; step++) {
    const view = pick(2);
    const owner = `tab-${view}`;
    switch (pick(6)) {
      case 0: {
        const token = `w${authored.length + 1}`;
        authored.push(token);
        pending.push(change(views[view], `${views[view].body || ""} ${token}`, owner));
        break;
      }
      case 1: {
        const token = words(held)[pick(words(held).length)];
        if (!token) break;
        deleted.add(token);
        const body = held.body.replace(/\bw\d+\b/g, word => word === token ? "" : word);
        commit(owner, change(held, body, owner));
        break;
      }
      case 2: {
        if (!words(held).length) break;
        attempts.push({ id: `send-${++sent}`, body: held.body, refused: pick(2) === 0 });
        commit(owner, change(held, "", owner));
        break;
      }
      case 3: {
        const refused = attempts.filter(attempt => attempt.refused);
        if (refused.length) restore(refused[pick(refused.length)], owner);
        break;
      }
      case 4: {
        if (pending.length) {
          const { owner, edit } = pending.splice(pick(pending.length), 1)[0];
          commit(owner, { edit });
        }
        break;
      }
      case 5: views[view] = held; break;
    }
  }
  for (const entry of pending) commit(entry.owner, { edit: entry.edit });
  for (const attempt of attempts.filter(attempt => attempt.refused)) {
    restore(attempt, "tab-0");
    restore(attempt, "tab-1");
  }
  return {
    actual: [...attempts.filter(attempt => !attempt.refused).flatMap(words), ...words(held)].sort(),
    wanted: authored.filter(token => !deleted.has(token)).sort(),
  };
}

describe("a draft while a send holds part of it", () => {
  const legacy = (text) => ({ id: "legacy", start: 0, text });

  it("sets aside the words that were sent and keeps those typed since", () => {
    const typed = { id: "tab", start: 0, text: " again" };
    expect(withoutDraftParts([legacy("hello"), typed], [legacy("hello")])).toEqual([typed]);
  });

  it.each(["good morning everyone", "hello again", "help!"])("shows all of %s, saved by an older tab since", (body) => {
    expect(withoutDraftParts([legacy(body)], [legacy("hello")])).toEqual([legacy(body)]);
  });

  const saved = "go on, go on, go home";
  /** The saved draft with the characters from `start` to `end` typed over. */
  const edited = (start, end, typed) => editDraftBody([legacy(saved)], saved.slice(0, start) + typed + saved.slice(end),
    text => ({ id: "tab", start: 0, text }), { start, end });
  const edits = [
    ["an insert", edited(7, 7, "please ")],
    ["a replacement", edited(7, 12, "stay")],
    ["a deletion", edited(7, 14, "")],
    ["an edit at the start", edited(0, 2, "Come")],
  ];

  it.each(edits)("sets aside all of an older draft sent after %s", (_edit, sent) => {
    const typed = { id: "tab", start: 40, text: "go on" };
    expect(withoutDraftParts(sent, sent)).toEqual([]);
    expect(withoutDraftParts([...sent, typed], sent)).toEqual([typed]);
  });

  it.each(edits)("shows all an older tab saved since a send that followed %s", (_edit, sent) => {
    for (const body of ["go home, go on", `${saved} now`, sent.map(part => part.text).join("")]) {
      expect(withoutDraftParts([legacy(body)], sent)).toEqual([legacy(body)]);
    }
  });
});

describe("two-view draft edits", () => {
  it("keeps only new words when a second tab carries a draft already sent from the new thread", () => {
    const join = (text) => ({ id: "old-generation", generation: true,
      parts: [{ id: "words", start: 0, text }], draft: { attachments: [], secrets: [] } });
    const apply = (held, owner, change) => conversationDraftStore.unstored(held, { edits: [{ owner, sequence: 1, ...change }] });
    const carried = apply({}, "first-tab", { join: join("Hello") });
    const sent = apply(carried, "sender", { edit: editConversationDraft(carried, {}, draftBodyParts(carried), []) });
    const resumed = apply(sent, "second-tab", { join: join("Hello again") });
    expect(resumed.body.trim()).toBe("again");
  });

  it("accounts for every word across random edits, sends, refusals and repeated restores", () => {
    for (let seed = 1; seed <= 300; seed++) {
      const { actual, wanted } = exerciseDraft(seed);
      expect(actual, `seed ${seed}`).toEqual(wanted);
    }
  });

  it.each(["😁", "\uD83E\uDE00"])("keeps the whole replacement emoji %s when the previous text is sent", (emoji) => {
    const before = [{ id: "sent", start: 0, text: "😀" }];
    const after = editDraftBody(before, emoji, text => ({ id: "new", start: 0, text }));
    expect(after).toEqual([{ id: "new", start: 0, text: emoji }]);
    const edit = editConversationDraft({}, {}, before, after);
    expect(conversationDraftStore.unstored({ body: "" }, { edits: [{ owner: "tab", sequence: 1, edit }] }).body).toBe(emoji);
  });
});
