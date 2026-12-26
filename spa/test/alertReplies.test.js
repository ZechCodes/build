// @vitest-environment jsdom
import { beforeAll, expect, it, vi } from "vitest";
import { alertOf, cacheAlertSupport } from "./alertsFixture.js";
import { startResolving, stopResolving, writeAlerts } from "../src/core/alertCache.js";
import { answerRows, answerRowHtml, wireAnswerJumps } from "../src/core/alertReplies.js";
import { alertOutcomeHtml } from "../src/core/alertOutcome.js";

const device = "reply-device";
const place = { kind: "agent", agentId: "agent-1", entityId: "run-1" };
const user = { kind: "user" };
const ask = alertOf({ text: "Ship \"today\" & tomorrow?", options: [{ id: "a", label: "A" }, { id: "b", label: "B & <C>" }] });
const answered = { ...ask, revision: ask.revision + 1, state: "answered",
  resolution: { at: "2026-12-23T09:04:00Z", by: user, option_ids: ["a", "b"], text: "<img>\nShip it" } };
beforeAll(() => cacheAlertSupport(device));

it("draws a cached answer without its page, merging the loaded copy once and only in its thread", async () => {
  await writeAlerts(device, [answered]);
  const rows = () => answerRows(device, place, []);
  await vi.waitFor(() => expect(rows()).toHaveLength(1));
  expect(answerRows(device, place, [ask, answered])).toEqual(rows());
  expect(answerRows(device, { ...place, entityId: "other" }, [])).toEqual([]);
  expect(answerRows(device, { kind: "task", taskId: "other" }, [])).toEqual([]);
  const html = answerRowHtml(rows()[0], { tag: "div" });
  document.body.innerHTML = alertOutcomeHtml(device, ask) + html;
  const row = document.querySelector("[data-alert-answer]");
  expect(row.getAttribute("aria-label")).toBe("Your answer to: Ship \"today\" & tomorrow?");
  expect(row.textContent).toContain("You answered");
  expect(row.querySelector("time").dateTime).toBe(answered.resolution.at);
  expect(row.querySelectorAll(".alert-answer-option")).toHaveLength(2);
  expect(row.textContent).toContain("B & <C>");
  expect(row.textContent).toContain("<img>\nShip it");
  expect(row.querySelector("img")).toBeNull();
  const go = vi.fn();
  const dispose = wireAnswerJumps(document.body, go, "agent");
  row.querySelector(".reply-excerpt").click();
  expect(go).toHaveBeenCalledWith({ kind: "agent", id: "agent-1", sequence: 1 });
  row.scrollIntoView = vi.fn();
  document.querySelector("[data-answer-jump]").click();
  expect(row.scrollIntoView).toHaveBeenCalledOnce();
  expect(document.activeElement).toBe(row);
  dispose();
});

it("orders embedded answers by resolution, names the agent, and ignores withdrawals and dismissals", () => {
  const early = { ...answered, id: "early", resolution: { at: "2026-12-23T09:02:00Z", by: { kind: "agent", agent_id: "a" }, text: "Ready" } };
  const rows = answerRows("local", place, [answered, undefined, early, alertOf({ state: "cleared" }), alertOf({ state: "withdrawn" })]);
  expect(rows.map(row => row.alert.id)).toEqual(["early", ask.id]);
  document.body.innerHTML = answerRowHtml(rows[0], { tag: "li", agentLabels: { a: "Atlas" } });
  expect(document.querySelector(".task-comment-card").textContent).toContain("Atlas answered");
  expect(document.querySelector(".alert-answer-option")).toBeNull();
});

it("projects an in-flight answer at the end and removes it on failure", async () => {
  const pending = alertOf();
  await writeAlerts(device, [pending]);
  await startResolving(device, pending.id, { operationId: "op", verb: "answer", answer: { text: "Later" } });
  const rows = () => answerRows(device, place, [pending]);
  await vi.waitFor(() => expect(rows().at(-1)).toMatchObject({ pending: true, at: "", alert: { id: pending.id } }));
  expect(answerRowHtml(rows().at(-1), { tag: "div" })).toContain("Sending…");
  await stopResolving(device, pending.id, "op");
  await vi.waitFor(() => expect(rows().some(row => row.pending)).toBe(false));
});

it("shows a detached question as plain words without offering a broken jump", () => {
  const source = { ...answered, detached: { body: "Original body" }, text: "Ship **this** branch?" };
  const [row] = answerRows("offline", place, [source]);
  document.body.innerHTML = answerRowHtml(row, { tag: "div" });
  expect(document.querySelector(".reply-excerpt").textContent).toBe("Ship this branch?");
  expect(document.querySelector("[data-quote-jump]")).toBeNull();
});

it("places a pending answer once, then replaces it at the resolution time when a push races the reply", async () => {
  const asking = alertOf({ id: "racing" });
  const rows = () => answerRows(device, place, [asking]).filter(row => row.alert.id === asking.id);
  await writeAlerts(device, [asking]);
  await startResolving(device, asking.id, { operationId: "race", verb: "answer", answer: { text: "No" } });
  await vi.waitFor(() => expect(rows()[0]?.pending).toBe(true));
  await writeAlerts(device, [{ ...asking, revision: asking.revision + 1, state: "answered", resolution: answered.resolution }]);
  await vi.waitFor(() => expect(rows()).toMatchObject([{ pending: false, at: answered.resolution.at }]));
  await stopResolving(device, asking.id, "race");
  expect(rows()).toHaveLength(1);
});
