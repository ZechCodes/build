// A project's library as the bridge answers `project.library`: two assets, the
// first with two versions, and one page.
const version = (number, fields = {}) => ({
  version: number, file_name: `hero-v${number}.png`, mime: "image/png", size: 68, sha256: "0".repeat(64),
  created_at: `2026-12-0${number}T10:00:00Z`, agent_id: "agent-1", ...fields,
});

export const libraryOf = (fields = {}) => ({
  project_id: "project", revision: 1,
  pages: [{ id: "assets", title: "Assets", icon: "images", api: 1, version: "v1",
    updated_at: "2026-12-01T10:00:00Z", source: { kind: "build", sha256: "1".repeat(64) } }],
  assets: [
    { id: "hero", name: "Launch hero", versions: [
      version(1), version(2, { task: { id: "task-1", number: 7, title: "Draw the hero" }, note: "Warmer" }),
    ] },
    { id: "brief", name: "Brief", versions: [version(3, { file_name: "brief.md", mime: "text/markdown" })] },
  ],
  ...fields,
});
