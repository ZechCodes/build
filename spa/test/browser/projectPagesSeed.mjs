// A project's pages in the app itself (#410), on what the real bridge answered:
// the Rust probe published the files with the agents' own tools, and printed
// the library after the first version and after the next.
import { runBridgeProbe } from "../bridgeFixture.js";
import { openProjectDashboard } from "./projectActivitySeed.mjs";
import { serveHtmlPreviewShell } from "./htmlPreviewShellFixture.mjs";

export const PROJECT = "#/device/device/project/project";
export const ASSETS = `${PROJECT}/page/assets`;
const METHODS = ["project.library", "project.page", "project.asset_read", "tasks.create"];

/** The library in what the probe printed. */
export function libraryIn(output) {
  const encoded = output.match(/PROJECT_LIBRARY_WIRE=(\{[^\r\n]+\})/)?.[1];
  if (!encoded) throw new Error(`the probe printed no library:\n${output.slice(-2000)}`);
  return JSON.parse(encoded);
}

export const publishedLibrary = async () =>
  libraryIn(await runBridgeProbe("project_library_wire_probe", { maxBuffer: 40 * 1024 * 1024 }));

/** A device that answers from one stage of the probe, and files tasks. */
export async function connectDevice(page, stage) {
  await page.evaluate(async ({ stage, methods }) => {
    const { contexts, support } = window.__layoutModules;
    window.__stage = stage;
    window.__calls = [];
    const answers = {
      "project.library": () => window.__stage.library,
      "project.page": ({ page_id }) => window.__stage.pages.find((it) => it.page_id === page_id),
      "project.asset_read": ({ asset_id, version, offset, length }) => {
        const file = window.__stage.files.find((it) => it.asset_id === asset_id && it.version === version);
        const bytes = atob(file.content_b64).slice(offset, offset + length);
        return { ...file, offset, content_b64: btoa(bytes) };
      },
      "tasks.create": (params) => ({ task: { ...params, id: "task-new", number: 9 } }),
    };
    if (stage.textFiles) {
      const read = ({ path }) => {
        const text = stage.textFiles[path];
        if (text == null) throw new Error("No such file or directory");
        const content_b64 = btoa(Array.from(new TextEncoder().encode(text), byte => String.fromCharCode(byte)).join(""));
        return { content_b64, revision: content_b64, editable: true };
      };
      answers["fs.read"] = read;
      answers["fs.write"] = (params) => {
        if (params.expected_revision !== read(params).revision) throw new Error("revision conflict: file changed");
        stage.textFiles[params.path] = atob(params.content_b64);
        return read(params);
      };
      answers["fs.tree"] = ({ path }) => ({
        entries: Object.keys(stage.textFiles).filter(name => name.startsWith(path + "/"))
          .map(name => ({ name: name.slice(path.length + 1), kind: "file" })),
      });
      methods.push("fs.read", "fs.write", "fs.tree");
    }
    const call = async (method, params) => {
      window.__calls.push({ method, params });
      const answer = answers[method]?.(params);
      if (!answer) throw new Error(`The fixture's device has no ${method}`);
      return answer;
    };
    await support.rememberDeviceMethodSupport("device", methods);
    const context = contexts.adoptDeviceSession({ deviceId: "device", call, close() {}, peer() {}, onCarrier() {}, onPush() {} });
    contexts.adoptBridgeSelection(context, { version: "3.68.0" }, null);
  }, { stage, methods: METHODS });
}

/** The account's second device: only then does the header say which one a project is on. */
const addSecondDevice = (page) => page.evaluate(async () => {
  const { app, cache } = window.__layoutModules;
  app.App.devices = [...app.App.devices, { id: "second-device", name: "Second computer", status: "offline" }];
  await cache.writeCached(cache.DEVICES_ADDRESS, app.App.devices);
});

/** What the bridge's push does: the library is another one now. */
export const publish = (page, stage) => page.evaluate((stage) => {
  window.__stage = stage;
  window.__layoutModules.pageEvents.projectLibraryChangedOn("device", { project_id: "project", revision: stage.library.revision });
}, stage);

export async function openProject(page, basePath, stage, { theme = "light", hash = PROJECT } = {}) {
  await openProjectDashboard(page, basePath, {
    theme, hash,
    added: { fileEvents: "src/core/changeEvents.js", contexts: "src/core/deviceContexts.js", voice: "src/core/voiceAgent/controls.js", pageEvents: "src/core/projectPages/events.js" },
    beforeApp: async () => {
      await serveHtmlPreviewShell(page);
      await connectDevice(page, stage);
      await addSecondDevice(page);
    },
  });
}

/** The page's own document: the frame inside the sandboxed shell. */
export const pageFrame = (page) => page.frameLocator(".project-page-frame").frameLocator("iframe");
