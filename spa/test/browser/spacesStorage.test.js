import { expect, it } from "vitest";
import { loadBrowserModules, withLayoutPage } from "./layoutHarness.mjs";

const account = "72922cfa-c487-4d94-9eb8-0491338a50ab";
const privateId = "a4e06e33-875c-4b9c-a68d-c6a299d3f802";

async function boot(page, basePath) {
  await page.evaluate(id => {
    const meta = document.createElement("meta");
    meta.name = "build-account-id";
    meta.content = id;
    document.head.append(meta);
  }, account);
  await loadBrowserModules(page, { spaces: "src/core/spaces.js" }, basePath);
  return page.evaluate(() => {
    const { bindSpaces, readSpaces } = window.__layoutModules.spaces;
    const first = readSpaces();
    bindSpaces({});
    return first;
  });
}

it("paints a warmed selection synchronously and shares documents without switching live windows", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await boot(page, basePath);
    await page.evaluate(({ account, privateId }) => {
      const spaces = window.__layoutModules.spaces;
      const doc = { version: 1, spaces: [...spaces.readSpaces().spaces,
        { id: privateId, name: "Private", icon: { kind: "default" }, order: 1 }] };
      spaces.publishSpaces(account, doc, 1);
      spaces.openSpace(privateId);
    }, { account, privateId });
    const other = await page.context().newPage();
    await other.goto(page.url());
    expect(await boot(other, basePath)).toMatchObject({ openId: privateId, revision: 1 });
    await other.evaluate(id => {
      const spaces = window.__layoutModules.spaces;
      spaces.openSpace("default");
      spaces.publishSpaces(id, { ...spaces.spaceState(), spaces: spaces.readSpaces().spaces.map(
        row => row.id === "default" ? row : { ...row, name: "Renamed" },
      ) }, 2);
    }, account);
    await page.waitForFunction(() => window.__layoutModules.spaces.readSpaces().revision === 2);
    const [popup] = await Promise.all([
      page.waitForEvent("popup"),
      page.evaluate(() => window.open(location.href, "_blank")),
    ]);
    expect(await boot(popup, basePath)).toMatchObject({ openId: "default", revision: 2 });
    await popup.close();
    await page.reload();
    const first = await boot(page, basePath);
    expect(first.openId).toBe(privateId);
    expect(first.spaces[1].name).toBe("Renamed");
    await other.reload();
    expect(await boot(other, basePath)).toMatchObject({ openId: "default", revision: 2 });
    await other.close();
  });
});
