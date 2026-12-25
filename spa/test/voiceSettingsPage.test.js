// @vitest-environment jsdom
// What the Voice agent page tells someone before they turn voice on.
import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it } from "vitest";
import { App } from "../src/appState.js";
import { mountVoiceSettings } from "../src/views/appSettings/voice.js";

let root;
let disposers;

beforeEach(() => {
  document.head.innerHTML = `<meta name="build-account-id" content="00000000-0000-4000-8000-000000000607">`;
  App.accountEpoch += 1;
  disposers = [];
  root = document.createElement("div");
  document.body.replaceChildren(root);
  mountVoiceSettings({ root, registerDispose: (dispose) => disposers.push(dispose), isCurrent: () => true });
});

afterEach(() => {
  disposers.forEach((dispose) => dispose());
  document.head.replaceChildren();
  document.body.replaceChildren();
});

const enableSwitch = () => root.querySelector("#voice-agent-enabled");
const precedes = (first, second) =>
  Boolean(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING);
const describesSwitch = (note) => enableSwitch().getAttribute("aria-describedby").split(" ").includes(note.id);

it("says the model is separate and noncommercial before the switch", () => {
  const licence = root.querySelector("#voice-agent-licence-note");
  expect(licence?.textContent).toMatch(/noncommercial use only/);
  expect(licence.textContent).toMatch(/isn't part of Build/);
  expect(licence.textContent).toMatch(/your own machine/);
  expect(precedes(licence, enableSwitch())).toBe(true);
  expect(describesSwitch(licence)).toBe(true);
});

it("says how unreliable voice is before anyone can pick Always", () => {
  const reliability = root.querySelector("#voice-agent-reliability-note");
  expect(reliability?.textContent).toMatch(/experimental/);
  expect(reliability.textContent).toMatch(/often mishears/);
  expect(reliability.textContent).toMatch(/sometimes acts on the wrong thing/);
  expect(reliability.textContent).toMatch(/on Ask\./);
  expect(reliability.textContent).not.toMatch(/\d/);
  expect(reliability.closest(".panel")).toBe(enableSwitch().closest(".panel"));
  expect(precedes(reliability, root.querySelector("#voice-agent-permissions"))).toBe(true);
  expect(describesSwitch(reliability)).toBe(true);
});
