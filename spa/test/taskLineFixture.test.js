/** @vitest-environment jsdom */
// The markup web/task-line-measure.mjs measures, kept honest.
//
// That script runs in a browser against the real stylesheet, which is the only
// place a gutter, a wrap or a 4px gap exists at all — jsdom has no layout, so
// every one of #40's defects passed the suite. What it measures has to be the
// renderer's own output, not a hand-copied imitation that quietly stops
// matching it.
//
// So the output is committed (web/fixtures/task-lines.html) and this asserts
// it is still what the renderer produces. The browser script then needs no
// build tool and no live bridge to produce its rows; if the renderer changes,
// this fails and says to regenerate, rather than the measurement silently
// checking markup the product no longer emits.
//
// Regenerate with: TASK_LINE_FIXTURE=write npx vitest run test/taskLineFixture.test.js

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { threadHtml } from "../src/core/thread.js";

const FIXTURE = resolve(process.cwd(), "../web/fixtures/task-lines.html");

const place = { deviceId: "dev-1", projectId: "proj-1", projectName: "Build" };
const agentLabels = { "agent-01M2A": "tasks-spa · Agent 1", "project-worker": "Astra" };
const workerIdentity = { agent_id: "project-worker", project_role: "worker", name: "Astra", ordinal: 2, provider: "codex_app_server" };
const agentModels = { "project-worker": workerIdentity };

const message = (sequence, body) => ({ type: "message", data: { id: `m-${sequence}`, sequence, role: "agent", body } });
const notice = (sequence, title, task_notice) => ({
  type: "message",
  data: {
    id: `m-${sequence}`, sequence, role: "user", from_build: true,
    from_task: { task_id: `task-${sequence}`, number: sequence, title },
    task_notice, body: "",
  },
});
const action = (sequence, title, act, assignee = null) => ({
  type: "message",
  data: {
    id: `m-${sequence}`, sequence, role: "agent", body: "",
    task_action: {
      task_id: `task-${sequence}`, number: sequence, title, action: act,
      ...(assignee ? { assignee } : {}),
    },
  },
});

/**
 * A run of lines between two ordinary messages.
 *
 * Deliberately mixed: both row kinds, all three actor kinds, a title far too
 * long for a phone and one short enough to need no ellipsis, and the raw
 * `commented_on` token the bridge actually sends. The measurement is only
 * worth taking over rows that cover what goes wrong.
 */
export const TASK_LINE_ITEMS = [
  message(0, "A normal message before the run, so the gap either side can be measured."),
  // #42's four kinds, so one screenshot shows all of them side by side: the
  // reader's own message, another agent's, Build's own notice, and a notice
  // about a task.
  { type: "message", data: { id: "m-u", sequence: 2, role: "user", body: "Take the retry path next, and tell me what you find." } },
  {
    type: "message",
    data: {
      id: "m-a", sequence: 3, role: "user",
      from_agent: { id: "project-01M2SCB", owner: { kind: "project", id: "proj-1", name: "Build" }, topic: "Verify per-file roll" },
      body: Array.from({ length: 12 }, (_, line) => `line ${line + 1} of the project agent's brief`).join("\n\n"),
    },
  },
  {
    type: "message",
    data: {
      id: "m-b", sequence: 4, role: "user", from_build: true,
      body: "Build restarted at 2026-09-20T20:09:27.317756819Z (bridge 0.2.0) and brought your session back. This message is from Build, not from the user — nobody is waiting on an answer to it. Assume nothing you were doing finished.",
    },
  },
  notice(41, "Tracking notices render as one deep-linked line, X did Y on N Title, not as a user message", { actor: "project-01M2SCB", action: "commented" }),
  notice(42, "Tasks list shows open tasks by default", { actor: "agent-01M2A", action: "moved to In review" }),
  action(43, "Task notice and action lines: one line, full width, no gutter, tight spacing", "commented_on"),
  action(44, "A short one", "created"),
  // #52: an activity row in the middle of the run. The maintainer:
  // "Activity entries should be styled like the notification entries … just
  // same padding so they all group nicely together." Between two lines, so the
  // measurement can ask whether the rhythm survives it.
  { type: "event", data: { event: "tool_use", sequence: 441, summary: "Bash cd spa && npm run lint", created_at: "2026-09-20T21:10:00Z" } },
  // #59: an assignment reads verb first and names who got it, so the row it
  // measures is the widest shape this line takes.
  action(46, "An agent's own assignment line names who it went to", "assigned", {
    kind: "agent",
    agent_id: "agent-01M2A",
  }),
  notice(45, "Workspace tasks as a tab of the workspace page, with the workspace rail beside it", { actor: "user", action: "closed" }),
  notice(47, "A named project worker retains its own identity", {
    actor: { kind: "agent", agent_id: "project-worker", identity: workerIdentity }, action: "commented",
  }),
  notice(48, "A cached project worker is named without an inline identity", { actor: "project-worker", action: "moved", to: "in_review" }),
  notice(49, "A project worker assignee keeps its harness", { actor: "user", action: "assigned",
    assignee: { kind: "agent", agent_id: "project-worker" }, assignee_identity: workerIdentity }),
  notice(50, "A removed unnamed worker retains captured purpose", { action: "commented", actor: { kind: "agent", agent_id: "project-removed",
    identity: { agent_id: "project-removed", project_role: "worker", provider: "codex_app_server", ordinal: 7, deleted: true } } }),
  message(9, "A normal message after the run."),
  // #50: a fenced block far wider than a phone. The block must scroll; the
  // bubble and the column it is in must not grow by a pixel.
  message(
    10,
    [
      "A message carrying code:",
      "",
      "```rust",
      "let manifest = Manifest::from_parts(&workspace_id, &source_id, &revision).expect(\"the manifest was just built\");",
      "```",
    ].join("\n"),
  ),
];

const rendered = () => threadHtml({ id: "c-1", items: TASK_LINE_ITEMS }, {
  place, agentLabels, agentModels, openRuns: new Set(["41"]),
});

// Lucide embeds its package version in the SVG license comment. A dependency
// update can change that comment without changing the icon the browser draws.
const withoutLucideVersion = (markup) => markup.replace(
  /(<!-- @license lucide-static )v\d+\.\d+\.\d+( - ISC -->)/g,
  "$1vVERSION$2",
);

// The fixture carries relative times ("1 hour ago") rendered against the
// clock, so the clock is frozen here or the committed markup rots by the hour.
// It also carries wall-clock times ("restarted at 4:09 PM"), so the zone is
// pinned to the one it was written in, or it reads differently on a UTC runner.
const FROZEN_NOW = new Date("2026-09-20T22:30:00Z");
const FIXTURE_ZONE = "America/New_York";
const hostZone = process.env.TZ;
beforeAll(() => {
  process.env.TZ = FIXTURE_ZONE;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(FROZEN_NOW);
});
afterAll(() => {
  vi.useRealTimers();
  if (hostZone === undefined) delete process.env.TZ;
  else process.env.TZ = hostZone;
});

describe("the markup the browser measurement is taken over", () => {
  it("is what the renderer produces", () => {
    // This fixture measures task-line spacing. The sticky message navigator
    // is outside those rows, so keep the fixture stable across chat controls.
    const measuredMarkup = (markup) => markup
      .replace(/<nav class="thread-user-nav"[^>]*>[\s\S]*?<\/nav>\n\s*/g, "")
      .replace(/(<span class="thread-avatar"[^>]*>[^<]*<\/span>)\s*(<div class="thread-comment-card">)/g, "$1\n    $2");
    const html = measuredMarkup(rendered());
    if (process.env.TASK_LINE_FIXTURE === "write") {
      mkdirSync(dirname(FIXTURE), { recursive: true });
      writeFileSync(FIXTURE, html);
    }
    expect(withoutLucideVersion(measuredMarkup(readFileSync(FIXTURE, "utf8"))))
      .toBe(withoutLucideVersion(html));
  });

  // The measurement asks about these rows specifically; a fixture that stopped
  // containing them would measure nothing and still pass.
  it("holds a run of task lines between ordinary messages", () => {
    const host = document.createElement("div");
    host.innerHTML = rendered();
    expect(host.querySelectorAll(".thread-task-line")).toHaveLength(11);
    expect(host.querySelectorAll(".thread-action")).toHaveLength(3);
  });

  it("keeps legacy comment attribution alongside compact task cards", () => {
    const host = document.createElement("div");
    host.innerHTML = rendered();
    for (const [sequence, name] of [[47, "Astra"], [50, "Agent 7"]]) {
      const section = host.querySelector(`[data-task-notice="task-${sequence}"] .thread-task-by`);
      expect(section.querySelector(".thread-task-agent-name").textContent).toBe(name);
      expect(section.querySelector('[data-harness-icon="codex_app_server"]')).toBeTruthy();
      expect(section.querySelector(".is-project")).toBeNull();
    }
    for (const [sequence, label] of [[48, "Moved to In review"], [49, "Assigned"]]) {
      const card = host.querySelector(`a.thread-task-notice-card[data-task-notice="task-${sequence}"]`);
      expect(card.querySelector(".thread-task-notice-label").textContent).toBe(label);
      expect(card.querySelector(".thread-task-agent-name")).toBeNull();
    }
    expect(host.querySelector('[data-task-notice="task-41"] .thread-task-agent-name').textContent).toBe("Build");
    expect(host.querySelector('[data-task-notice="task-41"] .is-project')).toBeTruthy();
  });

  // #42: one screenshot has to show all four, or it cannot show that no two
  // of them look alike.
  // #50's subject: the measurement needs a line wider than any phone.
  it("holds a fenced block too wide for a phone", () => {
    const host = document.createElement("div");
    host.innerHTML = rendered();
    const block = host.querySelector("pre.md-code");
    expect(block).not.toBeNull();
    expect(block.textContent.split("\n")[0].length).toBeGreaterThan(100);
  });

  // #52's subject: the row has to sit in the run, not beside it.
  it("holds an activity row between two task lines", () => {
    const host = document.createElement("div");
    host.innerHTML = rendered();
    const kinds = [...host.querySelectorAll(".thread-activity-group-list > .thread-quiet-row")]
      .map((one) => (one.classList.contains("thread-task-line") ? "line" : "activity"));
    expect(kinds).toContain("activity");
    // Surrounded, so a gap either side of it is measurable.
    const at = kinds.indexOf("activity");
    expect([kinds[at - 1], kinds[at + 1]]).toEqual(["line", "line"]);
  });

  it("holds all four kinds at once", () => {
    const host = document.createElement("div");
    host.innerHTML = rendered();
    expect(host.querySelectorAll(".thread-message.user")).not.toHaveLength(0);
    expect(host.querySelectorAll(".thread-message.from-agent")).not.toHaveLength(0);
    // Build's own notice, and a notice about a task.
    expect(host.querySelectorAll(".thread-notice details.thread-notice-more")).not.toHaveLength(0);
    expect(host.querySelectorAll(".thread-notice [data-task-notice]")).not.toHaveLength(0);
  });
});
