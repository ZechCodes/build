// @vitest-environment jsdom
// An alert's status, under the message or comment that raised it (#425, #748).
import { beforeAll, describe, expect, it, vi } from "vitest";
import { alertOf, cacheAlertSupport } from "./alertsFixture.js";
import { startResolving, stopResolving, writeAlerts, writeOpenAlerts } from "../src/core/alertCache.js";
import { alertOutcomeHtml } from "../src/core/alertOutcome.js";
import { ENDED_ALERTS_KEPT, replaceOpenAlerts } from "../src/core/alertModel.js";
import { heldAlert } from "../src/core/alertStore.js";
import { taskChatItemHtml } from "../src/core/taskChatRender.js";
import { threadHtml } from "../src/core/thread.js";
import { timelineRows } from "../src/core/trackerTimeline.js";
import { comment } from "./trackerWireFixture.js";

const DEVICE = "outcome";
const names = { "agent-2": "Atlas" };
const options = [{ id: "one", label: "Blue" }, { id: "two", label: "Green & <gold>" }];
const words = (alert) => {
  const host = document.createElement("div");
  host.innerHTML = alertOutcomeHtml(DEVICE, alert, (id) => names[id]);
  return host.textContent;
};
const ended = (alert, state, resolution) => ({ ...alert, state, revision: alert.revision + 5000, resolution });

beforeAll(() => cacheAlertSupport(DEVICE));

describe("the line", () => {
  it("is empty for a message without an alert and identifies an open question", () => {
    expect(words(null)).toBe("");
    expect(words(alertOf()).trim().replace(/\s+/g, " ")).toBe("? Question");
  });

  it("shows the answer summary or the reason the ask ended", () => {
    const ask = alertOf({ options, selection: "multi" });
    expect(words(ended(ask, "answered", { by: { kind: "user" }, option_ids: ["one", "two"], text: "Both" })))
      .toBe("Answered · Blue, Green & <gold>. Both");
    expect(words(ended(ask, "cleared", { by: { kind: "agent", agent_id: "agent-2" }, text: "Found it" }))).toBe("Dismissed by Atlas: Found it");
    expect(words(ended(ask, "withdrawn", { by: { kind: "build" }, reason: "condition_ended" }))).toBe("No longer needed");
  });

  it("shows the reader's own answer at once, and takes it back when sending fails", async () => {
    const ask = alertOf({ id: "own", options });
    await writeAlerts(DEVICE, [ask]);
    await startResolving(DEVICE, "own", { verb: "answer", answer: { option_ids: ["one"] }, operationId: "op-1" });
    await vi.waitFor(() => expect(words(ask)).toBe("Sending… · Blue"));
    await stopResolving(DEVICE, "own", "op-1");
    await vi.waitFor(() => expect(words(ask).trim().replace(/\s+/g, " ")).toBe("? Question"));
  });

  it("stays under a message cached while its alert was open, past the next complete list", async () => {
    const ask = alertOf({ id: "past", options });
    const answered = ended(ask, "answered", { by: { kind: "user" }, option_ids: ["one"] });
    await writeAlerts(DEVICE, [answered]);
    await writeOpenAlerts(DEVICE, { alerts: [], revision: answered.revision + 10 });
    await vi.waitFor(() => expect(heldAlert(DEVICE, "own")).toBeNull());
    expect(words(ask)).toBe("Answered · Blue");
  });

  it("keeps only the newest that ended", () => {
    const held = Object.fromEntries(Array.from({ length: ENDED_ALERTS_KEPT + 3 }, (_, index) =>
      [`e${index}`, alertOf({ id: `e${index}`, revision: index + 1, state: "answered" })]));
    const kept = Object.keys(replaceOpenAlerts(held, [], 10_000));
    expect(kept).toHaveLength(ENDED_ALERTS_KEPT);
    expect(kept).not.toContain("e2");
    expect(kept).toContain("e3");
  });
});

describe("where it shows", () => {
  const ask = alertOf({ id: "shown", options });
  const answered = ended(ask, "answered", { by: { kind: "user" }, option_ids: ["one"] });

  const thread = (alert, deviceId = DEVICE) => {
    document.body.innerHTML = threadHtml({ id: "thread:run-1", items: [{ type: "message", data: {
      id: "message-1", sequence: 1, role: "agent", body: "Which one?", created_at: "2026-12-23T09:00:00Z", options, ...(alert ? { alert } : {}),
    } }] }, { place: { deviceId } });
    return document.body;
  };

  it("takes the place of a message's own choices, which the panel now offers", () => {
    expect(thread(null).querySelectorAll(".thread-option")).toHaveLength(2);
    expect(thread(ask).querySelector(".thread-option, .alert-outcome")).toBeNull();
    expect(thread(answered).querySelector(".alert-outcome").textContent).toBe("Answered · Blue");
  });

  const chat = (deviceId, fields) => {
    const [row] = timelineRows([comment({ id: "tc-1", body: "Which one?", ...fields })]);
    const host = document.createElement("ol");
    host.innerHTML = taskChatItemHtml({ type: "message", key: row.key, row, actor: row.actor, head: true, question: row.askPending },
      { deviceId, projectId: "p1", domId: "c", identities: {}, agentLabels: {}, agentProviders: {}, dismissingAsks: new Set() });
    return host;
  };

  it.each([["an agent", { kind: "agent", agent_id: "agent-2" }], ["the user", { kind: "user" }]])("only marks an open alert when the user holds it, including when %s is the holder", (_name, holder) => {
    const open = { ...ask, id: `held-${holder.kind}`, holder };
    const message = thread(open);
    expect(message.textContent).toContain("Which one?");
    expect(message.querySelector(".thread-option, .alert-outcome")).toBeNull();
    expect(Boolean(message.querySelector("[data-alert-message-mark]"))).toBe(holder.kind === "user");
    const held = chat(DEVICE, { mentions_user: true, ask_pending: holder.kind === "user", alert: open });
    expect(held.textContent).toContain("Which one?");
    expect(held.querySelector(".is-question, [data-task-chat-dismiss], .alert-outcome")).toBeNull();
    expect(Boolean(held.querySelector("[data-alert-message-mark]"))).toBe(holder.kind === "user");
  });

  it("greys a cached message's mark when its open alert is snoozed and restores it after unsnoozing", async () => {
    const snoozed = { ...ask, snooze: { until: null }, revision: ask.revision + 1 };
    await writeAlerts(DEVICE, [snoozed]);
    await vi.waitFor(() => expect(thread(ask).querySelector("[data-alert-message-mark]").textContent).toContain("Snoozed"));
    expect(document.querySelector("[data-alert-message-mark]").classList.contains("is-snoozed")).toBe(true);
    await writeAlerts(DEVICE, [{ ...ask, revision: ask.revision + 2 }]);
    await vi.waitFor(() => expect(thread(ask).querySelector("[data-alert-message-mark]").textContent).not.toContain("Snoozed"));
  });

  it("marks the words of a message and a comment as those of their alert, and no others", () => {
    const marks = (root) => [...root.querySelectorAll("[data-draws-alert]")].map((part) => [part.dataset.drawsAlert, part.textContent.trim()]);
    expect(marks(thread(ask))).toEqual([["shown", "Which one?"]]);
    expect(marks(thread(null))).toEqual([]);
    expect(marks(chat(DEVICE, { alert: ask }))).toEqual([["shown", "Which one?"]]);
    expect(marks(chat(DEVICE, {}))).toEqual([]);
  });

  it("stands under a task comment, without the older question and Dismiss", () => {
    const asked = { mentions_user: true, ask_pending: true };
    const held = chat(DEVICE, { ...asked, alert: answered });
    expect(held.querySelector(".alert-outcome").textContent).toBe("Answered · Blue");
    expect(held.querySelector(".is-question, [data-task-chat-dismiss]")).toBeNull();
    expect(chat("older-bridge", asked).querySelector(".is-question [data-task-chat-dismiss]")).not.toBeNull();
  });
});
