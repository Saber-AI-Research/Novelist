# Encrypted project synchronization

The optional Novelist account backend stores account/device sessions and an opaque
configuration envelope. It has no project upload API. Project files use a separate
WebDAV provider and do not depend on an active account session after provisioning.

Connecting WebDAV does **not** upload local projects. On the source device, open
each project and choose Sync this project. On the receiving device, choose
Download from Cloud, refresh, and download the named project into its library.
Folder-mode projects have an encrypted sync-name card without being converted
into a different project type.

The touch toolbar's Sync button replaces the explicit Save button; desktop
editors expose the same action beside Upload/Share. Manual sync saves dirty tabs
and flushes draft/plugin writes before starting the current project's WebDAV
sync. An unfinished IME composition or failed save stops the action. Unconfigured
or disabled projects open Sync settings without uploading. Offline edits stay
saved locally and can be retried; conflicts open Sync settings for resolution.
The toolbar and both settings entry points share one save/flush/sync action and
a busy state across split panes, and only a completed run
with no errors or conflicts displays a completion checkmark. This action syncs
project files; account-configuration sync remains independent. Its complete
result is retained for the current project, so conflict choices appear as soon
as settings opens, without another full scan. Manual-credential projects open
the project pane; shared-account projects open the WebDAV pane.

## Privacy contract

Project encryption is optional and off by default. Ordinary WebDAV sync needs no
Novelist account, recovery key, or fingerprint. New encrypted folders use one
sync password: Argon2id (19 MiB, two passes, one lane) derives a wrapping key;
AES-256-GCM wraps a random 256-bit project master key. The bounded versioned
`novelist-encryption.json` header contains the salt, nonce, wrapped key and key
identifier. Other devices discover this header before allowing project writes
and unlock it with the same password. They never send that password to WebDAV.

The master key derives separate BLAKE3 context keys for file bodies, names and
name nonces. Existing encrypted projects retain their original master key and
namespace. The sync password is the only unlock method: a folder encrypted
before passwords existed has no header and cannot be unlocked by entering a
key. A device that still holds its key sets a password, which wraps that same
key without rewriting ciphertext; other devices then unlock with it. Existing
plaintext trees are retained, so enabling encryption does not erase earlier
plaintext copies from a provider's storage or version history.

Remembering a key is optional. On desktop the verified master key is stored like
the WebDAV app password: a 0600 file (`cloud/project-key-<scope>`) in the 0700
application data folder. macOS Keychain items are bound to the code signature,
so a locally re-signed build could not read them, and Novelist never shows
Keychain prompts. Local project files are plaintext anyway; the sync password
protects the cloud copy. A key found only in an older Keychain slot is moved to
the file on first read. Mobile uses a fresh application-owned platform-vault
slot. Each later unlock removes the slot it supersedes (best effort: a record
the OS will not touch without a prompt stays).
A remembered record the OS will not release without a prompt reads as locked.
A missing password header is re-probed at most every 30 seconds for reads,
and before every write (PUT, MKCOL): a recent "no header" answer never
authorizes a plaintext upload, so encryption enabled on another device a
moment ago is honoured by the very next write.
If secure storage declines the write, the current session can still unlock and
the UI explains that the next launch needs the password again. A session-only
choice never falls back to an older remembered slot. Encryption-policy changes
take the account's exclusive guard before the policy mutex; transfers take the
account lease first, so an unlock cannot deadlock with policy discovery.

Bodies use AES-256-GCM with a fresh random 96-bit nonce and the complete logical
path as associated data. Names use a distinct AES-GCM key with a deterministic
keyed BLAKE3 nonce over the complete logical path; a nonce always encrypts the
same component under the same parent AAD. Canonical URL-safe base64 tokens hide
names. The opaque namespace is e2ee-v1-<96-bit fingerprint>. Structural equality,
depth, approximate sizes and request timing remain observable.

All project sync, identity cards, display cards, assets, draft metadata and
snapshot-mirroring requests pass through this transport. Downloads accept only
authenticated envelopes. Key mismatch, damaged ciphertext and missing policies
on an encryption-required project stop sync. There is no plaintext fallback.
The requirement is recorded with the folder URL and account it applies to,
and only transfers check it: the project's settings stay readable, so sync
can still be turned off, unlinked, or pointed at another server. Listings
skip names the project key never wrote (a `.DS_Store` from Finder, server
items); a listing in which nothing decodes is still an error, never an empty
folder. Remote folders confirmed by background syncs are cached per
encryption namespace, and a PUT answered 409 (missing parent) forgets them.
Enabling encryption changes the baseline binding so old plaintext baselines
cannot be interpreted as remote deletions. Enabling is serialized against cloud
transfers. Existing plaintext trees are neither migrated nor deleted.

Novelist-managed desktop vault callbacks must not open system authorization dialogs. On macOS,
the legacy Keychain backend is wrapped by a process-local policy that disables
optional user interaction and verifies it before every credential callback.
Failure to establish that policy, or denied store access, returns
`account_secure_storage_unavailable`; only a confirmed missing record counts as
absent. The frontend ends its busy state, preserves configuration and hides
recovery-key entry/generation for this error. No key replacement is attempted.
If explicit sign-out cannot remove a credential, encrypted configuration state
and its account pointer are retained so cleanup can be retried safely. The frontend
also keeps existing connections until account cleanup succeeds. The unavailable
state stays visible across unrelated actions and is cleared only by confirmed
credential access. This policy does not control other processes or system services.

Keep the sync password privately. The server cannot recover it.
Encryption expands path components: a name whose encoded component exceeds
255 bytes is rejected with an actionable error. Current project names are below
this limit. Files retain the existing bounded transfer limit.

## Reconciliation and latency

The existing per-file three-way baseline and strong ETag/conditional-write logic
remain authoritative; deletion does not silently win against an edit. For
`.md`, `.markdown` and `.txt` files, each device keeps the text of the common
version in its app-data sync folder (`bases/`, verified against the baseline
hash before use; seeded by any sync that sees the file unchanged). When both
devices edited such a file, a line-based three-way merge (`diffy`) settles
edits to different lines/paragraphs: both originals are backed up to
`merged/<run>/`, the merged text is committed locally only while the file
still holds the merged-from bytes, then uploaded with `If-Match` on the
merged-from ETag. A conditional PUT whose response was lost is retried;
if the retry fails its precondition because the first attempt was stored,
the client recognises its own bytes on the server instead of reporting a
conflict. Overlapping edits, other file types and a missing base
still preserve both sides and require conflict resolution.

A successful PUT always records the uploaded bytes as the new baseline, even
if the file was saved again while it was in flight (continuous typing): that
newer save is a local edit ahead of the baseline and uploads next. Treating it
as a failed transfer used to leave the remote advanced and the baseline
behind, so the next run reported this device's own typing as an edit "on
both devices". A project left in that state recovers: when the remote equals
the stored base text (this device's own last upload), the local edits
fast-forward over it.

The editor applies the same rule. When a sync rewrites a file whose tab holds
unsaved edits, or a save finds the disk changed, `merge_editor_text` returns
minimal CodeMirror edits that bring the other device's changes into the live
editor (caret kept, not undoable) and the tab is rebased on the disk text, so
autosave writes both. Only overlapping edits open the external-change dialog.

Sync follows VS Code's `files.autoSave: "afterDelay"` model, with an
unhurried network side (incident and measurements:
[2026-11-30 WebDAV sync reliability](../exec-plans/active/2026-11-30-webdav-sync-reliability.md)):

| Step | When |
|------|------|
| Save to disk | 1 s after the last edit (mobile, and synced desktop projects) |
| Upload saved files (editor lane) | 3 s after the last save, at least every 30 s while saves continue |
| Check visible documents for remote edits | every 15 s; every 60 s in a hidden desktop window |
| Whole-project sync | on open, then every 5 min; after a failed run 30 s, 1, 2, 4, then 5 min |
| Leave the app (background, hide, close) | save, send pending uploads, then a full sync, at once |
| Return to the app / focus | check open documents at once; full sync if none ran in the last minute |
| Mobile project library (no project open) | sync the three most recently opened synced projects on launch, on return and every 5 min |

A one-second tick only compares these deadlines; it sends nothing by itself.
Polls do not overlap. Before 2026-11-30 the open document was checked every
second and every autosave (400 ms idle) was uploaded at once, about 3,600
requests an hour per device; consumer WebDAV hosts throttle that by stalling
requests. The sync button rests
on its sync icon, shows a check for three seconds after a clean manual or
automatic sync, and its tooltip gives the last sync time (from
`get_cloud_project_binding` until this session's first sync). Only mobile and
synced desktop projects autosave, and only those also save when the window is
hidden (a desktop project without sync keeps explicit saves). Saved files queue
the editor lane; they do not start full discovery, which keeps its own cadence,
and a full sync never drops them from that queue (discovery can fail while
the editor lane still works).
Visible tabs in all split panes receive targeted reconciliation.
A desktop window that is hidden, minimized or behind other windows keeps
syncing at the slower pace; before this, it stopped entirely and edits made on
the phone met a stale desktop file. A backgrounded mobile app does not poll.
This lane bypasses full directory discovery; saved paths remain queued across
transient errors. Retries back off from one second, doubling to at most a
minute; errors that need the user (locked encryption, size limits) wait the
full minute, and a repeated failure is logged once. On a server without strong
ETags a receive check downloads the whole file, so such a file is checked at
most every 30 seconds. Conflicts require an explicit
resolution instead of automatic retries. Independent directory listings run
in batches of at most four; known parent collections are cached. Connections
must open within 10 s (a connect failure or connect timeout is retried on a
new connection, since nothing was sent); a response must arrive within 30 s.
One timed-out PROPFIND is repeated, because a single stalled listing otherwise
fails the whole discovery. Every whole-project sync, and every failed editor
sync, is appended to `sync-log.jsonl` in the project's sync data folder
(`~/.novelist/sync/<key>/`, trimmed at 512 KiB) so failures can be counted
after their toast is gone. Completing a
sync immediately triggers the normal open-file reload and sidebar refresh.

Established bindings list outside the project lock, then revalidate the account,
encryption policy, configuration and identity before using the result. Full scans
yield between files to waiting editor work and resume from their cursor, so
continuous edits cannot starve other files. A bounded, in-memory mutation journal
invalidates stale listings even if a file was deleted and recreated with identical
bytes and a reused ETag. Crash recovery sidecars stay device-local; normal drafts
remain eligible for synchronization.

A send that fails before any response (a pooled keep-alive socket the server,
a network change or sleep had already closed: "connection closed before
message completed") is retried with the identical request at most twice,
each time on a new connection, the second after 500 ms. Retrying on the next
pooled socket used to fail the same way, because after a network change every
idle socket is dead at once. HTTP errors, timeouts and redirects are never
retried. An automatic full sync that still fails on the network is retried 30
seconds later without a notice; only the third consecutive network failure is
shown. Manual sync reports every failure. A 304 is accepted only with the same strong ETag; otherwise
the client fetches the body unconditionally. The client pool survives successive polls, with credentials
attached only to individual requests. Sync diagnostics record aggregate phase
timings and file counts, never paths, document contents or credentials.

Android development builds optimize BLAKE3 independently of the rest of the
debug profile. Full-content hashing and the second concurrent-write check stay
enabled: on a roughly 238 MB project, this reduced the measured reconciliation
phase from about 18 seconds to about 0.5 seconds. It does not eliminate remote
discovery cost and does not establish the five-second end-to-end target.

Five seconds is the live acceptance target for incremental text edits with both
apps in the foreground, connectivity available, and initial transfer complete.
It is not a guarantee for bulk transfer, offline devices, OS suspension, active
IME composition or unresolved conflicts. Actual end-to-end measurements must
be recorded separately; timer constants or a passing mock test do not prove it.

## Verification

The encryption test drives two isolated project directories through a real local
DAV server: both directions, CJK text, an image, draft metadata, conflicting edits,
wrong keys, and policy-loss downgrade prevention. Every server-side PUT must have
an authenticated ciphertext envelope; names and payloads cannot contain sentinel
plaintext. App-lifecycle tests cover foreground timers, all visible panes, retries, autosave
and teardown. Real DAV regressions cover scan fairness, stale listing ABA,
conditional reads and non-cancellable writes. UI checks cover long CJK filenames
at 360, 390 and 430 pixels, plus the independent account-configuration sync state.

An AGP packaging fix clears the matching incremental ZIP entry index whenever
an old APK is removed. Otherwise an apparently successful incremental build can
produce an APK containing only an updated native library. Always verify package,
version, ABI, signing identity and 16 KiB alignment before updating a device.
