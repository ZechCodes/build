import { HOSTED_HTTPS_DISCLOSURE } from "../../core/hostedTransportNotice.js";
import { signOutHtml } from "../../core/signOut.js";

export function mountAccountSettings({ root }) {
  root.innerHTML = `
    <div class="panel" id="account-sign-out">${signOutHtml()}</div>
    <div class="panel" id="account-connection-privacy">
      <h2 tabindex="-1">Who can read this connection?</h2>
      <p class="settings-intro">WebRTC encrypts traffic end to end between your app and bridge, including through TURN.</p>
      <p class="settings-intro">For personal HTTPS, who can read traffic depends on where your TLS or private tunnel ends.</p>
      <p class="settings-intro">${HOSTED_HTTPS_DISCLOSURE}</p>
    </div>`;
}
