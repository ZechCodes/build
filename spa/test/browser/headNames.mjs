// What a reader can actually see of each name in a conversation's or a task's
// head (#203). A link squeezed to its icon still "exists" and still has a box,
// so these measure the text itself: how much of it shows, and whether any of
// it was cut.
import { expect } from "vitest";

const NAMES = {
  project: ".chat-head-project > span:last-child, .task-chat-crumb-project",
  device: ".chat-head-device",
  agent: ".chat-head-identity .rail-who-name",
  scope: ".chat-head-scope > span",
};

/** Room for about six letters: enough to tell one name from another. */
export const READABLE_PX = 40;

export const headNames = (head) => head.evaluate((node, names) => {
  const seen = (part) => {
    const style = getComputedStyle(part);
    const edges = ["paddingLeft", "paddingRight", "borderLeftWidth", "borderRightWidth"]
      .reduce((sum, edge) => sum + parseFloat(style[edge]), 0);
    const room = part.getBoundingClientRect().width - edges;
    const text = document.createRange();
    text.selectNodeContents(part);
    const whole = text.getBoundingClientRect().width;
    return { text: part.textContent, shown: Math.min(room, whole), cut: whole > room + 0.5 };
  };
  return Object.fromEntries(Object.entries(names)
    .map(([name, selector]) => [name, node.querySelector(selector)])
    .filter(([, part]) => part?.getClientRects().length)
    .map(([name, part]) => [name, seen(part)]));
}, NAMES);

/** `whole` names must show every letter, `cut` ones must have given way and
 *  still be readable. */
export async function expectHeadNames(head, { whole = [], cut = [] }) {
  const names = await headNames(head);
  const said = JSON.stringify(names);
  for (const name of whole) expect(names[name], `${name} is whole: ${said}`).toMatchObject({ cut: false });
  for (const name of cut) {
    expect(names[name], `${name} gives way: ${said}`).toMatchObject({ cut: true });
    expect(names[name].shown, `${name} is readable: ${said}`).toBeGreaterThanOrEqual(READABLE_PX);
  }
}

/** The press lands on the link where its name is drawn. */
export const nameTakesPress = (link) => link.evaluate((node) => {
  const box = (node.querySelector("span:last-child") || node).getBoundingClientRect();
  return node.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
});
