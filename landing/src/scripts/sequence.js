// Each example is a native radio group. Advancing it never moves keyboard focus.
const still = matchMedia("(prefers-reduced-motion: reduce), (prefers-reduced-data: reduce)");
const connection = navigator.connection;
const readingTime = 3600;

function playOnce(group) {
  const dispatch = group.closest(".dispatch");
  const steps = [...group.querySelectorAll("input")];
  const events = new AbortController();
  const { signal } = events;
  let visible = false;
  let timer;

  function stop() {
    clearTimeout(timer);
    observer.disconnect();
    events.abort();
    dock?.disconnect();
  }

  function advance() {
    const index = steps.findIndex(step => step.checked);
    steps[index + 1].checked = true;
    schedule();
  }

  function schedule() {
    clearTimeout(timer);
    if (steps.at(-1).checked || still.matches || connection?.saveData) return stop();
    if (dispatch?.hasAttribute("data-motion") && !dispatch.hasAttribute("data-docked")) return;
    if (visible && !document.hidden) timer = setTimeout(advance, readingTime);
  }

  // Keep the current frame if scrolled away. Interacting gives the reader
  // permanent control, even after leaving and returning to this example.
  const observer = new IntersectionObserver(([entry]) => {
    visible = entry.intersectionRatio >= 0.4;
    schedule();
  }, { threshold: 0.4 });
  const dock = dispatch && new MutationObserver(schedule);
  dock?.observe(dispatch, { attributes: true, attributeFilter: ["data-docked", "data-motion"] });
  observer.observe(group);
  for (const type of ["click", "keydown", "focusin"]) {
    document.addEventListener(type, event => {
      if (visible || group.contains(event.target)) stop();
    }, { capture: true, signal });
  }
  document.addEventListener("visibilitychange", schedule, { signal });
  still.addEventListener("change", schedule, { signal });
  connection?.addEventListener("change", schedule, { signal });
}

if (!still.matches && !connection?.saveData) {
  document.querySelectorAll(".sequence").forEach(playOnce);
}
