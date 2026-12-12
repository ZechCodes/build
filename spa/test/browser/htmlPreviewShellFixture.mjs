import { readFileSync } from "node:fs";
import { productionCsp } from "./productionCsp.mjs";

const shell = readFileSync(new URL("../../public/html-preview-shell-v1.html", import.meta.url), "utf8");
const policy = shell.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)">/)[1];

export function serveHtmlPreviewPage(page, url, body) {
  const { origin } = new URL(url);
  const csp = productionCsp.replace("https://getbuild.ing/app/static/", `${origin}/app/static/`);
  return page.route(url, (route) => route.fulfill({
    contentType: "text/html; charset=utf-8",
    headers: { "Content-Security-Policy": csp },
    body,
  }));
}

export function serveHtmlPreviewShell(page) {
  const url = new URL("/app/static/html-preview-shell-v1.html", page.url());
  return page.route(url.href, (route) => route.fulfill({
    contentType: "text/html; charset=utf-8",
    headers: {
      "Content-Security-Policy": `sandbox allow-scripts; ${policy}; frame-ancestors 'self'`,
      "Connection-Allowlist": "(); webrtc=block",
      "X-Frame-Options": "SAMEORIGIN",
    },
    body: shell,
  }));
}
