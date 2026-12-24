import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { eventually, loadFixture, runElectron } from "./helpers/qualification.mjs";
import { startVoiceProvider } from "./helpers/voice-provider.mjs";

const speech = process.env.BUILD_HTTP_QUALIFICATION_SPEECH;
const skip = !process.env.BUILD_HTTP_QUALIFICATION_FIXTURE || !speech;

// The Electron entry drives the app and asks this process, which is the
// provider, what the bridge sent it.
async function qualifyVoice(t, name, timeout) {
  const fixture = await loadFixture();
  const { port } = JSON.parse(await readFile(resolve(fixture.runDir, "home/voice.json"), "utf8"));
  const { sessions } = await startVoiceProvider(t, port);
  const evidence = resolve(fixture.runDir, "voice-provider.json");
  const publish = setInterval(() => {
    const summary = sessions.map(({ pcm, ...session }) => ({ ...session, blocks: pcm.length }));
    void writeFile(evidence, JSON.stringify(summary));
  }, 100);
  t.after(() => clearInterval(publish));

  // No fake permission prompt: the app's own policy has to grant the microphone.
  const entry = fileURLToPath(new URL(`../../scripts/bridge-http-qualification/${name}.mjs`, import.meta.url));
  const { output } = await runElectron(t, fixture, [
    "--ozone-platform=x11", "--use-fake-device-for-media-stream", `--use-file-for-fake-audio-capture=${speech}`, entry,
  ], timeout);

  await eventually(() => sessions.every(({ open }) => !open), "the provider connections to close", 5000);
  await writeFile(resolve(fixture.runDir, "received.pcm"), Buffer.concat(sessions[0].pcm));
  t.diagnostic(output.split("\n").filter((line) => line.startsWith("PASS")).join("\n"));
  t.diagnostic("Provider heard " + JSON.stringify(sessions.map(({ pcm, heardBlocks, playedMs }) =>
    ({ blocks: pcm.length, heardBlocks, playedMs }))));
  return { fixture, output, sessions };
}

test("voice qualification carries synthetic speech through the real desktop app", { skip, timeout: 170_000 }, async (t) => {
  const { output, sessions } = await qualifyVoice(t, "electron-voice", 150_000);
  assert.match(output, /Voice qualification passed/);
  assert.equal(sessions.length, 2);
});

test("renewal qualification keeps voice through token refreshes until the sign-in ends", {
  skip: skip || !process.env.BUILD_HTTP_QUALIFICATION_ENDING, timeout: 380_000,
}, async (t) => {
  const { fixture, output, sessions } = await qualifyVoice(t, "electron-renewal", 360_000);
  assert.match(output, /Renewal qualification passed/);
  assert.equal(sessions.length, 1);
  for (const token of [fixture.tokens.access_token, fixture.tokens.refresh_token]) assert.ok(!output.includes(token));
});
