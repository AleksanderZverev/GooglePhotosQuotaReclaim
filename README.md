# Google Photos Quota Reclaim

[🇷🇺 Читать на русском](README.ru.md)

Reclaim Google Photos storage quota. Finds quota-consuming photos and videos, downloads originals from selected albums or matches local files, trashes the cloud copies, and transfers the files over ADB for re-upload. Supports **Pixel 1 at Original quality** and **Pixel 3a–5 (including Pixel 4 XL) at Storage Saver** for quota-free backups.

## Features

- **Album preservation** — saves album memberships before deletion and restores them after re-upload
- **Shared album preservation** — saves shared album memberships before deletion and restores them after re-upload
- **Archive preservation** — detects archived photos and re-archives them automatically after re-upload
- **Favorite preservation** — saves starred selections before deletion and restores them on verified replacements in step 6, including items without albums
- **Automatic transfer to Pixel** — pushes files directly to the device over USB using ADB, no manual copying required
- **Incremental & resumable** — every step is idempotent; you can stop and continue at any point without losing progress
- **Parallel processing** — configurable number of concurrent streams for faster trash and re-upload
- **Metadata preservation** — optionally copies dates and GPS edited in Google Photos into each file before transfer using bundled ExifTool; Takeout sidecars can still be prepared separately for other metadata workflows
- **Intuitive GUI** — step-by-step interface guides you through the entire process with real-time progress
- **English, Russian, Traditional Chinese, Simplified Chinese, and Japanese interface** — switch languages with one click

## Screenshots

![](screenshots/google-photo-recovery-initial.png)
![](screenshots/google-photo-recovery-completed.png)

## Requirements

- **Google Chrome** — must be installed (the app launches and controls it automatically)
- **Node.js 18+** — download from [nodejs.org](https://nodejs.org/) (LTS version recommended)
- **Pixel 1** with Original quality backup, or **Pixel 3a–5 (including Pixel 4 XL)** with **Storage Saver** backup; USB debugging must be enabled
- Windows 10/11 (macOS and Linux are supported but require a manual ADB setup — see below)

## Get Started

1. **Download** the latest release archive and extract it to any folder <!-- add release link here -->
2. **Launch the app** — run `Google Photos Quota Reclaim.bat`; the app will open in a separate window automatically
3. **Open Chrome** — click **Launch Chrome** in the top bar, then sign into Google Photos in the browser window that opens
4. **Connect your Pixel** via USB cable — the ADB indicator in the top bar will turn green when the device is detected. Connect only one ADB device.
5. **Click Load** in the sidebar and use **Filter albums…** to find albums by title. Selections stay checked when hidden; **All** and **None** affect only the visible results.

## ADB Setup

### Windows

ADB is bundled in the release archive — no extra steps needed.

### macOS / Linux

Download [Android Platform Tools](https://developer.android.com/tools/releases/platform-tools) from the official Android site, extract the archive, and copy the `adb` binary into the `adb/` folder next to the app, replacing the placeholder file.

### ADB version conflicts and failed-transfer recovery

Messages such as `adb server version (40) doesn't match this client (41)` followed by `protocol fault` / `connection reset` indicate competing ADB clients or an interrupted connection. This app prefers a separate local ADB server on **port 5038** for all commands, including status polling. If the device is already owned by another ADB server (common on Windows, where only the first server can claim a USB device), the app automatically falls back to whichever local port already sees the phone, usually 5037. Commands are serialized; transient push/media-scan connection errors are retried up to two times.

- Restart the app after updating. Close any older copies of this app, phone-management utilities, or other ADB tools if they keep taking control of the USB device. Use a current official Platform Tools build.
- To select a different preferred port, set `GPHOTOS_ADB_SERVER_PORT` before starting Node (PowerShell example: `$env:GPHOTOS_ADB_SERVER_PORT = "5039"`). The app still falls back to port 5037 when that port cannot see the device. Inherited ADB server socket/address variables are ignored so every app command uses a local port.
- To inspect this app's server manually, use its exact binary and port: `& "C:\path\to\adb.exe" -P 5038 devices` in PowerShell. `/api/status` reports `adbPath` and `adbServerPort`; `WORK_DIR` determines the bundled ADB location. If the badge shows ADB connected but Trash & Push says no device, restart the app after updating.
- If a transfer still fails, Trash & Push stops taking new items; already in-flight workers may finish. The manifest is saved immediately after each successful cloud trash operation and after each transfer result.
- **Keep the existing manifest and downloaded originals.** Click **Repush to Phone** to retry only already-trashed items whose transfers are incomplete, without any further cloud deletion. The button is available even if every transfer failed. After recovering those files, Trash & Push can process the remaining untouched items; retrying it also skips deletion for items already marked `trashedAt`.
- If a Google Photos trash request loses its response, **Trash & Push** checks the original by ID. An item found in Trash is pushed without a second trash request. If the original is still in the library or archive, rerun **Trash & Push** to retry; if it cannot be located, check the selected Google Photos account before rerunning. Keep the manifest and downloads until the attempt is resolved.
- Wait for Pixel backup, then Verify and Restore Albums & Archives as usual. Do not reset the manifest or permanently empty trash as a connection-error workaround.

## How it works

1. **Scan & Prepare** — select albums in the sidebar (or enable *Scan all library*) to find all photos that consume quota; the app also detects which ones are archived and saves album memberships
2. **Get originals** — enable **Download files automatically for reuploading** in step 2, or click **Download missing** in step 3 after a scan. To also carry over dates and locations edited in Google Photos, enable **Fetch manual date and GPS edits (if auto-download is toggled above)**. The app downloads quota-consuming photos and videos from the scan scope to `downloads/automatic/` and links them to the manifest by media ID. **Match** is only needed for manually downloaded files placed directly in `downloads/`.
3. **Trash + Reupload** — deletes photos from Google Photos cloud and pushes them to the Pixel via USB *(irreversible step)*
4. **Wait for backup** — Google Photos on the Pixel backs up the files at the quality configured on the phone: Original quality for Pixel 1, **Storage Saver for Pixel 4 XL**
5. **Verify** — confirms that each matched replacement is quota-free, at either Original quality or Storage Saver. For tracked Motion Photos it also checks the replacement download for a motion payload. Use the View button to see which ones are still pending.
6. **Restore Albums, Favorites & Archives** — puts photos back into their original albums, restores starred selections, and re-archives photos that were archived before
7. **Cleanup Pixel** — removes only manifest-tracked, verified migration files from the device's camera roll; other camera files are retained

## First trial on Pixel 4 XL (Storage Saver)

1. Choose a small group of recent photos and videos with camera-recorded dates and GPS. Use distinct filenames (including distinct names without extensions), and keep an independent copy of the originals. Record their displayed dates, locations, and albums for comparison.
2. On the Pixel, select the same Google account as in Chrome and set **Google Photos → Settings → Backup → Photos & videos quality → Storage Saver**. The browser's quality setting does not configure the phone. See [Google's Pixel backup policy](https://support.google.com/photos/answer/6220791?hl=en&co=GENIE.Platform%3DAndroid).
3. Start the GUI with `node server.mjs` from `Gui/`, or use the launcher. Launch Chrome from the GUI, sign in, and connect the Pixel with USB debugging authorized.
4. Select albums containing only the items you want to try and scan with automatic downloads enabled. Alternatively, download just the trial originals into `downloads/` and run Match. Check the manifest before proceeding: Trash & Push processes eligible matched entries, including any from earlier scans.
5. Follow the Trash & Push prompt to temporarily select **Use Photos without an account** on the Pixel. Leave **Permanently delete from trash** unchecked for this first trial. The operation moves cloud originals to trash before transferring files; it is not an upload-first workflow.
6. After transfer, sign back into the same account on the Pixel, confirm **Storage Saver**, and enable backup. Check that both photos and videos appear on the device and wait until Google Photos reports backup complete. A successful push only means transfer and media-scan request succeeded, not that cloud backup finished.
7. Run Verify, then Restore Albums & Archives. Compare each replacement's date/time, location, album memberships, and any motion playback against the originals. Verify does not check metadata fidelity or in-app playback. If re-upload is suppressed or files are auto-trashed, stop and inspect the pilot before permanently deleting anything.
8. Run Cleanup only after those checks pass. Keep the local originals and manifest until satisfied with the results. Files pushed through the standalone folder tool are not manifest-tracked and are not automatically cleaned up.

Storage Saver can recompress photos, resize photos above 16 MP, and reduce videos above 1080p to 1080p. Camera-recorded EXIF dates/GPS are preserved in the downloaded original. With **Fetch manual date and GPS edits** enabled, the app also writes Google Photos-edited capture dates and estimated locations into a temporary copy before transfer: JPEG/PNG/WebP use EXIF, while MP4/MOV use QuickTime metadata. Metadata fidelity is not verified by Verify — compare the pilot results. For Takeout-only metadata such as descriptions or sidecar details, evaluate [GooglePhotosTakeoutHelper Neo](https://github.com/Xentraxx/GooglePhotosTakeoutHelper_Neo) with ExifTool separately.

A file in several selected albums downloads once. Use **Stop** to finish the current file and stop before the next, or **Download missing** to retry failed files. Automatic filenames have unique prefixes to avoid collisions on disk and on the Pixel; the original filenames are retained in the manifest. The app downloads the media without merging Takeout sidecars.

### Automatic downloads: HEIC, RAW and Live Photos

- **File names follow the actual format.** For example, JPEG bytes returned under a `.HEIC` or `.DNG` name are saved with `.jpg` without recompression. Genuine standalone HEIC files and TIFF-based RAW files with plausible extensions are preserved. Files with Pixel-specific suffixes such as `.MP`, `.MV`, `.cover`, or `.mp~2` are recognized; if their motion cannot be validated, they are saved but skipped by **Trash & Push**.
- **Live Photo ZIPs** with one JPEG and a same-name MOV/MP4 work with **FFmpeg on the server's `PATH`** (`ffmpeg -version`). The app retains the unmodified pair, remuxes the motion clip without re-encoding, and builds one `.MP.jpg` for upload. A supported native Motion JPEG is kept intact. Unexpected or unplayable ZIPs are rejected. The byte limit includes both retained originals and the prepared copy; a ZIP and its extracted pair each have a 128 MiB processing limit.
- **HEIC Live Photo ZIPs** have an experimental compatibility path: set `GPHOTOS_CONVERT_HEIC_LIVE=1` and install **ImageMagick with HEIC support** (`magick -list format`). The source HEIC and clip are retained, but the upload copy uses JPEG and may lose HDR or auxiliary image data. This setting is not needed for standalone HEIC.
- **Pilot motion before migrating it.** After downloading, copy just the prepared `.MP.jpg` (or native Motion JPEG) to a separate test folder under a unique name. Transfer it to the Pixel without using **Trash & Push** (for example via USB file transfer), back it up, and check that it appears as one item, that the motion plays in Google Photos after backup, and that quota and date/GPS look right. Keep the cloud original during this test. Then set `GPHOTOS_MIGRATE_MOTION=1` in the server's environment and restart the app to include supported motion items in **Trash & Push**. Motion originals are never permanently deleted by that step. Apps and Pixel backup modes can differ; check playback yourself even after **Verify** passes.

New automatic downloads record each file's size and SHA-256. **Trash & Push** checks the entire set before trashing anything in the selection; **Download missing** can repair an incomplete set before the batch begins migrating. Existing manifests do not need a reset; older downloads without checksums get a non-empty-file check. After installing updated dependencies (`npm install` in `Gui/`) and restarting, use **Download missing** with the existing scan scope to retry eligible failures. Automatic JPEGs keep their embedded thumbnails and are transferred intact when no date/GPS edits are requested.

The file-type and Motion JPEG handling draws on [GooglePhotosTakeoutHelper Neo](https://github.com/Xentraxx/GooglePhotosTakeoutHelper_Neo).

## Process a large library in batches

1. Check **Scan all library** and **Download files automatically for reuploading**. To transfer dates and locations edited in Google Photos, also check **Fetch manual date and GPS edits** directly below it. Under **Scan all library - Extra options**, set **Maximum number of files to process**, **Maximum total size to process (GB)**, or both. For example, `500` items and `10` GB prepares at most 500 files using at most 10 billion bytes of original media. Leave both blank only if you want unlimited downloads.
2. Click **Scan**. The app still scans the entire library and archive. Only quota-consuming originals that fit the batch are downloaded. Files too large for the remaining budget are deferred so smaller ones can fit. Leave disk headroom for existing files, manifest writes, and temporary files used for Pixel transfer.
3. Before pushing, use **Download missing** with the same account and scan scope to retry a partial batch. The limits are saved in the manifest and count files already prepared for that batch. The pipeline uses only the active batch, even if other files were matched earlier.
4. Run **Trash & Push**, wait for the Pixel backup, then **Verify** and **Restore Albums & Archives**. Check the results and run **Cleanup Pixel** while the manifest still tracks the files on the phone.
5. Click **Reset** to clear the manifest. To release PC space, check **Remove tracked automatic downloads** before confirming; manually added files are kept. If you leave cleanup unchecked, the files stay on disk but the reset manifest no longer tracks them. Normal reset is blocked while already-trashed items need verification or restoration. Use **Force reset** only if you intend to abandon that recovery and its album restoration records. Keep separate backups of any originals you want to retain at full quality.
6. Scan again with the same or new limits. Quota-free replacements from completed batches are excluded by the new quota scan. An original larger than your entire GB limit needs a separate batch with a higher limit.

**Media type** defaults to **Both**; choose **Images** or **Videos** to narrow the scan. **Date period** uses the capture date shown on the Google Photos timeline, using UTC when no capture offset is available. Both endpoints are inclusive, and either can be left blank. Items with an unknown capture date are excluded when a date bound is set. Filters cover the library and archive and also work without automatic downloads. With a filtered scan, **Download missing** and the migration steps use the saved selection; to change filters in an active batch, finish it and reset first.

## Favorite preservation

Favorites are preserved automatically, independently of the date/GPS option. Scan saves the
favorite state, and Trash & Push refreshes it before deleting any untouched originals. If the
lookup fails, deletion does not start. Step 6 restores favorites only on verified replacements;
its progress counter shows favorites separately from album memberships. Successful batches
are saved, so rerunning Restore retries only unfinished favorites. Keep the manifest until
restoration finishes; normal Reset blocks while known favorites still need restoration.
Already-trashed items from older versions without a saved favorite state cannot have their
original selections reconstructed automatically.

## Development checks

Install dependencies first with `cd Gui && npm install` (includes `ws` and the bundled ExifTool). Then run the focused offline regression checks from the repository root with:

```sh
node --experimental-vm-modules --test Gui/tests/*.test.mjs
```

These mock Google Photos and ADB; they do not access your account or phone. An actual small-device trial is still needed to check backup and metadata behavior.

## Implementation details

See [docs/implementation.md](docs/implementation.md) for the CLI pipeline, RPC reference, critical constraints, and technical notes.

## License

MIT

---

## Support

If this tool saved you time or storage space, consider buying the author a coffee.

[!["Buy Me A Coffee"](https://cdn.buymeacoffee.com/buttons/v2/arial-orange.png)](https://www.buymeacoffee.com/aleksanderzverev)

