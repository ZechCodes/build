// @vitest-environment jsdom
// The task page's sub-task pieces as HTML (#1228): the section's lists and
// rows, the parent breadcrumb, where the reviews row goes, and the `#N` a
// sub-task timeline sentence links.
import { describe, expect, it } from "vitest";
import {
  isReviewChild, parentBreadcrumbHtml, subtaskLists, subtaskRowHtml, subtaskSheetHtml, subtaskStripHtml,
} from "../src/core/taskSubtaskSectionRender.js";
import { taskPageParts } from "../src/core/trackerTaskRender.js";

const place = { deviceId: "d1", projectId: "p1" };
const columns = [{ id: "todo", name: "To do" }, { id: "done", name: "Done" }];
const child = (id, number, extra = {}) => ({ id, number, title: `Child ${number}`, state: "open", status: "todo", ...extra });
const host = (html) => {
  const div = document.createElement("div");
  div.innerHTML = html;
  return div;
};

describe("subtaskLists", () => {
  it("splits steps into required and later, leaving reviews to the reviews row", () => {
    const children = [
      child("a", 2),
      child("b", 3, { later: true }),
      child("c", 4, { review_summary: { status: "open" } }),
      child("d", 5, { legacy_review: true }),
      child("e", 6, { labels: ["review"] }),
    ];
    const { open, done, closed, later } = subtaskLists([...children, child("f", 7, { status: "done" }),
      child("g", 8, { state: "closed" }), child("h", 9, { later: true, status: "done" })]);
    expect(open.map((task) => task.id)).toEqual(["a", "e"]);
    expect(done.map((task) => task.id)).toEqual(["f"]);
    expect(closed.map((task) => task.id)).toEqual(["g"]);
    expect(later.map((task) => task.id)).toEqual(["b", "h"]);
    expect(isReviewChild(children[2])).toBe(true);
    expect(isReviewChild(children[4])).toBe(false);
  });
});

describe("subtaskRowHtml", () => {
  it("links the child and offers Mark later and Detach on a required row", () => {
    const row = host(subtaskRowHtml(child("a", 2), { place, columns, list: "required" })).firstElementChild;
    expect(row.dataset.subtaskRow).toBe("a");
    expect(row.querySelector("a").getAttribute("href")).toContain("a");
    expect(row.querySelector("a").textContent).toContain("Child 2");
    expect([...row.querySelectorAll("[data-subtask-place]")].map((button) => button.dataset.subtaskPlace)).toEqual(["later", "detach"]);
  });

  it("offers Promote and Detach on a later row, disabled while it is moving", () => {
    const row = host(subtaskRowHtml(child("b", 3, { later: true }), { place, columns, list: "later", pending: true })).firstElementChild;
    const buttons = [...row.querySelectorAll("[data-subtask-place]")];
    expect(buttons.map((button) => button.dataset.subtaskPlace)).toEqual(["promote", "detach"]);
    expect(buttons.every((button) => button.disabled)).toBe(true);
  });

  it("escapes the title", () => {
    const html = subtaskRowHtml(child("a", 2, { title: "<b>x</b>" }), { place, columns, list: "required" });
    expect(html).not.toContain("<b>x</b>");
  });

  it("keeps an ask's own unread beside its reason and shows unread from its children on the link", () => {
    const ask = { labels: ["Mentioned you"], hasRequest: true, preview: "Can you confirm?" };
    const row = host(subtaskRowHtml(child("a", 2), {
      place, columns, list: "required", ask, unread: { own: 1, total: 3 },
    })).firstElementChild;
    expect(row.querySelector(".task-subtask-ask-context .subtask-ask-reason").textContent).toBe("Mentioned you · Can you confirm?");
    expect(row.querySelector(".task-subtask-ask-context .task-unread").textContent).toBe("1 unread");
    expect(row.querySelector("a .task-unread").textContent).toBe("2");
  });

  it("shows a finished child's own unread on its row", () => {
    const row = host(subtaskRowHtml(child("a", 2, { status: "done" }), {
      place, columns, list: "required", unread: { own: 3, total: 0, finished: true },
    })).firstElementChild;
    expect(row.querySelector("[data-subtask-own-unread] .task-unread").title).toBe("3 unread on this finished task");
    expect(row.querySelector("[data-subtask-rollup-unread]")).toBeNull();
  });
});

describe("the strip and sheet frames", () => {
  it("keeps the collapsed strip and dialog controls in their own frames", () => {
    const strip = host(subtaskStripHtml()).firstElementChild;
    expect(strip.querySelector("[data-subtasks-show]").textContent).toBe("Show all");
    expect(strip.querySelector("[data-subtask-add]")).toBeNull();
    const sheet = host(subtaskSheetHtml()).firstElementChild;
    expect(sheet.getAttribute("role")).toBe("dialog");
    expect([...sheet.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent.trim())).toEqual(["Open 0", "Done 0", "Closed 0", "Later 0"]);
    expect(sheet.querySelector("[data-subtasks-reviews]")).not.toBeNull();
    expect(sheet.querySelector("form[data-subtask-add] input[data-subtask-title]")).not.toBeNull();
    expect(sheet.querySelector("[data-subtask-submit]").textContent).toBe("Add sub-task");
  });
});

describe("parentBreadcrumbHtml", () => {
  const task = child("s", 9, { parent: { id: "p", number: 4, title: "Parent <one>", status: "todo" } });

  it("names the parent when the bridge says it has sub-tasks", () => {
    const nav = host(parentBreadcrumbHtml(task, { ...place, subtaskSupport: { subtasks: true } })).firstElementChild;
    expect(nav.querySelector("a").textContent).toContain("Parent <one>");
    expect(nav.querySelector("a").getAttribute("href")).toContain("p");
  });

  it("says nothing without the capability or a parent", () => {
    expect(parentBreadcrumbHtml(task, { ...place, subtaskSupport: {} })).toBe("");
    expect(parentBreadcrumbHtml(task, place)).toBe("");
    expect(parentBreadcrumbHtml(child("s", 9), { ...place, subtaskSupport: { subtasks: true } })).toBe("");
  });
});

describe("taskPageParts with sub-tasks", () => {
  const base = { ...place, rows: [], links: [], columns, draft: "", busy: false, sending: false, forTask: true };
  const reviewed = child("t", 1, {
    linked_reviews: [{ task_id: "r", number: 7, status: "open" }],
    parent: { id: "p", number: 4, title: "Parent", status: "todo" },
  });
  const names = (parts) => parts.main.map((part) => part.name);
  const head = (parts) => parts.main.find((part) => part.name === "head").html;

  it("is unchanged against a bridge without sub-tasks", () => {
    const parts = taskPageParts(reviewed, base);
    expect(names(parts)).not.toContain("subtasks");
    expect(head(parts)).not.toContain("task-page-breadcrumb");
  });

  it("adds the section after the attachments and the breadcrumb at the head", () => {
    const parts = taskPageParts(reviewed, { ...base, subtaskSupport: { subtasks: true } });
    expect(names(parts)).toEqual(["head", "body", "attachments", "subtasks", "review", "timeline"]);
    expect(parts.main.find((part) => part.name === "subtasks").key).toBe("subtasks");
    expect(head(parts)).toContain("task-page-breadcrumb");
  });

  it("keeps the reviews row in the head with or without sub-tasks", () => {
    const without = head(taskPageParts(reviewed, base));
    const withSupport = head(taskPageParts(reviewed, { ...base, subtaskSupport: { subtasks: true } }));
    expect(without).toContain("#7");
    expect(withSupport).toContain("#7");
  });

  it("keeps the workspace review request in the head with sub-task support", () => {
    const context = {
      ...base,
      subtaskSupport: { subtasks: true },
      links: [{ kind: "workspace", label: "Review workspace",
        route: { name: "workspace", ...place, workspaceId: "w1" } }],
    };
    expect(host(head(taskPageParts(child("t", 1), context))).querySelector("[data-task-request-review]").getAttribute("aria-label"))
      .toBe("Request review from @Review workspace");
  });
});

describe("sub-task timeline rows", () => {
  const event = (kind, payload) => ({ key: `e:${kind}`, type: "event", kind, payload, actor: { kind: "build" }, at: "2026-11-30T00:00:00Z" });
  const rowHtml = (task, row, extra = {}) => taskPageParts(task, { ...place, rows: [row], links: [], columns, draft: "", forTask: true, ...extra }).timeline
    .map((part) => part.html).join("");

  it("links the child a parent's event names", () => {
    const row = host(rowHtml(child("t", 1), event("subtask_added", { task_id: "c9", number: 9, later: true })));
    const link = row.querySelector(".task-event-text a.task-event-task");
    expect(link.textContent).toBe("#9");
    expect(link.getAttribute("href")).toContain("c9");
    expect(row.querySelector(".task-event-text").textContent.trim()).toBe("#9 added as subtask for later");
  });

  it("draws nearby additions as one row that links each child", () => {
    const added = (number) => ({ ...event("subtask_added", { task_id: `c${number}`, number, later: false }), key: `te-${number}` });
    const rowsHtml = (rows, extra) => host(taskPageParts(child("t", 1), { ...place, links: [], columns, draft: "", forTask: true, rows, ...extra })
      .timeline.map((part) => part.html).join(""));
    const [row, ...rest] = rowsHtml([added(1), added(2), added(3)]).children;
    expect(rest).toEqual([]);
    expect(row.querySelector(".task-event-text").textContent.trim()).toBe("#1, #2, and #3 added as subtasks");
    expect([...row.querySelectorAll("a.task-event-task")].map((link) => link.getAttribute("href").split("/").at(-1))).toEqual(["c1", "c2", "c3"]);
    expect(row.querySelectorAll(".task-when")).toHaveLength(1);
    expect(row.dataset.rowKeys).toBe("te-1 te-2 te-3");
    const split = rowsHtml([added(1), added(2)], { unreadFrom: "2" });
    expect([...split.children].map((line) => line.classList.contains("task-unread-line"))).toEqual([false, true, false]);
  });

  it("never joins additions across a review revision divider", () => {
    const added = (number, at) => ({ ...event("subtask_added", { task_id: `c${number}`, number }), key: `te-${number}`, at });
    const parts = taskPageParts(child("t", 1, { review_summary: { status: "open" } }), {
      ...place, links: [], columns, draft: "", reviewSupport: { reject: true },
      reviewSnapshots: [{ id: "s1", number: 1, created_at: "2026-11-30T00:00:00Z" }, { id: "s2", number: 2, created_at: "2026-11-30T00:00:30Z" }],
      rows: [added(1, "2026-11-30T00:00:10Z"), added(2, "2026-11-30T00:00:40Z")],
    }).timeline;
    expect(parts.map((part) => part.name)).toEqual(["revision:s1:te-1", "te-1", "revision:s2:te-2", "te-2"]);
  });

  it("links the parent a placed event names, from the page's cached parent", () => {
    const task = child("t", 1, { parent: { id: "p", number: 4, title: "Parent" } });
    const row = host(rowHtml(task, event("placed", { parent_task_id: "p" })));
    expect(row.querySelector("a.task-event-task").textContent).toBe("#4");
    expect(row.querySelector(".task-event-text").textContent).toContain("made this a sub-task of #4");
  });

  it("names an unknown parent without a link", () => {
    const row = host(rowHtml(child("t", 1), event("placed", { parent_task_id: "x" })));
    expect(row.querySelector("a.task-event-task")).toBeNull();
    expect(row.querySelector(".task-event-text").textContent).toContain("made this a sub-task of another task");
  });
});
