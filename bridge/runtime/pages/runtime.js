// The page API, version 1 (#410). Build puts this in front of a page and calls
// it with what the page starts from; a preview does the same. It holds no
// authority: every method is a message the host checks and may refuse.
((initial) => {
  const channel = new MessageChannel();
  const port = channel.port1;
  const waiting = new Map();
  const listeners = { theme: new Set(), assets: new Set(), file: new Set() };
  let last = 0;
  let theme = null;

  const paint = (next) => {
    theme = Object.freeze({ mode: next.mode });
    const root = document.documentElement;
    root.dataset.theme = next.mode;
    root.style.colorScheme = next.mode;
    for (const [name, value] of Object.entries(next.tokens)) {
      root.style.setProperty(`--build-${name}`, value);
    }
    return theme;
  };

  const call = (method, params = {}) => new Promise((resolve, reject) => {
    last += 1;
    waiting.set(last, { resolve, reject });
    port.postMessage({ id: last, method, params });
  });

  const settle = ({ id, result, error, code, current }) => {
    const asked = waiting.get(id);
    if (!asked) return;
    waiting.delete(id);
    if (error === undefined) asked.resolve(result);
    else asked.reject(Object.assign(new Error(error), { code, current }));
  };

  const listen = (event, listener) => {
    listeners[event].add(listener);
    return () => listeners[event].delete(listener);
  };

  port.onmessage = ({ data }) => {
    if (!data.event) return settle(data);
    const value = data.event === "theme" ? paint(data.value) : data.value;
    for (const listener of listeners[data.event] ?? []) listener(value);
  };

  // Only an explicit read or a successful save advances this page's base.
  // A change hint, a conflict and the app's View code reads never do.
  const bases = new Map();
  const remember = (path, { text, revision }) => {
    const newline = text.includes("\r\n") ? "\r\n" : "\n";
    const indent = text.match(/\n([ \t]+)\S/)?.[1] ?? "";
    bases.set(path, { revision, newline, indent, final: text.endsWith("\n") });
    return { text, revision };
  };
  const read = async (path) => {
    try {
      return remember(path, await call("files.read", { path }));
    } catch (error) {
      if (error.code === "NOT_FOUND") bases.set(path, null);
      throw error;
    }
  };
  const jsonText = (value, base) => {
    const { indent, newline, final } = base ?? { indent: "  ", newline: "\n", final: true };
    const text = JSON.stringify(value, null, indent);
    if (text === undefined) throw new Error("Expected a JSON value.");
    return text.replaceAll("\n", newline) + (final ? newline : "");
  };
  const write = async (path, value, json) => {
    if (!bases.has(path)) {
      try { await read(path); }
      catch (error) { if (error.code !== "NOT_FOUND") throw error; }
    }
    const base = bases.get(path);
    const text = json ? jsonText(value, base) : value;
    return remember(path, await call("files.write", { path, text, revision: base?.revision ?? null }));
  };

  const watchFile = (path, listener) => {
    if (!listeners.file.size) void call("files.watch", { enabled: true });
    const stop = listen("file", (changed) => {
      if (changed === null || path === changed || path.startsWith(changed + "/")) listener(path);
    });
    return () => {
      if (stop() && !listeners.file.size) void call("files.watch", { enabled: false });
    };
  };

  paint(initial.theme);
  Object.defineProperty(window, "build", {
    value: Object.freeze({
      version: 1,
      project: Object.freeze({ name: initial.project.name }),
      get theme() { return theme; },
      onTheme: (listener) => listen("theme", listener),
      files: Object.freeze({
        read,
        readJson: async (path) => JSON.parse((await read(path)).text),
        write: (path, text) => write(path, text, false),
        writeJson: (path, value) => write(path, value, true),
        list: (path = "") => call("files.list", { path }),
        onChange: watchFile,
      }),
      assets: Object.freeze({
        list: () => call("assets.list"),
        onChange: (listener) => listen("assets", listener),
        preview: (id, version) => call("assets.preview", { id, version }),
        open: (id, version) => call("assets.open", { id, version }),
        download: (id, version) => call("assets.download", { id, version }),
        openTask: (id, version) => call("assets.openTask", { id, version }),
      }),
      requests: Object.freeze({
        open: (request = {}) => call("requests.open", request),
      }),
    }),
  });
  // The sandbox gives a page no origin to name its reader by. The message says
  // only which API this is, and the app takes the port from the frame it made.
  // nosemgrep: javascript.browser.security.wildcard-postmessage-configuration.wildcard-postmessage-configuration
  parent.parent.postMessage({ type: "build.page-hello", api: 1 }, "*", [channel.port2]);
})
