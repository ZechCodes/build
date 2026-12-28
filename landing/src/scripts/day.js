const day = document.querySelector(".day");
const video = day.querySelector("video");
const button = day.querySelector("button");
const still = matchMedia("(prefers-reduced-motion: reduce), (prefers-reduced-data: reduce)");
const phone = matchMedia(day.querySelector("picture source").media);
const connection = navigator.connection;
let paused = false;
let visible = false;

function showPlayback(playing) {
  button.setAttribute("aria-label", playing ? "Pause film" : "Play film");
  button.classList.toggle("playing", playing);
}

function posterOnly() {
  return still.matches || connection?.saveData;
}

function updateFilm() {
  const file = phone.matches ? video.dataset.phoneFilm : video.dataset.film;
  const changed = video.getAttribute("src") !== file;
  if (changed || posterOnly()) video.hidden = true;
  if (posterOnly() || !visible || paused) {
    video.pause();
    button.hidden = Boolean(posterOnly() || !video.hasAttribute("src") || video.error);
    return;
  }
  if (changed) video.src = file;
  video.play().catch(error => {
    // A browser can require a user gesture even for muted video.
    if (error.name === "NotAllowedError" && !posterOnly()) {
      button.hidden = false;
      showPlayback(false);
    }
  });
}

video.addEventListener("playing", () => {
  if (posterOnly() || video.paused) return;
  video.hidden = button.hidden = false;
  showPlayback(true);
});
video.addEventListener("pause", () => showPlayback(false));
video.addEventListener("error", () => { video.hidden = button.hidden = true; });
button.addEventListener("click", () => {
  paused = !video.paused;
  updateFilm();
});

// Keep the poster for the first paint and while the film is off screen.
day.querySelector("img").decode().catch(() => {}).then(() => {
  new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    updateFilm();
  }).observe(day);
  for (const preference of [still, phone, connection]) {
    preference?.addEventListener("change", updateFilm);
  }
});
