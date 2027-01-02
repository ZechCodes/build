// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { registerSpaceProjects } from "../src/core/spaceView.js";
import { savedNotice } from "../src/sheets/projectSources.js";
import { inventoryAuditHtml } from "../src/core/secretInventoryRender.js";

describe("settings that can refer to other projects", () => {
  it("does not name a private checkout or its path when a shared remote update fails", () => {
    registerSpaceProjects("machine", [{ id: "public" }, { id: "hidden", space_id: "private" }]);
    const workspaces = [{ id: "one", project_id: "public", name: "Web" }, { id: "two", project_id: "hidden", name: "Falcon" }];
    const checkouts_failed = workspaces.map(row => ({ workspace_id: row.id, path: "/" + row.name }));
    const { warning } = savedNotice({ checkouts_failed }, workspaces, "machine");
    expect(warning).toContain("Web");
    expect(warning).not.toContain("Falcon");
  });

  it("does not expose an agent from an unidentified project in a shared environment's audit", () => {
    registerSpaceProjects("machine", [{ id: "public" }, { id: "hidden", space_id: "private" }]);
    const row = { secret_id: "token", name: "Shared token", source: { kind: "environment" } };
    const record = { events: [{ actor_kind: "agent", actor_id: "Falcon", outcome: "released", sequence: 1 }] };
    const html = inventoryAuditHtml({ row, record }, id => id);
    expect(html).toContain("released");
    expect(html).not.toContain("Falcon");
  });
});
