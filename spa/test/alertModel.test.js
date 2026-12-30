import { describe, expect, it } from "vitest";
import rules from "../../fixtures/api/alerts/rules.json";
import answerFixture from "../../fixtures/api/v1/alerts.answer.json";
import clearFixture from "../../fixtures/api/v1/alerts.clear.json";
import * as v1 from "../src/core/bridgeApi/v1/index.js";
import * as model from "../src/core/alertModel.js";
import { alertOf, listed } from "./alertsFixture.js";

const ids = (alerts) => alerts.map(({ id }) => id);

describe("alerts.v1", () => {
  const greeting = (capabilities, events = ["alerts.changed"]) => ({ api_version: "3.64.0", capabilities, events });
  it("requires both snooze verbs and the alert event before offering snooze", () => {
    const names = ["alerts.v1", "alerts.snooze", "alerts.unsnooze"];
    expect(v1.capabilitiesOf(greeting(names)).alerts.snooze).toBe(true);
    expect(v1.capabilitiesOf(greeting(names, [])).alerts.snooze).toBe(false);
    expect(v1.capabilitiesOf(greeting(names.slice(0, 2))).alerts.snooze).toBe(false);
  });
  it("needs the name and the event that keeps the cache current", () => {
    expect(v1.capabilitiesOf(greeting(["alerts.v1"])).alerts).toEqual({ v1: true, snooze: false });
    expect(v1.capabilitiesOf(greeting([])).alerts).toEqual({ v1: false, snooze: false });
    expect(v1.capabilitiesOf(greeting(["alerts.v1"], [])).alerts).toEqual({ v1: false, snooze: false });
  });
});

describe("the held collection", () => {
  it("keeps the higher revision whichever arrives last", () => {
    const open = alertOf({ id: "a", revision: 5 });
    const answered = { ...open, revision: 9, state: "answered" };
    expect(model.mergeAlerts({ a: answered }, [open]).a.state).toBe("answered");
    expect(model.mergeAlerts({ a: open }, [answered]).a.state).toBe("answered");
  });

  it("replaces the open set except copies newer than the list", () => {
    const gone = alertOf({ id: "gone", revision: 3 });
    const pushed = alertOf({ id: "pushed", revision: 12 });
    const settled = alertOf({ id: "settled", revision: 11, state: "answered" });
    const stale = { ...settled, revision: 4, state: "open" };
    const next = model.replaceOpenAlerts({ gone, pushed, settled }, [stale], 10);
    expect(Object.keys(next).sort()).toEqual(["pushed", "settled"]);
    expect(next.settled.state).toBe("answered");
  });

  it("hides one whose answer is on its way", () => {
    const alerts = { a: alertOf({ id: "a" }), b: alertOf({ id: "b" }), c: alertOf({ id: "c", state: "cleared" }) };
    expect(ids(model.openAlerts({ alerts, pending: { a: {} } }))).toEqual(["b"]);
  });

  it("orders asks before updates, newest first", () => {
    const alerts = [
      alertOf({ id: "old-ask", created_at: "2026-12-01T00:00:00Z" }),
      alertOf({ id: "update", kind: "update", created_at: "2026-12-05T00:00:00Z" }),
      alertOf({ id: "new-ask", created_at: "2026-12-02T00:00:00Z" }),
    ];
    expect(ids(model.inAlertOrder(alerts))).toEqual(["new-ask", "old-ask", "update"]);
  });
});

describe("where an alert shows", () => {
  it("shows a task's alert with an agent's place in both panels", () => {
    const both = alertOf({ source: { kind: "task", task_id: "task-1" }, place: { project_id: "p", agent_id: "agent-9" } });
    expect(model.showsInPanel(both, { kind: "task", taskId: "task-1" })).toBe(true);
    expect(model.showsInPanel(both, { kind: "agent", agentId: "agent-9" })).toBe(true);
    expect(model.showsInPanel(both, { kind: "agent", agentId: "agent-1" })).toBe(false);
  });

  it("shows the same task alert in each ancestor panel", () => {
    const ask = listed("al-41");
    const [, parent] = ask.place.task_ids;
    expect(model.showsInPanel(ask, { kind: "task", taskId: ask.source.task_id })).toBe(true);
    ask.place.task_ids.push("root");
    expect(model.showsInPanel(ask, { kind: "task", taskId: parent })).toBe(true);
    expect(model.showsInPanel(ask, { kind: "task", taskId: "root" })).toBe(true);
    const stale = new Map([[ask.source.task_id, "old-parent"]]);
    expect(model.showsInPanel(ask, { kind: "task", taskId: "old-parent" }, stale)).toBe(false);
  });

  it("uses cached links for task alerts placed on an agent, stopping at a cycle", () => {
    const alert = alertOf({ source: { kind: "task", task_id: "child" } });
    const links = new Map([["child", "middle"], ["middle", "root"], ["root", "middle"]]);
    expect(model.showsInPanel(alert, { kind: "task", taskId: "root" }, links)).toBe(true);
    expect(model.showsInPanel(alert, { kind: "task", taskId: "other" }, links)).toBe(false);
  });

  it.each(rules.snoozes)("$case", ({ kind, until, now, attention }) => {
    const alert = alertOf({ kind, snooze: { until } });
    const next = alertOf();
    expect(model.attentionAlerts([alert, next], new Set(), Date.parse(now))).toEqual(attention ? [alert, next] : [next]);
  });

  it("asks for attention only when the user holds it and its source is awake", () => {
    const held = listed("al-40");
    expect(model.attentionAlerts([held, listed("al-39")])).toEqual([held]);
    expect(model.attentionAlerts([held], new Set(["agent:agent-1"]))).toEqual([]);
  });
});

describe("answers", () => {
  const options = [{ id: "one", label: "One" }, { id: "two", label: "Two" }];
  const single = alertOf({ options, selection: "single" });
  const multi = alertOf({ options, selection: "multi" });
  const free = alertOf();

  it("sends one option or the words for a single choice", () => {
    expect(model.toggleOption(single, { optionIds: ["one"], text: "" }, "two").optionIds).toEqual(["two"]);
    expect(model.answerOf(single, { optionIds: ["one"], text: "kept back" })).toEqual({ answer: { option_ids: ["one"] } });
    expect(model.answerOf(single, { optionIds: [], text: " Neither " })).toEqual({ answer: { text: "Neither" } });
  });

  it("sends options, words or both for a multiple choice, in the asked order", () => {
    const both = model.toggleOption(multi, { optionIds: ["two"], text: "and this" }, "one");
    expect(model.answerOf(multi, both)).toEqual({ answer: { option_ids: ["one", "two"], text: "and this" } });
    expect(model.toggleOption(multi, both, "two").optionIds).toEqual(["one"]);
  });

  it("refuses an empty answer and one over 4,000 bytes", () => {
    expect(model.answerOf(free, { optionIds: [], text: "  " })).toEqual({ problem: "empty" });
    expect(model.answerOf(free, { optionIds: [], text: "é".repeat(2001) })).toEqual({ problem: "too-long" });
    expect(model.answerOf(free, { optionIds: [], text: "é".repeat(2000) })).toHaveProperty("answer");
  });

  it("drops a chosen option the alert no longer offers", () => {
    expect(model.answerOf(single, { optionIds: ["gone"], text: "" })).toEqual({ problem: "empty" });
  });
});

describe("how an alert ended", () => {
  it("names who answered and what they said", () => {
    const { alert } = answerFixture.examples[0].result;
    expect(model.endingText(alert, () => "Flaky fixer owner")).toBe("Answered by Flaky fixer owner");
    expect(model.resolutionDetail(alert)).toEqual({ labels: ["Delete it"], text: "" });
    expect(model.endingText(answerFixture.result.alert)).toBe("Answered by you");
  });
  it("says why Build took one back", () => {
    expect(model.endingText(clearFixture.examples[0].result.alert)).toBe("No longer needed");
    expect(model.endingText(clearFixture.result.alert)).toBe("Cleared by you");
    expect(model.endingText(alertOf())).toBe("");
  });
});
