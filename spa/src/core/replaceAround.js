// Rebuilding an element around one node that has to stay where it is. A node
// taken out of the document and put back loses its focus, its motion and any
// press already down on it, so everything else is replaced in place instead.

const childHolding = (element, node) => [...element.childNodes].find((child) => child.contains(node));

function takeAttributes(element, replacement) {
  for (const { name } of [...element.attributes]) {
    if (!replacement.hasAttribute(name)) element.removeAttribute(name);
  }
  for (const { name, value } of replacement.attributes) element.setAttribute(name, value);
}

function rebuildAround(element, replacement, kept, stand) {
  if (element === kept) return;
  takeAttributes(element, replacement);
  const branch = childHolding(element, kept);
  const standBranch = childHolding(replacement, stand);
  const nodes = [...replacement.childNodes];
  const at = nodes.indexOf(standBranch);
  for (const child of [...element.childNodes]) if (child !== branch) child.remove();
  branch.before(...nodes.slice(0, at));
  branch.after(...nodes.slice(at + 1));
  rebuildAround(branch, standBranch, kept, stand);
}

/** Give `element` the form of `markup`, leaving the node `keptSelector` names
 *  untouched where both have one. Without one in each, `element` is replaced. */
export function replaceAround(element, markup, keptSelector) {
  const template = element.ownerDocument.createElement("template");
  template.innerHTML = markup;
  const replacement = template.content.firstElementChild;
  const kept = element.querySelector(keptSelector);
  const stand = replacement.querySelector(keptSelector);
  if (kept && stand) rebuildAround(element, replacement, kept, stand);
  else element.replaceWith(replacement);
}
