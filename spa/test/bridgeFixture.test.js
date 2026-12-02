import { expect, it } from "vitest";
import { runFixtureCommand } from "./bridgeFixture.js";

it("reports which fixture subprocess exceeded the remaining file budget", async () => {
  await expect(runFixtureCommand(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    deadline: performance.now() + 100,
  })).rejects.toThrow(/node .*exceeded its \d+ ms fixture subprocess budget/);
});

it("keeps fixture output and the failing subprocess's diagnostics", async () => {
  await expect(runFixtureCommand(process.execPath, ["-e", "console.log('probe payload')"]))
    .resolves.toBe("probe payload\n");
  await expect(runFixtureCommand(process.execPath, ["-e", "console.error('build failure'); process.exitCode = 42"]))
    .rejects.toThrow(/node .*exit 42[\s\S]*build failure/);
});
