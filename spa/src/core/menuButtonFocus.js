// WebKit can focus a button's ancestor (such as the Inbox rail or a
// dialog) on mousedown, including the one sent by a tap. That focusout
// can hide the button before click, or turn a closing click into an open.
// Leave focus with the open menu until click handles the button. Inputs
// and native pickers still need their normal mousedown.
export function keepMenuFocus(event) {
  if (event.button === 0 && event.target.closest("button")) event.preventDefault();
}
