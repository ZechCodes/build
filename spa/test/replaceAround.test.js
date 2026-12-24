// @vitest-environment jsdom
import { expect, it } from "vitest";
import { replaceAround } from "../src/core/replaceAround.js";

const mount = html => {
  document.body.innerHTML = html;
  return document.body.firstElementChild;
};

it("rebuilds everything but the kept node, which never leaves the document", () => {
  const head = mount('<div class="head" data-old><b>Old</b><span class="bar"><i>x</i><span class="menu"><button>Open</button></span></span></div>');
  const menu = head.querySelector(".menu");
  menu.dataset.live = "yes";
  const moves = new MutationObserver(() => {});
  moves.observe(head, { childList: true, subtree: true });

  replaceAround(head, '<div class="head single"><b>New</b><em>Late</em><span class="bar wide"><span class="menu"></span><u>y</u></span></div>', ".menu");

  expect(document.body.firstElementChild).toBe(head);
  expect(head.querySelector(".menu")).toBe(menu);
  expect(moves.takeRecords().flatMap(record => [...record.removedNodes])).not.toContain(menu);
  expect(head.outerHTML).toBe('<div class="head single"><b>New</b><em>Late</em><span class="bar wide"><span class="menu" data-live="yes"><button>Open</button></span><u>y</u></span></div>');
});

it.each([
  ["the old markup", "<div><b>Old</b></div>", '<div><i class="menu"></i></div>'],
  ["the new markup", '<div><i class="menu"></i></div>', "<div><b>New</b></div>"],
])("replaces the element whole when %s has nothing to keep", (_name, before, after) => {
  const head = mount(before);
  replaceAround(head, after, ".menu");
  expect(document.body.innerHTML).toBe(after);
});
