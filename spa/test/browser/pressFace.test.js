// A test can press a face of the header navigation before the app has painted
// it, at any width.
import { expect, it } from "vitest";
import { pressFace, useLayoutSession } from "./layoutHarness.mjs";

const session = await useLayoutSession();

/** The navigation arrives after the press was asked for: a row of faces, or
 *  one button whose menu holds them. */
const paintNavigationLate = (page, { menu }) => page.evaluate((menu) => {
  document.body.innerHTML = '<div id="dir-rail"></div>';
  setTimeout(() => {
    const host = document.getElementById("dir-rail");
    host.innerHTML = '<button data-rail-menu>Menu</button><button data-tab="files">Files</button>';
    const [trigger, face] = host.children;
    trigger.hidden = !menu;
    face.hidden = menu;
    trigger.onclick = () => { face.hidden = !face.hidden; };
    face.onclick = () => { host.dataset.pressed = face.dataset.tab; };
  }, 300);
}, menu);

it.each([
  ["behind the menu button", { menu: true }],
  ["in the row", { menu: false }],
])("presses a face painted late %s", (_, layout) => session.withPage(async ({ page }) => {
  page.setDefaultTimeout(3000);
  await paintNavigationLate(page, layout);
  await pressFace(page, "files");
  expect(await page.locator("#dir-rail").getAttribute("data-pressed")).toBe("files");
}), 15_000);
