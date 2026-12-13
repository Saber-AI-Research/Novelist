# 2026-11-30 WebDAV sync reliability (Mac ↔ Android)

Status: build 6020 installed on the Mac and the new active phone (OnePlus Ace 3
Pro `PJX110`, Android 15) on 2026-12-01 (superseding 6019).
Watching `sync-log.jsonl` on both devices.

## Incident

2026-11-30 04:34 (local), desktop Novelist 0.6.1 build 6018, on a
test project, provider TeraCloud (WebDAV, end-to-end
encrypted project):

> 同步未完成：Remote discovery: WebDAV PROPFIND failed: error sending request: operation timed out

`operation timed out` is reqwest's 30 s request timeout. It fired on one of
the Depth:1 folder listings that whole-project discovery sends.

Separately, the phone (OnePlus Ace2 Pro PJA110, same build 6018) appeared not
to sync on its own.

## What was measured

Both devices ran build 6018. The working tree matched its recorded source
hashes (951 files, 0 differences), so the numbers below describe the code
that was running.

| Item | Value |
|------|-------|
| Server latency (5 unauthenticated PROPFIND, Depth 0) | TCP 0.27 s, TLS done 0.80 s, total 1.05 to 1.11 s; reachable, no failures |
| Project size | 237 synced files in 14 folders, so 15 listings per discovery, previously 8 in parallel |
| Desktop request rate while the project was open (20 s nettop sample) | about 1 HTTPS request per second (6.5 KB in, 5.3 KB out); about 3,600 requests/hour visible, 720/hour hidden |
| Desktop connection churn (30 s lsof sampling) | 6 distinct TCP connections, so a new TLS handshake to Japan every ~5 s |
| Phone, 100 s after a cold launch | 0 sync runs: the app opens on the project library, and sync only ran inside an open project |
| Phone, after opening the project | one clean full sync in 6.8 s (identity 1.7 s, discovery 4.1 s, 231 remote files, 0 errors) |
| Content parity, Mac vs phone, test project | byte-identical (only Finder `.DS_Store` differs); baselines agree except one 2026-11-09 probe file the Mac still lists, which no longer exists locally or remotely |
| Conflict copies kept | Mac 3 (2026-11-24 02:03 and 2026-11-26 22:10 twice: `《北京战争》：十丈黄尘千尺雪.md`, `《情与血》：兰帝魅晨的《红与黑》.md`); phone 1 (2026-11-16 08:27, `《北京战争》`) |
| Deleted-file backups on phone | 2 (2026-11-18, 2026-11-26 `Novelist-合并测试.md`) |
| Sync configurations on the Mac | 150 enabled; 147 are `example.com` test fixtures, 3 point at TeraCloud, 1 is in active use |

Historical failure counts are **not available**. Release builds send Rust
`tracing` output to stderr, which a GUI app discards, and the macOS unified
log holds nothing from it. A failure therefore left no trace once its toast
closed. This is fixed going forward (see `sync-log.jsonl` below).

## Root causes

1. **One stalled listing fails the whole sync.** Discovery lists every folder.
   Any error aborts the run (`Remote discovery: …`), and timeouts were never
   retried. Retries covered only sends that failed before reaching the server.
   A connect timeout also counted as a timeout, so it was not retried either.
2. **Request pressure on a consumer host.** The open chapter was checked every
   second, and every autosave (400 ms idle) was uploaded at once, so typing
   produced a PUT at every pause. Discovery ran 8 listings in parallel.
   TeraCloud throttles bursts by stalling requests, which is exactly what
   produces 30 s timeouts.
3. **Aggressive retry of failed full syncs.** A failed full sync was retried
   every 30 s indefinitely, adding load while the server was struggling.
4. **Phone library never synced.** A mobile cold start lands on the project
   library. With no project open, no sync timer exists, so the phone fetched
   nothing until a project was opened. Android also suspends a backgrounded
   app, so background sync never ran.

## Changes

Rust (`core/src/services/`):

- `webdav.rs`: separate 10 s `CONNECT_TIMEOUT` (30 s still bounds the
  request). Connect failures, including connect timeouts, are retried on a
  fresh connection because nothing was sent. PROPFIND (read-only) repeats one
  request that timed out waiting for its response (`Replay::ReadOnly`).
  Writes are still never replayed after a timeout.
- `sync.rs`: `DISCOVERY_CONCURRENCY` lowered from 8 to 4.
- `sync_log.rs` (new): every whole-project sync, and every failed editor
  sync, is appended as one JSON line to
  `~/.novelist/sync/<key>/sync-log.jsonl` (`at`, `kind`, `ms`, `ok`, `up`,
  `down`, `conflicts`, first 5 errors), trimmed to the newest half at
  512 KiB. On Android the file is under the app's data directory, at
  `sync/<key>/sync-log.jsonl`.

Frontend (`app/lib/composables/app-lifecycle.svelte.ts`), modeled on VS
Code's `afterDelay` auto-save:

| Step | Before | After |
|------|--------|-------|
| Save to disk after last edit | 400 ms | 1 s |
| Upload a saved file | immediately, every save | 3 s after the last save, at least every 30 s |
| Check open documents (visible) | every 1 s | every 15 s |
| Check open documents (hidden desktop) | every 5 s | every 60 s |
| Full sync after failure | every 30 s | 30 s, 1, 2, 4, then 5 min |
| Full sync on returning to the app | always | at most once a minute (open documents still checked at once) |
| Leaving the app | save, full sync | save, send pending uploads, full sync |
| Mobile library (no project open) | nothing | the 3 most recent synced projects on launch, on return, and every 5 min |

Tests: `tests/unit/composables/app-lifecycle.test.ts` (53 tests, 6 new),
Rust unit tests for the sync log. Docs: the cadence section of
[encrypted-project-sync.md](../../design-docs/encrypted-project-sync.md).

## Counting problems from now on

```sh
# Mac: failures per day and the most common errors for each synced project
for f in ~/.novelist/sync/*/sync-log.jsonl; do
  jq -r 'select(.ok|not) | "\(.at[:10]) \(.kind) \(.errors[0] // "" | .[:90])"' "$f"
done | sort | uniq -c | sort -rn | head -30
# Android
adb shell run-as com.novelist.app sh -c 'cat sync/*/sync-log.jsonl'
```

## Remaining

- [x] Build 6019 installed on both devices after backups
      (`~/.novelist/setup/20261116T040723Z/phone-update-6019/`,
      `…/mac-update-6019-*/`). Phone: 1325 data files identical after install;
      with no project open it synced its 3 recent projects (0 errors). Mac:
      first sync clean in 6.7 s; steady traffic fell from ~5.3 KB to ~835 B
      sent per 20 s (one document check every ~15 s instead of every second).
- [x] Build 6020 installed on Mac and OnePlus Ace 3 Pro (`PJX110`,
      `uid:10458`) on 2026-12-01 after full backups: fixes the `04:27:07Z`
      `perform_sync` self-race with 1 s auto-save (fetches remote before taking
      the local snapshot, with a 1-shot pre-write retry and background
      transient classification) and the `04:25:05Z` Apache `mod_dav` same-second
      weak ETag (`W/"…"`) replacement failure. Phone: 1434 sandbox files
      byte-identical after install; Mac: relaunched and completed full sync in
      6.7 s with 0 errors.
- [ ] The desktop app also starts on the welcome screen and only syncs an
      open project; consider extending the library sync to desktop.
- [ ] After a few days, read both `sync-log.jsonl` files. If timeouts remain,
      consider lowering discovery concurrency to 2 for TeraCloud.
- [ ] True background sync on Android (WorkManager) is not implemented; the
      phone syncs while Novelist is in the foreground and when it is left.
