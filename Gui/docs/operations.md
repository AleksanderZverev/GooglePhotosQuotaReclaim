# Operations

Each operation follows the same pattern:
1. Call `opStart(name)` → sets `currentOp`, broadcasts SSE
2. Open a fresh CDP session
3. Do work, call `log()` throughout
4. Write manifest to disk
5. Call `opEnd(name, ok, summary)` → clears `currentOp`, broadcasts SSE + updated stats
6. Close CDP in `finally`

---

## opScan({ albumIds? })

**Purpose:** Enumerate library (or specific albums) and add quota-consuming items to manifest.

**Steps:**
1. `enumerateAll()` with `lcxiM` RPC — collects `[mediaKey, dedupKey]` pairs for every item
2. `batchQuotaInfo()` with `EWgK9e` RPC — gets filename, size, quota status
3. Filters for `lastArr[0] === 1` (takes up space)
4. Deduplicates against existing manifest by `mediaKey`
5. Appends new items to manifest

**Key behaviour:** dedupKey is extracted from `lcxiM` results (position `[3]`), so items scanned via this function don't need a separate enrich step.

**When to use:** First step of any workflow. Re-run anytime to pick up new quota-consuming uploads.

---

## opEnrich()

**Purpose:** Fill in `dedupKey` for manifest items that are missing it.

This is only needed for items added by an older version of the scan script, or for items found in the archive (mode 2) which weren't scanned through `opScan`.

**Steps:**
1. Find manifest items where `dedupKey` is falsy
2. Paginate `lcxiM` mode 1 (library)
3. For each page, match `item[0]` (mediaKey) → `item[3]` (dedupKey)
4. Stop early once all targets are found

**Limitation:** Items in the Google Photos archive won't be found — they require mode 2. The log will say "X not found (may be archived)."

---

## opSaveAlbums()

**Purpose:** Record which albums each manifest item belongs to, before the destructive trash step.

**Steps:**
1. `listAllAlbums()` traverses every `Z5xsfc` page, including albums beyond the HTML bootstrap's first page
2. For each album: `enumerateAll()` with `albumId` via `snAcKc`
3. The scan cross-references returned dedup keys against the manifest
4. Writes `item.albums = [{ albumId, albumTitle }]` per item

**Must run before `opTrashReupload`** — after deletion the original album membership is gone from Google's side.

---

## Automatic downloads and bounded batches

`scanFullStep({ albumIds, downloadOriginals: true, limits })` downloads after the scan and album snapshot finish, in the same operation. Omit `albumIds` to scan and download from the library and archive. `downloadAlbumsStep({ albumIds, scanAll, limits })` re-enumerates the requested scope to retry missing files without rescanning quota. Both intersect quota manifest entries with enumerated media IDs and dedup keys. Already-trashed, completed, and locally linked files are skipped.

`pLFTfd` returns the single-item download URL through Chrome. Node streams media from allowed Google hosts, requests only cookies applicable to each URL, and rejects redirects outside those hosts. A nonempty completed file is renamed from `.part` below `downloads/automatic/` and linked directly through `downloadedAs`. The manual Match operation only considers regular files in the downloads root. Stop is cooperative between files; retry logs are per item.

`limits` accepts `maxItems` and/or decimal `maxGB`. A bounded run persists a `batchPlan` in the manifest and marks successfully prepared entries with `downloadBatch`. Retries use the original scope and limits; already prepared members count toward both budgets. Known oversize files are deferred before the request, and the stream enforces the remaining bytes before writing. Limits apply to batch media bytes. Trash & Push, Repush, Verify, Restore and Pixel Cleanup operate on marked members while a plan exists. A batch that has begun migrating cannot add more files until reset.

`downloadedAs` identifies the upload source. New automatic downloads also record `downloadFiles` (an array of `{ path, size, sha256 }`) for the complete retained set. The downloader normalizes confidently identified file extensions without mutating still/video originals. A valid Live Photo ZIP produces two original files and one prepared Motion JPEG, all counted against the byte limit. `motionKind` identifies a supported or unsupported motion item. See the [README](../../README.md#automatic-downloads-heic-raw-and-live-photos) for dependencies and migration opt-ins.

Trash & Push skips items whose motion format is unsupported or whose motion migration is disabled. The preflight checks tracked hashes before cloud trashing, and per-item permanent deletion is disabled for motion items. Verify requires a distinct cloud replacement with the pushed filename and a motion payload in its signed download before marking a quota-free motion item verified. That is a structural check, not an in-app playback test.

Whole-library `filters` narrow the timeline by inclusive capture day (`lcxiM` timestamp and offset), then classify media by the timeline video marker with filename extensions as a fallback. Matching quota items are marked `inScanFilter`, and `scanFilterPlan` persists the filter settings. Manual Match and migration steps use this scope when there is no bounded batch; a bounded batch narrows it further. Filtered downloads reuse the scan’s saved scope, so a change requires a new scan, and an active batch must be finished and reset before changing filters.

Reset checks for unfinished trashed entries across the manifest before deleting anything. **Force reset** bypasses this check and discards unfinished recovery and album restoration records. The separate **Remove tracked automatic downloads** option deletes manifest-tracked automatic files while preserving manually added files and unrelated directory contents. Both options are off by default. Reset acts on PC files only. Scan again to build the next batch from the current quota state.

### Manual date/GPS metadata

`fetchEdits` comes from the second Scan & Prepare checkbox and requires `downloadOriginals`. No extra RPC is needed: `fDcn4b` already returns the effective capture time (`[3]`, UTC milliseconds), local offset (`[4]`), and coordinates (`[9][0]` as `[latitude × 1e7, longitude × 1e7]`). When enabled, `scanFullStep` stores `captureTime`, `captureOffsetMs`, `latitude`, and `longitude` on matching new and existing entries, then persists `manifest[0].metadataPlan = { write: true }`. `manifestStats.metadataEdits` exposes the plan to the GUI. Changing the option is blocked while an active batch or unfinished recovery exists.

Trash & Push refreshes each untrashed item through `quotaInfo()` immediately before deleting it, falling back to the stored values if the call fails. `pushPhotoToPixel` writes the date/GPS into a temporary copy with `exiftool-vendored`: JPEG/PNG/WebP use EXIF, MP4/MOV use QuickTime date and ISO 6709 coordinates. The temporary file's mtime is also set to the capture instant as a best-effort fallback for formats Android may not parse. The original `downloadedAs` file is never modified. Repush uses stored values because the cloud item is already in trash. A write failure is logged and stored in `metadataError`, but the file is still pushed; this avoids leaving a cloud-trashed item without a device copy.

## opTrashReupload({ mediaKeys?, saveAlbumsFirst? })

**Purpose:** The destructive core step. Trashes items from Google Photos and pushes local files to Pixel via ADB.

**Safety checks (pre-flight):**
- ADB device must be connected
- All target items must have `downloaded=true` and `downloadedAs` pointing to an existing file
- All target items must have `dedupKey`

**Steps:**
1. If `saveAlbumsFirst=true` (default): runs inline album save for items missing `albums`
2. Processes with the configured worker concurrency (ADB commands themselves are serialized):
   - If `metadataPlan.write` is active, refreshes date/GPS for untrashed items via `fDcn4b` before deleting them
   - Trash via `XwAOJf` RPC (uses `dedupKey`, not `mediaKey`)
   - `adb push` to `/sdcard/DCIM/Camera/<safeName>`; when metadata is planned, the source is a temporary copy with edited date/GPS and any oversized EXIF thumbnail removed
   - Requests Android media scanning using `MEDIA_SCANNER_SCAN_FILE`, allowing Android to detect photo/video type and embedded metadata
   - Marks `reuploadComplete=true` only if trash, push, and the media-scan command succeed (this does not mean cloud backup is complete)
3. Saves the manifest immediately after cloud trash succeeds and after every transfer result. An ADB/transfer failure stops new items, while already in-flight workers finish. Retrying an item with `trashedAt` skips cloud deletion and any immediate permanent-delete request.
4. Restarts Google Photos app on Pixel to trigger backup

**Filter behaviour:** If `mediaKeys` array is provided, only those items are processed. Otherwise, all `consumesQuota && downloaded && dedupKey && !reuploadComplete` items.

**Critical:** An item is never marked complete if only trash succeeded but push failed — that would mean the photo is deleted with no local copy pushed. The `trashError` field records failures.

### opRepush({ concurrency? }) — interrupted-transfer recovery

`POST /api/repush` transfers only items with `trashedAt`, `downloadedAs`, and no `reuploadComplete`. It makes no cloud mutations and uses stored date/GPS values when a metadata plan is active. Each success/failure is saved; a failure stops taking new items. Successful transfers clear stale `trashError` and `pixelCleanedAt` fields. `manifestStats.pendingPush` counts these pending items so the GUI can expose recovery even when no transfers succeeded. Do not reset the manifest to recover from an ADB error.

All ADB operations prefer a dedicated local server port (`GPHOTOS_ADB_SERVER_PORT`, default `5038`) and async commands are serialized. When another server already owns the USB device, the client detects it and reuses that port (usually `5037`) instead of reporting no device. Pushes and media-scan broadcasts retry transient transport errors at most twice; arbitrary shell commands are not automatically retried. Status polling returns its last device result while async commands are queued instead of invoking another client during a transfer.

---

## opVerify()

**Purpose:** Confirm that re-uploaded items are now quota-free and record their new mediaKey.

**When to run:** 1–4 hours after `opTrashReupload`, once the Pixel has finished backing up.

**Steps:**
1. Builds a map of `filename.toLowerCase() → manifest item` for unverified items
2. Paginates the library with `lcxiM`
3. Calls `batchQuotaInfo()` (`fDcn4b`) for library candidates, also scanning the archive when needed
4. Matches by filename (uses `pushedAs` field first, falls back to `filename`)
5. Success: `qi[30][0]` is `2` (quota-free) or explicit `0`. `1` means consuming storage; missing, null, or unrecognized flags remain unverified. Both Original quality and Storage Saver are accepted. Flag `2` is also present in the public [Google Photos Toolkit fDcn4b fixture](https://github.com/xob0t/Google-Photos-Toolkit/blob/main/tests/fixtures/parser/fDcn4b.json).
6. Sets `verified=true`, `newMediaKey`, `verifiedAt` on success

**Why match by filename, not mediaKey?** After trash+reupload, the photo has a new mediaKey assigned by Google. The old mediaKey from the manifest no longer exists.

---

## opRestoreAlbums()

**Purpose:** Re-add verified photos to their original albums using their new mediaKeys.

**Requirements:** `item.verified=true`, `item.newMediaKey`, `item.albums` (saved before trash)

**Steps:**
1. Groups items by `albumId`
2. For each album: calls `E1Cajb` (personal) or `laUYf` (shared) in batches of 50 `newMediaKey`s
3. Saves `albums[].restored=true` for each successful membership and sets `albumsRestored=true` only once all eligible memberships succeed. Retries skip completed memberships, not partially restored items.
4. Restores favorites using `Ftfh0` in batches of 50 replacement dedup keys, even for items with no albums. Saves `favoriteRestored` and `favoriteRestoredAt` after each successful batch; failures leave that batch pending and fail the operation.
5. Re-archives verified replacements that were originally archived.

### Favorite snapshot and recovery

`lib/favorites.mjs` snapshots favorites during both scan entry points and refreshes the
snapshot for untouched originals before Trash & Push starts any deletion. `EzkLib`
uses `['Favorites', [[5, '8', 0, 9]], pageToken]`; all pages must succeed before any
manifest favorite flags change. Matching uses media keys or dedup keys, so album-specific
media keys work too. Each original receives an explicit `isFavorite` boolean. Already
trashed or transferred items retain their saved state; unknown state is not treated as false.

Verify saves `newDedupKey` from the matched replacement's timeline entry. Step 6 uses
only that replacement key, never the original `dedupKey`, since rewriting metadata can
change the physical file identity. If the key is missing on a previously verified item,
Restore resolves it by `newMediaKey` in the library and archive before writing favorites.
Missing replacement keys fail restoration and can be retried.

`needsRecovery()` includes known favorites not yet restored, so reset and batch changes
preserve unfinished favorite recovery. Older already-trashed records without `isFavorite`
remain unknown; the app cannot infer their original favorite selections.

---

## opCleanupPixel()

**Purpose:** Remove pushed files from the Pixel's camera roll after backup is confirmed.

Deletes individual `/sdcard/DCIM/Camera/<pushedAs>` files only for manifest items with `reuploadComplete=true` and `verified=true`. Records `pixelCleanedAt` after each deletion. Invalid names and names also tracked by unverified items are not deleted. Does not clear the camera directory or remove files pushed by the standalone folder tool. Fails cleanly if ADB is not connected.

Run this **after** `opVerify` confirms quota recovery.

---

## opMatchAlbums({ albumIds })

**Purpose:** Album-specific workflow entry point. Finds which photos in the selected albums have matching files in `downloads/` and registers them in the manifest.

**Steps:**
1. Reads `downloads/` directory → builds a case-insensitive filename → path map
2. For each albumId: `enumerateAll()` with `albumId`
3. `batchQuotaInfo()` to get filenames (lcxiM doesn't return filenames)
4. Matches `filename.toLowerCase()` against the downloads map
5. New items are added to manifest with `downloaded=true`, `downloadedAs` set
6. Existing items get `downloadedAs` filled in if it was missing
7. `dedupKey` is extracted from lcxiM results — no separate enrich step needed

**After this runs**, items are ready for `opTrashReupload` with the `mediaKeys` filter.

---

## opSwitchAccount(path)

Navigates the Google Photos CDP tab to `https://photos.google.com{path}` (e.g. `/u/1/`) and waits 3 seconds for the page to load. Reads the new tokens to confirm the switch.

---

## Chrome management functions

### launchChrome()

Finds Chrome at standard Windows install paths (or `CHROME_PATH` env var), spawns it with:
- `--remote-debugging-port=9222`
- `--user-data-dir=<CHROME_PROFILE_DIR>`
- Opens `https://photos.google.com`

Uses `spawn(..., { detached: true, stdio: 'ignore' }).unref()` so the Chrome process outlives the Node server.

### deleteProfile()

Calls `fs.rmSync(CHROME_PROFILE_DIR, { recursive: true, force: true })`. Chrome must be closed or the deletion will partially fail on Windows (locked files).

### findChrome()

Checks `CHROME_PATH` env var first, then probes standard paths:
- `C:\Program Files\Google\Chrome\Application\chrome.exe`
- `C:\Program Files (x86)\Google\Chrome\Application\chrome.exe`
