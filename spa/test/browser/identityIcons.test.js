import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { groupInboxBy, expandInboxGroup, projectGroup } from "./inboxGrouping.mjs";
import { captureLayout, useLayoutSession } from "./layoutHarness.mjs";
import { clickInboxChatTitle, inboxChatRow, mountSidePanel, SIDE_PANEL_DEVICE as deviceId,
  SIDE_PANEL_PROJECT as projectId, sidePanelModuleGroups } from "./sidePanelSeed.mjs";

const modules = { icons: "src/core/identityIcons.js", sync: "src/core/iconSync.js", upload: "src/core/iconImage.js",
  toolbar: "src/core/toolbar.js" };
const session = await useLayoutSession([], sidePanelModuleGroups(modules));
const png = readFileSync(new URL("../../public/icon-512.png", import.meta.url)).toString("base64");

async function prepare({ deviceId, projectId, theme, png }) {
  const { icons, layout, sync, upload } = window.__layoutModules;
  sync.startIconSync();
  document.documentElement.dataset.theme = theme;
  layout.revealFace("list", { still: true });
  const input = Uint8Array.from(atob(png), c => c.charCodeAt(0));
  const img = await upload.readIconBitmap(new Blob([input]));
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 128;
  canvas.getContext("2d").drawImage(img, 0, 0, 128, 128);
  img.close();
  const bytes = upload.encodeIconImage(canvas).png_base64;
  window.changeIcon = async (kind, withAgent = false) => {
    const icon = { kind, project_id: projectId, revision: kind, ...(kind === "emoji" ? { emoji: "🦊" } : {}) };
    const list = [icon];
    if (withAgent) list.push({ kind: "image", project_id: projectId, agent_id: "reviewer", revision: "agent-image" });
    await icons.refreshIcons(deviceId, async method => method === "icon.list" ? { icons: list } : { png_base64: bytes });
  };
}

async function expectFace(node, kind, pixels) {
  const face = node.locator(".identity-custom").first();
  await face.waitFor({ state: "visible" });
  await face.locator(kind === "emoji" ? '[data-glyph="🦊"]' : "img").waitFor({ state: "attached" });
  if (kind === "image") await face.locator("img").evaluate(img => img.decode());
  const size = await face.boundingBox();
  expect([size.width, size.height]).toEqual([pixels, pixels]);
  expect(await face.getAttribute("aria-hidden")).toBe("true");
}

it.each([320, 390, 1280].flatMap(width => ["light", "dark"].map(theme => ({ width, theme }))))(
  "renders custom project icons in place at $width in $theme", async ({ width, theme }) => {
    await session.withPage(async ({ page, basePath }) => {
      page.setDefaultTimeout(5000);
      await mountSidePanel(page, basePath, { motion: "reduce", preferred: "workspace", modules });
      await page.evaluate(prepare, { deviceId, projectId, theme, png });
      const shot = async (view, kind) => {
        await page.evaluate(() => document.fonts.ready.then(() => new Promise(resolve => requestAnimationFrame(() => resolve()))));
        await captureLayout(page, `icons-${width}-${theme}-${view}-${kind}.png`);
      };
      for (const kind of ["emoji", "image"]) {
        await page.evaluate(k => window.changeIcon(k), kind);
        await expectFace(await inboxChatRow(page), kind, 15);
        await shot("inbox", kind);
      }
      await page.evaluate(() => window.changeIcon("emoji", true));
      await expectFace(await inboxChatRow(page), "emoji", 15);
      await expectFace(await inboxChatRow(page, "reviewer"), "image", 15);
      await shot("inbox", "both");
      await groupInboxBy(page, "projects");
      const group = projectGroup(page, deviceId + "/" + projectId);
      await expandInboxGroup(group);
      for (const kind of ["emoji", "image"]) {
        await page.evaluate(k => window.changeIcon(k), kind);
        await expectFace(group.locator(".conversation-heading"), kind, 16);
        await shot("projects", kind);
      }
      await clickInboxChatTitle(page);
      const chat = page.locator("#conversation-host");
      for (const kind of ["emoji", "image"]) {
        await page.evaluate(k => window.changeIcon(k), kind);
        await expectFace(chat.locator(".chat-head-identity"), kind, 14);
        await expectFace(chat.locator(".chat-head-project").first(), kind, 13);
        await expectFace(chat.locator(".chat-avatar").first(), kind, 12);
        await shot("header", kind);
      }
      // An agent choice changes the speaker and agent name independently of the project crumb.
      await page.evaluate(async ({ deviceId, projectId }) => {
        const { icons } = window.__layoutModules;
        const list = [{ project_id: projectId, kind: "image", revision: "image" },
          { project_id: projectId, agent_id: "coordinator", kind: "emoji", emoji: "🦊", revision: "other" }];
        await icons.refreshIcons(deviceId, async () => ({ icons: list }));
      }, { deviceId, projectId });
      await expectFace(chat.locator(".chat-head-identity"), "emoji", 14);
      await expectFace(chat.locator(".chat-avatar").first(), "emoji", 12);
      await expectFace(chat.locator(".chat-head-project").first(), "image", 13);
      await page.evaluate(async ({ deviceId, projectId }) => {
        const { app, layout, cache, toolbar } = window.__layoutModules;
        const device = { ...app.App.devices[0], status: "offline", fingerprint: "AABBCCDD" };
        app.App.devices = [device];
        await cache.writeCached(cache.DEVICES_ADDRESS, [device]);
        toolbar.initToolbar();
        const projects = [{ project_id: projectId, name: "Build", path: "/home/dev/Build",
          base_branch: "main", isolation_effective: "worktree" }, { project_id: "docs", name: "Docs" }];
        await cache.writeCached({ deviceId, entityId: "", kind: "device-projects" }, projects);
        layout.revealFace("detail", { still: true });
        location.hash = `#/device/${deviceId}/settings/projects`;
      }, { deviceId, projectId });
      const project = page.locator("a.projrow").first();
      await project.waitFor({ state: "visible" });
      for (const kind of ["emoji", "image"]) {
        await page.evaluate(k => window.changeIcon(k), kind);
        await expectFace(project, kind, 16);
        await shot("settings", kind);
      }
    }, { width, height: 844 });
  }, 60000);
