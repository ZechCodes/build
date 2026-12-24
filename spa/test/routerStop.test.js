// @vitest-environment jsdom
// Coming back from settings, the router waits for the page to be drawn before it
// returns the focus. That page can still be drawing when the router is stopped.
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const projectPage = vi.hoisted(() => ({ render: null }));
vi.mock("../src/views/projectView.js", async original => ({ ...await original(), renderProject: () => projectPage.render() }));
vi.mock("../src/core/shell.js", async original => ({ ...await original(), standShell: vi.fn() }));
vi.mock("../src/core/inboxShell.js", async original => ({ ...await original(), inboxRouteChanged: vi.fn() }));
vi.mock("../src/core/toolbar.js", async original => ({ ...await original(), toolbarRouteChanged: vi.fn() }));
vi.mock("../src/core/cacheSync.js", async original => ({ ...await original(), routeChanged: vi.fn() }));

const { App, go, initRouter, render, unmountView } = await import("../src/app.js");

const PROJECT_HASH = "#/device/laptop/project/p1";
const opener = () => document.querySelector("#opener");
const settled = () => new Promise(done => setTimeout(done, 20));

const unhandled = [];
const noteUnhandled = reason => unhandled.push(reason);
let stopRouter;
let finishDrawing;

function drawProject() {
  document.querySelector("#root").innerHTML = '<button id="opener">Settings</button>';
  return new Promise(done => { finishDrawing = done; });
}

/** Open settings from the project and go back, leaving the project half drawn
 *  and nothing focused. */
async function returnToHalfDrawnProject() {
  go({ name: "account", page: "settings" }, { trigger: opener() });
  await vi.waitFor(() => expect(document.querySelector("#app-settings-heading")).toBeTruthy());
  projectPage.render.mockClear();
  history.back();
  await vi.waitFor(() => expect(projectPage.render).toHaveBeenCalledTimes(1));
  await settled();
  document.activeElement.blur(); // the page's own focus memory may have put it back already
}

beforeEach(() => {
  unhandled.length = 0;
  process.on("unhandledRejection", noteUnhandled);
  document.body.innerHTML = '<main id="root"></main>';
  history.replaceState(null, "", PROJECT_HASH);
  projectPage.render = vi.fn(drawProject);
  App.gated = false;
  stopRouter = initRouter();
  render();
});

afterEach(() => {
  stopRouter();
  unmountView();
  process.off("unhandledRejection", noteUnhandled);
});

it("returns the focus once the page is drawn", async () => {
  await returnToHalfDrawnProject();

  finishDrawing();
  await vi.waitFor(() => expect(document.activeElement).toBe(opener()));
});

it("leaves the focus alone when the page is drawn after the router stopped", async () => {
  await returnToHalfDrawnProject();
  stopRouter();

  finishDrawing();
  await settled();
  expect(document.activeElement).toBe(document.body);
});

it("reads no address when the document went away before the page was drawn", async () => {
  await returnToHalfDrawnProject();
  stopRouter();
  const address = Object.getOwnPropertyDescriptor(globalThis, "location");
  delete globalThis.location;
  try {
    finishDrawing();
    await settled();
  } finally {
    Object.defineProperty(globalThis, "location", address);
  }
  expect(unhandled).toEqual([]);
});
