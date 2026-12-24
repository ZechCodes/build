const LETTERS = "abcdefghjkmnpqrstuvwxyz23456789";

/** Which exact thing a row is, whatever it is called now. */
export function targetIdentity(row) {
  const { deviceId, projectId, workspaceId, taskId, entityId, conversationId, threadId, threadGeneration } = row.target;
  return JSON.stringify([row.kind, row.key, deviceId, projectId, workspaceId, taskId,
    entityId, conversationId, threadId, threadGeneration, row.requestId, row.snapshotId]);
}

const randomLetters = () => [...crypto.getRandomValues(new Uint32Array(4))]
  .map((value) => LETTERS[value % LETTERS.length]).join("");

/** Short IDs for one voice session, like "agent-k7p2". An ID keeps its meaning
 * until the session ends and is never given to anything else. The letters are
 * random, so text in a message cannot work out one that was never issued. */
export function voiceTargetIds(letters = randomLetters) {
  const identities = new Map();
  const ids = new Map();
  const rows = new Map();

  function draw(kind) {
    let id;
    do id = `${kind}-${letters()}`; while (identities.has(id));
    return id;
  }

  return {
    of(row) {
      const identity = targetIdentity(row);
      if (!ids.has(identity)) {
        const id = draw(row.kind);
        ids.set(identity, id);
        identities.set(id, identity);
        rows.set(id, row);
      }
      return ids.get(identity);
    },
    issued: (value) => identities.has(value),
    kindOf: (id) => id.slice(0, id.lastIndexOf("-")),
    /** The row the ID was given to, as it was then. */
    rowOf: (id) => rows.get(id),
    /** The row the ID stands for, if it is still among these. */
    find: (id, among) => among.find((row) => targetIdentity(row) === identities.get(id)),
  };
}
