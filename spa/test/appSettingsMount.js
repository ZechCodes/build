// Stands one App settings category in #root the way the page does, without the
// page's own chrome, and hands its teardown to App.viewDispose.
export async function mountAppSettingsCategory(App, category) {
  App.viewDispose?.();
  const { APP_SETTINGS_SECTIONS } = await import("../src/views/appSettings/sections.js");
  let active = true;
  const stops = [];
  App.viewDispose = () => {
    active = false;
    for (const stop of stops.splice(0)) stop?.();
  };
  await APP_SETTINGS_SECTIONS[category].mount({
    root: document.querySelector("#root"),
    embedded: true,
    registerDispose: (stop) => stops.push(stop),
    isCurrent: () => active,
  });
}
