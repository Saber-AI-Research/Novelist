# Encrypted project synchronization

The optional Novelist account backend stores account/device sessions and an opaque
configuration envelope. It has no project upload API. Project files use a separate
WebDAV provider and do not depend on an active account session after provisioning.

Connecting WebDAV does **not** upload local projects. On the source device, open
each project and choose Sync this project. On the receiving device, choose
Download from Cloud, refresh, and download the named project into its library.
Folder-mode projects have an encrypted sync-name card without being converted
into a different project type.

## Privacy contract

Project encryption is opt-in in WebDAV settings. Sign in, unlock the same recovery
key on both devices, and enable project encryption on each before linking files.
The account recovery key derives separate BLAKE3 context keys for file bodies,
names, name nonces, and the public key fingerprint. The project master key is
copied into the OS credential store under an application-folder/user scope so
offline writing and file sync survive session expiry. The WebDAV provider and
account service never receive this recovery key.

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
Enabling encryption changes the baseline binding so old plaintext baselines
cannot be interpreted as remote deletions. Enabling is serialized against cloud
transfers. Existing plaintext trees are neither migrated nor deleted.

Recovery keys must be backed up privately. The server cannot recover them.
Encryption expands path components: a name whose encoded component exceeds
255 bytes is rejected with an actionable error. Current project names are below
this limit. Files retain the existing bounded transfer limit.

## Reconciliation and latency

The existing per-file three-way baseline and strong ETag/conditional-write logic
remain authoritative. Two simultaneous different edits preserve both sides and
require conflict resolution; deletion does not silently win against an edit.

Foreground receive polls run every second and do not overlap. Editing on mobile,
or an open synced desktop project, autosaves after 400 ms of idle time. A saved
file schedules synchronization after 100 ms. Independent directory listings run
in batches of at most eight; known parent collections are cached. Completing a
sync immediately triggers the normal open-file reload and sidebar refresh.

Read-only PROPFIND sends retry once after a connection failure, at the exact
same URL. HTTP errors, timeouts, redirects and mutating methods are not retried
by that helper. The client pool survives successive polls, with credentials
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
plaintext. App-lifecycle tests cover foreground timers, autosave and teardown.

An AGP packaging fix clears the matching incremental ZIP entry index whenever
an old APK is removed. Otherwise an apparently successful incremental build can
produce an APK containing only an updated native library. Always verify package,
version, ABI, signing identity and 16 KiB alignment before updating a device.
