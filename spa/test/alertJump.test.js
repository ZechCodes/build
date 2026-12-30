// @vitest-environment jsdom
// From an alert to the message or comment it was raised with (#538): the
// button on the card, and the links that open it from elsewhere.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { alertOf, cacheAlertSupport, deferred } from "./alertsFixture.js";
import { writeAlerts } from "../src/core/alertCache.js";
import { createAlertPanelSlot } from "../src/core/alertPanel.js";
import { alertLink } from "../src/core/alertSource.js";
import { alertTarget } from "../src/core/alertTarget.js";
import { installAlertLinks } from "../src/core/alertWanted.js";

const AGENT = { kind: "agent", agentId: "agent-1" };
const TASK = { kind: "task", taskId: "task-1" };
const onTask = (fields = {}) => alertOf({
  source: { kind: "task", task_id: "task-1", number: 42, comment_id: "tc-9" },
  place: { project_id: "proj-1", task_ids: ["task-1"], agent_id: "agent-1" }, ...fields,
});
const inThread = (sequence, fields = {}) => alertOf({
  source: { kind: "agent", entity_id: "run-1", agent_id: "agent-1", message_id: `message-${sequence}` }, ...fields,
});
const TO_MESSAGE = { kind: "agent", id: "agent-1", sequence: 39 };
const TO_COMMENT = { kind: "task", id: "task-1", commentId: "tc-9" };

let devices = 0;
let deviceId, slot, panel, goTo, stopLinks;
const button = () => slot.querySelector("[data-alert-go]");
const offered = () => Boolean(button() && !button().hidden);
const sourceLink = () => slot.querySelector("[data-alert-source]");
const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

async function open(alerts, place = AGENT) {
  await cacheAlertSupport(deviceId);
  await writeAlerts(deviceId, alerts);
  panel = createAlertPanelSlot({ deviceId, goTo });
  panel.show(slot, place);
  if (alerts.length) await vi.waitFor(() => expect(slot.hidden).toBe(false));
}

beforeEach(() => {
  deviceId = `jump-device-${++devices}`;
  document.body.innerHTML = '<div id="slot" hidden></div><textarea id="reply"></textarea><div id="links"></div>';
  slot = document.querySelector("#slot");
  goTo = vi.fn(async () => {});
  stopLinks = installAlertLinks(document);
  location.hash = "";
});
afterEach(() => { panel?.dispose(); panel = null; stopLinks(); vi.useRealTimers(); });

describe("what an alert is attached to", () => {
  it("is a thread message by its place in the thread, or a comment", () => {
    expect(alertTarget(inThread(39))).toEqual(TO_MESSAGE);
    expect(alertTarget(onTask())).toEqual(TO_COMMENT);
  });

  it("is nothing for one of Build's own, or a message no thread numbers", () => {
    expect(alertTarget(alertOf({ source: { kind: "agent", agent_id: "agent-1" } }))).toBeNull();
    expect(alertTarget(alertOf({ source: { kind: "agent", agent_id: "agent-1", message_id: "message-x" } }))).toBeNull();
    expect(alertTarget(onTask({ source: { kind: "task", task_id: "task-1", number: 42 } }))).toBeNull();
    expect(alertTarget({})).toBeNull();
  });
});

describe("the card's button", () => {
  it.each([
    ["a question in a chat", inThread(39), AGENT, "Go to message", TO_MESSAGE],
    ["an update in a chat", inThread(39, { kind: "update" }), AGENT, "Go to message", TO_MESSAGE],
    ["a question on a task", onTask(), TASK, "Go to comment", TO_COMMENT],
    ["an update on a task", onTask({ kind: "update" }), TASK, "Go to comment", TO_COMMENT],
  ])("leads from %s to where it was said", async (_name, alert, place, name, target) => {
    await open([alert], place);
    expect(sourceLink().hidden).toBe(true);
    expect([button().title, button().getAttribute("aria-label")]).toEqual([name, name]);
    button().click();
    expect(goTo).toHaveBeenCalledExactlyOnceWith(target);
  });

  it("switches between the link, the local jump and neither as alerts and places change", async () => {
    const alert = onTask({ created_at: "2026-12-23T10:00:00Z" });
    const withoutMessage = alertOf({ source: { kind: "agent", agent_id: "agent-1" } });
    await open([alert, withoutMessage]);
    expect(sourceLink().hidden).toBe(false);
    expect(offered()).toBe(false);
    slot.querySelector('[data-alert-step="1"]').click();
    expect(sourceLink().hidden).toBe(true);
    expect(offered()).toBe(false);
    slot.querySelector('[data-alert-step="-1"]').click();
    expect(sourceLink().hidden).toBe(false);
    panel.show(slot, TASK);
    await vi.waitFor(() => expect(offered()).toBe(true));
    expect(sourceLink().hidden).toBe(true);
    slot.querySelector("[data-alert-fold]").click();
    expect(sourceLink().hidden).toBe(true);
    expect(offered()).toBe(false);
  });

  it("shows it is on its way until it is there", async () => {
    const arriving = deferred();
    goTo.mockReturnValue(arriving.promise);
    await open([inThread(39)]);
    button().click();
    expect(button().getAttribute("aria-busy")).toBe("true");
    button().click();
    expect(goTo).toHaveBeenCalledTimes(1);
    arriving.resolve();
    await vi.waitFor(() => expect(button().hasAttribute("aria-busy")).toBe(false));
  });

  it("goes to the alert pressed last, and shows only that one on its way", async () => {
    const [first, second] = [deferred(), deferred()];
    goTo.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    await open([inThread(39, { created_at: "2026-12-23T10:00:00Z" }), inThread(20)]);
    button().click();
    slot.querySelector('[data-alert-step="1"]').click();
    expect(button().hasAttribute("aria-busy")).toBe(false);
    button().click();
    first.resolve();
    await settled();
    expect(button().getAttribute("aria-busy")).toBe("true");
    expect(goTo.mock.calls.map(([{ sequence }]) => sequence)).toEqual([39, 20]);
    second.resolve();
    await vi.waitFor(() => expect(button().hasAttribute("aria-busy")).toBe(false));
  });

  it("leaves the card, its place in the list, a half-written answer and the caret as they are", async () => {
    await open([inThread(39, { created_at: "2026-12-23T10:00:00Z" }), inThread(20)]);
    slot.querySelector('[data-alert-step="1"]').click();
    slot.querySelector("[data-alert-custom]").click();
    const words = slot.querySelector("[data-alert-words]");
    words.value = "Half an ans";
    words.dispatchEvent(new Event("input", { bubbles: true }));
    document.querySelector("#reply").focus();
    const press = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    button().dispatchEvent(press);
    button().click();
    await settled();
    expect(press.defaultPrevented).toBe(true);
    expect(slot.querySelector("[data-alert-position]").textContent).toBe("2 of 2");
    expect(slot.querySelector("[data-alert-words]")).toBe(words);
    expect(words.value).toBe("Half an ans");
    expect(document.activeElement.id).toBe("reply");
  });
});

describe("a link to an alert from elsewhere", () => {
  const pressLink = (alert, press = {}) => {
    const { href, attributes } = alertLink(deviceId, alert);
    document.querySelector("#links").innerHTML = `<a href="${href}"${attributes}>open</a>`;
    const link = document.querySelector("#links a");
    link.addEventListener("click", (event) => event.preventDefault());
    link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ...press }));
  };

  it("lands on the message once the chat it opens is there, and only once", async () => {
    pressLink(inThread(39));
    await open([inThread(39)]);
    await vi.waitFor(() => expect(goTo).toHaveBeenCalledExactlyOnceWith(TO_MESSAGE));
    panel.show(slot, AGENT);
    await settled();
    expect(goTo).toHaveBeenCalledTimes(1);
  });

  it("lands in the chat that is already open", async () => {
    await open([inThread(39)]);
    pressLink(inThread(39));
    await vi.waitFor(() => expect(goTo).toHaveBeenCalledExactlyOnceWith(TO_MESSAGE));
  });

  it("lands in the chat that replaces the open one", async () => {
    await open([inThread(39)]);
    pressLink(inThread(39));
    await settled();
    panel.dispose();
    panel = createAlertPanelSlot({ deviceId, goTo });
    panel.show(slot, AGENT);
    await vi.waitFor(() => expect(goTo).toHaveBeenCalledTimes(2));
  });

  it("does not land in another chat, or long after it was pressed", async () => {
    await open([], { kind: "agent", agentId: "agent-2" });
    vi.useFakeTimers({ toFake: ["Date"] });
    pressLink(inThread(39));
    await settled();
    expect(goTo).not.toHaveBeenCalled();
    vi.setSystemTime(Date.now() + 60_000);
    panel.show(slot, AGENT);
    await settled();
    expect(goTo).not.toHaveBeenCalled();
  });

  it("leaves a comment to the page's own route, unless the page already stands there", async () => {
    const alert = onTask();
    await open([alert], TASK);
    pressLink(alert);
    await settled();
    expect(goTo).not.toHaveBeenCalled();
    location.hash = alertLink(deviceId, alert).href;
    pressLink(alert);
    await vi.waitFor(() => expect(goTo).toHaveBeenCalledExactlyOnceWith(TO_COMMENT));
  });

  it("moves nothing here when it opens in a new tab", async () => {
    await open([inThread(39)]);
    pressLink(inThread(39), { ctrlKey: true });
    pressLink(inThread(39), { metaKey: true });
    await settled();
    expect(goTo).not.toHaveBeenCalled();
  });

  it("carries the comment on the card's own link to its task", async () => {
    await open([onTask()]);
    const link = sourceLink();
    location.hash = link.getAttribute("href");
    link.addEventListener("click", (event) => event.preventDefault());
    link.click();
    panel.show(slot, TASK);
    await vi.waitFor(() => expect(goTo).toHaveBeenCalledExactlyOnceWith(TO_COMMENT));
  });

  it.each([false, true])("opens the snoozed question only in the tab following its task link (new tab: %s)", async (newTab) => {
    const alert = onTask({ snooze: { until: null } });
    await open([alert]);
    const fold = () => slot.querySelector("[data-alert-fold]");
    fold().click();
    const link = sourceLink();
    link.addEventListener("click", (event) => event.preventDefault());
    link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: newTab }));
    panel.dispose();
    panel = createAlertPanelSlot({ deviceId, surface: { taskId: TASK.taskId, commentId: TO_COMMENT.commentId } });
    panel.show(slot, TASK);
    expect(fold().getAttribute("aria-expanded")).toBe(String(!newTab));
    if (!newTab) expect(slot.querySelector("[data-alert-text]").textContent).toBe(alert.text);
  });

  it("opens a snoozed descendant in chat without moving the task page beside it", async () => {
    const question = onTask({ place: { project_id: "proj-1", task_ids: ["task-1", "middle", "root"] }, snooze: { until: null } });
    await open([question], { kind: "task", taskId: "root" });
    const pageHost = document.body.appendChild(document.createElement("div"));
    const pageJump = vi.fn();
    const page = createAlertPanelSlot({ deviceId, goTo: pageJump, surface: { commentId: TO_COMMENT.commentId } });
    try {
      page.show(pageHost, TASK);
      slot.querySelector("[data-alert-fold]").click();
      const link = sourceLink();
      expect(link.textContent).toBe("On #42");
      link.addEventListener("click", (event) => event.preventDefault());
      link.click();
      panel.show(slot, TASK);
      await vi.waitFor(() => expect(goTo).toHaveBeenCalledExactlyOnceWith(TO_COMMENT));
      expect(pageJump).not.toHaveBeenCalled();
      expect(pageHost.querySelector("[data-alert-card]").hidden).toBe(true);
      expect(slot.querySelector("[data-alert-card]").hidden).toBe(false);
    } finally { page.dispose(); }
  });

  it("leaves a commentless sub-task link for the page even with the child's chat open", async () => {
    const alert = onTask({ source: { kind: "task", task_id: "task-1", number: 42 },
      place: { project_id: "proj-1", task_ids: ["task-1", "root"] }, snooze: { until: null } });
    await open([alert], TASK);
    const pageHost = document.body.appendChild(document.createElement("div"));
    const page = createAlertPanelSlot({ deviceId, surface: { taskId: "root" } });
    try {
      page.show(pageHost, { kind: "task", taskId: "root" });
      pageHost.querySelector("[data-alert-fold]").click();
      const link = pageHost.querySelector("[data-alert-source]");
      link.addEventListener("click", (event) => event.preventDefault());
      link.click();
      page.show(pageHost, TASK);
      expect(slot.querySelector("[data-alert-card]").hidden).toBe(true);
      expect(pageHost.querySelector("[data-alert-card]").hidden).toBe(false);
    } finally { page.dispose(); }
  });

  it("leaves a link to a snoozed comment for the task page replacing the current one", async () => {
    const alert = onTask({ snooze: { until: null } });
    await open([alert], TASK);
    pressLink(alert);
    panel.dispose();
    panel = createAlertPanelSlot({ deviceId, surface: { taskId: TASK.taskId, commentId: TO_COMMENT.commentId } });
    panel.show(slot, TASK);
    expect(slot.querySelector("[data-alert-card]").hidden).toBe(false);
  });
});
