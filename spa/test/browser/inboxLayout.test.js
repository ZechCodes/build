import { expect, it } from "vitest";
import { captureLayout, useLayoutSession } from "./layoutHarness.mjs";
import { expandInboxGroup, groupInboxBy, projectGroup } from "./inboxGrouping.mjs";
import { LAYOUT_DEVICE, disposeInboxLayout, inboxLayoutModules, mountInboxLayout, showInboxLayoutFace } from "./inboxLayoutSeed.mjs";

const session = await useLayoutSession([], [Object.values(inboxLayoutModules)]);
const keys = group => group.locator(".conversation-row").evaluateAll(rows => rows.map(row => row.dataset.key));

it.each([1280, 390])("shares the conversation card layout across groupings at %spx", async width => {
  await session.withPage(async ({ page, basePath }) => {
    await mountInboxLayout(page, basePath);
    const list = page.locator("#inbox-list");
    await showInboxLayoutFace(page, "inbox");
    const statusKeys = (await keys(list)).sort();
    expect(statusKeys).toHaveLength(6);

    await groupInboxBy(page, "projects");
    for (const projectId of ["live-project", "quiet-project"]) {
      const group = projectGroup(page, `${LAYOUT_DEVICE}/${projectId}`);
      await expandInboxGroup(group);
      const heading = group.locator(".conversation-heading");
      expect(await group.locator(".conversation-group-count").textContent()).toBe("3");
      expect(await group.locator(".conversation-row[data-kind=task]").count()).toBe(1);
      expect(await group.locator(".conversation-row[data-kind=chat]").count()).toBe(2);
      await heading.press("Space");
      expect(await heading.getAttribute("aria-expanded")).toBe("false");
      expect(await heading.evaluate(button => document.activeElement === button)).toBe(true);
      await heading.press("Enter");
      expect(await heading.getAttribute("aria-expanded")).toBe("true");
    }
    expect((await keys(list)).sort()).toEqual(statusKeys);
    expect(await list.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    await disposeInboxLayout(page);
  }, { width, height: 820, hasTouch: width < 900 });
}, 30_000);

it("keeps assigned and unassigned captures accessible without a nested Recent", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountInboxLayout(page, basePath, { captures: true });
    const list = page.locator("#inbox-list");
    expect(await list.locator(".capture-entry").count()).toBe(0);
    await showInboxLayoutFace(page, "projects");
    const build = projectGroup(page, `${LAYOUT_DEVICE}/live-project`);
    expect(await build.locator(".capture-entry").count()).toBe(2);
    const unassigned = projectGroup(page, "unassigned");
    expect(await unassigned.locator(".capture-entry").count()).toBe(2);
    expect(await list.locator("[data-recent-toggle]").count()).toBe(0);
    await disposeInboxLayout(page);
  }, { width: 1280, height: 820 });
}, 30_000);

async function seedHeadingCounts(page) {
  await page.evaluate(async deviceId => {
    const { cache } = window.__layoutModules;
    const address = kind => ({ kind, deviceId, entityId: "" });
    const projects = [
      { id: "one", name: "One", entity_id: "run-one" },
      { id: "two", name: "Ninety-nine", entity_id: "run-two" },
      { id: "three", name: "One hundred", entity_id: "run-three" },
    ].map(project => ({ ...project, project_id: project.id, projectKey: `${deviceId}/${project.id}`, deviceId }));
    const items = projects.map((project, index) => ({
      kind: "project", projectKey: project.projectKey, project_id: project.id, deviceId, entity_id: project.entity_id,
      agents: Array.from({ length: [1, 99, 100][index] }, (_, ordinal) => ({
        id: `agent-${ordinal}`, name: `Conversation ${ordinal + 1}`, watched: true, unread_count: 1,
      })),
    }));
    await cache.writeCached(address("workspaces"), []);
    await cache.writeCached(address("projects"), projects);
    await cache.writeCached(address("feed"), { projects, workspaces: [], items, runs: items });
  }, LAYOUT_DEVICE);
}

const headingBounds = section => section.evaluate(node => {
  const box = selector => node.querySelector(selector).getBoundingClientRect().toJSON();
  return {
    section: node.getBoundingClientRect().toJSON(),
    label: box(".conversation-heading b"),
    chevron: box(".conversation-heading svg"),
    count: box(".conversation-group-count"),
    action: box("[data-project-tools], [data-inbox-mark-read]"),
  };
});

it.each([1280, 390])("keeps group counts aligned and caps only their visual label at %spx", async width => {
  await session.withPage(async ({ page, basePath }) => {
    await mountInboxLayout(page, basePath);
    await seedHeadingCounts(page);
    const list = page.locator("#inbox-list");
    const unread = list.locator("[data-inbox-group=unread]");
    await unread.getByText("99+", { exact: true }).waitFor();
    expect(await unread.locator(".conversation-heading").getAttribute("aria-label")).toContain("200 conversations");
    const status = await headingBounds(unread);
    expect(status.chevron.left - status.label.right).toBeCloseTo(6, 0);
    expect(status.action.right).toBeLessThanOrEqual(status.count.left);
    expect(status.section.right - status.count.right).toBeLessThan(20);
    await captureLayout(page, `inbox-counts-${width}-status.png`);

    await groupInboxBy(page, "projects");
    const groups = ["one", "two", "three"].map(id => projectGroup(page, `${LAYOUT_DEVICE}/${id}`));
    for (const [index, group] of groups.entries()) {
      const heading = group.locator(".conversation-heading");
      if (await heading.getAttribute("aria-expanded") === "true") await heading.click();
      const count = group.locator(".conversation-group-count");
      expect(await count.textContent()).toBe(["1", "99", "99+"][index]);
      expect(await count.evaluate(node => {
        const text = node.ownerDocument.createRange();
        text.selectNodeContents(node);
        return text.getBoundingClientRect().width <= node.getBoundingClientRect().width;
      })).toBe(true);
      expect(await heading.getAttribute("aria-label")).toContain(["1 conversation", "99 conversations", "100 conversations"][index]);
      const bounds = await headingBounds(group);
      expect(bounds.chevron.left - bounds.label.right).toBeCloseTo(6, 0);
      expect(bounds.count.right).toBeCloseTo(status.count.right, 0);
      expect(bounds.count.width).toBeCloseTo(status.count.width, 0);
    }
    await list.locator(".inbox-scroll").evaluate(node => { node.scrollTop = 0; });
    await captureLayout(page, `inbox-counts-${width}-project.png`);
    await disposeInboxLayout(page);
  }, { width, height: 820, hasTouch: width < 900 });
}, 30_000);
