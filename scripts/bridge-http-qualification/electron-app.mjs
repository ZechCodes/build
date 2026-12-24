// Electron entry for voice.mjs: the shipped main, policies and preload, signed
// in to the local issuer. The driver does everything else from outside.
import { readFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { app } from "electron";
import { fixtureSource } from "../../desktop/test/helpers/electron-sources.mjs";

const { hostedOrigin, accessToken, runDir } =
  JSON.parse(await readFile(process.env.BUILD_HTTP_QUALIFICATION_FIXTURE, "utf8"));
const main = new URL("../../desktop/src/main.mjs", import.meta.url).href;

registerHooks({
  load(url, context, next) {
    const loaded = next(url, context);
    const original = Buffer.from(loaded.source || "").toString();
    const source = fixtureSource(original, { url, main, hostedOrigin });
    return source === original ? loaded : { ...loaded, source };
  },
});
globalThis.qualificationAccessToken = accessToken;
app.setPath("userData", `${runDir}/electron-profile`);
app.on("web-contents-created", (_event, contents) => contents.setAudioMuted(true));
await import(main);
