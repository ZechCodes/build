// @vitest-environment jsdom
// An answer or a clear that did not go through (#509): the panel comes back to
// its alert and says so in plain words, unless the reader is on another one.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { alertOf, deferred } from "./alertsFixture.js";

const call = vi.hoisted(() => vi.fn());
vi.mock("../src/core/inboxDevices.js", async (original) => ({ ...await original(), deviceCall: () => call }));

const { rememberAlertSupport, writeAlerts } = await import("../src/core/alertCache.js");
const { answerAlert, answerAlertAloud, resumeAlertWrites } = await import("../src/core/alertActions.js");
const { editAlertDraft } = await import("../src/core/alertDrafts.js");
const { createAlertPanelSlot } = await import("../src/core/alertPanel.js");
const { wantAlert } = await import("../src/core/alertWanted.js");

const AGENT = { kind: "agent", agentId: "agent-1" };
const minute = (count) => new Date(Date.UTC(2026, 11, 24, 9, count)).toISOString();
const options = [{ id: "o1", label: "Staging" }, { id: "o2", label: "Production" }];
const where = alertOf({ id: "al-where", created_at: minute(40), selection: "single", options, text: "Where to?" });
const name = alertOf({ id: "al-name", created_at: minute(30), text: "What name?" });
const when = alertOf({ id: "al-when", created_at: minute(20), text: "When?" });
const live = alertOf({ id: "al-live", kind: "update", created_at: minute(50), text: "It is live." });
const UNSENT = "Your answer wasn't sent. Try again.";
const LOST = "This was already answered, so yours wasn't sent.";
const dropped = () => new Error("alerts.answer timed out");

let devices = 0;
let deviceId, slot, panel, held, heard, watcher;
const part = (key) => slot.querySelector(`[data-alert-${key}]`);
const text = () => part("text").textContent;
const option = (label) => [...slot.querySelectorAll(".alert-option")].find((row) => row.textContent.includes(label)).querySelector("input");
const write = (words) => {
  if (part("words").hidden) part("custom").click();
  part("words").value = words;
  part("words").dispatchEvent(new Event("input", { bubbles: true }));
};
const step = (by = 1) => slot.querySelector(`[data-alert-step="${by}"]`).click();
const said = () => (part("unsent").hidden ? "" : part("unsent").textContent);
const notice = () => (part("back").hidden ? "" : part("notice").textContent);
const quiet = () => new Promise((resolve) => setTimeout(resolve, 40));
const beaten = (alert, by = { kind: "agent", agent_id: "agent-2" }) => ({
  applied: false, alert: { ...alert, revision: alert.revision + 100, state: "answered", resolution: { by, at: minute(50), option_ids: ["o1"] } },
});

async function open(alerts) {
  await rememberAlertSupport(deviceId, { alerts: { v1: true } });
  await writeAlerts(deviceId, alerts);
  mount();
  await vi.waitFor(() => expect(slot.hidden).toBe(false));
}

function mount() {
  panel = createAlertPanelSlot({ deviceId, nameOf: (id) => ({ "agent-2": "Release manager" })[id] });
  panel.show(slot, AGENT);
}

/** Send what the panel shows, and wait for it to move on. */
async function send(button = "send") {
  const before = text();
  part(button).click();
  await vi.waitFor(() => expect(slot.hidden || text() !== before).toBe(true));
}

beforeEach(() => {
  deviceId = `unsent-device-${++devices}`;
  document.body.innerHTML = '<div id="slot" hidden></div><textarea id="reply"></textarea>';
  slot = document.querySelector("#slot");
  held = {};
  call.mockReset().mockImplementation((_method, { alert_id: id }) => (held[id] = deferred()).promise);
  heard = [];
  // What a screen reader is told: words put in a live region.
  watcher = new MutationObserver((records) => {
    for (const { target } of records) {
      const region = (target.closest ? target : target.parentElement)?.closest('[role="status"], [role="alert"], [aria-live="polite"]');
      if (region && /sent|cleared/.test(region.textContent)) heard.push(region.textContent.trim());
    }
  });
  watcher.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["hidden"] });
});
afterEach(() => { panel?.dispose(); watcher.disconnect(); });

describe("an answer that fails with others open", () => {
  it("brings the panel back with the choice kept", async () => {
    await open([where, name]);
    option("Production").click();
    await send();
    expect(text()).toBe("What name?");
    held["al-where"].reject(dropped());
    await vi.waitFor(() => expect(text()).toBe("Where to?"));
    expect(said()).toBe(UNSENT);
    expect(slot.textContent).not.toContain("alerts.answer");
    expect(option("Production").checked).toBe(true);
    expect(part("send").disabled).toBe(false);
    expect(notice()).toBe("");
  });

  it("brings the panel back with the words kept", async () => {
    await open([name, live]);
    write("Alpha");
    await send();
    held["al-name"].reject(dropped());
    await vi.waitFor(() => expect(text()).toBe("What name?"));
    expect(part("words").value).toBe("Alpha");
    expect(said()).toBe(UNSENT);
  });

  it("brings it back again when the second try fails too", async () => {
    await open([where, name]);
    option("Production").click();
    await send();
    held["al-where"].reject(dropped());
    await vi.waitFor(() => expect(text()).toBe("Where to?"));
    await send();
    held["al-where"].reject(dropped());
    await vi.waitFor(() => expect(text()).toBe("Where to?"));
    expect(said()).toBe(UNSENT);
  });

  it("unfolds the panel", async () => {
    await open([where, name]);
    option("Production").click();
    await send();
    part("fold").click();
    held["al-where"].reject(dropped());
    await vi.waitFor(() => expect(part("fold").getAttribute("aria-expanded")).toBe("true"));
    expect(text()).toBe("Where to?");
  });

  it("does the same for a clear", async () => {
    await open([live, name]);
    step();
    await send("clear");
    held["al-live"].reject(dropped());
    await vi.waitFor(() => expect(text()).toBe("It is live."));
    expect(said()).toBe("This wasn't cleared. Try again.");
  });

  it("does not come back a second time once the reader has moved on", async () => {
    await open([where, name]);
    option("Production").click();
    await send();
    held["al-where"].reject(dropped());
    await vi.waitFor(() => expect(text()).toBe("Where to?"));
    step();
    await writeAlerts(deviceId, [when]);
    await vi.waitFor(() => expect(part("position").textContent).toBe("2 of 3"));
    expect(text()).toBe("What name?");
    expect(notice()).toBe("");
  });

  it("is shown when the reader returns to the page after it failed", async () => {
    await open([where, name]);
    option("Production").click();
    await send();
    panel.dispose();
    held["al-where"].reject(dropped());
    await quiet();
    mount();
    await vi.waitFor(() => expect(text()).toBe("Where to?"));
    expect(said()).toBe(UNSENT);
  });

  it("stops saying so when the answer is edited", async () => {
    await open([where]);
    option("Production").click();
    await send();
    held["al-where"].reject(dropped());
    await vi.waitFor(() => expect(said()).toBe(UNSENT));
    option("Staging").click();
    expect(said()).toBe("");
  });
});

describe("an answer that lost to another", () => {
  it("brings the panel back, with whose answer stands and what was not sent", async () => {
    await open([where, name]);
    option("Production").click();
    await send();
    held["al-where"].resolve(beaten(where));
    await vi.waitFor(() => expect(text()).toBe("Where to?"));
    expect(said()).toBe(LOST);
    expect(part("ending").textContent).toMatch(/Answered by Release manager\s*Answer: Staging\s*Yours: Production/);
    part("done").click();
    await vi.waitFor(() => expect(text()).toBe("What name?"));
  });

  it("does so when the push that ended it came first", async () => {
    await open([where, name]);
    option("Production").click();
    await send();
    const reply = beaten(where, { kind: "user" });
    await writeAlerts(deviceId, [reply.alert]);
    await quiet();
    expect(text()).toBe("What name?");
    held["al-where"].resolve(reply);
    await vi.waitFor(() => expect(text()).toBe("Where to?"));
    expect(said()).toBe(LOST);
  });

  it.each([
    ["cleared", "This was already dismissed, so your answer wasn't sent."],
    ["withdrawn", "This was withdrawn, so your answer wasn't sent."],
  ])("says how it ended when it was %s", async (state, words) => {
    await open([where, name]);
    option("Production").click();
    await send();
    const { alert } = beaten(where);
    held["al-where"].resolve({ applied: false, alert: { ...alert, state, resolution: { by: alert.resolution.by } } });
    await vi.waitFor(() => expect(said()).toBe(words));
  });
});

describe("a reader who is busy with another alert", () => {
  const start = {
    "picked an option": () => option("Staging").click(),
    typed: () => write("Beta"),
    "put focus in the field": () => part("custom").click(),
  };

  it.each(Object.keys(start))("is left there when they have %s, with a notice that leads back", async (how) => {
    await open([name, where]);
    step();
    write("Alpha");
    await send();
    expect(text()).toBe("Where to?");
    start[how]();
    held["al-name"].reject(dropped());
    await vi.waitFor(() => expect(notice()).toBe("An earlier answer wasn't sent."));
    expect(text()).toBe("Where to?");
    expect(said()).toBe("");
    part("back").click();
    expect(text()).toBe("What name?");
    expect(part("words").value).toBe("Alpha");
    expect(said()).toBe(UNSENT);
    expect(notice()).toBe("");
  });

  it("can open an earlier unsent answer while the panel is folded", async () => {
    await open([where, name]);
    option("Production").click();
    await send();
    write("Beta");
    part("fold").click();
    held["al-where"].reject(dropped());
    await vi.waitFor(() => expect(notice()).toBe("An earlier answer wasn't sent."));
    expect(part("fold").getAttribute("aria-expanded")).toBe("false");
    expect(part("back").closest("[hidden]")).toBeNull();
    part("back").focus();
    part("back").click();
    expect(document.activeElement).toBe(part("fold"));
    expect(part("fold").getAttribute("aria-expanded")).toBe("true");
    expect(text()).toBe("Where to?");
    expect(said()).toBe(UNSENT);
    step();
    expect(part("words").value).toBe("Beta");
  });

  it("is told of a lost answer the same way", async () => {
    await open([where, name]);
    option("Production").click();
    await send();
    write("Beta");
    held["al-where"].resolve(beaten(where));
    await vi.waitFor(() => expect(notice()).toBe("An earlier question was already answered, so yours wasn't sent."));
    expect(text()).toBe("What name?");
    expect(part("words").value).toBe("Beta");
  });

  it("is taken back once they have sent the one they were on", async () => {
    await open([where, name, when]);
    option("Production").click();
    await send();
    write("Beta");
    held["al-where"].reject(dropped());
    await vi.waitFor(() => expect(notice()).not.toBe(""));
    await send();
    expect(text()).toBe("Where to?");
    expect(notice()).toBe("");
  });

  it("is not pulled off the alert Needs you opened", async () => {
    await open([where, name, when]);
    option("Production").click();
    await send();
    wantAlert(deviceId, "al-when");
    held["al-where"].reject(dropped());
    await vi.waitFor(() => expect(notice()).not.toBe(""));
    expect(text()).toBe("When?");
  });
});

describe("several that fail at once", () => {
  async function sendTwo() {
    await open([where, name, live]);
    option("Production").click();
    await send();
    write("Alpha");
    await send();
    expect(text()).toBe("It is live.");
    held["al-where"].reject(dropped());
    held["al-name"].reject(dropped());
  }

  it("shows one and leads to the next, without moving between them", async () => {
    await sendTwo();
    await vi.waitFor(() => expect(notice()).toBe("An earlier answer wasn't sent."));
    const first = text();
    await quiet();
    expect(text()).toBe(first);
    part("back").click();
    expect([first, text()].sort()).toEqual(["What name?", "Where to?"]);
    expect(notice()).toBe("");
  });

  it("counts them for a reader who is busy", async () => {
    await open([where, name, when]);
    option("Production").click();
    await send();
    write("Alpha");
    await send();
    write("Friday");
    held["al-where"].reject(dropped());
    held["al-name"].reject(dropped());
    await vi.waitFor(() => expect(notice()).toBe("2 earlier alerts need another look."));
    expect(text()).toBe("When?");
    part("back").click();
    expect(notice()).toBe("An earlier answer wasn't sent.");
  });
});

describe("what a screen reader is told", () => {
  it.each([["a reader who is not busy", () => {}], ["a busy reader", () => write("Beta")]])("is said once to %s", async (_name, act) => {
    await open([where, name]);
    option("Production").click();
    await send();
    act();
    held["al-where"].reject(dropped());
    await vi.waitFor(() => expect(heard).toEqual([UNSENT]));
    if (notice()) part("back").click();
    step();
    step(-1);
    await quiet();
    expect(heard).toEqual([UNSENT]);
  });

  it("is said again when a second try fails the same way", async () => {
    await open([where]);
    await editAlertDraft(deviceId, "al-where", { optionIds: ["o2"], text: "" });
    for (const times of [1, 2]) {
      void answerAlert(deviceId, "al-where", { option_ids: ["o2"] });
      await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(times));
      held["al-where"].reject(dropped());
      await vi.waitFor(() => expect(heard).toHaveLength(times));
      await quiet();
    }
    expect(heard).toEqual([UNSENT, UNSENT]);
  });
});

describe("an answer the user spoke", () => {
  const ALPHA = { optionIds: [], text: "Alpha" };
  const announced = () => new Promise((resolve) => setTimeout(resolve, 150)).then(() => heard);
  const applied = { applied: true, alert: { ...name, revision: name.revision + 100, state: "answered",
    resolution: { by: { kind: "user" }, at: minute(50), text: "Alpha" } } };
  /** Say "Alpha", and end the send with `finish(request)`. */
  async function speak(finish) {
    const answering = answerAlertAloud(deviceId, name, ALPHA);
    await finishNext(finish);
    return answering;
  }
  async function finishNext(finish) {
    await vi.waitFor(() => expect(held["al-name"]).toBeDefined());
    const request = held["al-name"];
    delete held["al-name"];
    finish(request);
  }
  /** The bridge is asked again about a lost reply, once a push has ended the alert. */
  async function askAgain(reply) {
    await writeAlerts(deviceId, [reply.alert]);
    const resumed = resumeAlertWrites(deviceId);
    await finishNext((request) => request.resolve(reply));
    await resumed;
  }

  it("is left to voice to tell when it fails, and the panel shows it", async () => {
    await open([name]);
    expect(await speak((request) => request.reject(dropped()))).toMatchObject({ state: "unheard" });
    await vi.waitFor(() => expect(said()).toBe(UNSENT));
    expect(part("words").value).toBe("Alpha");
    expect(await announced()).toEqual([]);
  });

  it("is left to voice to tell when another answer stands", async () => {
    await open([name]);
    expect(await speak((request) => request.resolve(beaten(name)))).toMatchObject({ state: "standing" });
    await vi.waitFor(() => expect(said()).toBe(LOST));
    expect(await announced()).toEqual([]);
  });

  it("leaves a half-written answer as a draft when it goes through", async () => {
    await open([name]);
    write("Beta, or");
    expect(await speak((request) => request.resolve(applied))).toMatchObject({ state: "applied" });
    await vi.waitFor(() => expect(part("ending").hidden).toBe(false));
    expect(part("ending").textContent).toContain("Beta, or");
    expect(said()).toBe("");
    expect(await announced()).not.toContain(LOST);
  });

  it("does the same when its reply was lost and it is asked about again", async () => {
    await open([name]);
    write("Beta, or");
    await speak((request) => request.reject(dropped()));
    await askAgain(applied);
    await vi.waitFor(() => expect(said()).toBe(""));
    expect(part("ending").textContent).toContain("Beta, or");
    expect(await announced()).not.toContain(LOST);
  });

  it("is told to a screen reader when a page opened later learns it lost", async () => {
    await open([name]);
    await speak((request) => request.reject(dropped()));
    await askAgain(beaten(name));
    await vi.waitFor(() => expect(heard).toEqual([LOST]));
  });
});
