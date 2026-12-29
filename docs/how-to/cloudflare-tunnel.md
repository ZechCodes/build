# Use a Cloudflare Tunnel

Reach a paired computer at your own HTTPS address when your network blocks WebRTC.

WebRTC is the default. It encrypts traffic end to end and needs no tunnel.
With a tunnel, **Cloudflare can read your code, prompts and terminal traffic**.
Your browser’s HTTPS connection ends at Cloudflare. A separate encrypted
connection carries traffic to your computer.

For **Hosted HTTPS**, the Build team has to turn on tunnel access for your
account. The bridge then manages the tunnel for you.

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

## Make a certificate for the bridge

Your browser checks Cloudflare’s public certificate. Cloudflare’s connector,
`cloudflared`, checks a second certificate on the bridge.

1. On the bridge computer, open a terminal as the user who installed Build. Run `mkdir -p -m 700 "$HOME/.config/build-tls"`.
2. In Cloudflare, select your domain. Open **SSL/TLS** → **Origin Server** → **Create Certificate**. Let Cloudflare generate an RSA key. Replace the suggested hostnames with just `bridge.example.com`. Choose a validity period and press **Create**.
3. Choose **PEM**. Before leaving the page, save the certificate as `cert.pem` and the private key as `key.pem` in that folder. You can only see the key once. Run `chmod 600 "$HOME/.config/build-tls/key.pem"`.
4. Save the [Cloudflare Origin RSA PEM root certificate](https://developers.cloudflare.com/ssl/origin-configuration/origin-ca/#cloudflare-origin-ca-root-certificate) as `root.pem` in the same folder. Run `echo "$HOME/.config/build-tls/root.pem"` and keep the full path for later.

## Turn on HTTPS on Linux or Mac

Finish any agent sessions and terminal work first. Restarting the bridge
interrupts them. These commands assume a standard installation. If you set
custom `BRIDGE_*` values when installing, use the same settings again.

Run this as one command after replacing the hostname. The bridge listens
only on this computer. Leave `BRIDGE_HTTP_ALLOWED_ORIGINS` unset so the
bridge accepts the Build web app’s address.

```
BRIDGE_HTTP_ENABLED=true \
BRIDGE_HTTP_BIND=127.0.0.1:9443 \
BRIDGE_HTTP_ORIGIN=https://bridge.example.com \
BRIDGE_HTTP_TLS_CERT="$HOME/.config/build-tls/cert.pem" \
BRIDGE_HTTP_TLS_KEY="$HOME/.config/build-tls/key.pem" \
"$HOME/.local/bin/build-bridge" install-service
```

- **Linux** saves the settings in `~/.config/systemd/user/build-bridge.service`. Run `systemctl --user restart build-bridge.service`.
- **Mac** saves them in `~/Library/LaunchAgents/ing.getbuild.bridge.plist` and restarts the bridge for you.

The settings survive restarts and in-app updates. A manual reinstall drops
them unless you supply them again.

## Connect Cloudflare

1. In Cloudflare, go to **Networking** → **Tunnels** → **Create Tunnel**. Name it and follow [Install and Run](https://developers.cloudflare.com/tunnel/get-started/) on the bridge computer. Keep the token private. The connector needs outbound access on port `7844`.
2. When the tunnel shows **Healthy**, open **Routes** → **Add route** → **Published application**. Set the hostname to `bridge.example.com` and leave the path blank. For **Service URL**, enter `https://127.0.0.1:9443`.
3. In [origin settings](https://developers.cloudflare.com/tunnel/reference/origin-parameters/), set **Origin Server Name** and **HTTP Host Header** to `bridge.example.com`. Enter the full path to `root.pem` under **CA Pool**. The connector checks the certificate’s issuer and hostname. Keep TLS verification on and HTTP/2 to the origin off.
4. Press **Add route**. Wait for the public certificate to be active for your hostname.

## Check the connection in Build

1. Press the ring at the bottom right. Open **App settings** → **Devices & keys** → **Add by URL…**.
2. Enter `https://bridge.example.com` and press **Verify address**. The page may reload. Check the computer and fingerprint against the one you paired. If they match, press **Use HTTPS**.
3. Press **Settings…** beside the computer, then **Connection**. Look for **HTTPS and live updates**. Change a task from another device and watch for the change without refreshing. Try a terminal and a file upload.

Before the bridge certificate expires, issue a new one for the same hostname.
Replace `cert.pem` and `key.pem` and set the key permissions again.
On Linux, restart the bridge service. On a Mac, repeat the full
`install-service` command above with all five settings. Check the connection again.

## If it doesn’t work

- **Can’t verify the address?** Check that the service URL starts with `https://` and the certificate matches the public hostname. A 421 means the bridge got the wrong Host. A 403 from the bridge can mean the Build app’s origin isn’t allowed.
- **Updates stall or the terminal won’t open?** Check that the route passes [event streams](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/troubleshoot-tunnels/common-errors/#cloudflare-tunnel-is-buffering-my-streaming-response-instead-of-streaming-it-live) and [WebSockets](https://developers.cloudflare.com/network/websockets/). A sign-in page or challenge can interrupt Build’s requests. Allow `OPTIONS` and preserve `Origin`, `Authorization`, `X-Build-*` and `Idempotency-Key`.
- **Upload fails with 413?** Check your domain’s [upload limit](https://developers.cloudflare.com/support/troubleshooting/http-status-codes/4xx-client-error/error-413/). Free and Pro allow up to 100 MB per request. Build sends project files in smaller pieces.

## Remove the tunnel

1. In **Devices & keys**, open the computer’s **Settings…** → **Connection**. Select **WebRTC** under **Views and actions**, then press **Remove HTTPS address**.
2. In Cloudflare, remove the published route and its DNS record. If you installed the connector service just for this tunnel, run `sudo cloudflared service uninstall` on the computer. Delete the unused tunnel in Cloudflare.
3. To turn off the HTTPS listener, open a fresh terminal with no `BRIDGE_HTTP_*` settings and run `"$HOME/.local/bin/build-bridge" install-service`. On Linux, restart the service again. Check that you can open a task over WebRTC.
