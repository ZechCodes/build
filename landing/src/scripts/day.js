const day = document.querySelector(".day");
const video = day.querySelector("video");
const button = day.querySelector("button");
const still = matchMedia("(prefers-reduced-motion: reduce), (prefers-reduced-data: reduce)");
const phone = matchMedia("(max-width: 760px)");
const dark = matchMedia("(prefers-color-scheme: dark)");
const connection = navigator.connection;
let paused = false;
let visible = false;
let optedIn = false;

function showPlayback(playing) {
  button.setAttribute("aria-label", playing ? "Pause film" : "Play film");
  button.classList.toggle("playing", playing);
}

function posterOnly() {
  return !optedIn && (still.matches || connection?.saveData);
}

function selectedFilm() {
  const files = video.dataset;
  if (dark.matches) return phone.matches ? files.eveningPhoneFilm : files.eveningFilm;
  return phone.matches ? files.phoneFilm : files.film;
}

function updateFilm() {
  const file = selectedFilm();
  // Drop the previous download on a breakpoint or preference change.
  if (video.getAttribute("src") !== file || posterOnly()) {
    video.hidden = true;
    if (video.hasAttribute("src")) {
      video.removeAttribute("src");
      video.load();
    }
  }
  if (!file || posterOnly() || !visible || paused) {
    video.pause();
    button.hidden = !file || Boolean(video.error);
    showPlayback(false);
    return;
  }
  if (!video.hasAttribute("src")) video.src = file;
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
video.addEventListener("pause", () => { if (video.paused) showPlayback(false); });
video.addEventListener("error", () => { video.hidden = button.hidden = true; });
button.addEventListener("click", () => {
  paused = !video.paused;
  if (!paused) optedIn = true;
  updateFilm();
});

// Keep the poster for the first paint and while the film is off screen.
day.querySelector("img").decode().catch(() => {}).then(() => {
  new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    updateFilm();
  }).observe(day);
  function resetChoice() {
    optedIn = false;
    updateFilm();
  }
  phone.addEventListener("change", resetChoice);
  dark.addEventListener("change", resetChoice);
  still.addEventListener("change", resetChoice);
  let saveData = connection?.saveData;
  connection?.addEventListener("change", () => {
    if (connection.saveData === saveData) return;
    saveData = connection.saveData;
    resetChoice();
  });
});
