import { orderKeptChildren } from './domPatch.js';

const folderControls = ['folderValue', 'folderName', 'folderBranch', 'folderChoose', 'folderRemove', 'folderAdd'];

function targetRowKey(row) {
  const target = row.querySelector('[data-create-target]');
  return JSON.stringify([target.dataset.kind, target.dataset.createKey]);
}

// Search can reorder the same target in two sections. Match each row by its
// device and target within its own section, and form fields by their role.
function childKey(node) {
  if (node.nodeType !== Node.ELEMENT_NODE) return node.nodeType;
  if (node.classList.contains('create-target-row')) return targetRowKey(node);
  if (node.tagName === 'OPTION') return node.value;
  const marker = folderControls.find(name => Object.hasOwn(node.dataset, name));
  if (marker) return `${node.tagName}:${marker}:${node.dataset[marker]}`;
  return JSON.stringify([node.tagName, node.id, node.className, node.dataset.createSection,
    node.getAttribute('for')]);
}

function indexChildren(parent) {
  const byKey = new Map();
  for (const child of parent.childNodes) {
    const key = childKey(child);
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(child);
  }
  return byKey;
}

function patchAttributes(live, next) {
  const input = live.tagName === 'INPUT';
  for (const { name, value } of next.attributes) {
    // The live value belongs to the draft. Updating its default also touches
    // pristine text controls, even when their displayed value is already right.
    if (input && name === 'value') continue;
    if (live.getAttribute(name) !== value) live.setAttribute(name, value);
  }
  for (const { name } of [...live.attributes]) {
    if (!next.hasAttribute(name)) live.removeAttribute(name);
  }
}

function patchValue(live, value) {
  if (live.tagName !== 'INPUT' && live.tagName !== 'SELECT') return;
  if (live.value === value) return;
  const start = live.selectionStart;
  const end = live.selectionEnd;
  const direction = live.selectionDirection;
  live.value = value;
  if (start != null) live.setSelectionRange(start, end, direction);
}

function patchChildren(live, next) {
  const byKey = indexChildren(live);
  const retained = [...next.childNodes].map(child => {
    const held = byKey.get(childKey(child))?.shift();
    if (!held) return child;
    patchNode(held, child);
    return held;
  });
  orderKeptChildren(live, retained);
  for (const retired of byKey.values()) {
    for (const child of retired) child.remove();
  }
}

function patchNode(live, next) {
  if (live.nodeType !== Node.ELEMENT_NODE) {
    if (live.nodeValue !== next.nodeValue) live.nodeValue = next.nodeValue;
    return;
  }
  // The picker owns the open menu, including its focus and tentative harness.
  if (next.hasAttribute('data-project-agent-picker')) return;
  const value = next.value;
  patchAttributes(live, next);
  patchChildren(live, next);
  patchValue(live, value);
}

export function patchCreateWorkspaceForm(body, html) {
  const template = document.createElement('template');
  template.innerHTML = html;
  patchChildren(body, template.content);
}
