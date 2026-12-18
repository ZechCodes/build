import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, expect, it } from "vitest";
import { openLayoutSession } from "./layoutHarness.mjs";
import { mountNavigationBreadcrumbs, navigationAppShim, navigationFixtureModules } from "./navigationBreadcrumbSeed.mjs";

let session;
beforeAll(async () => { session = await openLayoutSession({ plugins: [navigationAppShim], moduleGroups: [Object.values(navigationFixtureModules(true))] }); }, 30_000);
afterAll(async () => { await session?.close(); });

for (const width of [390, 1280]) {
  it(`lays out the inbox choices in rows at ${width}px`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await mountNavigationBreadcrumbs(page, basePath, { theme: "dark", kind: "projectTask", inboxHeader: true, layout: "one" });
      // Reapply the competing rules in source order; fixtures can inject imported sheets later.
      const base = await readFile(new URL("../../src/styles.css", import.meta.url), "utf8");
      const layout = await readFile(new URL("../../src/styles/layout.css", import.meta.url), "utf8");
      const layoutRule = layout.match(/\.splitmenu\.layout-menu \.layout-option \{[^}]+\}/)[0];
      const sharedRule = base.match(/\.splitmenu \.mi \{[^}]+\}/)[0];
      await page.addStyleTag({ content: `${layoutRule}\n${sharedRule}` });
      if (width < 900) await page.locator("#inbox-open").click();
      await page.locator("#inbox-rail [data-layout-menu]:visible").first().click();
      const rows = page.locator(".layout-menu .layout-option");
      expect(await rows.count()).toBe(3);
      for (const row of await rows.all()) {
        const info = await row.evaluate((el) => {
          const [icon, text, check] = [...el.children].map((child) => child.getBoundingClientRect());
          const bounds = el.getBoundingClientRect();
          return { direction: getComputedStyle(el).flexDirection, gap: getComputedStyle(el).gap,
            ordered: icon.right <= text.left && text.right <= check.left,
            contained: bounds.left >= 0 && bounds.right <= innerWidth };
        });
        expect(info).toEqual({ direction: "row", gap: "10px", ordered: true, contained: true });
      }
    }, { width });
  });
}
