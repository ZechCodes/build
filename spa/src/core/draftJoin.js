// One draft out of two: the one saved for a conversation, and what was written
// for it before that could be read (#296). The saved one goes first, and
// nothing in either is lost or said twice.

const GAP = "\n\n";

export const joinBodies = (saved, written) => [saved, written].filter(Boolean).join(GAP);

const joinById = (saved, written, idOf) => {
  const held = new Set(saved.map(idOf));
  return [...saved, ...written.filter((item) => !held.has(idOf(item)))];
};

const secretId = (secret) => secret.secret_id;

export const joinDrafts = (saved, written) => ({
  body: joinBodies(saved.body, written.body),
  // Two files may share a name, so each one attached is its own.
  attachments: [...saved.attachments, ...written.attachments],
  secrets: joinById(saved.secrets, written.secrets, secretId),
  viewing_context: written.viewing_context ?? saved.viewing_context,
});
