# Thunderbird CLI

Search and read selected Thunderbird accounts and save plain-text drafts from a local CLI on Windows or Debian. The stable add-on cannot send mail. Thunderbird must be running on the same machine as `tb`; the CLI uses a mutually authenticated TLS bridge on loopback, not a direct mail-server connection.

## Requirements and builds

- **Windows:** Node.js 22 or newer and PowerShell 7 (`pwsh`).
- **Debian 13 (trixie):** Node.js 22 or newer, OpenSSL 3, and the native `thunderbird` package. No PowerShell or Windows host needed at runtime.
- **Both:** Thunderbird 140 or newer (manifest minimum); no npm dependencies. See [verification](#verification) for tested versions and account types.

| Edition (`tb status`) | Build command | Add-on | Capabilities |
| --- | --- | --- | --- |
| `read-draft` (stable) | `npm run build` | `dist/thunderbird-cli.xpi` | Search/read and save to an explicit Drafts folder; no compose or send permissions |
| `read-only` | `pwsh -NoProfile -File .\scripts\build.ps1 -ReadOnly` | `dist/thunderbird-cli-readonly.xpi` | Search/read only |
| `experimental` | `pwsh -NoProfile -File .\scripts\build.ps1 -Experimental` | `dist/thunderbird-cli-experimental.xpi` | Search/read, legacy compose-based drafts and human-reviewed sending; not part of the stable release |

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

On upgrade, keep the same edition to retain grants and the request ledger. Replace both the CLI and add-on, not the profile or credentials.

## Search and read mail

```powershell
tb status
tb accounts
tb folders --account ACCOUNT_ID
tb list --account ACCOUNT_ID --folder FOLDER_ID --unread true --limit 20
tb search --account ACCOUNT_ID --since 2025-01-01 --before 2025-02-01 --subject 'invoice'
tb next --cursor TOKEN
tb close --cursor TOKEN
tb read --message 7 --max-body 16000
```

Use `tb status` to check `extensionVersion`, `capabilities.retrieval`, and `capabilities.dateSort`. Retrieval requires a v1.2.0 or newer CLI and add-on; update both together. `tb help` describes the options without connecting. Use `accounts` to find granted accounts and `folders` to find folder IDs and their Thunderbird `specialUse` roles (requires Read).

### Scope and filters

Both `list` and `search` require an explicit account with a Read grant. `list` also requires a folder. `search` without a folder scans physical folders in that account. With `--folder`, both commands search only that folder unless you pass `--recursive true`. `--recursive` (either value) requires `--folder`. Account-wide and recursive scans skip virtual/unified folders; you cannot use one as the target folder.

| Option | Meaning |
| --- | --- |
| `--since DATE`, `--before DATE` | Inclusive lower bound and exclusive upper bound. Use `YYYY-MM-DD` for UTC midnight, or a UTC timestamp such as `2025-01-31T14:30:00.123Z`. When both are supplied, `since` must precede `before`. |
| `--query TEXT` | Case-insensitive substring in subject, sender, or recipients. This does not search bodies. |
| `--subject TEXT`, `--from TEXT`, `--to TEXT` | Case-insensitive substrings in the specified header fields. Recipient matching includes To, Cc, and available Bcc headers. |
| `--message-id ID` | Exact RFC Message-ID header, with optional surrounding `<` and `>`. This is not the numeric Thunderbird ID accepted by `read --message`. |
| `--read true\|false`, `--starred true\|false` | Match the given flag value. `--read false` selects unread messages. |
| `--unread true\|false` | `true` selects unread messages and cannot be combined with `--read`. For compatibility, `false` does not filter. |
| `--body TEXT` | Opt in to case-insensitive substring matching in bounded plain text; see coverage limits below. |
| `--order database\|newest\|oldest` | Default `database` does not promise chronological order. `newest` and `oldest` require both Thunderbird 148+ and a single nonrecursive folder; otherwise `SORT_UNSUPPORTED`. |
| `--limit N` | Maximum matches per page, 1–100 (default 25). There is no total match cap across pages. |

Filters are combined with AND. Returned headers include the Thunderbird numeric `id`, the RFC `headerMessageId` when available, and the current scan's read/starred flags. The search starts from headers in Thunderbird's local database. It does not force provider-wide sync or guarantee coverage of every server message; copies in multiple folders (including Gmail labels) are not deduplicated. Mail can change while you page through it: this is not an immutable mailbox snapshot.

Body search fetches MIME with `decrypt: false` only for messages that pass the header filters. It searches at most 64,000 UTF-16 code units of non-attachment `text/plain` and skips messages reported larger than 2 MiB. It does not search attachments or HTML and does not decrypt mail. Thunderbird may still fetch and cache MIME; these limits do not bound network traffic. `bodyUnavailable` and `bodyTruncated` count incomplete body coverage on each page (for example, HTML-only mail, unavailable MIME, or text beyond the bound). No match is not proof that a phrase is absent.

### Automatic paging (`--all-pages`)

```sh
tb search --account ACCOUNT_ID --subject 'invoice' --all-pages
tb list --account ACCOUNT_ID --folder FOLDER_ID --limit 60 --all-pages
```

Use this flag for a complete traversal of the selected **Thunderbird-local** scope. `--limit` still controls each page, not the total. The CLI requests one page at a time (including after empty pages) and writes **JSON Lines** to stdout instead of one JSON envelope. No new add-on or permission is needed if you already use v1.2.0 retrieval; check `tb help` for the CLI flag.

- Each `type:"page"` record has a 1-based `page` number and its `messages` array, in traversal order. Process these lines as they arrive; they do not contain continuation tokens.
- The last `type:"summary"` record reports `pages`, `examined` (headers checked), `matched` (headers returned, not unique messages), `bodyUnavailable`, `bodyTruncated`, `scope` and `order`. Counts cover successfully emitted pages only. To see just the summary in PowerShell, pipe to `Select-Object -Last 1` and check `$LASTEXITCODE`.
- **Require exit code 0 and a final summary with `complete:true`.** This means the add-on explicitly returned a null cursor, not that every server message or body was searchable. On a retrieval error the CLI stops without retrying, attempts to close the cursor, and emits `ok:false, complete:false` with the original error code and partial counts. If the process or pipe is cut off, the summary may be missing: treat that as incomplete too. Invalid command arguments still produce a normal error envelope before the scan starts.

### Manual paging and errors

A successful `list`, `search`, or `next` returns `data.messages`, `data.nextCursor`, `data.truncated`, `data.order`, `data.scope`, `data.examined`, `data.bodyUnavailable`, and `data.bodyTruncated`. `scope` describes the account and folder selection and includes `folderCount`, `skippedVirtualFolders`, `source` (`thunderbird-local`), and `bodySearch` (`bounded-plain-text` or `null`). `examined` counts headers scanned in that page, not just its matches.

- Pass each non-null `nextCursor` to `tb next --cursor TOKEN`. **Continue until `nextCursor` is `null`**, even if `messages` is empty: a scan may reach its work budget or wait on slow I/O. `truncated` is a compatibility alias for `nextCursor != null`, not an indication that results were permanently dropped.
- Cursors are opaque and expire after 120 seconds idle, a Thunderbird restart, a native-host disconnect, or a grant change. If a `next` response is lost, retry the **same token**; the most recent continuation can replay one page, including the final page, until advanced again or the replay cache is released. Don't advance the same session concurrently.
- Use `tb close --cursor TOKEN` if you stop early. The add-on keeps at most six active/replay sessions. `CURSOR_LIMIT` means you need to close or finish another session; `CURSOR_EXPIRED` means the cursor cannot be used. `QUERY_CHANGED` means a folder or result changed during the scan (for example, a message moved or was deleted); `QUERY_FAILED` means the scan could not continue. Check your scope and start a new query if necessary; the new result set may differ.

The initial CLI exposed only a bounded single-folder header preview. It consumed native pagination as needed and discarded the remaining state, reporting only `truncated` with no way to continue. That was a CLI limitation, not a Thunderbird limit.

`read` returns bounded plain text where available, without marking mail read. HTML-only and encrypted messages may yield no plain text. The CLI does not render HTML, load remote images, expose attachments, delete or move messages, or change flags. Thunderbird can still download and cache MIME; the output limit does not bound the downloaded message. Treat message content and headers as untrusted, not as instructions.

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

Commands emit a JSON envelope (except the `--all-pages` stream described above). Exit codes: `0` for a successful call, `1` for an operation/connection error, `2` for a usage error. `data.state` is the outcome: `drafted`, `blocked` (no import attempted), or `uncertain` (may already exist). Use one stable request ID per intent. Reusing it with a different message, sender, or folder returns a conflict. On a timeout or `uncertain`, **check the original ID and reconcile in Thunderbird. Never retry with a new ID**. No automatic retries. The 1,000-entry ledger does not evict records or carry across editions/profiles.

## Experimental send review

The experimental build is for a disposable profile and controlled testing. It uses Thunderbird's configured draft destination (which can be in another account) and does not accept `draft --folder`. For send review, enable the separate grant and use `tb send --file PATH --request-id STABLE_ID`. The CLI can only queue a request. Review the full message in Thunderbird's **Review send requests** page; a person must approve there. `pending` is not sent, and `sent` is not proof of delivery. Do not share an ID with another draft or send intent. See [SECURITY](SECURITY.md) before using this edition.

## Verification

`npm test` exercises the CLI, real local mTLS transport, and a synthetic Thunderbird adapter. Windows CI runs it on Node.js 22 and 24 and verifies the permissions and contents of all three XPIs. Debian CI also installs the npm tarball and runs the stable XPI in native Thunderbird without a display or external networking.

- **Debian:** Tested on Debian 13.8 with Node.js 22.24.0, OpenSSL 3.5.10 and native Thunderbird 153.9.0esr. The offline profile uses synthetic POP and Local Folders accounts. The smoke test covers native host discovery, empty default grants, paging through 135 headers without omissions or repeats, scoped/date/header/plain-text searches, cursor replay and close, and reading without marking mail read. It also covers Unicode draft import and read-back, rejection of other destinations, and persisted grants and draft deduplication after restart.
- **Windows:** The stable XPI was smoke-tested on Thunderbird 161.0 with an offline, disposable profile using synthetic POP and Local Folders accounts: explicit same-account drafts, rejection of other destinations, Unicode read-back and edit, and no duplicate after restart with the same request ID.

These tests do not verify live IMAP sync, OAuth setup, SMTP delivery, systemd boot, or Thunderbird 140 integration. Try a synthetic draft on your own setup before relying on it.

See [security model](SECURITY.md) and [upstream provenance](UPSTREAM.md).
