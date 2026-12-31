// WebKit can focus a button's ancestor (such as the Inbox rail or a
// dialog) on mousedown, including the one sent by a tap. That focusout
// can hide the button before click, or turn a closing click into an open.
// Leave focus with the open menu until click handles the button. Inputs
// and native pickers still need their normal mousedown.
export function keepMenuFocus(event) {
  if (event.button === 0 && event.target.closest("button")) event.preventDefault();
}

// A press on padding, text or a disabled control can also focus the rail
// or dialog. Disabled buttons skip mousedown, so catch the press at
// pointerdown. Leave active controls and options their native press and click.
const CONTROL = 'button, input, select, textarea, label, a[href], [tabindex], [role="option"]';
export function keepFocusOnMenuBackground(event) {
  if (event.button !== 0) return;
  const control = event.target.closest(CONTROL);
  if (!event.currentTarget.contains(control) || control.matches(":disabled")) event.preventDefault();
}
