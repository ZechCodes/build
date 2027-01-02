# Use Build with Tailscale

Give your phone or laptop another way to reach a paired computer when you’re away from home.

If both devices are on the same Tailscale network, or *tailnet*, WebRTC
can try that route automatically. You don’t need
to enter an address or change the bridge settings.

## Check the connection

1. [Connect both devices to Tailscale](https://tailscale.com/docs/how-to/quickstart). Look for the computer running the Build bridge in the Tailscale app on your phone or laptop.
2. Open Build in your phone’s browser or on your laptop. Sign in and open a task on the paired computer.
3. Press the ring at the bottom right of Build. Read the label beside the computer’s name.

- **WebRTC** means Build found a direct connection. It could be using Tailscale, your local network or another direct route.
- **TURN** means a relay carries the encrypted connection. You can keep working. Check again after half a minute.
- **Transport unknown** means Build can’t tell yet. Check again once the task opens.
- **Tailscale** means Build is using HTTPS at a hostname ending in `.ts.net`. Hover over the label to see the hostname, or open **Connection** to see the full address.
- **Tunnel** means hosted HTTPS. Other HTTPS connections show the hostname.

To try it away from Wi-Fi, switch your phone to mobile data. Check that
Tailscale is connected and reopen the task. If it updates, you’re done.

## Is Build using Tailscale?

The ring can’t tell you which network WebRTC picked. Tailscale also makes
[its own choice](https://tailscale.com/docs/reference/connection-types)
between a direct connection and a relay. Even when Build says **WebRTC**,
Tailscale may be carrying the packets through a relay.

To [check Tailscale separately](https://tailscale.com/docs/solutions/migrate-openvpn-tailscale),
press and hold the computer’s name in Tailscale on your phone. Choose
**Ping** on iOS or the timer icon on Android. From a laptop, run
`tailscale ping` followed by the computer’s Tailscale IP. A reply confirms
Tailscale can reach the computer. Build still needs internet access to
sign you in and introduce the devices.

Leave the bridge’s network settings at their defaults for everyday use.
`BRIDGE_ICE_INTERFACES` limits which interfaces the bridge tries, such as
`tailscale0` on Linux. `BRIDGE_ICE_POLICY=direct-only` filters out TURN
servers and relay addresses on the bridge. The browser can still use its
own relay. Neither setting forces Tailscale, and either can leave you
unable to connect.

## What stays private

- Build’s relay introduces the devices. WebRTC encrypts your code, prompts and terminal traffic end to end. Build records account and device details, connection times and which kind of connection you used. The devices can see each other’s IP addresses.
- Cloudflare TURN can see network addresses, timing and traffic size when it relays WebRTC. It can’t read the contents. Cloudflare tunnels encrypt traffic in transit, but TLS terminates at Cloudflare’s edge, not at your Build bridge.
- [Tailscale](https://tailscale.com/docs/concepts/control-data-planes) knows which devices belong to your network and their addresses. Traffic through Tailscale is encrypted between your devices, even through a Tailscale relay.

## When to use private HTTPS

The remaining steps are optional. Use them if WebRTC won’t connect or you
want Build to use a specific Tailscale address. HTTPS ends at your bridge.
Build registers the address and checks your account and pairing. Other
devices allowed to reach that port still need authorization to access your work.

## Set up Direct HTTPS

Use **bridge 0.2.18 or later** on Linux or Mac with Tailscale on the same
computer. If you use 0.2.17 or earlier, update first. Connect your phone or
laptop to the same tailnet and allow it to reach the computer on TCP port
`9443`. Existing listeners can use a different port. Keep a working
connection to the bridge while you set this up.

1. Press the ring in Build. Open **App settings** → **Devices & keys**.
   Open the computer’s **Connection** settings and press **Add Direct HTTPS**.
2. Find the computer’s full Tailscale name. The bridge supplies the name
   and port. If it already has a certificate, press **Test and save**.
   **Added** means it’s already saved. If you see **Change port 443 to 9443**,
   use that button to correct the existing address.
3. For a new Tailscale certificate, read the notice first.
   **Requesting a certificate makes this computer’s full DNS name public**
   in certificate transparency logs. It does not open the bridge to the
   internet. If you’re comfortable publishing the name, press
   **Get certificate, test and save**. The bridge gets and renews the
   certificate on this computer. No certificate files or commands are
   needed in the app. The first certificate can take a few minutes. Keep
   Build open and connected until it’s ready.
4. Allow local network access if your browser asks. Build checks the
   address from the bridge and from this browser. After registration,
   choose **Tailscale** in **Connection**. Check the address underneath.
   A saved Direct HTTPS address also becomes available to Automatic on
   your signed-in devices.

Build learns the address, even if it’s private. Use Direct HTTPS only
when TLS ends at your bridge. Your app and bridge can read the traffic.

### If setup fails

- **No Tailscale name** — Connect Tailscale on the bridge computer and
  press **Try again**. The bridge checks the local machine with
  `tailscale status --json --peers=false`. On Mac it looks for the
  [Tailscale app or CLI](https://tailscale.com/docs/reference/tailscale-cli?tab=macos).
  Update the bridge if it only offers manual entry.
- **HTTPS is off** — In the [Tailscale admin console](https://login.tailscale.com/admin/dns),
  open **DNS**. Turn on **MagicDNS** and choose **Enable HTTPS** under
  **HTTPS Certificates**. You may need your tailnet administrator.
- **Permission denied** — On Mac run Tailscale and the bridge under the
  same signed-in user. On Linux ask the computer’s administrator to
  [permit the bridge user to request certificates](https://tailscale.com/docs/integrations/web-servers/caddy/caddy-certificates).
  For a packaged service using `/etc/default/tailscaled`, set
  `TS_PERMIT_CERT_UID` there to the bridge user’s numeric ID, then restart
  `tailscaled`. This can interrupt Tailscale connections.
- **Tailscale took too long** — The bridge waits up to three minutes for a
  certificate. Check the internet connection on the bridge computer, then
  try again.
- **Name not found** — Check MagicDNS and the DNS settings on the bridge.
  If nothing answers, check Tailscale access rules, the firewall and the
  listener. A certificate warning means the name, validity or trust chain
  needs attention on the bridge computer.
- **The bridge passed but this browser can’t reach it** — Check that
  Tailscale is on here and connected to the same tailnet. Check browser
  network permissions and certificate trust, then try again. Choose
  **Save for other devices** if another device can use it.
- **A selected address stops working** — Press the ring, find the
  address, then press **Try again** or **Use Automatic**. Automatic
  changes the choice on this browser only. It can use an existing Build
  tunnel unless you require end-to-end encryption. It never creates a
  tunnel.

### Use your own certificate or a forwarded port

If you already manage your own certificate, register the profile on the
bridge computer. Replace the IP, port and absolute paths with yours.
Keep the private key readable only by the bridge user.

```bash
bridge="$HOME/.local/bin/build-bridge"
"$bridge" connections profile add --label Tailnet --bind 100.101.102.103:9443 \
  --cert "$HOME/.config/build-tailnet/cert.pem" --key "$HOME/.config/build-tailnet/key.pem"
```

For a private certificate authority, append `--ca /absolute/path/to/root-ca.pem`
using its public CA certificate. Each browser or phone must also trust
that CA. The bridge suggests names from the leaf certificate and uses
the listener’s port. A listener can serve one saved address at a time.
Disabled addresses still reserve it.

For a wildcard certificate or a different external port, press **Enter an
address**, choose the profile and enter the concrete domain or IPv4 address.
The listener’s port is filled in. Change it only if your router forwards
a different external port. Test before saving. Some routers can’t reach
a forwarded address from inside the same network. Use **Save anyway**
only for a manual address you’ve verified from another network.

To repair settings without the app, run `build-bridge connections list`
and `build-bridge connections help`. The bridge reloads changes automatically.
To re-enable a disabled address, use `connections edit ID --enable --accept-direct`.

Upgrading imports the old service's `BRIDGE_HTTP_*` settings once. Leave
those settings and files intact while you might roll back. Versions before
`connections` use the original service environment, including the old enabled
flag. Versions with only one HTTPS slot cannot read the new profile and
multi-address settings. Back up `connections.json` privately before using
those features if you need to restore the previous setup.

## Connect from your phone or laptop

With Tailscale connected, open the device’s **Connection** picker. Choose
**Tailscale** with your bridge’s address underneath. Open a task and look
for **Tailscale** beside the computer’s name in the ring menu.

If you use an older bridge with only one address, you can also add it by URL.

1. With Tailscale connected, open the ring in Build. Choose **App settings** → **Devices & keys** → **Add by URL…**.
2. Enter your full address, including the port, such as `https://bridge.tailNNNN.ts.net:9443`. Press **Verify address**. Allow local network access if your browser asks.
3. Check the computer and fingerprint against the one you paired. If they match, press **Use HTTPS**. Open a task and look for **Tailscale** beside your computer in the ring menu.

If verification fails, check the full name, port and certificate. If the
bridge started before Tailscale connected, it retries when the address
becomes available.

## Renew the certificate

If you made the certificate files yourself, open **Connection** →
**Manage addresses**. For an enabled address that matches this computer’s
Tailscale name and Tailscale IP on port 9443, press **Turn on automatic
renewal**. Requesting a certificate makes the full name public in
certificate transparency logs. The bridge checks the new certificate
before switching the saved address to it. Your original files stay where
they are. You may need to reconnect. Look for **Automatic renewal is on**
when you reopen the address.

For a certificate managed by the bridge, leave Tailscale connected and
keep the address enabled. The bridge checks at startup and every 12 hours,
requesting a replacement when fewer than 30 days remain. It rechecks the
computer’s name and IP before renewal. A changed identity needs fresh setup.
Disable or remove the address to stop renewal. If an inactive certificate
expires, remove the old address and profile and set up the name again.

If you keep managing your own [Tailscale certificate files](https://tailscale.com/docs/reference/tailscale-cli#cert),
renew them yourself. In the certificate folder, run
`openssl x509 -in cert.pem -noout -enddate` to see the expiry date.
With less than 30 days left, run this command in the same folder. Replace
the file names and hostname with yours.

```bash
tailscale cert --cert-file=cert.pem --key-file=key.pem \
  --min-validity=720h bridge.tailNNNN.ts.net &&
chmod 600 key.pem
```

If the certificate command requires administrator access, run just that
command with `sudo`. Then run `sudo chown "$(id -u)" cert.pem key.pem`
and `chmod 600 key.pem`. Check the new expiry date.

The bridge watches both files and checks again every minute. To request a
check immediately, run `build-bridge connections reload` after replacing
both files. An ACME client can run that command as a local deploy hook.

A renewed leaf closes the old HTTPS sessions. Reconnect after registration
completes. If a replacement fails verification, the bridge warns in its log
and can keep serving the previous valid chain until it expires. Run
`build-bridge connections test ID` to check the files. For a private CA, use
`--ca /absolute/path/to/ca.pem` on add or edit and configure trust on
each client separately.

## Switch back to WebRTC

1. Open **Devices & keys** → **Connection** and choose **Build WebRTC** to use that transport on this browser. If you added this address by URL, press **Remove saved HTTPS address**. To stop serving an address for everyone, choose **Manage addresses** and disable or remove it.
2. To do the same from the bridge computer, find the ID with `build-bridge connections list`. Use `build-bridge connections disable ID --confirm-last-route` to keep the configuration or `build-bridge connections remove ID --confirm-last-route` to forget it. Either stops the listener and can disconnect clients. Neither requests a hosted tunnel.
3. Check that a task opens. You can now delete the certificate and key files you made.
