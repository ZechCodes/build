# Use a Cloudflare Tunnel

Reach a paired computer at your own HTTPS address when your network blocks WebRTC.

WebRTC encrypts traffic end to end and needs no tunnel.
Cloudflare tunnels encrypt traffic in transit, but TLS terminates at
Cloudflare’s edge, not at your Build bridge. A separate encrypted
connection carries traffic to your computer.

During the invite-only alpha, each account can use up to three Build tunnels. This limit applies to the alpha only and may change.

Pairing a computer doesn’t create a tunnel. On a Linux computer running
the bridge, open **Connection** in its settings and choose **Set up Build
HTTPS tunnel**. The bridge manages it for you. Automatic can use a ready
Build tunnel. Macs can use WebRTC, Tailscale or a personal tunnel.

The steps below are for a personal tunnel you manage yourself.

## Before you start

You can run your own **named tunnel** with a regular Build account.
[Quick Tunnels](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/)
won’t work because they don’t support Build’s live updates.

Pair the computer first. You need a Cloudflare account, a domain on
Cloudflare and an unused hostname. Replace `bridge.example.com` throughout
with yours. These steps assume you don’t already run a `cloudflared` service
on this computer.

Anyone on the internet can reach that address and ask the bridge to prove
its identity. Knowing the address doesn’t give someone access to your files
or terminal. Build checks that the computer belongs to your signed-in account
and issues a device-specific access token.

These steps require **bridge 0.2.18 or later**. If you use 0.2.17 or
earlier, update first. On the bridge computer, run
`"$HOME/.local/bin/build-bridge" connections help` and check that it lists
both `add` and `reload` before continuing.

If you already use this tunnel with an older bridge, keep the original
service settings and files for rollback. The new bridge imports them once.
If the only problem is an unknown CA, the imported listener keeps serving
across restarts and renewals. The bridge warns in its log and in
`connections list` and `connections test`. It still checks the key, hostname,
dates and certificate usage. Cloudflare’s connector still verifies the
certificate. Add `root.pem` on your first edit as shown below. All new
addresses and edits must pass the full chain check.

## Make a certificate for the bridge

Your browser checks Cloudflare’s public certificate. Cloudflare’s connector,
`cloudflared`, checks a second certificate on the bridge.

1. On the bridge computer, open a terminal as the user who installed Build. Run `mkdir -p -m 700 "$HOME/.config/build-tls"`.
2. In Cloudflare, select your domain. Open **SSL/TLS** → **Origin Server** → **Create Certificate**. Let Cloudflare generate an RSA key. Replace the suggested hostnames with just `bridge.example.com`. Choose a validity period and press **Create**.
3. Choose **PEM**. Before leaving the page, save the certificate as `cert.pem` and the private key as `key.pem` in that folder. You can only see the key once. Run `chmod 600 "$HOME/.config/build-tls/key.pem"`.
4. Save the [Cloudflare Origin RSA PEM root certificate](https://developers.cloudflare.com/ssl/origin-configuration/origin-ca/#cloudflare-origin-ca-root-certificate) as `root.pem` in the same folder. Run `echo "$HOME/.config/build-tls/root.pem"` and keep the full path for later.

## Turn on HTTPS on Linux or Mac

As the bridge user, check the saved addresses and test your local files.
Replace the example hostname throughout. The bridge listens on loopback
so only a program on this computer can reach the listener directly.
The test does not check the public tunnel.

```bash
bridge="$HOME/.local/bin/build-bridge"
tls="$HOME/.config/build-tls"
"$bridge" connections list
"$bridge" connections test \
  --origin https://bridge.example.com --bind 127.0.0.1:9443 \
  --cert "$tls/cert.pem" --key "$tls/key.pem" --ca "$tls/root.pem"
```

The CLI calls this listener Direct HTTPS. Cloudflare tunnels encrypt traffic
in transit, but TLS terminates at Cloudflare’s edge, not at your Build bridge.
The paired issuer receives the address. Automatic skips personal tunnels. Choose this address
explicitly, and never pass `--direct-termination` for a Cloudflare tunnel.
If `connections help` lists that flag, each listener can use a separate
bind alongside a hosted tunnel. Older versions have one slot and can
disconnect a hosted tunnel. If you agree, run

```bash
"$bridge" connections add \
  --origin https://bridge.example.com --bind 127.0.0.1:9443 \
  --cert "$tls/cert.pem" --key "$tls/key.pem" --ca "$tls/root.pem" \
  --accept-direct
```

If the same address was imported, use the ID from `connections list`
instead of adding a second address. Run
`"$bridge" connections edit ID --ca "$tls/root.pem" --accept-direct`.
Include `--enable` only if you intend to turn on a disabled listener.
Check the saved files with `"$bridge" connections test ID`. The running
bridge picks up saved changes automatically.

## Connect Cloudflare

1. In Cloudflare, go to **Networking** → **Tunnels** → **Create Tunnel**. Name it and follow [Install and Run](https://developers.cloudflare.com/tunnel/get-started/) on the bridge computer. Keep the token private. The connector needs outbound access on port `7844`.
2. When the tunnel shows **Healthy**, open **Routes** → **Add route** → **Published application**. Set the hostname to `bridge.example.com` and leave the path blank. For **Service URL**, enter `https://127.0.0.1:9443`.
3. In [origin settings](https://developers.cloudflare.com/tunnel/reference/origin-parameters/), set **Origin Server Name** and **HTTP Host Header** to `bridge.example.com`. Enter the full path to `root.pem` under **CA Pool**. The connector checks the certificate’s issuer and hostname. Keep TLS verification on and HTTP/2 to the origin off.
4. Press **Add route**. Wait for the public certificate to be active for your hostname.

## Check the connection in Build

Choose your tunnel explicitly in the device’s **Connection** picker and
confirm who can read its traffic. If you use an older bridge with only
one address, you can also add it by URL.

1. Press the ring at the bottom right. Open **App settings** → **Devices & keys** → **Add by URL…**.
2. Enter `https://bridge.example.com` and press **Verify address**. The page may reload. Check the computer and fingerprint against the one you paired. If they match, press **Use HTTPS**.
3. Press **Settings…** beside the computer, then **Connection**. Check that your hostname is selected. Change a task from another device and watch for the change without refreshing. Try a terminal and a file upload.

## Renew the bridge certificate

Before expiry, issue a new origin certificate for the same hostname.
Replace `cert.pem` and `key.pem` at the saved paths and set the key mode
to `600` again. Run `build-bridge connections test ID` to check the pair.
The bridge watches the files and checks every minute. You can request
an immediate check with `build-bridge connections reload`.

A new certificate closes existing HTTPS sessions. Reconnect in Build
after registration finishes. If verification fails, check the bridge
log and fix the files before the previous certificate expires. The
bridge can serve the previous chain only while it remains valid.

## If it doesn’t work

- **Can’t verify the address?** Check that the service URL starts with `https://` and the certificate matches the public hostname. A 421 means the bridge got the wrong Host. A 403 from the bridge can mean the Build app’s origin isn’t allowed.
- **Updates stall or the terminal won’t open?** Check that the route passes [event streams](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/troubleshoot-tunnels/common-errors/#cloudflare-tunnel-is-buffering-my-streaming-response-instead-of-streaming-it-live) and [WebSockets](https://developers.cloudflare.com/network/websockets/). A sign-in page or challenge can interrupt Build’s requests. Allow `OPTIONS` and preserve `Origin`, `Authorization`, `X-Build-*` and `Idempotency-Key`.
- **Upload fails with 413?** Check your domain’s [upload limit](https://developers.cloudflare.com/support/troubleshooting/http-status-codes/4xx-client-error/error-413/). Free and Pro allow up to 100 MB per request. Build sends project files in smaller pieces.

## Remove the tunnel

1. In **Devices & keys**, open the computer’s **Settings…** → **Connection**. Choose **Build WebRTC** and check that a task opens. If you added this address by URL, press **Remove saved HTTPS address**.
2. In Cloudflare, remove the published route and its DNS record. If you installed the connector service just for this tunnel, run `sudo cloudflared service uninstall` on the computer. Delete the unused tunnel in Cloudflare.
3. On the bridge machine, find the ID with `build-bridge connections list`. Run `build-bridge connections disable ID --confirm-last-route` to stop the listener, or `build-bridge connections remove ID --confirm-last-route` to forget the address too. Removing environment variables leaves the saved listener unchanged.
4. Check `build-bridge connections list` for a disabled or removed address and open a task over WebRTC.
