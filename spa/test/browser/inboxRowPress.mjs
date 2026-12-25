// Reaching an Inbox row's or project's buttons as a reader does (#639): a mouse
// rests on it, a finger is held on it.

/** Touch `target`, `at` a share of its width, for `held` ms, after a `move` up. */
export async function touchAt(page, target, { move = 0, held = 700, at = 0.3 } = {}) {
  const { x, y, width, height } = await target.boundingBox();
  const from = { x: x + width * at, y: y + height / 2 };
  const touch = await page.context().newCDPSession(page);
  await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [from] });
  if (move) await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: from.x, y: from.y - move }] });
  await page.waitForTimeout(held);
  await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
}

/** Show the buttons of a row or a project's heading. */
export async function revealActions(page, target, { hasTouch }) {
  await target.scrollIntoViewIfNeeded();
  await (hasTouch ? touchAt(page, target) : target.hover({ position: { x: 60, y: 12 } }));
}

export const rowAction = (row, id) => row.locator(`:scope > [data-row-actions] [data-row-action="${id}"]`);

/** Show a row's buttons and press one of them. */
export async function pressRowAction(page, row, id, { hasTouch }) {
  await revealActions(page, row, { hasTouch });
  await (hasTouch ? rowAction(row, id).tap() : rowAction(row, id).click());
}

/** Whether a press at the middle of every button shown in `host` reaches it, inside the window. */
export const actionsAreReachable = (host) => host.evaluate((node) => {
  const buttons = [...node.querySelectorAll(":scope > [data-row-actions] button")];
  return buttons.length > 0 && buttons.every((button) => {
    const { left, right, top, bottom } = button.getBoundingClientRect();
    return left >= 0 && right <= innerWidth && button.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2));
  });
});
