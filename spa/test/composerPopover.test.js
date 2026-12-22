// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { openComposerPopover } from "../src/core/composerPopover.js";

let anchor;
beforeEach(() => {
  document.body.innerHTML = '<button id="anchor">Astra</button><button id="elsewhere">x</button>';
  anchor = document.querySelector("#anchor");
});
const open = (over = {}) => openComposerPopover({
  anchor, label: "Model settings", html: '<button id="first">One</button>', ...over,
});
const key = (name) => {
  const event = new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true });
  document.activeElement.dispatchEvent(event);
  return event;
};

describe("a composer popover", () => {
  it("names itself, marks its opener and takes the focus", () => {
    const popover = open();
    expect(popover.element.getAttribute("role")).toBe("dialog");
    expect(popover.element.getAttribute("aria-label")).toBe("Model settings");
    expect(anchor.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement.id).toBe("first");
    popover.close();
  });

  it("gives the focus to a chosen option before anything that stands above it", () => {
    const popover = open({ html: '<input type="radio" name="a"><input type="radio" name="a" id="chosen" checked>' });
    expect(document.activeElement.id).toBe("chosen");
    popover.close();
  });

  it("claims Escape, so the activity panel behind it stays open, and gives the focus back", () => {
    const onClose = vi.fn();
    const popover = open({ onClose });
    expect(key("Escape").defaultPrevented).toBe(true);
    expect(onClose).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(anchor);
    expect(anchor.getAttribute("aria-expanded")).toBe("false");
    expect(popover.isOpen()).toBe(false);
  });

  it("closes on a press outside without taking the focus from where it went", () => {
    const popover = open();
    const elsewhere = document.querySelector("#elsewhere");
    elsewhere.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    elsewhere.focus();
    expect(popover.isOpen()).toBe(false);
    expect(document.activeElement).toBe(elsewhere);
  });

  it("leaves a press on its opener to the opener, which can then close it", () => {
    const popover = open();
    anchor.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(popover.isOpen()).toBe(true);
    popover.close();
  });

  it("lets a press on its opener take the focus without closing, and closes when Tab does", () => {
    const popover = open();
    anchor.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    anchor.focus();
    expect(popover.isOpen()).toBe(true);
    popover.element.querySelector("#first").focus();
    key("Tab");
    anchor.focus();
    expect(popover.isOpen()).toBe(false);
  });

  it("closes when the focus moves on from an opener that was pressed but not clicked", () => {
    const popover = open();
    anchor.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    anchor.focus();
    document.querySelector("#elsewhere").focus();
    expect(popover.isOpen()).toBe(false);
  });

  it("closes once", () => {
    const onClose = vi.fn();
    const popover = open({ onClose });
    popover.close();
    popover.close();
    expect(onClose).toHaveBeenCalledOnce();
  });
});
