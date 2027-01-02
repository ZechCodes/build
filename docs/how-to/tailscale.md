# Use Build with Tailscale

Give your phone or laptop another way to reach a paired computer when you’re away from home.

If both devices are on the same Tailscale network, or *tailnet*, Build’s
default WebRTC connection can try that route automatically. You don’t need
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

These steps assume a standard bridge installation on Linux or Mac and a
Build account using the default WebRTC settings. Your tailnet must allow
your other device to reach the bridge on TCP port `9443`.

These steps require **bridge 0.2.18 or later**. If you use 0.2.17 or
earlier, update first. On the bridge computer, run
`"$HOME/.local/bin/build-bridge" connections help` and check that it lists
both `add` and `reload` before continuing.

## Get a certificate

**The computer’s full DNS name will be public** in certificate transparency
logs. Choose a name you’re happy to share before requesting a certificate.
This doesn’t publish the bridge on the internet.

1. In the Tailscale admin console, open **DNS**. Enable **MagicDNS**. Under **HTTPS Certificates**, choose **Enable HTTPS** and read the notice. You may need your administrator’s help.
2. Under **Machines**, open the bridge computer and copy its [full DNS name](https://tailscale.com/docs/features/magicdns). Replace `bridge.tailNNNN.ts.net` below with that name.
3. On the bridge computer, run `tailscale ip -4`. Replace `100.101.102.103` below with the address it prints. If the command is missing on a Mac, see [Tailscale’s Mac instructions](https://tailscale.com/docs/reference/tailscale-cli?tab=macos).
4. As the user who installed the bridge, run these commands to [get a certificate](https://tailscale.com/docs/how-to/set-up-https-certificates).

```
mkdir -p "$HOME/.config/build-tailnet" &&
chmod 700 "$HOME/.config/build-tailnet" &&
cd "$HOME/.config/build-tailnet" &&
tailscale cert --cert-file=cert.pem --key-file=key.pem \
  bridge.tailNNNN.ts.net &&
chmod 600 key.pem
```

If the certificate command requires administrator access, run just that
command with `sudo`. Then run `sudo chown "$(id -u)" cert.pem key.pem`
and `chmod 600 key.pem`. The bridge user must own the key.

### If you use a private certificate authority

For a certificate issued by your own certificate authority (CA), append
`--ca /absolute/path/to/root-ca.pem` to the `connections test`,
`connections add` or `connections profile add` command below. Use the
CA’s public certificate in PEM format. Keep its private key private.

The flag lets the bridge verify its own certificate.
Each browser or phone must also trust that CA before it can connect.
A successful bridge test only checks trust on the bridge computer.

## Save the address on the bridge

Run these commands on the bridge machine as the bridge user. Replace the
name and IP with yours. The test checks the local configuration.
It cannot establish whether a phone can reach the address.

```bash
bridge="$HOME/.local/bin/build-bridge"
"$bridge" connections list
"$bridge" connections test \
  --origin https://bridge.tailNNNN.ts.net:9443 --bind 100.101.102.103:9443 \
  --cert "$HOME/.config/build-tailnet/cert.pem" --key "$HOME/.config/build-tailnet/key.pem"
```

The bridge terminates TLS. The app and bridge can read your work, prompts
and terminal traffic. The issuer learns the address, including private
addresses. If `connections help` lists `--direct-termination`, the bridge
can keep several addresses alongside an existing hosted tunnel. Each needs
a distinct bind socket. Use this flag only if the bridge terminates TLS
directly. It lets Automatic try this address. If you agree, run

```bash
"$bridge" connections add \
  --origin https://bridge.tailNNNN.ts.net:9443 --bind 100.101.102.103:9443 \
  --cert "$HOME/.config/build-tailnet/cert.pem" --key "$HOME/.config/build-tailnet/key.pem" \
  --direct-termination --accept-direct
```

Alternatively, to let the signed-in owner set up this address in the app,
register the certificate and its permitted bind locally. Use a short label
that contains no file paths.

```bash
"$bridge" connections profile add --label Tailnet --bind 100.101.102.103:9443 \
  --cert "$HOME/.config/build-tailnet/cert.pem" --key "$HOME/.config/build-tailnet/key.pem"
```

In **Devices & keys**, open the device’s **Connection** → **Add Direct HTTPS**.
Enter the name and port, then
choose **Tailnet**. Test before saving. A test from the computer cannot
guarantee that your phone can reach the address. For a second address,
register another profile with a different bind.

The running bridge picks up changes automatically. Keep the ID printed by
`connections list` for `connections edit ID` and `connections test ID`. See
`connections help` for the options. You can repair settings even if the app
cannot connect. To re-enable a disabled address, use
`connections edit ID --enable --accept-direct`.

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

[Certificates saved to files](https://tailscale.com/docs/reference/tailscale-cli#cert)
need manual renewal. In the certificate folder, run
`openssl x509 -in cert.pem -noout -enddate` to see the expiry date.
With less than 30 days left, repeat the certificate command with
`--min-validity=720h` before the hostname. Check the key permissions and
new expiry date. The bridge watches both files and checks again every
minute. To request a check immediately, run `build-bridge connections reload`
after replacing both files. An ACME client can run that command as a local
deploy hook. The bridge does not issue certificates.

A renewed leaf closes the old HTTPS sessions. Reconnect after registration
completes. If a replacement fails verification, the bridge warns in its log
and can keep serving the previous valid chain until it expires. Run
`build-bridge connections test ID` to check the files. For a private CA, use
`--ca /absolute/path/to/ca.pem` on add or edit and configure trust on
each client separately.

## Switch back to WebRTC

1. In **Devices & keys**, press **Settings…** beside the computer and open **Connection**. Set **Views and actions** to **WebRTC** and press **Remove HTTPS address**.
2. On the bridge machine, find the ID with `build-bridge connections list`. Use `build-bridge connections disable ID --confirm-last-route` to keep the configuration or `build-bridge connections remove ID --confirm-last-route` to forget it. Either stops the listener and can disconnect clients. Neither requests a hosted tunnel.
3. Check that a task opens. You can now delete the certificate and key files you made.
