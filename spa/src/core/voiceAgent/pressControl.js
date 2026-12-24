// A local owner follows one physical gesture. Window capture covers up/cancel
// after a drag or a control that lost capture. The controller fences media
// independently on lifecycle events and its press watchdog.
export function mountPressControl(button, controller) {
  const listeners = new AbortController();
  const options = { signal: listeners.signal };
  const capture = { ...options, capture: true };
  let owner = null;

  function end() {
    if (!owner) return;
    const released = owner;
    owner = null;
    controller.release(released);
    if (released.type === "pointer" && button.hasPointerCapture(released.pointerId)) {
      button.releasePointerCapture(released.pointerId);
    }
  }

  function pointerDown(event) {
    if (!event.isPrimary || event.button !== 0 || owner || button.closest("[inert]")) return;
    const press = { type: "pointer", pointerId: event.pointerId, pointerType: event.pointerType };
    try { button.setPointerCapture(event.pointerId); } catch { return; }
    if (!button.hasPointerCapture(event.pointerId)) return;
    if (controller.press(press)) owner = press;
    else button.releasePointerCapture(event.pointerId);
  }

  function pointerEnd(event) {
    if (owner?.type === "pointer" && owner.pointerId === event.pointerId) end();
  }

  function pointerMove(event) {
    if (owner?.type !== "pointer" || owner.pointerId !== event.pointerId) return;
    const { left, right, top, bottom } = button.getBoundingClientRect();
    if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) end();
  }

  function keyDown(event) {
    if (event.defaultPrevented || event.repeat || event.isComposing || !["Space", "Enter"].includes(event.code)) return;
    if (["altKey", "ctrlKey", "metaKey", "shiftKey"].some(key => event[key])) return;
    event.preventDefault();
    if (owner || button.closest("[inert]")) return;
    const press = { type: "control-key", code: event.code };
    if (controller.press(press)) owner = press;
  }

  function keyEnd(event) {
    if (owner?.type === "control-key" && owner.code === event.code) end();
  }

  button.addEventListener("pointerdown", pointerDown, options);
  button.addEventListener("lostpointercapture", pointerEnd, options);
  button.addEventListener("pointerleave", (event) => {
    if (!button.hasPointerCapture(event.pointerId)) pointerEnd(event);
  }, options);
  button.addEventListener("keydown", keyDown, options);
  button.addEventListener("blur", end, options);
  button.addEventListener("contextmenu", (event) => { event.preventDefault(); end(); }, options);
  button.addEventListener("dragstart", end, options);
  window.addEventListener("pointerup", pointerEnd, capture);
  window.addEventListener("pointercancel", pointerEnd, capture);
  window.addEventListener("pointermove", pointerMove, capture);
  window.addEventListener("keyup", keyEnd, capture);
  window.addEventListener("mouseup", (event) => {
    if (owner?.pointerType === "mouse" && event.button === 0) end();
  }, capture);
  const touchEnd = (event) => {
    if (owner?.pointerType === "touch" && event.touches.length === 0) end();
  };
  window.addEventListener("touchend", touchEnd, capture);
  window.addEventListener("touchcancel", () => { if (owner?.pointerType === "touch") end(); }, capture);
  window.addEventListener("blur", end, options);

  return {
    sync(pressed) { if (!pressed) end(); },
    dispose() { listeners.abort(); end(); },
  };
}
