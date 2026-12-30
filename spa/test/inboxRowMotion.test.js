// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { renderInboxGroups } from "../src/core/inboxGroupView.js";

let list, effects, model;
const chat = (key, unreadCount = 1) => ({ kind: "chat", name: key, key, unreadCount });
const live = key => list.querySelector(`[data-conversation-key="${key}"]`).parentElement;
const exits = () => [...list.querySelectorAll("[data-exiting]")];
const paint = (groups, options = {}) => {
  Object.assign(model.groups, groups);
  renderInboxGroups(list, Object.assign(model, options));
};

beforeEach(() => {
  document.body.innerHTML = '<div id="inbox-list"></div>';
  list = document.querySelector("#inbox-list");
  model = { expanded: new Set(["unread", "working"]), onOpen: vi.fn(),
    groups: { unread: [], working: [], idle: [], snoozed: [], done: [], closed: [] } };
  effects = new Map();
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({ height: 48, top: 0, bottom: 48 });
  Element.prototype.animate = function (frames, timing) {
    const effect = { frames, timing, cancel: () => effect.oncancel?.() };
    effects.set(this, effect);
    return effect;
  };
});

afterEach(() => {
  for (const effect of effects.values()) effect.onfinish?.();
  delete Element.prototype.animate;
  vi.restoreAllMocks();
});

it("moves a live control across sections and leaves only an inert, frozen picture behind", () => {
  paint({ unread: [chat("first"), chat("a", 4)], working: [chat("b")] });
  expect(effects.size).toBe(0);
  const button = live("a").firstElementChild;
  button.id = "unique";
  button.focus();
  paint({ unread: [chat("first")], working: [chat("b"), { ...chat("a", 0), working: true, name: "new" }] });
  const [old] = exits();
  expect(old).toBeDefined();
  expect(old.inert).toBe(true);
  expect(old.getAttribute("aria-hidden")).toBe("true");
  expect(old.matches(".conversation-row,[data-key]")).toBe(false);
  expect(old.querySelector("[id],[data-conversation-key],[data-row-action],[data-pill-key]")).toBeNull();
  expect(old.querySelector(".conversation-count").textContent).toBe("4");
  expect(old.querySelector(".conversation-name").textContent).toBe("a");
  expect(old.querySelector(".conversation-icon").getAttribute("aria-label")).toBe("Chat, Idle");
  old.querySelector("button").click();
  expect(model.onOpen).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(button);
  expect(live("a").firstElementChild).toBe(button);
  expect(live("a").querySelector(".conversation-working")).toBeTruthy();
  expect(effects.get(old).frames.at(-1).height).toBe("0px");
  expect(effects.get(live("a")).frames[0].height).toBe("0px");
  expect(effects.get(live("a")).timing).toEqual(effects.get(old).timing);
  expect(list.querySelector("#group-unread").parentElement.querySelector(".conversation-group-count").textContent).toBe("1");
  for (const effect of effects.values()) effect.onfinish();
  expect(exits()).toHaveLength(0);
});

it("only moves the out-of-order row, even with a simultaneous insertion and an in-place update", () => {
  paint({ unread: [chat("a"), chat("b"), chat("c")] });
  const next = [chat("c", 2), chat("d"), chat("a", 3), chat("b")];
  paint({ unread: next });
  expect(exits().map(el => el.querySelector(".conversation-name").textContent)).toEqual(["c"]);
  expect(effects.has(live("c"))).toBe(true);
  expect(effects.has(live("d"))).toBe(true);
  expect(effects.has(live("a"))).toBe(false);
  expect(effects.has(live("b"))).toBe(false);
  const first = effects.get(live("c"));
  paint({ unread: next });
  expect(effects.get(live("c"))).toBe(first);
  expect(exits()).toHaveLength(1);
});

it("animates only the visible side and skips filter, fold and view changes", () => {
  paint({ unread: [chat("a"), chat("b")] });
  paint({ unread: [chat("b")], idle: [chat("a")] });
  expect(exits()).toHaveLength(1);
  expect(effects.size).toBe(1);
  paint({ unread: [] }, { kinds: ["task"] });
  expect(exits()).toHaveLength(0);
  effects.clear();
  model.expanded.add("idle");
  paint({});
  expect(effects.has(live("a"))).toBe(false);
  effects.clear();
  renderInboxGroups(list, { groups: { p: [chat("z")] }, expanded: new Set(["p"]), metadata: new Map([["p", { label: "P" }]]) });
  expect(effects.size).toBe(0);
});

it("animates the empty hint with the last row in a project, and cancels both on return", () => {
  const project = { groups: { p: [chat("a")] }, expanded: new Set(["p"]), metadata: new Map([["p", { label: "P" }]]) };
  renderInboxGroups(list, project);
  renderInboxGroups(list, { ...project, groups: { p: [] } });
  const hint = list.querySelector(".conversation-empty");
  expect(effects.has(hint)).toBe(true);
  expect(exits()).toHaveLength(1);
  renderInboxGroups(list, project);
  expect(exits()).toHaveLength(0);
  expect(live("a")).toBeTruthy();
  for (const effect of effects.values()) effect.onfinish?.();
  expect(hint.hidden).toBe(true);
});

it("ignores a late cancellation after the same row reverses", () => {
  paint({ unread: [chat("a"), chat("b")], working: [chat("c")] });
  paint({ unread: [chat("b")], working: [chat("a"), chat("c")] });
  const first = effects.get(live("a"));
  first.cancel = vi.fn(); // the browser delivers oncancel asynchronously
  live("a").getBoundingClientRect = () => ({ height: 20 });
  exits()[0].getBoundingClientRect = () => ({ height: 28 });
  paint({ unread: [chat("a"), chat("b")], working: [chat("c")] });
  const second = effects.get(live("a"));
  second.cancel = vi.fn();
  first.oncancel();
  expect(second.cancel).not.toHaveBeenCalled();
  expect(second.frames[0].height).toBe("28px");
  expect(effects.get(exits()[0]).frames[0].height).toBe("20px");
});

it("reverses the same row when two neighbours trade places and trade back", () => {
  paint({ unread: [chat("a"), chat("b")] });
  paint({ unread: [chat("b", 2), chat("a")] });
  live("b").getBoundingClientRect = () => ({ height: 20 });
  exits()[0].getBoundingClientRect = () => ({ height: 28 });
  paint({ unread: [chat("a"), chat("b", 3)] });
  expect(exits().map(copy => copy.querySelector(".conversation-name").textContent)).toEqual(["b"]);
  expect(effects.get(live("b")).frames[0].height).toBe("28px");
});

it("keeps the last row visible as a filtered project leaves and the first one arrives", () => {
  const project = id => ({ groups: { [id]: [chat("item")] }, kinds: ["chat"],
    expanded: new Set([id]), metadata: new Map([[id, { label: id }]]) });
  renderInboxGroups(list, project("p"));
  renderInboxGroups(list, project("q"));
  expect(list.querySelectorAll(".conversation-row")).toHaveLength(1);
  expect(exits()).toHaveLength(1);
  expect(exits()[0].isConnected).toBe(true);
  expect(effects.get(live("item")).frames[0].height).toBe("0px");
  expect(effects.has(list.querySelector('[data-inbox-group=q] .conversation-empty'))).toBe(false);
});

it("skips the first cached listing on reload and animates later arrivals", () => {
  paint({}, { unlisted: true });
  paint({ unread: [chat("a")] }, { unlisted: false });
  expect(effects.size).toBe(0);
  paint({ unread: [chat("a"), chat("b")] });
  expect(effects.has(live("b"))).toBe(true);
});

it("lands in the latest state immediately when reduced motion turns on", () => {
  let changed;
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: (_, callback) => { changed = callback; } }));
  try {
    paint({ unread: [chat("a")] });
    paint({ unread: [], working: [chat("a", 2)] });
    expect(exits()).toHaveLength(1);
    changed({ matches: true });
    expect(exits()).toHaveLength(0);
    expect(list.querySelector("#group-unread .conversation-empty").hidden).toBe(false);
    expect(list.querySelector("#group-working .conversation-empty").hidden).toBe(true);
    expect(live("a").querySelector(".conversation-count").textContent).toBe("2");
  } finally {
    vi.unstubAllGlobals();
  }
});

it("reclaims the right height after visiting three sections before any exit finishes", () => {
  model.expanded.add("idle");
  const moveTo = target => paint(Object.fromEntries(["unread", "working", "idle"].map(id =>
    [id, [chat(id), ...(target === id ? [chat("traveller")] : [])]])));
  moveTo("unread");
  moveTo("working");
  const original = exits()[0];
  original.getBoundingClientRect = () => ({ height: 18 });
  moveTo("idle");
  moveTo("unread");
  expect(original.isConnected).toBe(false);
  expect(effects.get(live("traveller")).frames[0].height).toBe("18px");
  expect(list.querySelector("#group-unread [data-exiting]")).toBeNull();
  for (const effect of effects.values()) effect.onfinish?.();
  expect(exits()).toHaveLength(0);
});

it("reclaims each picture when a batch of rows returns together", () => {
  const rows = [chat("one"), chat("two"), chat("three")];
  paint({ unread: rows });
  paint({ unread: [], working: rows });
  paint({ unread: rows, working: [] });
  expect(list.querySelectorAll("#group-unread [data-exiting]")).toHaveLength(0);
  expect(list.querySelectorAll("#group-working [data-exiting]")).toHaveLength(3);
  expect(list.querySelectorAll(".conversation-row")).toHaveLength(3);
});
