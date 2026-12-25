// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://127.0.0.1:9443/app/"}
// A change whose reply comes after voice stopped waiting for it. Build may
// already have made it, so neither the model nor the page may call it a failure
// (#2000).
import { expect, it, vi } from "vitest";
import { dismissAllNotices } from "../src/core/notify.js";
import { ask, dialog, everyTransport, olderTaskBridge, press, publishedReview, taskBridge, voiceOn, voiceSettings, waitingTask } from "./voiceTaskFixture.js";
import { slowly, timedTools } from "./voiceTimedTools.js";

const mayHaveHappened = { status: "unknown", hint: expect.stringMatching(/may have.*check/isu) };
const lostReply = Object.assign(new Error("Could not reach the HTTPS bridge."), { error_code: "network", uncertain: true });
const notices = () => [...document.querySelectorAll("#notices .notice-summary")].map(({ textContent }) => textContent);
const UNKNOWN = "Voice action outcome unknown. Check before asking again.";

const asking = () => waitingTask(7, "Retry uploads", [ask("tc-1", "Three tries or five?")]);
const heardRequest = { args: { request: "#7", text: "Three." }, first: ["list_requests"] };

/** What each change needs, the request of the bridge that makes it, and what
 * the page says when its reply does come. A comment's late reply isn't used, so
 * what became of that answer stays unknown. */
const CHANGES = {
  "an answer to an alert": { ...heardRequest, name: "answer_request", method: "alerts.answer",
    server: () => taskBridge(asking()), made: ({ answers }) => answers, done: /^Replied to /u },
  "an answer on an older bridge": { ...heardRequest, name: "answer_request", method: "tasks.comment",
    server: () => olderTaskBridge(asking()), made: ({ comments }) => comments, done: UNKNOWN },
  "a verdict": {
    name: "submit_verdict", args: { task: "#7", revision: 1, verdict: "approve" }, method: "tasks.comment",
    server() {
      const server = olderTaskBridge(waitingTask(7, "Retry uploads", []));
      server.reviews.set("task-7", publishedReview("task-7", 1));
      return server;
    },
    approve: () => press("#confirm-scrim [data-confirm-ok]"),
    made: ({ comments }) => comments, done: /^Sent review verdict for /u,
  },
  "a new task": {
    name: "create_task", args: { project: "Build Relay", title: "Water the plants" }, method: "tasks.file",
    server() {
      const server = olderTaskBridge();
      server.filed = new Map();
      server.operations["tasks.file"] = async ({ receipt_only, operation_id: id, title }) => {
        if (!receipt_only) server.filed.set(id, { id: `task-${id}`, number: 8, title });
        return { receipt_incarnation: "store-1", task: server.filed.get(id) ?? null };
      };
      return server;
    },
    writes: ({ receipt_only }) => !receipt_only, made: ({ filed }) => [...filed.keys()], done: /^Voice filed task #8/u,
  },
};

async function started(kind, { transport, server = CHANGES[kind].server(), slowMethod = CHANGES[kind].method, isHeld } = {}) {
  const change = CHANGES[kind];
  voiceSettings().permissions.create = "always";
  const slow = slowly(server.operations[slowMethod], isHeld ?? change.writes);
  const call = await voiceOn(server, { transport });
  if (change.first) await call.thenUserSpeaks(...change.first);
  dismissAllNotices();
  server.operations[slowMethod] = slow.answer;
  const tools = timedTools(call.handler);
  const answer = tools.call(change.name, change.args, call.heard());
  return { ...change, answer, server, slow, tools };
}

const kinds = Object.keys(CHANGES);

it.each(everyTransport(kinds))("over %s, says %s may have been made when its reply is late", async (transport, kind) => {
  const { answer, approve, done, made, server, slow, tools } = await started(kind, { transport });
  await approve?.();
  await slow.asked;
  expect(notices()).toEqual([]);
  tools.timeUp();

  await expect(answer).resolves.toEqual(mayHaveHappened);
  expect(made(server)).toHaveLength(1);
  expect(notices()).toEqual([UNKNOWN]);

  slow.release();
  await vi.waitFor(() => expect(notices()).toEqual([expect.stringMatching(done)]));
  expect(made(server)).toHaveLength(1);
});

it.each(kinds)("says %s may have been made when the session's tools are replaced before its reply", async (kind) => {
  const { answer, approve, done, slow, tools } = await started(kind);
  await approve?.();
  await slow.asked;
  tools.replaced();
  await expect(answer).resolves.toEqual(mayHaveHappened);
  expect(notices()).toEqual([UNKNOWN]);
  slow.release();
  await vi.waitFor(() => expect(notices()).toEqual([expect.stringMatching(done)]));
});

it.each(kinds)("tells the model %s may have been made when the user holds voice, and the page once it is known", async (kind) => {
  const { answer, approve, done, slow, tools } = await started(kind);
  await approve?.();
  await slow.asked;
  tools.hold();
  await expect(answer).resolves.toEqual(mayHaveHappened);
  expect(notices()).toEqual([]);
  slow.release();
  await vi.waitFor(() => expect(notices()).toEqual([expect.stringMatching(done)]));
});

/** Something Build reads before it makes each change. */
const EARLIER_READ = {
  "an answer on an older bridge": { slowMethod: "tasks.get" },
  "a verdict": { slowMethod: "tasks.review.get" },
  "a new task": { slowMethod: "tasks.file", isHeld: ({ receipt_only }) => receipt_only },
};
it.each(Object.entries(EARLIER_READ))("says %s ran out of time, and makes it no more, while Build was still checking", async (kind, read) => {
  const { answer, made, server, slow, tools } = await started(kind, read);
  await slow.asked;
  tools.timeUp();
  await expect(answer).resolves.toEqual({ error: "expired" });
  slow.release();
  await new Promise((resolve) => { setTimeout(resolve, 30); });
  expect(made(server)).toEqual([]);
  expect(notices()).toEqual([]);
});

it("says a change ran out of time while its question was open, and closes the question", async () => {
  voiceSettings().permissions.answer = "ask";
  const { answer, server, tools } = await started("an answer to an alert");
  await dialog("#voice-action-scrim");
  tools.retired("expired");
  await expect(answer).resolves.toEqual({ error: "expired" });
  await vi.waitFor(() => expect(document.querySelector("#voice-action-scrim")).toBeNull());
  expect(server.answers).toEqual([]);
  expect(notices()).toEqual(["Voice request expired"]);
});

it("says only that a slow lookup ran out of time", async () => {
  const server = olderTaskBridge(asking());
  const slow = slowly(server.operations["tasks.get"]);
  server.operations["tasks.get"] = slow.answer;
  const call = await voiceOn(server);
  const tools = timedTools(call.handler);
  const answer = tools.call("read_task", { task: "#7" }, call.heard());
  await slow.asked;
  tools.timeUp();
  await expect(answer).resolves.toEqual({ error: "expired" });
  slow.release();
  expect(notices()).toEqual([]);
});

it("keeps one notice when the late reply never comes, and offers a task's own Retry instead", async () => {
  const { answer, server, slow, tools } = await started("a new task");
  await slow.asked;
  server.operations["tasks.file"] = async () => { throw lostReply; };
  tools.timeUp();
  await expect(answer).resolves.toEqual(mayHaveHappened);
  slow.release({ lost: lostReply });
  await vi.waitFor(() => expect(notices()).toEqual([expect.stringContaining("Voice task filing was not confirmed")]));
});

it("gives the model and the page the real outcome when the reply is in time", async () => {
  const { answer, slow } = await started("an answer to an alert");
  await slow.asked;
  slow.release();
  await expect(answer).resolves.toEqual({ status: "answered" });
  expect(notices()).toEqual([expect.stringMatching(/^Replied to /u)]);
});
