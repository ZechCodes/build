// @vitest-environment jsdom
// A split menu in sections, and a split menu driven from the keyboard.
//
// The conversation head's ⋮ (#124) holds two different kinds of row — what
// the agent opened, and the conversation's settings — so the menu learned
// groups: each headed by what it holds. A menu a screen reader can tell
// apart is a menu the keyboard has to reach.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { groupedMenuButtonMarkup, menuButtonMarkup, mountMenuIfChanged, mountSplitMenu, splitButtonMarkup } from "../src/core/splitButton.js";
import { motionBeat } from "./motionRecorder.js";

const SHELLS = { id: "shells", label: "Shells", description: "1 running" };
const GROUPS = [
  { id: "show", label: "Show", options: [SHELLS, { id: "checklist", label: "Checklist", description: "1/3 completed" }] },
  {
    id: "detail",
    label: "Detail",
    options: [
      { id: "detail:all", label: "All", description: "Everything", selected: true },
      { id: "detail:agent", label: "Agent only", description: "Less", selected: false },
    ],
  },
];

const switchMarkup = (activity, otherAgents, disabled = false) => groupedMenuButtonMarkup("⋮", [
  GROUPS[0],
  { id: "detail", label: "Detail", options: [
    { id: "detail:activity", label: "Activity", switch: true, selected: activity, disabled },
    { id: "detail:other-agents", label: "Other agent messages", switch: true, selected: otherAgents },
  ] },
], { title: "Conversation menu", icon: true });

const keydown = (target, key) => {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event;
};

describe("groupedMenuButtonMarkup", () => {
  const mounted = () => {
    document.body.innerHTML = groupedMenuButtonMarkup("⋮", GROUPS, { title: "Conversation menu", icon: true });
    return document.body;
  };

  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("writes one labelled group per section, in order, with its rows inside", () => {
    const host = mounted();
    const groups = [...host.querySelectorAll('.splitmenu > [role="group"]')];

    expect(host.querySelector(".splitmenu").getAttribute("role")).toBe("menu");
    expect(host.querySelector(".splitmenu").getAttribute("aria-label")).toBe("Conversation menu");
    expect(groups.map((group) => group.getAttribute("aria-label"))).toEqual(["Show", "Detail"]);
    expect(groups.map((group) => group.dataset.group)).toEqual(["show", "detail"]);
    expect(groups.map((group) => [...group.querySelectorAll(".mi")].map((row) => row.dataset.action))).toEqual([
      ["shells", "checklist"],
      ["detail:all", "detail:agent"],
    ]);
  });

  it("heads each group with its name, once for the eye and once for the reader", () => {
    const host = mounted();
    const titles = [...host.querySelectorAll(".menu-group-title")];

    expect(titles.map((title) => title.textContent)).toEqual(["Show", "Detail"]);
    // The group carries the name (aria-label), so the visible heading is not
    // read a second time.
    expect(titles.every((title) => title.getAttribute("aria-hidden") === "true")).toBe(true);
  });

  it("gives a row that carries an answer radio semantics, and the rest plain item semantics", () => {
    const host = mounted();
    const row = (action) => host.querySelector(`.mi[data-action="${action}"]`);

    expect(row("shells").getAttribute("role")).toBe("menuitem");
    expect(row("shells").hasAttribute("aria-checked")).toBe(false);
    expect(row("detail:all").getAttribute("role")).toBe("menuitemradio");
    expect(row("detail:all").getAttribute("aria-checked")).toBe("true");
    expect(row("detail:all").classList.contains("on")).toBe(true);
    expect(row("detail:agent").getAttribute("aria-checked")).toBe("false");
    expect(row("detail:agent").classList.contains("on")).toBe(false);
    expect([...host.querySelectorAll(".mi")].every((each) => each.getAttribute("tabindex") === "-1")).toBe(true);
  });

  it("exposes the independent settings as switches with a stable label", () => {
    document.body.innerHTML = switchMarkup(true, false);
    const switches = [...document.querySelectorAll('button[role="switch"]')];

    expect(switches.map((row) => row.textContent)).toEqual(["Activity", "Other agent messages"]);
    expect(switches.map((row) => row.getAttribute("aria-checked"))).toEqual(["true", "false"]);
    expect(switches.map((row) => row.tabIndex)).toEqual([-1, -1]);
  });

  it("says the opener holds a menu, and that it is shut", () => {
    const host = mounted();
    const caret = host.querySelector(".caret");

    expect(caret.getAttribute("aria-haspopup")).toBe("menu");
    expect(caret.getAttribute("aria-expanded")).toBe("false");
  });

  it("escapes a group's label", () => {
    const html = groupedMenuButtonMarkup("⋮", [{ id: "x", label: "<b>Show</b>", options: [SHELLS] }]);
    expect(html).not.toContain("<b>Show</b>");
    expect(html).toContain("&lt;b&gt;Show&lt;/b&gt;");
  });
});

describe("a flat menu's rows", () => {
  it("are plain items unless they carry an answer", () => {
    document.body.innerHTML = menuButtonMarkup("Model", [
      { id: "opus", label: "Opus", description: "", selected: true },
      { id: "sonnet", label: "Sonnet", description: "", selected: false },
    ]);
    const rows = [...document.querySelectorAll(".mi")];
    expect(rows.map((row) => row.getAttribute("role"))).toEqual(["menuitemradio", "menuitemradio"]);
    expect(rows.map((row) => row.getAttribute("aria-checked"))).toEqual(["true", "false"]);
    expect(document.querySelector(".splitmenu").getAttribute("role")).toBe("menu");

    document.body.innerHTML = menuButtonMarkup("Ask", [SHELLS]);
    expect(document.querySelector(".mi").getAttribute("role")).toBe("menuitem");
    document.body.innerHTML = "";
  });
});

describe("driving a split menu from the keyboard", () => {
  let onChoose;
  let container;
  let caret;
  let menu;
  const rows = () => [...menu.querySelectorAll(".mi")];
  const focused = () => document.activeElement?.dataset.action;

  beforeEach(() => {
    onChoose = vi.fn();
    document.body.innerHTML = "";
    container = document.createElement("div");
    container.innerHTML = groupedMenuButtonMarkup("⋮", GROUPS, { title: "Conversation menu", icon: true });
    document.body.appendChild(container);
    mountSplitMenu(container, { onChoose });
    caret = container.querySelector(".caret");
    menu = container.querySelector(".splitmenu");
    caret.focus();
  });

  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("opens on ArrowDown with the first row focused, and on ArrowUp with the last", () => {
    expect(keydown(caret, "ArrowDown").defaultPrevented).toBe(true);

    expect(menu.hidden).toBe(false);
    expect(caret.getAttribute("aria-expanded")).toBe("true");
    expect(focused()).toBe("shells");

    keydown(menu, "Escape");
    keydown(caret, "ArrowUp");
    expect(focused()).toBe("detail:agent");
  });

  it("walks the rows with the arrows, wrapping at both ends, and jumps with Home and End", () => {
    keydown(caret, "ArrowDown");

    keydown(menu, "ArrowDown");
    expect(focused()).toBe("checklist");
    keydown(menu, "ArrowDown");
    keydown(menu, "ArrowDown");
    expect(focused()).toBe("detail:agent");
    keydown(menu, "ArrowDown");
    expect(focused()).toBe("shells");
    keydown(menu, "ArrowUp");
    expect(focused()).toBe("detail:agent");
    keydown(menu, "Home");
    expect(focused()).toBe("shells");
    keydown(menu, "End");
    expect(focused()).toBe("detail:agent");
  });

  it("chooses the focused row on Enter, shuts, and hands focus back to the opener", async () => {
    keydown(caret, "ArrowDown");
    keydown(menu, "ArrowDown");

    const event = keydown(menu, "Enter");
    await motionBeat();

    expect(event.defaultPrevented).toBe(true);
    expect(onChoose).toHaveBeenCalledWith("checklist");
    expect(menu.hidden).toBe(true);
    expect(caret.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(caret);
  });

  it("chooses on Space as well", () => {
    keydown(caret, "ArrowDown");

    keydown(menu, " ");

    expect(onChoose).toHaveBeenCalledWith("shells");
  });

  it("shuts on Escape without choosing, focus back on the opener", async () => {
    keydown(caret, "ArrowDown");

    keydown(menu, "Escape");
    await motionBeat();

    expect(onChoose).not.toHaveBeenCalled();
    expect(menu.hidden).toBe(true);
    expect(document.activeElement).toBe(caret);
  });

  it("shuts on Escape pressed on the opener while it is open", async () => {
    caret.click();
    expect(menu.hidden).toBe(false);

    keydown(caret, "Escape");
    await motionBeat();

    expect(menu.hidden).toBe(true);
  });

  it("shuts when focus leaves it for somewhere outside", async () => {
    const elsewhere = document.createElement("button");
    document.body.appendChild(elsewhere);
    keydown(caret, "ArrowDown");

    elsewhere.focus();
    await motionBeat();

    expect(menu.hidden).toBe(true);
    expect(onChoose).not.toHaveBeenCalled();
  });

  it("stays open while focus moves between its own rows and its opener", async () => {
    keydown(caret, "ArrowDown");

    rows()[1].focus();
    caret.focus();
    await motionBeat();

    expect(menu.hidden).toBe(false);
  });

  it("keeps the opener's expanded state in step with a pointer too", async () => {
    caret.click();
    expect(caret.getAttribute("aria-expanded")).toBe("true");

    rows()[0].click();
    await motionBeat();

    expect(caret.getAttribute("aria-expanded")).toBe("false");
    expect(onChoose).toHaveBeenCalledWith("shells");
  });
});

describe("mountMenuIfChanged", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  const markupAt = (level) => groupedMenuButtonMarkup("⋮", [
    { id: "detail", label: "Detail", options: [
      { id: "detail:all", label: "All", description: "", selected: level === "all" },
      { id: "detail:agent", label: "Agent only", description: "", selected: level === "agent" },
    ] },
  ], { title: "Conversation menu", icon: true });

  it("toggles switches by keyboard and click, keeping the menu and its focus through each repaint", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const settings = { "detail:activity": true, "detail:other-agents": false };
    const onChoose = vi.fn((action) => {
      settings[action] = !settings[action];
      paint();
    });
    const paint = () => mountMenuIfChanged(container, switchMarkup(...Object.values(settings)), { onChoose });
    paint();
    const caret = container.querySelector(".caret");
    const menu = container.querySelector(".splitmenu");
    const [activity, otherAgents] = menu.querySelectorAll('[data-group="detail"] .mi');
    keydown(caret, "ArrowUp");

    expect(document.activeElement).toBe(otherAgents);
    expect(keydown(otherAgents, " ").defaultPrevented).toBe(true);
    expect(caret.getAttribute("aria-expanded")).toBe("true");
    expect(otherAgents.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(otherAgents);
    activity.querySelector(".mt").click();
    expect(activity.getAttribute("aria-checked")).toBe("false");
    expect(document.activeElement).toBe(activity);
    expect(keydown(activity, "Enter").defaultPrevented).toBe(true);
    expect(activity.getAttribute("aria-checked")).toBe("true");
    await motionBeat();

    expect(onChoose.mock.calls).toEqual([["detail:other-agents"], ["detail:activity"], ["detail:activity"]]);
    expect(container.querySelector(".splitmenu")).toBe(menu);
    expect(menu.hidden).toBe(false);
    expect(caret.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(activity);
    keydown(activity, "Escape");
    await motionBeat();
    expect(menu.hidden).toBe(true);
    expect(document.activeElement).toBe(caret);
  });

  it("leaves an unavailable switch off when pressed", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const onChoose = vi.fn();
    mountMenuIfChanged(container, switchMarkup(false, false, true), { onChoose });
    const caret = container.querySelector(".caret");
    keydown(caret, "ArrowUp");
    keydown(document.activeElement, "ArrowUp");
    const activity = document.activeElement;

    expect(activity.dataset.action).toBe("detail:activity");
    expect(activity.getAttribute("aria-disabled")).toBe("true");
    activity.click();
    keydown(activity, " ");
    expect(onChoose).not.toHaveBeenCalled();
    expect(activity.getAttribute("aria-checked")).toBe("false");
    expect(caret.getAttribute("aria-expanded")).toBe("true");
    keydown(activity, "Escape");
  });

  it("patches selected marks and labels on the live rows without reopening or moving focus", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const onChoose = vi.fn();
    const close = mountMenuIfChanged(container, markupAt("all"), { onChoose });
    const caret = container.querySelector(".caret");
    keydown(caret, "ArrowDown");
    await motionBeat();
    const menu = container.querySelector(".splitmenu");
    const row = document.activeElement;
    menu.scrollTop = 25;
    const records = [];
    const observer = new MutationObserver((mutations) => records.push(...mutations));
    observer.observe(container, { attributes: true, subtree: true, childList: true });
    const next = markupAt("agent").replace("Agent only", "Agent activity")
      .replace('<span class="md"></span>', '<span class="md">All events</span>')
      .replace('aria-haspopup="menu"', 'disabled aria-haspopup="menu"');
    expect(mountMenuIfChanged(container, next, { onChoose })).toBe(close);
    await motionBeat();
    observer.disconnect();
    expect(container.querySelector(".splitmenu")).toBe(menu);
    expect(document.activeElement).toBe(row);
    expect(menu.scrollTop).toBe(25);
    expect(caret.getAttribute("aria-expanded")).toBe("true");
    expect(records.filter((record) => ["hidden", "aria-expanded"].includes(record.attributeName))).toEqual([]);
    expect(row.getAttribute("aria-checked")).toBe("false");
    expect(row.classList.contains("on")).toBe(false);
    expect(row.querySelector(".md").textContent).toBe("All events");
    expect(caret.disabled).toBe(true);
    const selected = container.querySelector('[data-action="detail:agent"]');
    expect(selected.getAttribute("aria-checked")).toBe("true");
    expect(selected.querySelector(".mt").textContent).toBe("Agent activity");
    selected.click();
    expect(onChoose).toHaveBeenCalledExactlyOnceWith("detail:agent");
  });

  it("replaces a closed menu and wires its new contents", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const onChoose = vi.fn();
    mountMenuIfChanged(container, markupAt("all"), { onChoose });
    const menu = container.querySelector(".splitmenu");
    mountMenuIfChanged(container, markupAt("agent"), { onChoose });
    expect(container.querySelector(".splitmenu")).not.toBe(menu);
    expect(container.querySelector(".splitmenu").hidden).toBe(true);
    keydown(container.querySelector(".caret"), "ArrowDown");
    container.querySelector('[data-action="detail:agent"]').click();
    expect(onChoose).toHaveBeenCalledExactlyOnceWith("detail:agent");
  });

  const structuralMarkup = (actions) => groupedMenuButtonMarkup("⋮", [
    { id: "show", label: "Show", options: actions.map((id) => ({ id, label: id, description: "" })) },
  ]);

  async function openRows(actions, focusIndex = 0) {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const onChoose = vi.fn();
    mountMenuIfChanged(container, structuralMarkup(actions), { onChoose });
    keydown(container.querySelector(".caret"), "ArrowDown");
    for (let index = 0; index < focusIndex; index += 1) keydown(document.activeElement, "ArrowDown");
    await motionBeat();
    const menu = container.querySelector(".splitmenu");
    const group = menu.querySelector(".menu-group");
    const rows = [...menu.querySelectorAll(".mi")];
    const records = [];
    const observer = new MutationObserver((mutations) => records.push(...mutations));
    observer.observe(container, { subtree: true, attributes: true, childList: true });
    return { container, onChoose, menu, group, rows, records, observer };
  }

  async function expectStillOpen({ container, menu, group, records, observer }) {
    await motionBeat();
    observer.disconnect();
    expect(container.querySelector(".splitmenu")).toBe(menu);
    expect(container.querySelector(".menu-group")).toBe(group);
    expect(menu.hidden).toBe(false);
    expect(container.querySelector(".caret").getAttribute("aria-expanded")).toBe("true");
    expect(records.filter((record) => ["hidden", "aria-expanded"].includes(record.attributeName))).toEqual([]);
    expect(records.some((record) => [...record.removedNodes].some((node) => node === menu || node.contains(menu)))).toBe(false);
  }

  it("inserts only a new row in an open menu and wires its click", async () => {
    const mounted = await openRows(["shells", "agents"], 1);
    const { container, onChoose, rows } = mounted;
    const blur = vi.fn();
    rows[1].addEventListener("blur", blur);
    mountMenuIfChanged(container, structuralMarkup(["shells", "tasks", "agents"]), { onChoose });
    await expectStillOpen(mounted);
    const updated = [...container.querySelectorAll(".mi")];
    expect(updated[0]).toBe(rows[0]);
    expect(updated[2]).toBe(rows[1]);
    expect(document.activeElement).toBe(rows[1]);
    expect(blur).not.toHaveBeenCalled();
    updated[1].click();
    expect(onChoose).toHaveBeenCalledExactlyOnceWith("tasks");
  });

  it("removes only a retired row without disturbing the focused surviving row", async () => {
    const mounted = await openRows(["shells", "tasks", "agents"], 2);
    const { container, onChoose, rows } = mounted;
    mountMenuIfChanged(container, structuralMarkup(["shells", "agents"]), { onChoose });
    await expectStillOpen(mounted);
    expect([...container.querySelectorAll(".mi")]).toEqual([rows[0], rows[2]]);
    expect(rows[1].isConnected).toBe(false);
    expect(document.activeElement).toBe(rows[2]);
    const removedRows = mounted.records.flatMap((record) => [...record.removedNodes]).filter((node) => rows.includes(node));
    expect(removedRows).toEqual([rows[1]]);
  });

  it("moves focus to the nearest surviving row when the focused row is removed", async () => {
    const mounted = await openRows(["shells", "tasks", "agents"], 1);
    const { container, onChoose, rows } = mounted;
    mountMenuIfChanged(container, structuralMarkup(["shells", "agents"]), { onChoose });
    await expectStillOpen(mounted);
    expect([...container.querySelectorAll(".mi")]).toEqual([rows[0], rows[2]]);
    expect(document.activeElement).toBe(rows[2]);
    expect(onChoose).not.toHaveBeenCalled();
    keydown(rows[2], "Enter");
    expect(onChoose).toHaveBeenCalledExactlyOnceWith("agents");
  });

  it("reorders surviving rows around the focused node without a focus hop", async () => {
    const mounted = await openRows(["shells", "tasks", "agents"], 1);
    const { container, onChoose, rows } = mounted;
    const blur = vi.fn();
    rows[1].addEventListener("blur", blur);
    mountMenuIfChanged(container, structuralMarkup(["tasks", "agents", "shells"]), { onChoose });
    await expectStillOpen(mounted);
    expect([...container.querySelectorAll(".mi")]).toEqual([rows[1], rows[2], rows[0]]);
    expect(document.activeElement).toBe(rows[1]);
    expect(blur).not.toHaveBeenCalled();
  });

  it("keeps the primary button and caret distinct when a split button is patched", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const markup = (label) => splitButtonMarkup([{ id: "a", label }, { id: "b", label: "B" }]);
    const onChoose = vi.fn();
    mountMenuIfChanged(container, markup("A"), { onChoose });
    const primary = container.querySelector('[data-action="a"]');
    const caret = container.querySelector(".caret");
    keydown(caret, "ArrowDown");
    const menu = container.querySelector(".splitmenu");
    const row = document.activeElement;
    await motionBeat();
    mountMenuIfChanged(container, markup("A new"), { onChoose });
    expect(container.querySelectorAll("button")).toHaveLength(2);
    expect(container.querySelector('[data-action="a"]')).toBe(primary);
    expect(primary.textContent).toBe("A new");
    expect(container.querySelector(".caret")).toBe(caret);
    expect(caret.getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelector(".splitmenu")).toBe(menu);
    expect(document.activeElement).toBe(row);
    caret.click();
    expect(caret.getAttribute("aria-expanded")).toBe("false");
  });

  it("keeps all nodes when repeated row keys appear in legacy markup", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const markup = (description) => menuButtonMarkup("Menu", [
      { id: "same", label: "First", description }, { id: "same", label: "Second", description },
    ]);
    const onChoose = vi.fn();
    mountMenuIfChanged(container, markup("Before"), { onChoose });
    keydown(container.querySelector(".caret"), "ArrowDown");
    const rows = [...container.querySelectorAll(".mi")];
    await motionBeat();
    mountMenuIfChanged(container, markup("After"), { onChoose });
    expect([...container.querySelectorAll(".mi")]).toEqual(rows);
    expect(rows.map((row) => row.querySelector(".mt").textContent)).toEqual(["First", "Second"]);
    expect(rows.map((row) => row.querySelector(".md").textContent)).toEqual(["After", "After"]);
    expect(document.activeElement).toBe(rows[0]);
  });

  it("hands focus to the new opener when the old one had it", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    mountMenuIfChanged(container, markupAt("all"), { onChoose: () => {} });
    container.querySelector(".caret").focus();

    mountMenuIfChanged(container, markupAt("agent"), { onChoose: () => {} });

    expect(document.activeElement).toBe(container.querySelector(".caret"));
    expect(container.querySelector('.mi[data-action="detail:agent"]').getAttribute("aria-checked")).toBe("true");
  });

  it("leaves focus alone when it was somewhere else", () => {
    const container = document.createElement("div");
    const elsewhere = document.createElement("button");
    document.body.append(container, elsewhere);
    mountMenuIfChanged(container, markupAt("all"), { onChoose: () => {} });
    elsewhere.focus();

    mountMenuIfChanged(container, markupAt("agent"), { onChoose: () => {} });

    expect(document.activeElement).toBe(elsewhere);
  });
});

describe("keeping the row the keys land on in sight", () => {
  // jsdom lays nothing out, so the menu's geometry is stood in: four rows of
  // 40px in a menu that shows 100px of them and scrolls the rest, the second
  // group's heading standing 10px above its first row. The real browser
  // check is test/browser/chatMenuKeyboardLayout.test.js.
  const ROW_HEIGHT = 40;
  let caret;
  let menu;
  const stand = (element, properties) => {
    for (const [name, value] of Object.entries(properties)) {
      Object.defineProperty(element, name, { value, writable: true, configurable: true });
    }
  };

  beforeEach(() => {
    document.body.innerHTML = "";
    const container = document.createElement("div");
    container.innerHTML = groupedMenuButtonMarkup("⋮", GROUPS, { title: "Conversation menu", icon: true });
    document.body.appendChild(container);
    mountSplitMenu(container, { onChoose: vi.fn() });
    caret = container.querySelector(".caret");
    menu = container.querySelector(".splitmenu");
    stand(menu, { clientHeight: 100, scrollTop: 0 });
    menu.querySelectorAll(".mi").forEach((row, index) => {
      stand(row, { offsetParent: menu, offsetTop: index * ROW_HEIGHT, offsetHeight: ROW_HEIGHT });
    });
    const [show, detail] = menu.querySelectorAll(".menu-group");
    stand(show, { offsetParent: menu, offsetTop: 0 });
    stand(detail, { offsetParent: menu, offsetTop: 2 * ROW_HEIGHT - 10 });
    caret.focus();
  });

  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("scrolls the menu down to a row past its bottom edge, and back up to one above its top", () => {
    keydown(caret, "ArrowUp"); // opens on the last row: 120–160, past a 100px window
    expect(menu.scrollTop).toBe(60);
    keydown(menu, "Home");
    expect(menu.scrollTop).toBe(0);
    keydown(menu, "End");
    expect(menu.scrollTop).toBe(60);
  });

  it("leaves the menu where it is for a row already in sight", () => {
    keydown(caret, "ArrowDown");
    keydown(menu, "ArrowDown"); // 40–80, inside 0–100
    expect(menu.scrollTop).toBe(0);
    keydown(menu, "ArrowDown"); // 80–120: 20px past the bottom
    expect(menu.scrollTop).toBe(20);
    keydown(menu, "ArrowUp"); // 40–80, inside 20–120
    expect(menu.scrollTop).toBe(20);
  });

  it("brings a group's heading in with its first row", () => {
    keydown(caret, "ArrowUp"); // the last row, at the bottom: scrolled to 60
    menu.scrollTop = 75; // the reader scrolled the Detail heading (70–80) out of the top
    keydown(menu, "ArrowUp"); // Detail's first row, 80–120: in sight, its heading not
    expect(menu.scrollTop).toBe(70);
  });
});
