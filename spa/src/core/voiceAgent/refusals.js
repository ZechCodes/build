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
  review_changed: () => "That review changed before Build could send the verdict, so no verdict was submitted.",
  stale: () => "Something changed while Build was checking, so no verdict was sent.",
  review_reason_required: () => "Rejecting a review requires a written reason. Ask the user for their reason and include it in the summary.",
  review_reviewer_unavailable: () => "Build could not act as the deciding user on that device, so no verdict was sent.",
  review_permission_changed: () => "Voice no longer has the Always permission for this request, so no verdict was sent.",
  review_device_disconnected: () => "That device was not connected for this request, so no verdict was sent.",
  review_submission_pending: () => "An earlier review submission for that task is still pending, so no verdict was sent.",
  review_submission_unavailable: () => "That device does not support submitting this verdict, so no verdict was sent.",
  review_direct_not_sent: () => "Build could not reach the device to send that verdict. No verdict was sent.",
  review_other_verdict_sent: ({ first, asked }) => `Voice already submitted "${first}" for this request, so "${asked}" was not sent. Ask the user which one they want.`,
  review_other_verdict_unknown: ({ first, asked }) => `Voice already tried to send "${first}" for this request and its outcome is unknown. "${asked}" was not sent. Ask the user to check the review.`,
  review_verdict_refused: (reason) => `Build refused that verdict: ${reason}`,
  part_not_heard: () => "Build missed part of what the user said, so nothing was changed. Ask them to say all of it again. Don't offer to carry it out.",
  tasks_not_described: (missing) => `Nothing was changed. The call has to say which tasks. Missing: ${missing}. Use only what the user said.`,
  task_list_not_loaded: (project) => `Build has not loaded the tasks of ${project} yet, so nothing was changed.`,
  no_task_fits: ({ description, there, to }) => `Nothing was changed. There are no ${description}.${there ? ` ${there} there already ${there === 1 ? "is" : "are"} ${to}.` : ""}`,
  task_is_not_that: (task) => `Nothing was changed. ${task} is not what was asked for: its status or who has it is different.`,
  open_task_changed: () => "The open task changed after the user began speaking, so nothing was changed. Ask which task they mean, then use its ID.",
  status_device_away: (device) => `${device} is not connected just now, so nothing was changed.`,
  status_not_changed: (reason) => `Nothing was changed. ${reason}`,
  not_the_latest_revision: (latest) => `The latest is revision ${latest}, so no verdict was submitted.`,
});

/** `{ error, hint }`: the code, and the same reason in a sentence. */
export const refused = (error, fact) => ({ error, hint: REASONS[error](fact) });
