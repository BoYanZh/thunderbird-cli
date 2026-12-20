# Install Thunderbird CLI on headless Debian

`tb` and Thunderbird both run on Debian; Windows can be off. These steps target the native Thunderbird package on Debian 13 (trixie). Don't use them unchanged for Flatpak/Snap or a different user than the one running Thunderbird.

## 1. Install packages and set up the bridge

```sh
sudo apt update
sudo apt install thunderbird openssl ca-certificates
thunderbird --version                  # must be >= 140
node --version                         # must be >= 22
npm --version
```

Debian 13's stock `nodejs` may be older than 22. Use a maintained Node.js 22+ distribution from a trusted source, such as the [official Node.js binaries](https://nodejs.org/en/download). Keep that installation at a stable path; the native host launcher records the absolute path to Node.

Download `thunderbird-cli-1.2.0.tgz`, `thunderbird-cli.xpi` and `SHA256SUMS` from [v1.2.0](https://github.com/BoYanZh/thunderbird-cli/releases/tag/v1.2.0). From the downloads directory, check the files with `sha256sum --ignore-missing --check SHA256SUMS` and confirm it reports `OK` for both. The read-only XPI is an alternative to, not an addition to, the stable XPI.

As the **unprivileged Debian user** who will run Thunderbird:

```sh
npm install --global --ignore-scripts --prefix "$HOME/.local" ./thunderbird-cli-1.2.0.tgz
export PATH="$HOME/.local/bin:$PATH"    # also add to your shell startup file

tb setup
tb register-host
```

`setup` creates fresh private credentials under `$HOME/.thunderbird-cli` (local Unix filesystem required), without changing system trust, installing the add-on, or registering a host. It refuses to overwrite an existing directory. `register-host` adds a per-user link under `$HOME/.mozilla/native-messaging-hosts/` and refuses to overwrite other entries. Use `--home` or `TB_HOME` consistently for a different credential directory. Use `setup --port PORT` if loopback port `17700` is in use. Keep the loopback listener local; for remote use, run `tb` via SSH on Debian rather than forwarding the bridge port or copying its credentials.

## 2. Configure Thunderbird once in a graphical session

Run Thunderbird as the same Debian user in a graphical session you control (for example a temporary remote desktop, or trusted SSH X11 forwarding if supported). Use a dedicated profile so the service starts exactly the mailbox you configure:

```sh
mkdir -m 700 "$HOME/.thunderbird-cli-profile"
thunderbird -no-remote -profile "$HOME/.thunderbird-cli-profile"
```

1. Add your mail account, finish any OAuth prompts and verify the intended Drafts folder. Initial setup and later reauthentication can require a GUI.
2. Open **Add-ons Manager → gear → Install Add-on From File**, select `thunderbird-cli.xpi` and review the permissions. Don't disable security checks. A temporary debug install won't survive a restart.
3. Open **Thunderbird CLI → Preferences** in Add-ons Manager. Explicitly grant only **Read** and/or **Save draft** for the intended account(s). All grants start empty.
4. Run `tb status` and `tb accounts` in a Debian shell. Check for `edition: "read-draft"`. If disconnected during setup, click **Reconnect host** in the add-on settings. Close this Thunderbird instance before starting the headless instance.

## 3. Run without a display

```sh
thunderbird --headless --no-remote --profile "$HOME/.thunderbird-cli-profile"
```

From another shell on Debian, run `tb status`, then `tb accounts` to verify access. If status fails, check that Thunderbird is running the configured profile under the same OS user, that the add-on was installed persistently, and that the registered manifest still points to the current setup. An empty `accounts` result means you still need to check the grants. Do not use `-offline` for normal IMAP operation; the smoke test uses it because its fixtures are local.

The user unit below is a deployment example, not a boot-tested service configuration. Verify startup, mailbox connectivity and logout/boot behavior on your Debian host before relying on it. To have systemd keep Thunderbird running, create `~/.config/systemd/user/thunderbird-cli.service` as the same Debian user:

```ini
[Unit]
Description=Thunderbird for the local Thunderbird CLI

[Service]
ExecStart=/usr/bin/thunderbird --headless --no-remote --profile %h/.thunderbird-cli-profile
Restart=on-failure
RestartSec=5s

[Install]
WantedBy=default.target
```

```sh
systemctl --user daemon-reload
systemctl --user enable --now thunderbird-cli.service
journalctl --user -u thunderbird-cli.service -b
tb status
```

If it must start at boot and keep running after SSH logout, an administrator can enable lingering for this Debian account with `sudo loginctl enable-linger "$(id -un)"`. This keeps the user service manager running, not just this unit. Stop the service (`systemctl --user stop thunderbird-cli.service`) before opening the same profile in a GUI. Never run two Thunderbird instances on the same profile. Reopen the GUI if login or grants need attention, then close it before restarting the service.

### Search and page through results

With matching v1.2.0 CLI and add-on, `tb status` reports `capabilities.retrieval`. `tb list --account ACCOUNT_ID --folder FOLDER_ID --limit 20` starts a folder scan; `tb search --account ACCOUNT_ID --subject 'invoice'` starts a search across that account's physical folders. Run `tb next --cursor TOKEN` with each returned `nextCursor` until it is `null`, even if a page has no matches. Run `tb close --cursor TOKEN` if stopping early. `newest` and `oldest` order require a single nonrecursive folder and Thunderbird 148+ (`capabilities.dateSort`); the Thunderbird 140 minimum still applies for database order. Retrieval covers local Thunderbird headers, not all mail on the server. See the [retrieval guide](README.md#search-and-read-mail) for filters, cursor behavior and opt-in body-search limits.

## Updates, rotation, removal

Stop Thunderbird, install the new CLI at the same prefix (and keep the original Node path), and update the matching XPI in the GUI. Keep the profile, grants, ledger, and local credentials. Switching editions uses separate grants and request ledgers; reconcile outstanding requests in the original edition first. No automated updates or certificate rotation are installed.

Credentials expire after about one year. To rotate, stop Thunderbird, run `tb setup --home NEW_DIRECTORY`, verify the registered link points to the old `native-host.json`, remove only that link, and run `tb register-host --home NEW_DIRECTORY`. Configure callers to use the new directory, restart and check `tb status`. To disconnect, stop the service or disable the add-on; remove only the verified per-user registration link and dedicated credential directory if you no longer need them. Don't delete your Thunderbird profile or mail as part of bridge removal.
