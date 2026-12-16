// The stand-in a suite mocks core/changeEvents.js with is checked here against
// the module itself, so an export added, renamed or removed there fails this
// file instead of leaving a suite with a mock that only looks complete.
import { expect, it } from "vitest";
import * as changeEvents from "../src/core/changeEvents.js";
import { changeEventsDouble } from "./changeEventsFixture.js";

const exportTypes = (module) => Object.fromEntries(Object.keys(module).sort().map((name) => [name, typeof module[name]]));
const UNGREETED_READERS = ["changeEventsArmed", "bridgeApiVersion", "bridgeAdapter", "subscriptionsActive"];
const LISTENER_REGISTRATIONS = ["onSubscriptionsChange", "onSubscriptionHeld", "onBridgeGreeted"];

it("stands in for every export of the real module, each with the real export's type", () => {
  expect(exportTypes(changeEventsDouble())).toEqual(exportTypes(changeEvents));
});

it("declares the API range the real module declares", () => {
  expect(changeEventsDouble().SPA_API_RANGE).toBe(changeEvents.SPA_API_RANGE);
});

it.each(UNGREETED_READERS)("answers %s as the real module does before any greeting", (name) => {
  expect(changeEventsDouble()[name]("device")).toEqual(changeEvents[name]("device"));
});

it.each(LISTENER_REGISTRATIONS)("answers %s with a way to stop hearing", (name) => {
  expect(changeEventsDouble()[name](() => {})).toBeTypeOf("function");
});

it("answers a watch with something to dispose and settles at once", async () => {
  const double = changeEventsDouble();
  expect(double.watchChanges({ refresh() {} }).dispose).toBeTypeOf("function");
  expect(double.watchSecretInventory("device", { mode: "project" }, () => {}, () => true)).toBeTypeOf("function");
  await expect(double.subscriptionsSettled()).resolves.toBeUndefined();
  await expect(double.subscriptionsSettledFor("device")).resolves.toBeUndefined();
});

it("leaves what the bridge can do for the suite to state", () => {
  expect(() => changeEventsDouble().bridgeCapabilities("device")).toThrow(/bridgeCapabilities/);
  const capabilities = { changes: { subscriptions: true } };
  expect(changeEventsDouble({ bridgeCapabilities: () => capabilities }).bridgeCapabilities("device")).toBe(capabilities);
});

it("refuses a replacement for a name the real module does not export", () => {
  expect(() => changeEventsDouble({ onBridgeGreted: () => () => {} }))
    .toThrow('core/changeEvents.js has no export "onBridgeGreted"');
});

it("refuses a replacement of another type than the export it replaces", () => {
  expect(() => changeEventsDouble({ watchChanges: { dispose() {} } }))
    .toThrow('core/changeEvents.js exports "watchChanges" as a function, not a object');
});
