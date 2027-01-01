// After the dashboard docks, distances are in stage heights. The reader owns
// the clock. No wheel interception, timers, animation loops or synthetic taps.
const ramp = (x, a, b) => Math.max(0, Math.min(1, (x - a) / (b - a)));
function ease(x, a, b) {
  const t = ramp(x, a, b);
  return t * t * (3 - 2 * t);
}

export function journey(scene, signal, jump) {
  const find = selector => scene.querySelector(selector);
  const stage = find(".stage");
  const overview = find(".overview");
  const sky = find(".sky img");
  const row = find(".route-row");
  const walk = find(".walk");
  const voice = find(".conversation");
  const bench = find(".bench");
  const code = find(".code");
  const signalRings = document.createElement("div");
  signalRings.className = "signal";
  signalRings.setAttribute("aria-hidden", "true");
  stage.append(signalRings);
  const rings = Array.from({ length: 3 }, () => signalRings.appendChild(document.createElement("i")));
  const wave = find(".wave");
  const bars = Array.from({ length: 51 }, () => wave.appendChild(document.createElement("i")));
  const lines = [...find(".exchange").children];
  const styled = new Set();
  let phone, origin, last, magnification;

  function paint(el, transform, opacity = 1) {
    styled.add(el);
    el.style.opacity = opacity;
    el.style.transform = opacity ? transform : "none";
  }

  function section(el, visible) {
    if (!visible && el.hasAttribute("data-current")) el.removeAttribute("style");
    el.toggleAttribute("data-current", visible);
    return visible;
  }

  // Keep manual radio choices. Keyboard focus can always reach a pane that
  // isn't currently in view, including each capture's full-resolution link.
  // Each stop has a visible animation interval and an absolute scroll destination.
  const stops = [
    [find(".answer"), 1.2, 2.78, 2.32],
    [find(".voice"), 3.5, 4.76, 6.05],
    [find(".workspace"), 5.45, 6.8, 7.15],
    [find(".devices"), 7, 7.35, 8.66],
    [find(".changes"), 8.22, 10.97, 10.9],
  ];
  const manual = new Set();
  function takeControl(event) {
    const group = event.target.closest(".sequence");
    if (group) {
      manual.add(group);
      group.dataset.manual = "";
    }
  }
  scene.addEventListener("focusin", event => {
    takeControl(event);
    for (const [el, start, end, at] of stops) {
      if (el.contains(event.target) && (last < start || last > end)) jump(at);
    }
  }, { signal });
  scene.addEventListener("click", takeControl, { signal });
  function select(name, step) {
    const group = find(name);
    if (manual.has(group)) return;
    const input = group.querySelectorAll("input")[step];
    if (!input.checked) input.checked = true;
  }

  function measure() {
    last = undefined;
    phone = stage.clientWidth <= 760;
    const workspace = find(".workspace");
    magnification = phone ? Math.min(1.27, .88 * stage.clientWidth / workspace.offsetWidth,
      .93 * stage.clientHeight / workspace.offsetHeight) - 1 : 0;
    const panel = find(".dashboard");
    const top = find(".tasks").offsetTop + find(".tasks .screens").offsetTop;
    // The #208 row in the two native Tasks layouts.
    origin = {
      y: top + panel.offsetHeight * (phone ? .425 : 282 / 538) - stage.clientHeight / 2,
      scale: panel.offsetWidth * (phone ? .887 : 795 / 841) / row.offsetWidth,
    };
  }

  function trail(p, resumed) {
    const lift = ease(p, .16, .95);
    const open = ease(p, .63, 1.2);
    const leave = ease(p, 2.77, 3.41);
    // Lift #208 from its actual row to the top of the question pane.
    const x = phone ? 0 : stage.clientWidth * .23 * lift;
    const y = origin.y * (1 - lift) + stage.clientHeight * (phone ? -.025 : -.24) * lift;
    paint(row, `translate3d(${x}px,${y}px,0) scale(${origin.scale * (1 - lift) + lift})`,
      ease(p, .13, .19) * (1 - ease(p, .76, .98)));
    paint(find(".trail-intro h2"), `translateY(${(1 - lift) * 60}%)`, lift);
    paint(find(".choice"), `translateY(${(1 - open) * 60}%)`, open);
    paint(walk, `translateY(${-55 * leave}%)`, ease(p, .43, .79) * (1 - ease(p, 2.77, 3.15)));
    const answer = find(".answer");
    paint(answer, `translateY(${(1 - open) * 10}%) scale(${.72 + .28 * open - .55 * leave})`,
      ease(p, .78, 1.05));
    find(".answer .screens").style.clipPath = open === 1 ? "" : `inset(-6% -10% ${100 - 106 * open}% round 14px)`;
    select(".answer", p < 1.75 ? 0 : p < 2.26 ? 1 : resumed ? 3 : 2);
    const send = p > 1.98;
    const tap = send ? ramp(p, 2.07, 2.36) : ramp(p, 1.57, 1.89);
    answer.style.setProperty("--tap-x", send ? "81%" : "20%");
    answer.style.setProperty("--tap-y", send ? "94%" : "73%");
    answer.style.setProperty("--tap", tap);
    answer.style.setProperty("--ring", Math.sin(tap * Math.PI));
    answer.style.setProperty("--sent", ease(p, 2.26, 2.48));
  }

  // The sent answer ripples out into the microphone's waveform.
  function echo(p) {
    const travel = ease(p, 2.72, 3.23);
    const x = phone ? -16 : 17;
    const y = phone ? 36 : 29;
    paint(signalRings, `translate3d(${x * (1 - travel)}vw,${y * (1 - travel)}svh,0)`,
      ease(p, 2.72, 2.94) * (1 - ease(p, 3.16, 3.44)));
    rings.forEach((ring, i) => {
      const t = ramp(p, 2.72 + i * .061, 3.32 + i * .061);
      ring.style.transform = `scale(${.04 + 3 * t})`;
    });
  }

  function speak(p) {
    const enter = ease(p, 2.78, 3.51);
    const exit = ease(p, 4.75, 5.32);
    const active = ramp(p, 3.44, 4.67) * 4;
    paint(voice, `translateY(${(1 - enter) * 48 - exit * 28}%)`,
      ease(p, 3.05, 3.48) * (1 - ease(p, 5.04, 5.32)));
    paint(find(".voice-intro"), `translateY(${-100 * exit}%)`, 1 - ease(p, 4.75, 5.05));
    paint(find(".aside"), "none", 1 - ease(p, 4.75, 4.96));
    paint(find(".sound"), `scale(${.42 + .58 * enter + .47 * exit})`);
    paint(find(".voice"), `scaleY(${1 - exit})`, 1 - ease(p, 4.82, 5.15));
    lines.forEach((line, i) => {
      const turn = Math.floor(i / 2);
      const spoken = ease(active, turn - .15, turn + .38);
      paint(line, `translateX(${(1 - spoken) * 3}vw)`, .24 + spoken * .76);
      line.toggleAttribute("data-speaking", Math.floor(active) === turn);
    });
    bars.forEach((bar, i) => {
      const offset = i - 25;
      const beat = Math.sin(offset * .44 - active * 5) ** 2;
      const level = (.32 + .68 * Math.cos(offset * .91 + active * 3) ** 2) * beat;
      bar.style.transform = `scaleY(${.06 + (1 - exit) * (.13 + level)})`;
    });
  }

  function work(p) {
    const enter = ease(p, 4.8, 5.43);
    const pair = ease(p, 6.75, 7.08);
    const out = ease(p, 7.34, 8.04);
    paint(bench, `translateX(${-out * 100}%)`, ease(p, 5.05, 5.41));
    const consoleZoom = ease(p, 5.7, 5.99) * (1 - pair);
    if (phone) paint(find(".work-intro"), `translateY(${-110 * consoleZoom}%)`, 1 - consoleZoom);
    else find(".work-intro").removeAttribute("style");
    paint(find(".workspace"), `translateY(${(1 - enter) * 65 - (phone ? 59 : 0) * pair}%)
      scale(${.7 + enter * .3 + magnification * consoleZoom - (phone ? .42 : 0) * pair})`, phone ? 1 - pair : 1);
    find(".pair").style.pointerEvents = pair > .5 ? "" : "none";
    paint(find(".pair"), `translateY(${(1 - pair) * 48}%)`, pair);
    select(".workspace", p < 5.83 ? 0 : 1);
    const terminal = find(".terminal");
    const up = ease(p, 5.83, 6.01);
    styled.add(terminal);
    terminal.style.setProperty("--console", (1 - up) * 41 + "%");
    // Reveal through the baseline of each output row, leaving phone keys intact.
    const rows = Math.floor(14 * ramp(p, 6, 6.53));
    terminal.style.setProperty("--printed", (phone ? 53.86 + rows * 1.894 : 63.38 + rows * 2.13) + "%");
  }

  function review(p) {
    const arrive = ease(p, 7.35, 8.07);
    const read = ease(p, 7.52, 8.22);
    const merge = ease(p, 10.24, 10.67);
    paint(code, `translateX(${100 * (1 - arrive)}%)`, 1);
    const group = find(".changes");
    paint(group, `translateY(${(1 - read) * 16}%) scale(${.83 + .17 * read})`);
    // Start at the deletion and reveal whole rows in the capture's native pixels.
    const lines = Math.floor(7 * ramp(p, 8.25, 9.3));
    const edge = phone ? (489 + lines * 64) / 1140 : (332 + lines * 48) / 920;
    group.style.setProperty("--diff", edge * 100 + "%");
    select(".changes", p < 9.71 ? 0 : p < 10.24 ? 1 : 2);
    group.style.setProperty("--comment", ease(p, 9.71, 9.91));
    group.style.setProperty("--merge", merge);
    group.style.setProperty("--done", Math.sin(Math.PI * ramp(p, 10.56, 10.98)));
  }

  function draw(position) {
    // Hold the stage for a viewport of feedback and half a viewport for
    // the reply from Codex. Keep the original transitions on either side.
    const feedback = ramp(position, .1, 1.1);
    const reply = .5 * ramp(position, 3.61, 4.11);
    const p = Math.max(0, Math.min(11, position - feedback - reply));
    if (p === last && p === 0) return;
    select(".tasks", position > .32 && position < .98 ? 1 : 0);
    const reset = last > 0 && position === 0;
    last = p;
    const depart = ease(p, .22, .82);
    if (p > 0 || reset) {
      overview.style.transform = `translateY(${-32 * depart}%) scale(${1 - depart * .48})`;
      overview.style.opacity = 1 - depart;
      overview.style.pointerEvents = depart ? "none" : "auto";
      sky.style.transform = `scale(${1.48 - p * .036}) translateX(${-3 + Math.sin(p * .7) * 3}%)`;
    }
    if (section(walk, p > .12 && p < 3.41)) trail(p, position > 3.68);
    else row.style.opacity = 0;
    signalRings.hidden = p < 2.72 || p > 3.44;
    if (!signalRings.hidden) echo(p);
    if (section(voice, p > 2.78 && p < 5.32)) speak(p);
    if (section(bench, p > 4.8 && p < 8.04)) work(p);
    if (section(code, p > 7.35)) review(p);
  }

  function clear() {
    wave.replaceChildren();
    signalRings.remove();
    for (const el of [walk, voice, bench, code]) el.removeAttribute("data-current");
    for (const el of manual) el.removeAttribute("data-manual");
    for (const el of lines) el.removeAttribute("data-speaking");
    for (const el of [...styled, row, find(".answer .screens")]) el.removeAttribute("style");
  }
  return { draw, measure, clear };
}
