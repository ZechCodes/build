import { expect } from "vitest";

/** Wait until an async predicate run in the page resolves to a truthy value.
 *
 * page.waitForFunction cannot: it takes the predicate's promise itself as a
 * truthy answer and ends on its first poll. The default limit is Playwright's. */
export const waitForAsync = (page, predicate, arg, { timeout = 30_000 } = {}) =>
  expect.poll(() => page.evaluate(predicate, arg), { timeout }).toBeTruthy();
