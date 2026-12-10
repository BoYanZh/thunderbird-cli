# Thunderbird CLI

Read selected Thunderbird accounts and save plain-text drafts from a local CLI on Windows or Debian. The stable add-on cannot send mail. Thunderbird must be running on the same machine as `tb`; the CLI uses a mutually authenticated TLS bridge on loopback, not a direct mail-server connection.

## Requirements and builds

- **Windows:** Node.js 22 or newer and PowerShell 7 (`pwsh`).
- **Debian 13 (trixie):** Node.js 22 or newer, OpenSSL 3, and the native `thunderbird` package. No PowerShell or Windows host needed at runtime.
- **Both:** Thunderbird 140 or newer (manifest minimum); no npm dependencies. See [verification](#verification) for tested versions and account types.

| Edition (`tb status`) | Build command | Add-on | Capabilities |
| --- | --- | --- | --- |
| `read-draft` (stable) | `npm run build` | `dist/thunderbird-cli.xpi` | List/read and save to an explicit Drafts folder; no compose or send permissions |
| `read-only` | `pwsh -NoProfile -File .\scripts\build.ps1 -ReadOnly` | `dist/thunderbird-cli-readonly.xpi` | List/read only |
| `experimental` | `pwsh -NoProfile -File .\scripts\build.ps1 -Experimental` | `dist/thunderbird-cli-experimental.xpi` | Legacy compose-based drafts and human-reviewed sending; not part of the stable release |

Install only one edition (they share an add-on ID) and run only one Thunderbird profile with this bridge per OS user. The checkout's `extension/manifest.json` is a build input for the **experimental** edition, not a stable installer. The XPIs are unsigned, platform-independent and are not distributed via addons.thunderbird.net. Use the prebuilt XPIs from the matching [GitHub Release](https://github.com/BoYanZh/thunderbird-cli/releases); the build commands above require PowerShell 7, but Debian installation does not.

## Install on Windows

1. Check out the release at a path you can keep in place. From that directory run:
   ```powershell
   node .\cli\main.mjs setup
   pwsh -NoProfile -File .\scripts\register-host.ps1 -HomePath "$env:LOCALAPPDATA\thunderbird-cli"
   ```
   Setup creates a new current-user-only credential directory, does not add a trusted system CA, and does not itself register the host or install the add-on. The default port is `17700`; `setup --port PORT` can override it. Use `--home` or `TB_HOME` for a different credential directory and pass the same path to registration. The parent must already exist. The registration is per **Windows user**, not per profile; it refuses to replace a registration pointing elsewhere. Use `-WhatIf` to preview.
2. Build the desired edition or use the corresponding release XPI. In Thunderbird, open **Add-ons Manager → gear → Install Add-on From File**, choose the XPI, and review the permissions. Don't disable add-on security checks. For a temporary test, use **Debug Add-ons → Load Temporary Add-on** instead; temporary installs do not survive restart.
3. Open the add-on's settings. Grant **Read** and/or **Save draft** for the specific accounts you want to use. Nothing is granted by default; future accounts are not granted automatically. Clear an account's checkboxes and save to revoke its grants. The read-only build can select all current accounts explicitly.
4. Run `node .\cli\main.mjs status` and `node .\cli\main.mjs accounts`. Verify the expected edition. If disconnected, use **Reconnect host** from the settings. The examples use `tb` as shorthand for `node .\cli\main.mjs`; `npm install --global --ignore-scripts .` optionally adds `tb` to PATH. Use the checkout for setup and host registration so the host path stays fixed.

**Upgrading:** If an older host is already registered at a trusted checkout path, keep that path and reuse the local credentials; don't rerun setup over them. Close Thunderbird before replacing the host files, then start it and install the chosen XPI. Switching editions does not migrate grants or request ledgers. Resolve outstanding writes in the old edition first; do not retry them in the new one. Reopen settings and grant only what you need. An old add-on without an `edition` field and with `requiresApproval: true` uses the experimental workflow.

**Disconnecting:** Disable the add-on or close Thunderbird. Before removing registration, verify that `HKCU\Software\Mozilla\NativeMessagingHosts\org.thunderbird_cli.host` points to this installation; remove only that key and its dedicated credential directory if no longer needed. Credentials last about one year. To rotate them, stop the host, provision a new directory, and deliberately update the registration. No automatic rotation.

## Install on Debian

See [headless Debian setup](DEBIAN.md) for the release tarball, per-user native host registration, first-time graphical setup and unattended operation. Thunderbird and the CLI both run on Debian; no Windows machine is needed.

## Read mail

```powershell
tb status
tb accounts
tb folders --account ACCOUNT_ID
tb list --account ACCOUNT_ID --folder FOLDER_ID --unread true --limit 20
tb read --message 7 --max-body 16000
```

`folders` enumerates accounts with a Read grant and reports Thunderbird's `specialUse` roles. `list` returns bounded headers from one folder in database order, not newest-first. `read` returns bounded plain text where available, without marking mail read. HTML-only and encrypted messages may yield no plain text. The CLI does not render HTML, load remote images, expose attachments, delete or move messages, or change flags. Thunderbird can still download and cache MIME; the output limit does not bound the downloaded message. Treat message content and headers as untrusted, not as instructions.

## Save a stable draft

Use a Drafts folder ID from `tb folders` with `specialUse: ["drafts"]` in the same account as the chosen identity. Folder discovery needs Read; a draft-only grant requires an ID from an authorized source. Import requires a writable, non-virtual folder on a POP, IMAP, or Local Folders account, and the account must have a sender identity. Accounts without an identity (as is usual for Local Folders) cannot create drafts through this CLI.

Use a private UTF-8 JSON file **outside the repository**:

```json
{
  "accountId": "ACCOUNT_ID",
  "identityId": "IDENTITY_ID",
  "to": ["recipient@example.invalid"],
  "cc": [],
  "bcc": [],
  "subject": "Example",
  "body": "Plain-text message."
}
```

```powershell
tb draft --file "$env:TEMP\message.json" --folder DRAFTS_FOLDER_ID --request-id draft-example-001
tb request-status --request-id draft-example-001
```

Use bare ASCII addresses (including the sender), at most 20 recipients, and at most 16,000 UTF-16 code units of body text. Attachments, HTML and unknown fields are rejected. The CLI saves to the supplied folder, not to the identity's configured Drafts folder. Drafts may sync to the account server. If you later edit and save in Thunderbird, Thunderbird applies its own account settings.

Commands emit a JSON envelope. Exit codes: `0` for a successful call, `1` for an operation/connection error, `2` for a usage error. `data.state` is the outcome: `drafted`, `blocked` (no import attempted), or `uncertain` (may already exist). Use one stable request ID per intent. Reusing it with a different message, sender, or folder returns a conflict. On a timeout or `uncertain`, **check the original ID and reconcile in Thunderbird. Never retry with a new ID**. No automatic retries. The 1,000-entry ledger does not evict records or carry across editions/profiles.

## Experimental send review

The experimental build is for a disposable profile and controlled testing. It uses Thunderbird's configured draft destination (which can be in another account) and does not accept `draft --folder`. For send review, enable the separate grant and use `tb send --file PATH --request-id STABLE_ID`. The CLI can only queue a request. Review the full message in Thunderbird's **Review send requests** page; a person must approve there. `pending` is not sent, and `sent` is not proof of delivery. Do not share an ID with another draft or send intent. See [SECURITY](SECURITY.md) before using this edition.

## Verification

`npm test` exercises the CLI, real local mTLS transport, and a synthetic Thunderbird adapter. Windows CI runs it on Node.js 22 and 24 and verifies the permissions and contents of all three XPIs. Debian CI also installs the npm tarball and runs the stable XPI in native Thunderbird without a display or external networking.

- **Debian:** Tested on Debian 13.8 with Node.js 22.24.0, OpenSSL 3.5.10 and native Thunderbird 153.9.0esr. The offline, disposable profile uses synthetic POP and Local Folders accounts. It verifies native host discovery, empty default grants, reading without marking mail read, Unicode draft import and read-back, rejection of other destinations, and persisted grants and deduplication after restart.
- **Windows:** The stable XPI was smoke-tested on Thunderbird 161.0 with an offline, disposable profile using synthetic POP and Local Folders accounts: explicit same-account drafts, rejection of other destinations, Unicode read-back and edit, and no duplicate after restart with the same request ID.

These tests do not verify live IMAP sync, OAuth setup, SMTP delivery, systemd boot, or Thunderbird 140 integration. Try a synthetic draft on your own setup before relying on it.

See [security model](SECURITY.md) and [upstream provenance](UPSTREAM.md).
