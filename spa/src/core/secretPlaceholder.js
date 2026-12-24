// A staged secret belongs to the thread it was staged for, and its value is
// never kept here. When a draft moves to another thread, its secret leaves this
// entry among the draft's attachments: it asks for the secret again and, as a
// failed file does, holds Send until the reader attaches it or removes it.

const PLACEHOLDER = Object.freeze({
  kind: "secret", size: 0, mime: "", status: "failed", descriptor: null,
  error: "The conversation changed. Attach this secret again.",
});

export const UNNAMED_SECRET = "the secret";

export const secretPlaceholder = (name, draftAttachmentId) => ({
  ...PLACEHOLDER, name, ...(draftAttachmentId ? { draftAttachmentId } : {}),
});

export const placeholderOfStaged = ({ name, secret_id }) => secretPlaceholder(name, `secret:${secret_id}`);

export const isSecretPlaceholder = (entry) => entry?.kind === PLACEHOLDER.kind;

export const attachSecretAgainLabel = (name) => `Attach ${name} again`;

/** What keeps a draft from being sent while an entry in it has failed. */
export const failedAttachmentProblem = (entries) => {
  const secret = entries.find(isSecretPlaceholder);
  return secret ? `${attachSecretAgainLabel(secret.name)} or remove it.` : "Attach again or remove the files that could not attach.";
};
