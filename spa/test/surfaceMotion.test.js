// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { motionBeat, recordAnimations, settleMotion, stopRecordingAnimations } from "./motionRecorder.js";
import { mountAgentActivity } from "../src/core/agentActivity.js";
import { resetMemoryCache } from "./memoryCache.js";
import {
  SHELL_ENTRY_KIND,
  WORKFLOW_ENTRY_KIND,
} from "../src/core/agentSurfacesModel.js";

vi.mock("../src/core/notify.js", () => ({ notifyError: () => {}, notifySuccess: () => {} }));
vi.mock("../src/core/localCache.js", () => import("./memoryCache.js"));
vi.mock("../src/core/localUiStore.js", () => import("./memoryUiStore.js"));

const SURFACES_KEY = "branch-1:agent-1";

let started = [];
let block = null;

const activityHost = () => document.getElementById("rail-activity");
const viewerHost = () => activityHost().querySelector("[data-floating-panels-body]");
const pillOf = (kind) => activityHost().querySelector(`[data-floating-panel="${kind}"]`);
const animationsOn = (element) => started.filter((run) => run.element === element);

const mount = () => {
  document.body.innerHTML = `<div class="rail-panel">
    <div id="rail-activity"></div>
    <div class="rail-body" id="rail-body"></div>
  </div>`;
  block = mountAgentActivity(activityHost(), { key: SURFACES_KEY, onOpenThreadItem: () => {} });
  return block;
};

beforeEach(() => {
  globalThis.localStorage.clear();
  resetMemoryCache();
  started = recordAnimations();
});

afterEach(async () => {
  if (block) block.dispose();
  block = null;
  await settleMotion();
  stopRecordingAnimations();
  started = [];
  document.body.innerHTML = "";
});

describe("the rows of an open viewer", () => {
  const shells = (...descriptions) => ({
    shells: descriptions.map((description, index) => ({
      id: `sh${index + 1}`,
      description,
      state: "running",
      tail: [],
    })),
  });

  const shellRows = () => [...viewerHost().querySelectorAll(".surface-running > .surface-row")];

  it("grows one that arrives and shrinks one that leaves before it is taken out", async () => {
    const surfaces = mount();
    surfaces.set(shells("cargo test"));
    pillOf(SHELL_ENTRY_KIND).click();
    await block.settled();
    await settleMotion();

    started.length = 0;
    surfaces.set(shells("cargo test", "cargo clippy"));
    await motionBeat();

    const arriving = shellRows()[1];
    expect(arriving.textContent).toContain("cargo clippy");
    expect(animationsOn(arriving)[0].keyframes[0]).toEqual({ height: "0px", opacity: 0 });
    await settleMotion();
    expect(arriving.hidden).toBe(false);

    started.length = 0;
    surfaces.set(shells("cargo test"));
    await motionBeat();

    expect(animationsOn(arriving)[0].keyframes[1]).toEqual({ height: "0px", opacity: 0 });
    expect(viewerHost().contains(arriving)).toBe(true);

    await settleMotion();
    expect(viewerHost().contains(arriving)).toBe(false);
  });
});

describe("the phases an open workflow stacks", () => {
  const workflow = (phases) => ({
    workflows: [
      {
        id: "wf-1",
        name: "Review sweep",
        state: "running",
        phases: phases.map((labels, index) => ({
          title: `phase ${index}`,
          agents: labels.map((label) => ({ id: label, label, state: "running" })),
        })),
      },
    ],
  });

  const sections = () => [...viewerHost().querySelectorAll(".surface-phase")];

  const openWorkflowViewer = async (surfaces, phases) => {
    surfaces.set(workflow(phases));
    pillOf(WORKFLOW_ENTRY_KIND).click();
    await block.settled();
    await settleMotion();
    started.length = 0;
  };

  it("grows a phase that arrives, and a row that arrives inside one already standing", async () => {
    const surfaces = mount();
    await openWorkflowViewer(surfaces, [["reader"]]);

    surfaces.set(workflow([["reader", "skimmer"], ["judge"]]));
    await settleMotion();

    const arrivingRow = sections()[0].querySelector(`[data-key="skimmer"]`);
    const arrivingSection = sections()[1];
    expect(animationsOn(arrivingRow)[0].keyframes[0]).toEqual({ height: "0px", opacity: 0 });
    expect(animationsOn(arrivingSection)[0].keyframes[0]).toEqual({ height: "0px", opacity: 0 });
    expect(arrivingRow.hidden).toBe(false);
    expect(arrivingSection.hidden).toBe(false);
  });

  it("shrinks a phase away before it is taken out of the stack", async () => {
    const surfaces = mount();
    await openWorkflowViewer(surfaces, [["reader"], ["judge"]]);
    const leaving = sections()[1];

    surfaces.set(workflow([["reader"]]));
    await motionBeat();

    expect(animationsOn(leaving)[0].keyframes[1]).toEqual({ height: "0px", opacity: 0 });
    expect(viewerHost().contains(leaving)).toBe(true);

    await settleMotion();
    expect(viewerHost().contains(leaving)).toBe(false);
  });
});
