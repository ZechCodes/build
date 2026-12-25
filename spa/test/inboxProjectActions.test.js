// @vitest-environment jsdom
// A project's heading in the grouped Inbox (#639): its name, its device, two
// buttons and the number of its rows, or one bubble for them all
// while it is folded (#647).
import { beforeEach, expect, it, vi } from "vitest";
import { closeInboxRowActions, renderInboxGroups } from "../src/core/inboxGroupView.js";

const ID = "project:dev-1/p1";
const row = { kind: "chat", key: "a", name: "Agent", project: "Build" };
const DONE = { id: "done", label: "Done", icon: "<svg></svg>", confirm: "Mark done", disabled: false, description: "" };
let list, model, agent, open;

const section = () => list.querySelector(`[data-inbox-group="${ID}"]`);
const heading = () => section().querySelector(".conversation-heading");
const button = (action) => section().querySelector(`:scope > [data-row-actions] > [data-project-action="${action}"]`);
const shown = () => [...list.querySelectorAll("[data-actions-shown]")];
const count = () => heading().querySelector(".conversation-group-count");
const bubble = () => heading().querySelector(".conversation-heading-bubble");
const draw = (more = {}) => renderInboxGroups(list, Object.assign(model, more));

beforeEach(() => {
  document.body.innerHTML = '<div id="inbox-list"></div>';
  list = document.querySelector("#inbox-list");
  agent = vi.fn();
  open = vi.fn();
  model = { groups: { [ID]: [row] }, hiddenUnread: 0, expanded: new Set([ID]),
    metadata: new Map([[ID, { projectKey: "dev-1/p1", label: "Build", actions: true }]]),
    projectActions: { agent, open }, rowActions: { optionsFor: () => [DONE], onChoose: vi.fn() },
    onToggle: vi.fn(), onOpen: vi.fn(), onClear: vi.fn(), renderTask: (_, render) => render() };
  draw();
});

it("draws the name and chevron, with no tile, dot or menu", () => {
  expect(heading().querySelector("b").textContent).toBe("Build");
  expect(heading().querySelectorAll("svg")).toHaveLength(1);
  expect(heading().querySelector(".lucide-chevron-right")).not.toBeNull();
  expect(heading().getAttribute("aria-label")).toBe("Build, 1 conversation");
  expect(section().querySelector(".identity-badge, [aria-haspopup]")).toBeNull();
  expect(heading().querySelectorAll("button, a, [tabindex]")).toHaveLength(0);
});

it.each([["agent", "New agent", "New agent in Build"], ["open", "Open project", "Open project Build"]])(
  "offers %s by icon, tooltip and name, and hands it the project without folding", (action, tip, name) => {
    expect([button(action).title, button(action).getAttribute("aria-label"), button(action).textContent.trim()]).toEqual([tip, name, ""]);
    button(action).click();
    const [asked, other] = action === "agent" ? [agent, open] : [open, agent];
    expect(asked).toHaveBeenCalledExactlyOnceWith("dev-1/p1", button(action));
    expect(other).not.toHaveBeenCalled();
    expect(model.onToggle).not.toHaveBeenCalled();
  });

it("names its buttons again when the cached project is renamed, keeping the same nodes", () => {
  const before = button("agent");
  draw({ metadata: new Map([[ID, { projectKey: "dev-1/p1", label: "Forge", actions: true }]]) });
  expect(button("agent")).toBe(before);
  expect(before.getAttribute("aria-label")).toBe("New agent in Forge");
});

it("offers no buttons for a project that is missing from the cache", () => {
  draw({ metadata: new Map([[ID, { projectKey: "dev-1/p1", label: "Build" }]]) });
  expect(section().querySelector(":scope > [data-row-actions]")).toBeNull();
});

it.each([[0, "0"], [3, "3"], [120, "99+"]])("counts %i rows, folded or not", (rows, mark) => {
  const groups = { [ID]: Array.from({ length: rows }, (_, index) => ({ ...row, key: `a${index}` })) };
  for (const expanded of [new Set([ID]), new Set()]) {
    draw({ groups, expanded });
    expect([count().hidden, count().textContent]).toEqual([false, mark]);
    expect(heading().getAttribute("aria-label")).toBe(`Build, ${rows} conversations`);
  }
});

it("puts a bubble in the count's place only when it is given one", () => {
  expect(bubble().hidden).toBe(true);
  draw({ expanded: new Set(), headingAlerts: new Map([[ID, { asks: 0, updates: 0, unread: 4 }]]) });
  expect([bubble().hidden, bubble().textContent, count().hidden]).toEqual([false, "4", true]);
  expect(heading().getAttribute("aria-label")).toMatch(/^Build, 1 conversation, 4 unread/);
  draw({ expanded: new Set([ID]), headingAlerts: new Map() });
  expect([bubble().hidden, bubble().textContent, count().hidden]).toEqual([true, "", false]);
});

it("shows the buttons of one row or project at a time, and none once the pane hides", () => {
  section().querySelector('[data-row-action="done"]').click();
  expect(shown().map((element) => element.dataset.key)).toEqual(["a"]);
  const over = new MouseEvent("pointerover", { bubbles: true, clientX: 5, clientY: 5 });
  section().querySelector('[data-row-action="cancel"]').click();
  heading().dispatchEvent(over);
  expect(shown()).toEqual([section()]);
  closeInboxRowActions(list);
  expect(shown()).toEqual([]);
});
