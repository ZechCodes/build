/** @vitest-environment jsdom */
// Which presses reported from a page count (#1957). Real presses, and a page
// that fakes them, are in test/browser/projectPages.test.js.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { followPresses } from "../../src/core/projectPages/pagePresses.js";

let frame, field, presses, reporter;
beforeEach(() => {
  Object.defineProperty(navigator, "userActivation", { value: { isActive: true }, configurable: true });
  document.body.innerHTML = "<input><iframe></iframe><button></button>";
  [field, frame] = document.body.children;
  presses = followPresses(frame);
  const { port1, port2 } = new MessageChannel();
  presses.connect(port1);
  reporter = port2;
  reporter.onmessage = () => reporter.postMessage("heard");
});
afterEach(() => {
  presses.dispose();
  reporter.close();
  vi.restoreAllMocks();
  delete navigator.userActivation;
});

const key = (name) => {
  document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }));
};
/** The focus goes into the page, unasked by the app. Browsers then blur the window. */
const enterFrame = () => {
  HTMLElement.prototype.focus.call(frame);
  window.dispatchEvent(new FocusEvent("blur"));
};
const settled = () => new Promise((resolve) => setTimeout(resolve, 5));
const report = (press) => { reporter.postMessage(press); return presses.pressed(); };

it("counts a press on the page, told just before it is asked about", async () => {
  expect(await presses.pressed()).toBe(false);
  expect(await report("pointer")).toBe(true);
});

it("counts it for five seconds, and only while the browser agrees", async () => {
  const now = vi.spyOn(performance, "now").mockReturnValue(1_000);
  expect(await report("pointer")).toBe(true);
  now.mockReturnValue(5_999);
  expect(await presses.pressed()).toBe(true);
  navigator.userActivation.isActive = false;
  expect(await presses.pressed()).toBe(false);
  navigator.userActivation.isActive = true;
  now.mockReturnValue(6_000);
  expect(await presses.pressed()).toBe(false);
  delete navigator.userActivation;
  expect(await report("pointer")).toBe(false);
});

it("counts no key while the page holds a focus it took", async () => {
  field.focus();
  key("a");
  enterFrame();
  expect(await report("key")).toBe(false);
});

it("counts keys once Tab, or a dialog of the page's own as it closed, gave the page the keyboard", async () => {
  field.focus();
  key("Tab");
  await settled(); // the browser may move the focus only now
  enterFrame();
  expect(await report("key")).toBe(true);

  const now = vi.spyOn(performance, "now").mockReturnValue(performance.now() + 9_000);
  field.focus();
  expect(await presses.pressed()).toBe(false);
  presses.focusReturn.focus();
  expect(document.activeElement).toBe(frame);
  expect(await report("key")).toBe(true);
  expect(now).toHaveBeenCalled();
});

it("counts no key where anything else in the app focused the page's frame", async () => {
  field.focus();
  frame.focus();
  expect(document.activeElement).toBe(frame);
  expect(await report("key")).toBe(false);
});

it("gives a closing dialog the page's place, and no keyboard to a page that is gone", async () => {
  expect(presses.focusReturn.ownerDocument).toBe(document);
  expect(presses.focusReturn.isConnected).toBe(true);
  frame.remove();
  expect(presses.focusReturn.isConnected).toBe(false);
  presses.focusReturn.focus();
  expect(await report("key")).toBe(false);
});

it.each([
  ["led elsewhere in the app", () => { key("Tab"); document.querySelector("button").focus(); }],
  ["a control kept for itself", async () => {
    field.addEventListener("keydown", (event) => event.preventDefault());
    key("Tab");
    await settled();
  }],
  ["led nowhere, some time ago", () => {
    const now = vi.spyOn(performance, "now").mockReturnValue(1_000);
    key("Tab");
    now.mockReturnValue(1_500);
  }],
])("counts no key where the page took the focus after a Tab that %s", async (_, tab) => {
  field.focus();
  await tab();
  enterFrame();
  expect(await report("key")).toBe(false);
});

it("forgets that once the focus is back in the app", async () => {
  const now = vi.spyOn(performance, "now").mockReturnValue(1_000);
  enterFrame();
  expect(await report("pointer")).toBe(true);
  now.mockReturnValue(9_000);
  expect(await report("key")).toBe(true);
  field.focus();
  enterFrame();
  now.mockReturnValue(18_000);
  expect(await report("key")).toBe(false);
});

it("listens to nothing but its three words", async () => {
  for (const word of ["constructor", "", null, { press: true }]) expect(await report(word)).toBe(false);
});
