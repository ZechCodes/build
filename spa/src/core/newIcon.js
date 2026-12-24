// The icon of a button that creates a thing: the thing's own icon with a small
// plus over its corner. styles/newIcon.css draws the plus, so the icon is still
// one svg and takes its size from the control it sits in.

import "../styles/newIcon.css";

export const newIcon = (icon) => `<span class="new-icon" aria-hidden="true">${icon}</span>`;
