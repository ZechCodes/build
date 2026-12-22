import { describe, expect, it } from "vitest";
import {
  DEFAULT_LAYOUT, ONE_COLUMN_FROM, PHONE_UP_TO, TWO_COLUMNS_FROM, effectiveLayout, initialLayout, pageCovered,
  panelFillsScreen, paneVisibility, phonePanel, withFace, withOpen, withPreference, withWidth,
} from "../src/core/layoutModel.js";

const WIDE = TWO_COLUMNS_FROM + 200;
const MID = ONE_COLUMN_FROM + 100;
const NARROW = 600;

describe("#1667 effective layout", () => {
  it.each([
    ["two", WIDE, "two"], ["two", TWO_COLUMNS_FROM, "two"], ["two", TWO_COLUMNS_FROM - 1, "one"],
    ["two", ONE_COLUMN_FROM - 1, "workspace"], ["one", WIDE, "one"], ["one", ONE_COLUMN_FROM, "one"],
    ["one", ONE_COLUMN_FROM - 1, "workspace"], ["workspace", WIDE, "workspace"], ["workspace", NARROW, "workspace"],
  ])("prefers %s at %ipx and shows %s", (preferred, width, effective) => {
    expect(effectiveLayout(preferred, width)).toBe(effective);
  });

  it("reads an unknown preference as the default", () => {
    expect(effectiveLayout("sideways", WIDE)).toBe(DEFAULT_LAYOUT);
    expect(initialLayout({ preferred: undefined, width: WIDE }).preferred).toBe(DEFAULT_LAYOUT);
  });
});

describe("#1667 layout state", () => {
  const two = initialLayout({ preferred: "two", width: WIDE });

  it("starts on the list with the floating panel closed", () => {
    expect(initialLayout({ preferred: "workspace", width: WIDE }))
      .toEqual({ preferred: "workspace", effective: "workspace", width: WIDE, face: "list", open: false });
  });

  it("falls back by width without changing the preference, and returns on growth", () => {
    const one = withWidth(two, MID);
    const floating = withWidth(one, NARROW);
    expect([one.effective, floating.effective]).toEqual(["one", "workspace"]);
    expect([one.preferred, floating.preferred]).toEqual(["two", "two"]);
    expect(withWidth(floating, WIDE).effective).toBe("two");
  });

  it("keeps the focused pane on screen when two columns shrink to one", () => {
    const reading = withFace(two, "detail");
    expect(withWidth(reading, MID, { focus: "list" }).face).toBe("list");
    expect(withWidth(reading, MID, { focus: "detail" }).face).toBe("detail");
    expect(withWidth(reading, MID).face).toBe("detail");
    expect(withWidth(two, MID, { focus: "detail" }).face).toBe("detail");
  });

  it("keeps a floating panel open on shrink only when focus is inside it", () => {
    const one = initialLayout({ preferred: "one", width: MID });
    expect(withWidth(one, NARROW, { focus: "list" }).open).toBe(true);
    expect(withWidth(withFace(one, "detail"), NARROW, { focus: "detail" })).toMatchObject({ open: true, face: "detail" });
    expect(withWidth(one, NARROW).open).toBe(false);
  });

  it.each(["one", "workspace"])("keeps an open conversation when changing from two columns to %s", (preferred) => {
    const chosen = withPreference(withFace(two, "detail"), preferred, { hasConversation: true });
    expect(chosen).toMatchObject({ preferred, effective: preferred, face: "detail", open: preferred === "workspace" });
    expect(paneVisibility(chosen)).toEqual({ panel: true, list: false, detail: true });
  });

  it.each(["one", "workspace"])("keeps the list face when changing from two columns to %s without a chat", (preferred) => {
    const chosen = withPreference(withFace(two, "detail"), preferred);
    expect(chosen).toMatchObject({ preferred, effective: preferred, face: "list", open: false });
  });

  it.each(["one", "workspace"])("keeps a mounted conversation dismissed when changing to %s", (preferred) => {
    const chosen = withPreference(two, preferred, { hasConversation: true });
    expect(chosen).toMatchObject({ preferred, effective: preferred, face: "list", open: false });
  });

  it("leaves an open floating panel alone when a choice cannot take effect at this width", () => {
    const floating = withOpen(initialLayout({ preferred: "workspace", width: NARROW }), true);
    expect(withPreference(floating, "two")).toMatchObject({ preferred: "two", effective: "workspace", open: true });
  });

  it("forgets the floating panel's open state once the panel docks", () => {
    const floating = withOpen(initialLayout({ preferred: "one", width: NARROW }), true);
    expect(withWidth(floating, MID).open).toBe(false);
  });

  it("returns the same state when nothing changes", () => {
    expect(withWidth(two, WIDE + 1).effective).toBe("two");
    expect(withFace(two, "list")).toBe(two);
    expect(withOpen(two, false)).toBe(two);
    expect(withPreference(two, "two")).toBe(two);
  });
});

describe("#1667 pane visibility", () => {
  const state = (preferred, width, face = "list", open = false) =>
    withOpen(withFace(initialLayout({ preferred, width }), face), open);

  it.each([
    ["two", WIDE, "list", false, { panel: true, list: true, detail: true }],
    ["two", WIDE, "detail", false, { panel: true, list: true, detail: true }],
    ["one", WIDE, "list", false, { panel: true, list: true, detail: false }],
    ["one", WIDE, "detail", false, { panel: true, list: false, detail: true }],
    ["workspace", WIDE, "detail", false, { panel: false, list: false, detail: false }],
    ["workspace", WIDE, "list", true, { panel: true, list: true, detail: false }],
    ["workspace", WIDE, "detail", true, { panel: true, list: false, detail: true }],
  ])("%s at %ipx on %s (open=%s)", (preferred, width, face, open, shown) => {
    expect(paneVisibility(state(preferred, width, face, open))).toEqual(shown);
  });
});

describe("#1720, #236 the panel fills a phone", () => {
  const state = (preferred, width, face, open) =>
    withOpen(withFace(initialLayout({ preferred, width }), face), open);

  it.each([
    ["one", PHONE_UP_TO, "detail", true, { phone: true, fills: true, covered: true }],
    ["two", 390, "detail", true, { phone: true, fills: true, covered: true }],
    ["one", PHONE_UP_TO, "detail", false, { phone: true, fills: true, covered: false }],
    ["one", PHONE_UP_TO, "list", true, { phone: true, fills: true, covered: true }],
    ["two", 320, "list", true, { phone: true, fills: true, covered: true }],
    ["one", PHONE_UP_TO, "list", false, { phone: true, fills: true, covered: false }],
    ["one", PHONE_UP_TO + 1, "list", true, { phone: false, fills: false, covered: false }],
    ["one", PHONE_UP_TO + 1, "detail", true, { phone: false, fills: false, covered: false }],
    ["workspace", WIDE, "detail", true, { phone: false, fills: false, covered: false }],
    ["one", WIDE, "detail", false, { phone: false, fills: false, covered: false }],
  ])("%s at %ipx on %s (open=%s)", (preferred, width, face, open, expected) => {
    const given = state(preferred, width, face, open);
    const chosen = { hasConversation: true };
    expect({ phone: phonePanel(given), fills: panelFillsScreen(given, chosen), covered: pageCovered(given, chosen) })
      .toEqual(expected);
  });

  it("keeps the card for a detail face with no conversation, whose head would hold the way out", () => {
    const empty = state("one", 390, "detail", true);
    expect([panelFillsScreen(empty), pageCovered(empty)]).toEqual([false, false]);
    const list = state("one", 390, "list", true);
    expect([panelFillsScreen(list), pageCovered(list)]).toEqual([true, true]);
  });
});
