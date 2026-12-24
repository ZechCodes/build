import assert from "node:assert/strict";

const replaced = (source, from, to) => {
  assert.ok(source.includes(from), "the desktop source no longer contains: " + from);
  return source.replace(from, () => to);
};

const edits = {
  "./security-policy.mjs": (source, { hostedOrigin }) => replaced(source,
    'export const APP_URL = "https://getbuild.ing/app/desktop";',
    `export const APP_URL = ${JSON.stringify(hostedOrigin + "/app/desktop")};`),
  "./bridge-http-contract.mjs": (source, { hostedOrigin }) => replaced(source,
    'export const HOSTED_ORIGIN = "https://getbuild.ing";',
    `export const HOSTED_ORIGIN = ${JSON.stringify(hostedOrigin)};`),
  "./oauth.mjs": (source, { hostedOrigin }) => replaced(source,
    'export const TOKEN_URL = "https://getbuild.ing/oauth/token";',
    `export const TOKEN_URL = ${JSON.stringify(hostedOrigin + "/oauth/token")};`),
  "./main.mjs": (source) => replaced(
    replaced(source, 'app.setAsDefaultProtocolClient("getbuilding");', ""),
    "void startAuthentication().finally(() => { starting = false; });",
    "useTokens(globalThis.qualificationTokens, { routine: false }); delete globalThis.qualificationTokens;" +
      "mainWindow = createWindow(); starting = false;"),
};

/** The shipped desktop sources, changed only to use the local issuer and to
 *  start signed in with its seeded tokens. */
export function fixtureSource(source, { url, main, hostedOrigin }) {
  const file = Object.keys(edits).find((name) => new URL(name, main).href === url);
  return file ? edits[file](source, { hostedOrigin }) : source;
}
