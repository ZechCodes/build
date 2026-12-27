// The host of a standalone preview (#410): sample data, no Build. It answers
// the page API the way the app does, and says what the app would have done.
(({ document: html, runtime, base, title }) => {
  const dark = location.hash.includes("dark")
    || (!location.hash.includes("light") && matchMedia("(prefers-color-scheme: dark)").matches);
  const tokens = dark
    ? { bg: "#17171a", surface: "#212126", text: "#ececf0", muted: "#a0a0aa", border: "#35353c", accent: "#8fa8ff", "on-accent": "#14141a" }
    : { bg: "#ffffff", surface: "#f6f6f7", text: "#1b1b1f", muted: "#66666e", border: "#dedee3", accent: "#3355dd", "on-accent": "#ffffff" };
  const picture = (hue, words) => `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 400"><rect width="640" height="400" fill="hsl(${hue} 60% 70%)"/><circle cx="460" cy="130" r="60" fill="hsl(${hue + 40} 80% 85%)"/><path d="M0 400 200 190 340 320 440 230 640 400z" fill="hsl(${hue} 45% 40%)"/><text x="24" y="48" font-family="sans-serif" font-size="26" fill="#0008">${words}</text></svg>`,
  )}`;
  const version = (number, fileName, mime, size, extra = {}) => ({
    version: number, fileName, mime, size, createdAt: `2026-12-${10 + number}T10:00:00Z`, task: null, note: null, ...extra,
  });
  const assets = [
    { id: "asset-hero", name: "Hero image", versions: [
      version(1, "hero.png", "image/png", 412_000, { task: { number: 42, title: "Draw the hero image" } }),
      version(2, "hero.png", "image/png", 398_000, { note: "Warmer light, no lens flare" }),
    ] },
    { id: "asset-brief", name: "Launch brief with a name long enough to be cut short", versions: [version(1, "brief.md", "text/markdown", 2_100)] },
    { id: "asset-data", name: "Survey results", versions: [version(1, "survey.zip", "application/zip", 9_400_000)] },
  ];
  const previewOf = (id, number) => {
    if (id === "asset-hero") return { kind: "image", url: picture(number * 120, `Hero, version ${number}`) };
    if (id === "asset-brief") return { kind: "text", text: "# Launch brief\n\nOne page, three claims, one call to action.", truncated: false };
    return { kind: "none" };
  };
  const say = (words) => {
    const line = document.querySelector("output");
    line.textContent = words;
    line.hidden = false;
  };
  const named = ({ id, version: number }) => `${assets.find((asset) => asset.id === id)?.name}, version ${number}`;
  // In-memory only. Reloading the preview restores the examples.
  const files = new Map();
  let revision = 0;
  const save = (path, text) => {
    const saved = { text, revision: String(++revision) };
    files.set(path, saved);
    return saved;
  };
  save("settings.json", JSON.stringify({
    siteName: "Northstar", itemsPerPage: 12, showPrices: true,
    accentColor: "#197462", categories: ["Prints", "Books", "Objects"],
  }, null, 2) + "\n");
  save("notes/brief.md", "# Launch brief\n");
  const list = (folder) => {
    const prefix = folder ? folder + "/" : "";
    const entries = new Map();
    for (const path of files.keys()) {
      if (!path.startsWith(prefix)) continue;
      const [name, child] = path.slice(prefix.length).split("/");
      entries.set(name, { name, kind: child ? "directory" : "file" });
    }
    return [...entries.values()];
  };
  let watching = false;
  const methods = {
    "files.watch": ({ enabled }) => { watching = enabled; },
    "files.list": ({ path }) => list(path),
    "files.read": ({ path }) => {
      if (!files.has(path)) throw Object.assign(new Error("File not found"), { code: "NOT_FOUND" });
      return files.get(path);
    },
    "files.write": ({ path, text, revision }, port) => {
      const current = files.get(path);
      if ((current?.revision ?? null) !== (revision ?? null)) {
        throw Object.assign(new Error("The file changed. Reload it before saving."), { code: "CONFLICT", current });
      }
      const saved = save(path, text);
      if (watching) port.postMessage({ event: "file", value: path });
      return saved;
    },
    "assets.list": () => assets,
    "assets.preview": ({ id, version: number }) => previewOf(id, number),
    "assets.open": (params) => say(`Build would open ${named(params)}`),
    "assets.download": (params) => say(`Build would download ${named(params)}`),
    "assets.openTask": (params) => say(`Build would open the task of ${named(params)}`),
    "requests.open": ({ assetId, version: number, title: asked }) => say(assetId
      ? `Build would open a request for ${named({ id: assetId, version: number })}`
      : `Build would open a new request${asked ? `: ${asked}` : ""}`),
  };
  const frame = document.querySelector("iframe");
  addEventListener("message", ({ source, data, ports }) => {
    if (source !== frame.contentWindow || data?.type !== "build.page-hello") return;
    ports[0].onmessage = ({ data: { id, method, params } }) => {
      try {
        if (!Object.hasOwn(methods, method)) throw new Error(`the page API has no ${method}`);
        ports[0].postMessage({ id, result: methods[method](params, ports[0]) });
      } catch (error) {
        ports[0].postMessage({ id, error: error.message, code: error.code, current: error.current });
      }
    };
  });
  const initial = JSON.stringify({ project: { name: "Sample project" }, theme: { mode: dark ? "dark" : "light", tokens } });
  document.title = title;
  frame.title = title;
  frame.srcdoc = html.replace("<!--build:page-runtime-->", () => `<style>${base}</style><script>${runtime}(${initial})<\/script>`);
})
