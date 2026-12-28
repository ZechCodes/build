// The client and form behavior are shared with other public Build pages.
import { installWaitlist } from "/landing/waitlist-form.js";
import { submitWaitlistEmail } from "/landing/waitlist-api.js";

for (const wrapperElement of document.querySelectorAll("[data-waitlist]")) {
  installWaitlist({ wrapperElement, submitWaitlistEmail });
}
