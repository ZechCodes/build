// Patch the differences between successive renders. The live tree can also
// hold UI that the renderer never declared, such as a mounted picker.
import { orderKeptChildren } from "./domPatch.js";

const PATCH_KEY = "data-patch-key";
const element = node => node.nodeType === 1;

function keyedSiblings(children, rendered) {
  const counts = new Map();
  return children.map(child => {
    const node = rendered(child);
    const identity = element(node) ? node.getAttribute(PATCH_KEY) ?? node.id : "";
    const base = JSON.stringify([node.nodeName, identity]);
    const count = counts.get(base) || 0;
    counts.set(base, count + 1);
    return [JSON.stringify([base, count]), child];
  });
}

function createNode(rendered) {
  const node = rendered.cloneNode(false);
  const children = [...rendered.childNodes].map(createNode);
  if (children.length) node.append(...children.map(child => child.node));
  return { node, rendered, children };
}

function patchChildren(parent, previous, rendered) {
  const standing = new Map(keyedSiblings(previous, child => child.rendered));
  const next = keyedSiblings([...rendered.childNodes], node => node).map(([key, node]) => {
    const child = standing.get(key);
    if (!child) return createNode(node);
    standing.delete(key);
    return patchNode(child, node);
  });
  orderKeptChildren(parent, next.map(child => child.node));
  for (const { node } of standing.values()) node.remove();
  return next;
}

function patchAttribute(node, name, value) {
  if (node.getAttribute(name) === value) return;
  if (value === null) node.removeAttribute(name);
  else node.setAttribute(name, value);
}

function patchInputValue(node, before, after) {
  if (!node.matches("input[value][type=text], input[value]:not([type])")) return;
  if (before.defaultValue === after.defaultValue || node.value !== before.defaultValue) return;
  const selection = [node.selectionStart, node.selectionEnd, node.selectionDirection];
  return () => {
    if (node.value !== after.defaultValue) node.value = after.defaultValue;
    if (node === node.ownerDocument.activeElement) node.setSelectionRange(...selection);
  };
}

function patchAttributes(node, before, after) {
  const syncValue = patchInputValue(node, before, after);
  const names = new Set([...before.getAttributeNames(), ...after.getAttributeNames()]);
  for (const name of names) {
    const value = after.getAttribute(name);
    if (value !== before.getAttribute(name)) patchAttribute(node, name, value);
  }
  syncValue?.();
  if (node.tagName === "INPUT" && before.checked !== after.checked) node.checked = after.checked;
}

function replaceRenderedChildren(parent, rendered) {
  const children = [...rendered.childNodes].map(createNode);
  parent.replaceChildren(...children.map(child => child.node));
  return children;
}

function patchTextChildren(parent, after) {
  const live = [...parent.childNodes];
  if (live.length !== after.childNodes.length) return replaceRenderedChildren(parent, after);
  return [...after.childNodes].map((rendered, index) => {
    const node = live[index];
    if (node.nodeType !== rendered.nodeType) {
      const replacement = createNode(rendered);
      node.replaceWith(replacement.node);
      return replacement;
    }
    if (node.nodeValue !== rendered.nodeValue) node.nodeValue = rendered.nodeValue;
    return { node, rendered, children: [] };
  });
}

function patchElement(child, after) {
  const { node, rendered: before } = child;
  patchAttributes(node, before, after);
  // Some controls update their own notices between renders.
  if (before.childElementCount === 0 && after.childElementCount === 0 && before.innerHTML !== after.innerHTML) {
    child.children = patchTextChildren(node, after);
  } else {
    child.children = patchChildren(node, child.children, after);
  }
  if (node.tagName === "SELECT" && before.value !== after.value && node.value !== after.value) node.value = after.value;
}

function patchNode(child, after) {
  if (child.rendered.isEqualNode(after)) return child;
  if (element(after)) patchElement(child, after);
  else if (child.node.nodeValue !== after.nodeValue) child.node.nodeValue = after.nodeValue;
  child.rendered = after;
  return child;
}

/** This painter owns the children declared in its markup. It leaves the live
 * values and any separately mounted children in place between renders. */
export function retainMarkup(host, surround = update => update()) {
  let previousHtml, previousValue;
  let children;
  return html => {
    if (html === previousHtml) return false;
    const rendered = host.cloneNode(false);
    rendered.innerHTML = html;
    surround(() => {
      if (children) {
        children = patchChildren(host, children, rendered);
        if (host.tagName === "SELECT" && previousValue !== rendered.value && host.value !== rendered.value) host.value = rendered.value;
      } else {
        children = replaceRenderedChildren(host, rendered);
      }
    });
    previousHtml = html;
    previousValue = rendered.value;
    return true;
  };
}
