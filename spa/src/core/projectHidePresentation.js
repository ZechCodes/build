// Hide, in a project's settings. It is for a device that is gone, so it waits on
// nothing the device would have to answer: it is always there and always works.

export const projectHideHtml = () => `<section class="ps-section" data-patch-key="hide" aria-labelledby="ps-hide-h">
    <h2 id="ps-hide-h">Hide</h2>
    <p class="sub">Remove this project from this browser only. Nothing on the device is deleted, and the project comes back if the device reconnects.</p>
    <button class="btn" type="button" id="pshide">Hide project</button></section>`;
