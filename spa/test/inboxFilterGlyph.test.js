// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { createInboxHeader } from "../src/core/inboxHeader.js";

it("renders the funnel on the inbox filter control", () => {
  document.body.innerHTML = '<div id="inbox-header"></div>';
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  const header = createInboxHeader({ host: document.querySelector("#inbox-header"),
    create: vi.fn(), onFilter: vi.fn(), onReset: vi.fn() });
  expect(header.filterButton.querySelector("svg")?.classList.contains("lucide-funnel")).toBe(true);
});
