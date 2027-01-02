import { expect, it } from "vitest";
import { loadBrowserModules, mountLayout, useLayoutSession } from "./layoutHarness.mjs";

// Only stub the document boundary for the controls. Keep the real editor,
// popup, confirmation and retained settings page, including their focus rules.
const store = {
  name: "space-controls-store", enforce: "pre",
  resolveId(source, importer) {
    if (!/\/(spaceControls|spaceDialog|projectSettingsGeneral)\.js$/.test(importer)) return null;
    if (source.endsWith("/app.js") && !importer.endsWith("/spaceControls.js")) return null;
    if (source.endsWith("/spaceView.js") && importer.endsWith("/spaceDialog.js")) return null;
    return /\/(spaces|spaceView|app)\.js$/.test(source) ? "\0space-controls-store" : null;
  },
  load(id) {
    if (id !== "\0space-controls-store") return null;
    return `
      const listeners = new Set();
      export const readSpaces = () => window.state;
      export const spaceChoices = () => window.state.spaces;
      export const supportsSpaces = id => id === "computer" && window.supported;
      export const projectSpace = () => null;
      export const projectSpaceId = project => project.space_id || "default";
      export const subscribeSpaces = fn => { listeners.add(fn); return () => listeners.delete(fn); };
      window.update = patch => { Object.assign(window.state, patch); listeners.forEach(fn => fn()); };
      export const subscribeSpaceView = subscribeSpaces;
      export const followProjectMove = () => () => {};
      export const requestSpace = openId => window.update({ openId });
      export async function saveSpace(space, revision) {
        if (window.missingKey) throw Error("Reconnect to a bridge that supports spaces.");
        if (window.state.revision !== revision) throw Error("Changed elsewhere");
        const saved = { id: 'new', ...space };
        const spaces = spaceChoices().filter(row => row.id !== space.id).concat(saved);
        window.update({ spaces, revision: revision + 1 });
        return saved;
      }
      export async function deleteSpace(id, revision) {
        if (window.delayedDelete) {
          await new Promise(resolve => { window.releaseDelete = resolve; });
          throw Error("Old project detail");
        }
        if (window.missingKey) throw Error("Reconnect to a bridge that supports spaces.");
        if (window.state.revision !== revision) throw Error("Changed elsewhere");
        window.update({ spaces: spaceChoices().filter(row => row.id !== id), revision: revision + 1 });
      }
      export async function setProjectSpace(...args) {
        window.assignment = args;
        throw Error("Could not move");
      }
    `;
  },
};
const modules = { controls: "src/core/spaceControls.js", view: "src/core/spaceView.js", body: "src/views/projectSettingsBody.js", cache: "src/core/localCache.js" };
const session = await useLayoutSession([store], [Object.values(modules)]);

async function mount({ page, basePath }) {
  page.setDefaultTimeout(4000);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await mountLayout(page, '<div id="rail"></div><div id="settings"></div>', { basePath });
  await loadBrowserModules(page, modules, basePath);
  await page.evaluate(() => {
    window.state = {
      openId: "default", revision: 3, locked: false,
      spaces: [{ id: "default", name: "Default", icon: { kind: "default" } },
        { id: "second", name: "Second", icon: { kind: "emoji", emoji: "🌙" } }],
    };
    window.__layoutModules.controls.mountSpaceBar(document.querySelector("#rail"));
  });
}

const button = (page, name) => page.getByRole("button", { name, exact: true });
const menu = (page, name) => page.getByRole("menuitem", { name, exact: true });

it("edits through the shared picker, checks the revision and confirms deletion", async () => {
  await session.withPage(async fixture => {
    const { page } = fixture;
    await mount(fixture);
    const home = button(page, "Default");
    const group = page.locator(".space-bar");
    expect(await home.locator("svg.lucide-house").count()).toBe(1);
    const midpoint = await group.evaluate(bar => {
      const start = bar.querySelector("button").getBoundingClientRect().left;
      const end = bar.querySelector("[data-new-space]").getBoundingClientRect().right;
      return (start + end) / 2;
    });
    expect(midpoint).toBeCloseTo(195, 0);
    await home.press("Shift+F10");
    await menu(page, "Edit").waitFor();
    expect(await menu(page, "Delete").count()).toBe(0);
    await page.keyboard.press("Escape");
    await button(page, "New space").click();
    const name = page.getByLabel("Space name");
    expect(await name.getAttribute("maxlength")).toBe("100");
    await name.fill("  Forest  ");
    await page.evaluate(() => window.update({ locked: true }));
    expect(await button(page, "Create").isDisabled()).toBe(true);
    await page.evaluate(() => window.update({ locked: false }));
    await button(page, "Space icon, Default").click();
    await page.getByRole("menuitemradio", { name: "Emoji" }).click();
    await page.getByRole("searchbox").fill("fox");
    await page.locator('[data-emoji="🦊"]').click();
    await button(page, "Create").click();
    const forest = button(page, "Forest");
    await forest.waitFor();
    expect(await forest.textContent()).toContain("🦊");
    await forest.click({ button: "right" });
    await menu(page, "Edit").click();
    expect(await name.inputValue()).toBe("Forest");
    await name.fill("New forest");
    await page.evaluate(() => window.update({ revision: 5 }));
    await button(page, "Save").click();
    await page.getByText("Changed elsewhere").waitFor();
    await button(page, "Cancel").click();
    await forest.press("ContextMenu");
    await menu(page, "Edit").click();
    await name.fill("Sunrise");
    await button(page, "Save").click();
    const sunrise = button(page, "Sunrise");
    expect(await sunrise.textContent()).toContain("🦊");
    await sunrise.press("ContextMenu");
    await menu(page, "Delete").click();
    await page.getByText(/move to Default and become visible there/).waitFor();
    await button(page, "Delete").click();
    await sunrise.waitFor({ state: "detached" });
  }, { width: 390, height: 840 });
}, 30_000);

it("keeps + reachable with many spaces and consumes the tap after a hold", async () => {
  await session.withPage(async fixture => {
    const { page } = fixture;
    await mount(fixture);
    const second = button(page, "Second");
    await second.dispatchEvent("pointerdown", { pointerType: "touch", isPrimary: true, button: 0 });
    await menu(page, "Edit").waitFor();
    await second.dispatchEvent("click", { detail: 1 });
    expect(await second.getAttribute("aria-pressed")).toBe("false");
    await menu(page, "Edit").tap();
    await button(page, "Cancel").tap();
    await second.click();
    expect(await second.getAttribute("aria-pressed")).toBe("true");
    await page.evaluate(() => window.update({
      spaces: [...window.state.spaces, ...Array.from({ length: 22 }, (_, i) => ({ id: String(i), name: "Space " + i }))],
      openId: "21",
    }));
    const last = await button(page, "Space 21").boundingBox();
    const plus = await button(page, "New space").boundingBox();
    expect(last.x + last.width).toBeLessThanOrEqual(plus.x);
    expect(plus.x + plus.width).toBeLessThanOrEqual(320);
    expect(last.width).toBeGreaterThanOrEqual(44);
    await page.evaluate(() => window.update({
      spaces: [...window.state.spaces, { id: "unknown", locked: true, name: "Locked space" }],
    }));
    const unknown = button(page, "Locked space");
    expect(await unknown.locator("svg.lucide-lock").count()).toBe(1);
    await unknown.press("ContextMenu");
    expect(await menu(page, "Edit").count()).toBe(0);
    await page.evaluate(() => window.update({ locked: true }));
    expect(await button(page, "New space").isDisabled()).toBe(true);
  }, { width: 320, height: 600, hasTouch: true });
}, 30_000);

it("limits assignment to General and restores the cached choice after a refusal", async () => {
  await session.withPage(async fixture => {
    const { page } = fixture;
    await mount(fixture);
    await page.evaluate(async () => {
      const { body, cache } = window.__layoutModules;
      const deviceId = "computer", projectId = "p";
      await cache.writeCached({ deviceId, entityId: projectId, kind: "project-settings" },
        { project_id: projectId, name: "Project", space_id: "second" });
      window.settings = body.mountProjectSettingsBody({
        host: document.querySelector("#settings"), overlay: document.createElement("div"),
        section: "general", route: { deviceId, projectId },
        context: { active: () => true, rpc: () => new Promise(() => {}), deviceId },
        layout: ({ content }) => content, isShown: () => true,
      });
    });
    await page.getByText("Active", { exact: true }).waitFor();
    const picker = page.getByRole("combobox", { name: "Space", exact: true });
    expect(await picker.count()).toBe(0);
    await page.evaluate(() => { window.supported = true; window.update({}); });
    expect(await picker.inputValue()).toBe("second");
    await picker.selectOption("default");
    await page.getByText("Could not move").waitFor();
    expect(await page.evaluate(() => window.assignment)).toEqual(["computer", "p", "default"]);
    expect(await picker.inputValue()).toBe("second");
    await page.evaluate(() => window.update({ locked: true }));
    expect(await picker.isDisabled()).toBe(true);
    await page.evaluate(() => window.settings.dispose());
  });
}, 30_000);

it("drops a late delete error when the projects on screen have changed", async () => {
  await session.withPage(async fixture => {
    const { page } = fixture;
    await mount(fixture);
    await page.evaluate(() => {
      window.__layoutModules.view.registerSpaceProjects("machine", [{ id: "p" }]);
      window.delayedDelete = true;
    });
    await button(page, "Second").click({ button: "right" });
    await menu(page, "Delete").click();
    await button(page, "Delete").click();
    await page.waitForFunction(() => window.releaseDelete);
    await page.evaluate(async () => {
      window.__layoutModules.view.registerSpaceProjects("machine", [{ id: "p", space_id: "second" }]);
      window.releaseDelete();
      await new Promise(requestAnimationFrame);
    });
    expect(await page.content()).not.toContain("Old project detail");
  });
}, 30_000);

it("keeps verified spaces readable and retries the same edit after reconnecting", async () => {
  await session.withPage(async fixture => {
    const { page } = fixture;
    await mount(fixture);
    await page.evaluate(() => { window.missingKey = true; });
    const second = button(page, "Second");
    await second.click();
    expect(await second.getAttribute("aria-pressed")).toBe("true");
    await second.press("ContextMenu");
    await menu(page, "Delete").click();
    await button(page, "Delete").click();
    const reconnect = "Reconnect to a bridge that supports spaces.";
    const dialog = page.getByRole("dialog", { name: "Delete Second?" });
    await dialog.getByRole("alert").filter({ hasText: reconnect }).waitFor();
    await page.evaluate(() => { window.missingKey = false; window.update({ revision: 4 }); });
    await button(page, "Delete").click();
    await dialog.getByText("Changed elsewhere").waitFor();
    await button(page, "Cancel").click();
    await page.evaluate(() => { window.missingKey = true; });
    await second.press("ContextMenu");
    await menu(page, "Edit").click();
    const name = page.getByLabel("Space name");
    await name.fill("Updated name");
    await button(page, "Save").click();
    await page.locator("[data-space-error]").getByText(reconnect).waitFor();
    expect(await name.inputValue()).toBe("Updated name");
    await page.evaluate(() => { window.missingKey = false; });
    await button(page, "Save").click();
    const renamed = button(page, "Updated name");
    await renamed.waitFor();
    await page.evaluate(() => { window.missingKey = true; });
    await renamed.press("ContextMenu");
    await menu(page, "Delete").click();
    await button(page, "Delete").click();
    await page.getByRole("dialog").getByText(reconnect).waitFor();
    await page.evaluate(() => { window.missingKey = false; });
    await button(page, "Delete").click();
    await renamed.waitFor({ state: "detached" });
  });
}, 30_000);

function fillBar(theme) {
  document.documentElement.dataset.theme = theme;
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "coral";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  window.update({ spaces: [
    ...window.state.spaces,
    { id: "photo", name: "Photo", icon: { kind: "image", png_base64: canvas.toDataURL().split(",")[1] } },
    { id: "unknown", name: "Locked space", locked: true },
    ...Array.from({ length: 36 }, (_, i) => ({ id: String(i), name: "Space " + i })),
  ] });
}

async function readBar(bar) {
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  const list = bar.querySelector(".space-list");
  const box = bar.getBoundingClientRect();
  const items = [...bar.querySelectorAll("button")].map(button => {
    const style = getComputedStyle(button);
    const icon = getComputedStyle(button.firstElementChild);
    const { width, height, right } = button.getBoundingClientRect();
    const drawing = button.querySelector("svg, img");
    return {
      width, height, right, color: style.color, pressed: button.getAttribute("aria-pressed"),
      size: drawing ? drawing.getBoundingClientRect().width : parseFloat(icon.fontSize),
      filter: icon.filter, opacity: Number(icon.opacity), outline: style.outlineStyle,
      plain: style.backgroundColor === "rgba(0, 0, 0, 0)" && style.boxShadow === "none"
        && style.borderWidth === "0px" && style.padding === "0px",
    };
  });
  return { items, height: box.height, right: box.right, scrolling: list.scrollWidth > list.clientWidth };
}

const sizes = [320, 390, 1440].flatMap(width => ["light", "dark"].map(theme => ({ width, theme })));
it.each(sizes)("keeps the $theme space bar compact and the open icon distinct at $width", async ({ width, theme }) => {
  const phone = width <= 520;
  await session.withPage(async fixture => {
    const { page } = fixture;
    await mount(fixture);
    await page.evaluate(fillBar, theme);
    const bar = page.locator(".space-bar");
    await bar.locator("img").evaluate(image => image.decode());
    const { items, height, scrolling } = await bar.evaluate(readBar);
    expect(height).toBe(phone ? 40 : 30);
    expect(scrolling).toBe(true);
    expect(items.every(item => item.plain && item.outline === "none")).toBe(true);
    expect(items.every(item => item.width >= (phone ? 44 : 36) && item.height === height)).toBe(true);
    expect(items.at(-1).size).toBe(18);
    expect(items.at(-1).color).toBe(items[3].color);
    expect(items[0].color).not.toBe(items[3].color);
    for (const [index, name] of ["Default", "Second", "Photo", "Locked space"].entries()) {
      await button(page, name).click();
      await page.mouse.move(0, 100);
      const { items: icons } = await bar.evaluate(readBar);
      expect(icons.filter(icon => icon.pressed === "true")).toEqual([icons[index]]);
      expect(icons[index], name).toMatchObject({ size: 20, plain: true, outline: "none", filter: "none", opacity: 1 });
      expect(icons[index].color).toBe(items[0].color);
      for (const other of icons.slice(0, 4).filter(icon => icon.pressed === "false")) {
        expect(other.size).toBe(18);
        expect(other.opacity).toBeLessThan(1);
      }
      for (const other of [icons[1], icons[2]].filter(icon => icon.pressed === "false")) {
        expect(other.filter).toContain("grayscale(1)");
      }
    }
    if (!phone) {
      await button(page, "Photo").hover();
      const hovered = (await bar.evaluate(readBar)).items[2];
      expect(hovered.plain).toBe(true);
      expect(hovered.opacity).toBeGreaterThan(items[2].opacity);
      expect(hovered.filter).toContain("grayscale(1)");
      await page.mouse.down();
      expect((await bar.evaluate(readBar)).items[2].plain).toBe(true);
      await page.mouse.up();
    }
    await page.keyboard.press("Tab");
    expect(await page.locator(".space-bar :focus-visible").evaluate(node => getComputedStyle(node).outlineStyle)).toBe("solid");
    await page.evaluate(() => window.update({ openId: "35" }));
    const end = await bar.evaluate(readBar);
    expect(end.items.at(-1).right).toBe(items.at(-1).right);
    expect(end.items.at(-2).right).toBeLessThanOrEqual(end.right - end.items.at(-1).width);
    await button(page, "New space").click();
    await page.getByLabel("Space name").waitFor();
  }, { width, height: 800, hasTouch: phone });
}, 30_000);
