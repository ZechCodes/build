// The page API, version 1 (#410). Build puts this in front of a page and calls
// it with what the page starts from; a preview does the same. It holds no
// authority: every method is a message the host checks and may refuse.
((initial) => {
  const channel = new MessageChannel();
  const port = channel.port1;
  const waiting = new Map();
  const listeners = { theme: new Set(), assets: new Set() };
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

  const settle = ({ id, result, error }) => {
    const asked = waiting.get(id);
    if (!asked) return;
    waiting.delete(id);
    if (error === undefined) asked.resolve(result);
    else asked.reject(new Error(error));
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

  paint(initial.theme);
  Object.defineProperty(window, "build", {
    value: Object.freeze({
      version: 1,
      project: Object.freeze({ name: initial.project.name }),
      get theme() { return theme; },
      onTheme: (listener) => listen("theme", listener),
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
