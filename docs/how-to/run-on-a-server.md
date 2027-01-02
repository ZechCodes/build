# Run Build on a server

Run coding agents on a Linux server and use Build from your phone or laptop.

## Before you start

Use an x64 (x86_64) or arm64 Linux server or VM with systemd and glibc 2.35
or newer. This guide is for hosts that run a systemd user service.
Containers and hosts without systemd are outside its scope.

SSH into the server as a separate, non-root user with a home directory.
Build agents have full access to everything that user can read or change.
Give the account access only to the repositories and credentials you want
agents to use.

You need a Build account and internet access from the server. Build’s
default connection needs no new inbound firewall ports. Use your normal
SSH access for setup.

Check that the server has `curl`, `tar`, Git and either `sha256sum` or
`shasum`. Minimal Linux images may also need the `ca-certificates` package
so the installer and bridge can connect over HTTPS.

## Set up your coding agent and Git

Install and sign in to at least one CLI over SSH as the same user who will
run the bridge. Make sure the CLI is on your `PATH` before installing the
bridge. The service saves the installing shell’s `PATH`.

- **Claude Code**. Follow the [Claude Code quickstart](https://code.claude.com/docs/en/quickstart). Run `claude auth login` and open the sign-in URL from the terminal on your phone or laptop. If the browser gives you a code, paste it back into the SSH prompt. [Claude Code sign-in instructions](https://code.claude.com/docs/en/authentication#log-in-to-claude-code)
- **Codex**. Follow the [Codex CLI installation instructions](https://github.com/openai/codex#quickstart). Enable device code login in your ChatGPT security settings or ask your workspace admin to enable it. Over SSH, run `codex login --device-auth`, then open the printed link in your browser and enter the one-time code. If device code login is unavailable, see [Codex sign-in on headless devices](https://learn.chatgpt.com/docs/auth#login-on-headless-devices).
- **Pi** and **OpenCode** also work on Linux. Follow the [Pi and OpenCode setup guide](https://github.com/ZechCodes/build/blob/main/docs/using.md#pi-and-opencode-on-linux-and-macos).

Clone your repository on the server. For a private remote, set up Git
credentials available to the server user even after SSH closes, such as a
repository-scoped deploy key or a persistent credential helper. Give the
credential write access only if you need to push. An SSH agent forwarded
from your laptop goes away when you disconnect. In the checkout, run
`GIT_TERMINAL_PROMPT=0 git ls-remote origin` to check read access. Make sure
it succeeds without asking for credentials.

## Install and pair the bridge

1. Run the installer in the same SSH session.

   ```
   curl -fsSL https://getbuild.ing/install.sh | sh
   ```

2. Keep SSH open. Open the installer’s approval link on your phone or
   laptop and sign in to Build. Check that the fingerprint in Build matches
   the one in SSH, then approve the server.
3. Wait for the installer to report that the bridge is running. Open
   [Build](https://getbuild.ing/app/) and open your server checkout as a
   project. Start an agent to check that its sign-in works.

## Keep the bridge running after logout

Systemd can start the bridge at boot and keep it running after the last
login ends. Systemd calls this setting *lingering*. Check it over SSH.

```
systemctl --user is-enabled build-bridge.service
systemctl --user is-active build-bridge.service
loginctl show-user "$USER" -p Linger
```

Expect `enabled`, `active` and `Linger=yes`. With **bridge 0.2.17 and
earlier**, use the manual command below if the setting is off. Starting
with **bridge 0.2.18**, the installer checks the setting after the service
starts and turns it on if needed. It prints **Keep running after logout:
turned on.** or **Keep running after logout: already on.**

If you see `Linger=no` and want the bridge to stay online, run this over SSH
as the user who installed the bridge.

```
loginctl enable-linger
```

If the installer says **Warning: couldn't keep the bridge running after
logout.** or the host denies the command, ask your administrator to run
`sudo loginctl enable-linger <username>`. Replace `<username>` with the
actual non-root account name printed by `id -un` in your bridge SSH session.
If the installer says it couldn't check the setting, check it over SSH
before relying on it. Confirm `Linger=yes` before testing logout and reboot.

1. Close all SSH sessions for that user and wait a minute. From your phone
   or laptop, reopen the project in Build and open a terminal or run an agent.
2. When you can safely reboot the server, finish your work and reboot it.
   After it comes back, check the project again from Build before logging
   in over SSH. This checks that the bridge starts at boot.

To leave this setting alone on releases that turn it on by default, use
`curl -fsSL https://getbuild.ing/install.sh | BUILD_BRIDGE_SKIP_LINGER=1 sh`
or run `"$HOME/.local/bin/build-bridge" install-service --skip-linger` if
you install the unit directly. Use the same option each time you reinstall.
If the setting is off, the installer prints **Keep running after logout:
skipped, as you asked.** and the bridge stops after the last login ends.
If the setting is already on, the installer tells you it left it alone.
Updates from the app keep your current setting.

## Read the logs

Run these as the bridge user. The journal shows service start and stop
messages. The two files contain output from the bridge itself.

```
systemctl --user status build-bridge.service
journalctl --user -u build-bridge.service -b
tail -n 100 "$HOME/.build/log/bridge.log" "$HOME/.build/log/bridge.err.log"
```

## Update or remove the bridge

- **Update**. In Build, press the ring at the bottom right and go to
  **App settings** → **Devices & keys**. Open the server’s **Settings…** →
  **Updates**. Press **Check for updates**, then **Install when agents are
  done** or **Install now**. The bridge restarts during the update.
- **Remove**. Finish agent and terminal work. In the server’s settings,
  open **Remove device** and choose **Deactivate device…** to revoke its
  access to your Build account. Over SSH, run
  `"$HOME/.local/bin/build-bridge" uninstall-service` to stop and remove the
  user service. If you also want to delete the binary, run
  `rm "$HOME/.local/bin/build-bridge"`. The uninstall keeps your local Build
  data, including the device identity, and leaves the run-after-logout
  setting as it was. If this account no longer needs any services to run
  while logged out, run `loginctl disable-linger` as the bridge user.
