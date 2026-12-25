// Which generation of a conversation a record, a read and its answer belong
// to: a reset gives the conversation a new thread id.

export const threadGenerationParam = (threadId) => threadId ? { thread_id: threadId } : {};
export const differentThreadGeneration = (held, page) => Boolean(held?.thread_id && page?.thread_id !== held.thread_id);
