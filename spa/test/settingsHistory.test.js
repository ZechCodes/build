// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  isSettingsEntry, keptSettingsState, leaveAppSettings, leaveDeviceSettings, restoreSettingsTrigger, returnToCategoryIndex,
  returnToFirstPage, returnToProjectList, writeSettingsHistory,
} from "../src/core/settingsHistory.js";
import { hashFromRoute } from "../src/core/router.js";
import { appSettingsRoute } from "../src/core/appSettingsRoute.js";
import { deviceProjectSettingsRoute, deviceProjectsRoute, deviceSettingsRoute } from "../src/core/deviceSettingsRoute.js";

const INBOX = { name: "inbox" };
const DEVICE = { name: "device", id: "d1" };
const OTHER_DEVICE = { name: "device", id: "d2" };
const index = appSettingsRoute();
const move = (from, to, options) => writeSettingsHistory(from, to, hashFromRoute(to), options);
const visitOpening = () => history.state?.settings;

beforeEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = '<div id="root"><h1>Inbox</h1><button id="cog">Settings</button></div>';
  history.replaceState(null, "", "#/inbox");
});

describe("the history a settings visit writes", () => {
  it("adds one entry on the way in, and one step back leaves", () => {
    const entries = history.length;
    move(INBOX, index);
    expect(history.length).toBe(entries + 1);
    expect(location.hash).toBe("#/account/settings");
    const back = vi.spyOn(history, "go").mockReturnValue();
    expect(leaveAppSettings()).toBe(true);
    expect(back).toHaveBeenCalledWith(-1);
  });

  it("puts one entry between the index and its categories, however many are read", () => {
    move(INBOX, index);
    const entries = history.length;
    move(index, appSettingsRoute("devices"));
    move(appSettingsRoute("devices"), appSettingsRoute("archive"));
    expect(history.length).toBe(entries + 1);
    const go = vi.spyOn(history, "go").mockReturnValue();
    leaveAppSettings();
    expect(go).toHaveBeenLastCalledWith(-2);
    expect(returnToCategoryIndex()).toBe(true);
    expect(go).toHaveBeenLastCalledWith(-1);
  });

  it("closes a device back onto the App settings category under it", () => {
    move(INBOX, index);
    move(index, appSettingsRoute("devices"));
    move(appSettingsRoute("devices"), DEVICE);
    expect(visitOpening()).toMatchObject({ steps: 3, over: 1 });
    const go = vi.spyOn(history, "go").mockReturnValue();
    expect(leaveDeviceSettings()).toBe(true);
    expect(go).toHaveBeenCalledWith(-1);
  });

  it("closes a device's category past its index, onto the page under both", () => {
    move(INBOX, index);
    move(index, appSettingsRoute("devices"));
    move(appSettingsRoute("devices"), DEVICE);
    const entries = history.length;
    move(DEVICE, deviceSettingsRoute("d1", "agents"));
    move(deviceSettingsRoute("d1", "agents"), deviceSettingsRoute("d1", "updates"));
    expect(history.length).toBe(entries + 1);
    expect(visitOpening()).toMatchObject({ steps: 4, over: 2, fromIndex: 1 });
    const go = vi.spyOn(history, "go").mockReturnValue();
    expect(leaveDeviceSettings()).toBe(true);
    expect(go).toHaveBeenCalledWith(-2);
  });

  it("forgets the index before it when a category leads to another device", () => {
    move(INBOX, DEVICE);
    move(DEVICE, deviceSettingsRoute("d1", "agents"));
    move(deviceSettingsRoute("d1", "agents"), deviceSettingsRoute("d2", "agents"));
    expect(visitOpening()).toMatchObject({ steps: 2, over: 2 });
    expect(returnToCategoryIndex()).toBe(false);
  });

  it("replaces the entry when one device's settings lead to another's", () => {
    move(INBOX, DEVICE);
    const entries = history.length;
    move(DEVICE, OTHER_DEVICE);
    expect(history.length).toBe(entries);
    expect(visitOpening()).toMatchObject({ steps: 1, over: 1 });
  });

  it("keeps a device's entry under the App settings opened from it", () => {
    move(INBOX, DEVICE);
    const entries = history.length;
    const replace = vi.spyOn(history, "replaceState");
    move(DEVICE, index, { trigger: document.querySelector("#cog") });
    const [device] = replace.mock.calls[0];
    expect(device.settings).toMatchObject({ steps: 1, over: 1 });
    expect(device.settingsReturn).toEqual({ id: "cog" });
    expect(history.length).toBe(entries + 1);
    expect(visitOpening()).toMatchObject({ steps: 1, over: false });
    expect(leaveDeviceSettings()).toBe(false);
    move(index, appSettingsRoute("archive"));
    const go = vi.spyOn(history, "go").mockReturnValue();
    leaveAppSettings();
    expect(go).toHaveBeenCalledWith(-2);
  });

  it("goes back one step to a device a cold link opened", () => {
    history.replaceState(null, "", hashFromRoute(DEVICE));
    move(DEVICE, index);
    const go = vi.spyOn(history, "go").mockReturnValue();
    expect(leaveAppSettings()).toBe(true);
    expect(go).toHaveBeenCalledWith(-1);
  });

  it("leaves no entry for a device that is gone", () => {
    move(INBOX, DEVICE);
    const entries = history.length;
    move(DEVICE, appSettingsRoute("devices"), { replaceEntry: true });
    expect(history.length).toBe(entries);
    expect(visitOpening()).toMatchObject({ steps: 1, over: false });
  });

  it("remembers only the latest way out of an entry", () => {
    move(INBOX, DEVICE);
    history.replaceState({ ...history.state, projectSettingsReturn: { id: "row" } }, "");
    const replace = vi.spyOn(history, "replaceState");
    move(DEVICE, index);
    expect(replace.mock.calls[0][0]).not.toHaveProperty("projectSettingsReturn");
  });

  it("has no entry to go back to on a cold link, so the caller names a page", () => {
    history.replaceState(null, "", "#/account/settings/devices");
    move(appSettingsRoute("devices"), appSettingsRoute("archive"));
    expect(leaveAppSettings()).toBe(false);
    expect(returnToCategoryIndex()).toBe(false);
    expect(leaveDeviceSettings()).toBe(false);
  });

  it("does not count a cold entry it never opened", () => {
    history.replaceState(null, "", "#/account/settings");
    move(index, appSettingsRoute("devices"));
    expect(leaveAppSettings()).toBe(false);
    expect(returnToCategoryIndex()).toBe(true);
  });

  it("writes nothing when the link already stands", () => {
    move(INBOX, index);
    const entries = history.length;
    move(index, index);
    expect(history.length).toBe(entries);
  });

  it("keeps the visit when a settings surface restates its own link", () => {
    move(INBOX, DEVICE);
    expect(keptSettingsState(DEVICE)).toMatchObject({ settings: { steps: 1 } });
    expect(keptSettingsState(INBOX)).toBeNull();
    expect([DEVICE, index, INBOX].map(isSettingsEntry)).toEqual([true, true, false]);
  });
});

describe("the history a project inside a device's settings writes", () => {
  const list = deviceProjectsRoute("d1");
  const project = deviceProjectSettingsRoute("d1", "p1");
  const page = (name, id = "p1") => deviceProjectSettingsRoute("d1", id, name);
  const walk = (...routes) => routes.reduce((from, to) => (move(from, to), to));
  const backSteps = (leave) => {
    const go = vi.spyOn(history, "go").mockReturnValue();
    const left = leave();
    const [steps] = go.mock.lastCall || [];
    go.mockRestore();
    return left ? steps : null;
  };

  it("steps back from a page to its project, then to the list, then to the index", () => {
    const entries = history.length;
    walk(INBOX, DEVICE, list, project, page("sources"), page("webhooks"));
    expect(history.length).toBe(entries + 4);
    expect(backSteps(returnToFirstPage)).toBe(-1);
    expect(backSteps(returnToProjectList)).toBe(-2);
    expect(backSteps(returnToCategoryIndex)).toBe(-3);
    expect(backSteps(leaveDeviceSettings)).toBe(-4);
  });

  it("names the entries only as they were opened", () => {
    walk(INBOX, DEVICE, page("sources"));
    expect(backSteps(returnToFirstPage)).toBeNull();
    expect(backSteps(returnToProjectList)).toBeNull();
    expect(backSteps(returnToCategoryIndex)).toBe(-1);
  });

  it("takes over the entry for the list when no list is behind it", () => {
    walk(INBOX, DEVICE, project);
    const entries = history.length;
    move(project, list);
    expect(history.length).toBe(entries);
    move(list, project);
    expect(backSteps(returnToProjectList)).toBe(-1);
  });

  it("forgets the first page of the project before this one", () => {
    walk(INBOX, list, project, page("sources"), page("sources", "p2"));
    expect(backSteps(returnToFirstPage)).toBeNull();
    expect(backSteps(returnToProjectList)).toBe(-2);
  });

  it("does not take another category for the list", () => {
    walk(INBOX, deviceSettingsRoute("d1", "agents"), project);
    expect(backSteps(returnToProjectList)).toBeNull();
  });
});

describe("the focus a settings visit returns", () => {
  const returnedBy = (trigger) => {
    const replace = vi.spyOn(history, "replaceState");
    move(INBOX, index, { trigger });
    const [stamped] = replace.mock.calls[0];
    replace.mockRestore();
    history.replaceState(stamped, "", "#/inbox");
  };

  it("lands on the control that opened settings", () => {
    returnedBy(document.querySelector("#cog"));
    restoreSettingsTrigger();
    expect(document.activeElement.id).toBe("cog");
  });

  it("lands on the page's heading until a control the page reads later appears", async () => {
    returnedBy(document.querySelector("#cog"));
    document.querySelector("#cog").remove();
    restoreSettingsTrigger();
    expect(document.activeElement).toBe(document.querySelector("h1"));
    document.querySelector("#root").insertAdjacentHTML("beforeend", '<details><button id="cog">Settings</button></details>');
    await vi.waitFor(() => expect(document.activeElement.id).toBe("cog"));
    expect(document.querySelector("details").open).toBe(true);
  });

  it("leaves focus alone once the reader has moved it", async () => {
    returnedBy(document.querySelector("#cog"));
    document.querySelector("#cog").remove();
    restoreSettingsTrigger();
    document.querySelector("#root").insertAdjacentHTML("beforeend", '<input id="search">');
    document.querySelector("#search").focus();
    document.querySelector("#root").insertAdjacentHTML("beforeend", '<button id="cog">Settings</button>');
    await new Promise((resolve) => setTimeout(resolve));
    expect(document.activeElement.id).toBe("search");
  });

  it("moves nothing on a page settings was not opened from", () => {
    restoreSettingsTrigger();
    expect(document.activeElement).toBe(document.body);
  });
});
