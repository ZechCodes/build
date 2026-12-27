/** @vitest-environment jsdom */
// The one line between a page and the app (#410), at the message level. The
// real browser's isolation is test/browser/projectPages.test.js.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { documentOf, mountPageFrame } from "../../src/core/projectPages/frame.js";

const STARTING = { theme: { mode: "dark", tokens: {} }, project: { name: "</script><b>" } };
const MARKER = "<!--build:page-runtime-->";
let host, frame, answer, shellPort;

const arrive = ({ data, source, origin = "null", ports }) =>
  window.dispatchEvent(new MessageEvent("message", { data, source, origin, ports }));
const heard = (port) => new Promise((resolve) => { port.onmessage = ({ data }) => resolve(data); });

/** jsdom's frame, made to hold a page frame of its own as the shell does. */
function pageWindow() {
  const shell = host.querySelector("iframe").contentWindow;
  shell.document.append(shell.document.createElement("iframe"));
  return shell.frames[0];
}
function hello(source, data = { type: "build.page-hello", api: 1 }, origin = "null") {
  const { port1, port2 } = new MessageChannel();
  arrive({ data, source, origin, ports: [port2] });
  return port1;
}

beforeEach(() => {
  document.body.innerHTML = "<div></div>";
  host = document.body.firstElementChild;
  answer = vi.fn(async (method) => ({ method }));
  frame = mountPageFrame(host, { title: "Assets", html: `<head>${MARKER}</head><p>mine`, starting: () => STARTING, answer });
  shellPort = new MessageChannel();
});
afterEach(() => frame.dispose());

it("puts the API before the page's own code, with nothing in the values read as markup", () => {
  const page = documentOf(`<head>${MARKER}</head><script>mine()</script>`, STARTING);
  expect(page.indexOf("build.page-hello")).toBeLessThan(page.indexOf("mine()"));
  expect(page).toContain("\\u003c/script>\\u003cb>");
  expect(page.match(/<\/script>/g)).toHaveLength(2);
});

it("runs the page with scripts and nothing else allowed", () => {
  const element = host.querySelector("iframe");
  expect(element.getAttribute("sandbox")).toBe("allow-scripts");
  expect(element.getAttribute("src")).toBe("/app/static/html-preview-shell-v2.html");
  expect(element.title).toBe("Assets");
});

it("hands the document to its own shell, once", async () => {
  const { contentWindow } = host.querySelector("iframe");
  const written = heard(shellPort.port1);
  arrive({ data: "build.html-preview-ready", source: window, ports: [shellPort.port2] });
  arrive({ data: "build.html-preview-ready", source: contentWindow, ports: [shellPort.port2] });
  // The press reporter runs before anything the page brings.
  expect(await written).toMatch(/^<script>[^<]*"build\.page-presses"[^<]*<\/script><head>.*<p>mine$/s);
  const again = new MessageChannel();
  const told = vi.fn();
  again.port1.onmessage = told;
  arrive({ data: "build.html-preview-ready", source: contentWindow, ports: [again.port2] });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(told).not.toHaveBeenCalled();
});

it("answers its page's calls, with a refusal said in words", async () => {
  const port = hello(pageWindow());
  let reply = heard(port);
  port.postMessage({ id: 1, method: "assets.list" });
  expect(await reply).toEqual({ id: 1, result: { method: "assets.list" } });
  answer.mockRejectedValueOnce(new Error("Not that."));
  reply = heard(port);
  port.postMessage("noise");
  port.postMessage({ id: 2, method: "rpc" });
  expect(await reply).toEqual({ id: 2, error: "Not that." });
  reply = heard(port);
  frame.send("theme", { mode: "light" });
  expect(await reply).toEqual({ event: "theme", value: { mode: "light" } });
});

it("listens to no other window, origin, version or second hello", async () => {
  const page = pageWindow();
  const refused = [
    hello(window), hello(host.querySelector("iframe").contentWindow),
    hello(page, undefined, "https://app.test"), hello(page, { type: "build.page-hello", api: 2 }),
  ];
  hello(page);
  refused.push(hello(page));
  refused.forEach((port) => port.postMessage({ id: 1, method: "assets.list" }));
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(answer).not.toHaveBeenCalled();
  refused.forEach((port) => port.close());
});

it("refuses in words what a page asks after it reloaded itself", async () => {
  const page = pageWindow();
  hello(page);
  const port = hello(page);
  const reply = heard(port);
  port.postMessage({ id: 1, method: "assets.list" });
  expect(await reply).toEqual({ id: 1, error: "This page reloaded itself. Open it again to use it." });
  expect(answer).not.toHaveBeenCalled();
});

it("hears of presses from its page alone, on the first line it is given", async () => {
  Object.defineProperty(navigator, "userActivation", { value: { isActive: true }, configurable: true });
  const reporting = { type: "build.page-presses" };
  const refused = [hello(window, reporting), hello(host.querySelector("iframe").contentWindow, reporting)];
  expect(await frame.pressed()).toBe(false);
  const page = pageWindow();
  const reporter = hello(page, reporting);
  reporter.onmessage = () => reporter.postMessage("heard");
  refused.push(hello(page, reporting));
  refused.forEach((port) => port.postMessage("pointer"));
  expect(await frame.pressed()).toBe(false);
  reporter.postMessage("pointer");
  expect(await frame.pressed()).toBe(true);
  [reporter, ...refused].forEach((port) => port.close());
  delete navigator.userActivation;
});

it("carries the current contents of a conflicting save across the port", async () => {
  const port = hello(pageWindow());
  const current = { text: "agent", revision: "two" };
  answer.mockRejectedValueOnce(Object.assign(new Error("Changed"), { code: "CONFLICT", current }));
  const reply = heard(port);
  port.postMessage({ id: 9, method: "files.write", params: { path: "test", text: "mine", revision: "one" } });
  expect(await reply).toEqual({ id: 9, error: "Changed", code: "CONFLICT", current });
});
