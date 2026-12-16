import { execFile } from "node:child_process";
import { availableParallelism } from "node:os";
import { promisify } from "node:util";
import { expect, it } from "vitest";

const probe = `
  import { createVitest, parseCLI } from "vitest/node";
  const { options } = parseCLI(["vitest", "run", ...process.argv.slice(1)]);
  const vitest = await createVitest("test", options);
  try {
    console.log(JSON.stringify(Object.fromEntries(vitest.projects.map((project) => [
      project.name, project.config.maxWorkers ?? vitest.config.maxWorkers,
    ]))));
  } finally {
    await vitest.close();
  }
`;

it("shares the default worker budget and honors a CLI override in both projects", async () => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("VITEST")));
  const resolveBudgets = async (...args) => {
    const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "--eval", probe, "--", ...args], { env });
    return JSON.parse(stdout);
  };
  const normalBudget = Math.max(1, Math.min(12, Math.floor(availableParallelism() / 2)));
  expect(await resolveBudgets()).toEqual({ unit: normalBudget, layout: normalBudget });
  for (const budget of [1, 4]) {
    expect(await resolveBudgets(`--maxWorkers=${budget}`)).toEqual({ unit: budget, layout: budget });
  }
}, 60_000);
