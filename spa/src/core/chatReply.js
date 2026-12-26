export const CHAT_REPLY_UPDATE_REQUIRED = "This bridge cannot send replies. Update it and try again.";

export function chatReplyQuote(value) {
  const { message_id, author, excerpt, sequence } = value || {};
  if (typeof message_id !== "string" || !message_id || typeof author !== "string" || typeof excerpt !== "string"
    || !Number.isSafeInteger(sequence)) return null;
  return { message_id, author, excerpt, sequence };
}
