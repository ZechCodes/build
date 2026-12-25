// Why voice could not do something. Voice says it aloud and Build shows it in
// a notice, so each one states only what Build knows.
const REASONS = Object.freeze({
  unknown_page_kind: () => "Build has no page of that kind. It has to be project, workspace, task, agent or review.",
  task_not_read: () => "Build could not read that task just now.",
  request_not_read: () => "Build could not read what that task is asking just now, so no reply was sent.",
  request_changed: () => "That request changed before Build could reply, so no reply was sent. It has to be read again before it is answered.",
  request_already_ended: (ending) => `That request is no longer waiting: ${ending}. This answer was not used.`,
  answer_refused: (reason) => `Build did not take the answer: ${reason}`,
  answer_not_usable: () => "Build can't send that as an answer. It is empty or too long.",
  device_not_connected: () => "That device is not connected just now, so no answer was sent.",
  no_review: () => "That task has no review.",
  review_not_read: () => "Build could not read that review just now.",
  review_not_open: () => "That task has no review open for a verdict.",
  review_changed: () => "That review changed after it was shown, so no verdict was submitted.",
  part_not_heard: () => "Build missed part of what the user said, so nothing was changed. Ask them to say all of it again. Don't offer to carry it out.",
  not_the_latest_revision: (latest) => `The latest is revision ${latest}, so no verdict was submitted.`,
});

/** `{ error, hint }`: the code, and the same reason in a sentence. */
export const refused = (error, fact) => ({ error, hint: REASONS[error](fact) });
