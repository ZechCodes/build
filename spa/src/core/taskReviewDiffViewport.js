// Open files reserve room before their patches arrive. Observe those slots,
// not the stack, so a hidden tab and distant files cost no body reads.
export function observeReviewPatches(host, load) {
  const observer = globalThis.IntersectionObserver && new IntersectionObserver(nearby, {
    root: host.closest(".task-surface"), rootMargin: "480px 0px",
  });

  function nearby(entries) {
    const paths = [];
    for (const { target, isIntersecting } of entries) {
      if (!isIntersecting || !host.contains(target)) continue;
      observer.unobserve(target);
      paths.push(target.closest("[data-review-path]").dataset.reviewPath);
    }
    if (paths.length) load(paths);
  }

  function watchSlot(slot) {
    if (observer) observer.observe(slot);
    else load([slot.closest("[data-review-path]").dataset.reviewPath]);
  }

  return {
    watch() {
      observer?.disconnect();
      host.querySelectorAll("[data-review-await-patch]").forEach(watchSlot);
    },
    replace(previous, next) {
      const old = previous.querySelector("[data-review-await-patch]");
      if (old) observer?.unobserve(old);
      const slot = next.querySelector("[data-review-await-patch]");
      if (slot) watchSlot(slot);
    },
    dispose() { observer?.disconnect(); },
  };
}
