const day = document.querySelector(".day");
const video = day.querySelector("video");
const button = day.querySelector("button");
const still = matchMedia("(prefers-reduced-motion: reduce), (prefers-reduced-data: reduce)");
const phone = matchMedia(video.querySelector("source").media);
const connection = navigator.connection;
let paused = false;
let visible = false;

function showPlayback(playing) {
  button.setAttribute("aria-label", playing ? "Pause film" : "Play film");
  button.classList.toggle("playing", playing);
}

function updateFilm() {
  const posterOnly = still.matches || connection?.saveData;
  if (posterOnly || !visible || paused) {
    video.pause();
    if (posterOnly) {
      paused = false;
      video.hidden = button.hidden = true;
    }
    return;
  }
  const source = [...video.querySelectorAll("source")].find(s => !s.media || matchMedia(s.media).matches);
  if (video.getAttribute("src") !== source.dataset.film) {
    video.hidden = true;
    video.src = source.dataset.film;
  }
  video.play().catch(() => showPlayback(false));
}

video.addEventListener("playing", () => {
  video.hidden = button.hidden = false;
  showPlayback(true);
});
video.addEventListener("canplay", () => { button.hidden = false; });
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
