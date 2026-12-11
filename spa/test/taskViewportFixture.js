import { vi } from "vitest";

// The jsdom suites exercise cache and RPC ownership. Supply a small reading
// area for those tests. The browser suites check the geometry with real CSS.
export function mockTaskViewport() {
  const nativeRect = Element.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function () {
    const pane = this.closest("[data-test-task-viewport]");
    if (!pane) return nativeRect.call(this);
    if (pane === this) return new DOMRect(0, 0, 400, pane.clientHeight);
    if (this.matches(".task-entry, .task-unread-line")) {
      const rows = [...this.parentElement.children].filter((row) => row.matches(".task-entry, .task-unread-line"));
      return new DOMRect(0, 50 + rows.indexOf(this) * 24 - pane.scrollTop, 400, 20);
    }
    return nativeRect.call(this);
  });
}

export function useTaskViewport(pane) {
  pane.dataset.testTaskViewport = "";
  Object.defineProperty(pane, "clientHeight", { configurable: true, value: 400 });
}
