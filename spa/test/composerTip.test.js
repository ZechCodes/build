// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import { wireComposerTips } from "../src/core/composerTip.js";

let tile;
const tip = () => document.querySelector(".composer-tip");
const over = (pointerType) =>
  tile.dispatchEvent(Object.assign(new Event("pointerover", { bubbles: true }), { pointerType }));

beforeEach(() => {
  document.body.innerHTML = '<div id="row"><button data-composer-tip="<b>report</b>.pdf"></button></div>';
  tile = document.querySelector("button");
  wireComposerTips(document.querySelector("#row"));
});

describe("a tile's full name", () => {
  it("shows under a mouse, as text, and leaves with it", () => {
    over("mouse");
    expect(tip().textContent).toBe("<b>report</b>.pdf");
    tile.dispatchEvent(new Event("pointerout", { bubbles: true }));
    expect(tip()).toBeNull();
  });

  it("stays away from a finger, whose tap opens the tile", () => {
    over("touch");
    expect(tip()).toBeNull();
  });

  it("stays away while the tile's own popover is open", () => {
    tile.setAttribute("aria-expanded", "true");
    over("mouse");
    expect(tip()).toBeNull();
  });

  it("goes when the tile is pressed", () => {
    over("mouse");
    tile.click();
    expect(tip()).toBeNull();
  });
});
