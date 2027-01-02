const { contextBridge, ipcRenderer } = require("electron");
const invoke = (method, args) =>
  ipcRenderer.invoke("build:bridge-http", method, args);
function on(channel, listener) {
  if (typeof listener !== "function") throw new TypeError("Expected an event listener");
  const receive = (_event, payload) => listener(payload);
  ipcRenderer.on(channel, receive);
  return () => ipcRenderer.removeListener(channel, receive);
}
const facade = {
  discover: (origin) => invoke("discover", [origin]),
  discoverSaved: (origin, identity) => invoke("discoverSaved", [origin, identity]),
  settingsRead: () => invoke("settingsRead", []),
  settingsWrite: (change) => invoke("settingsWrite", [change]),
  hostedNotice: (request) => invoke("hostedNotice", [request]),
  resume: (identity) => invoke("resume", [identity]),
  open: (handle, apiRange) => invoke("open", [handle, apiRange]),
  request: (handle, operationId, params, options = {}) =>
    invoke("request", [handle, operationId, params, options]),
  subscribe: (handle, scope, options) =>
    invoke("subscribe", [handle, scope, options]),
  ack: (stream, sequence) => invoke("ack", [stream, sequence]),
  unsubscribe: (stream) => invoke("unsubscribe", [stream]),
  cancel: (requestId) => invoke("cancel", [requestId]),
  close: (handle) => invoke("close", [handle]),
  resourceV2: 1,
  assetStream: 1,
  assetOpen: (handle, requestId, locator, options) => invoke("assetOpen", [handle, requestId, locator, options]),
  assetSave: (handle, requestId, locator, options) => invoke("assetSave", [handle, requestId, locator, options]),
  assetRead: (requestId) => invoke("assetRead", [requestId]),
  assetClose: (requestId) => invoke("assetClose", [requestId]),
  terminalOpen: (handle, requestId, body) => invoke("terminalOpen", [handle, requestId, body]),
  terminalCall: (terminal, method, params, id) => invoke("terminalCall", [terminal, method, params, id]),
  terminalConsume: (terminal, sequence) => invoke("terminalConsume", [terminal, sequence]),
  terminalDetach: (terminal, attachId) => invoke("terminalDetach", [terminal, attachId]),
  terminalClose: (terminal) => invoke("terminalClose", [terminal]),
  voiceServiceSelection: 1,
  voiceDebug: 1,
  voiceOpen: (handle, requestId, body) => invoke("voiceOpen", [handle, requestId, body]),
  voiceSend: (requestId, bytes) => invoke("voiceSend", [requestId, bytes]),
  voiceConsume: (requestId, sequence) => invoke("voiceConsume", [requestId, sequence]),
  voiceClose: (requestId) => invoke("voiceClose", [requestId]),
  onEvent: (listener) => on("build:bridge-http-event", listener),
  onTerminalEvent: (listener) => on("build:bridge-http-terminal-event", listener),
  onVoiceEvent: (listener) => on("build:bridge-http-voice-event", listener),
};
contextBridge.exposeInMainWorld("buildBridgeHttp", Object.freeze(facade));

function needsNativePaste(event, platform) {
  if (!event.isTrusted || event.isComposing || event.altKey || event.ctrlKey === event.metaKey) return false;
  if (event.metaKey && event.shiftKey) return false;
  const typedV = /^v$/i.test(event.key);
  if (!typedV && (/^\p{Script=Latin}$/u.test(event.key) || event.code !== "KeyV")) return false;
  const platformShortcut = platform === "darwin" ? event.metaKey : event.ctrlKey;
  return !(platformShortcut && typedV && event.code === "KeyV");
}

// Redirect remapped chords and platform aliases through native Paste while
// the terminal has focus. Chromium and the Edit menu handle standard chords.
if (globalThis.process?.isMainFrame) {
  window.addEventListener("keydown", (event) => {
    if (!needsNativePaste(event, process.platform) || !event.target?.closest?.(".term-screen")) return;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) ipcRenderer.send("build:terminal-paste");
  }, true);
}
