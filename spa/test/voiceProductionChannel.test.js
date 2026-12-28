import { afterEach, beforeEach, expect, it, vi } from "vitest";

const VOICE_SETTINGS = ["Voice agent", "Voice computer and service", "Voice permissions"];

beforeEach(() => {
  vi.stubEnv("DEV", false);
  vi.resetModules();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

it.each([["a production build", undefined], ["a build named prod", "prod"], ["a dev-channel build", "dev"]])(
  "%s has the voice settings", async (_name, channel) => {
    vi.stubEnv("VITE_BUILD_CHANNEL", channel);
    const [config, route, search] = await Promise.all([
      import("../src/config.js"), import("../src/core/appSettingsRoute.js"), import("../src/core/appSettingsSearch.js"),
    ]);
    expect(config.BUILD_CHANNEL).toBe(channel ?? "prod");
    expect(config.voiceProofBrowser()).toBe(true);
    expect(route.appSettingsSection("voice-agent")).toBe("voice-agent");
    expect(search.appSettingsEntries().filter(({ category }) => category === "voice-agent").map(({ name }) => name))
      .toEqual(VOICE_SETTINGS);
  });
