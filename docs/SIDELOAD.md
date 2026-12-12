# Installing Chess Instinct on your phone

The app is not in the Play Store. You install it straight from a file (an "APK"). This is free and takes
about five minutes. You need an Android 14 (or newer) phone.

*(Signed releases are created automatically after every green build; see BRD D-28.)*

## Quick test build (before the first signed release exists)

Open `https://github.com/ahilsakthi/Chess-Instinct/releases/tag/preview` on your phone and tap
**chessboom-preview-arm64-v8a.apk**, then follow steps 4-7 below. This is a debug-signed test build, refreshed
after every green build. It will not take in-app updates from signed releases: when the first signed release exists,
export a backup, uninstall the test build, install the signed one, then restore the backup.

## First install

1. **Back up first (only if you already have the app).** Open the app → Settings → *Backup & restore* → **Export backup**, and save the file somewhere safe (for example Google Drive).
2. On your phone, open the project's **Releases** page:
   `https://github.com/ahilsakthi/Chess-Instinct/releases`
3. Under the newest release, tap the file whose name ends in **`-arm64-v8a.apk`**.
   (Ignore files marked `EMULATOR-ONLY` and the puzzle pack file — the app fetches the pack itself.)
4. Your browser may warn that "this type of file can harm your device". Tap **Download anyway**. The file
   comes from the project's own public build machine.
5. When the download finishes, tap **Open**. If Android says installing from this source is not allowed,
   tap **Settings**, switch on **Allow from this source**, then go back.
6. Tap **Install**. If Google Play Protect asks to scan the app, let it scan, then tap **Install anyway**.
7. Tap **Open**. The app starts offline-ready. Then run the phone speed test yourself: Progress → **Level check** → **Run speed test** (about 10 seconds). It is not started automatically, and the assessment games and puzzle test stay locked until it is done.
8. Android asks to allow notifications the first time a game is analysed in the background (not at install). Allow them: they are only used to show progress while your games are analysed.

## Updating to a new version

You do not need to visit the Releases page again. When a new version exists and your phone is online, the app shows
an **Update now** screen. (It never interrupts a game: if you are in the middle of a game, or the phone is offline,
it keeps working and asks you afterwards.)

**One-time step (first update only): allow the app to install updates.**
1. Tap **Update now**. The app downloads the new version (a progress bar shows).
2. If Android says installs from this app are not allowed, the app takes you to a settings page. Switch on
   **Allow from this source** (also worded "Allow installs from this app"), then press back to return to the app.
3. Android then shows its own **Install** screen. Tap **Install**. The app restarts on the new version.
You only do step 2 once; later updates need just the one **Install** tap.

Your training data stays. Updates only work between official release builds from the Releases page; test builds
from the "Actions" tab are signed differently and would need an uninstall, which deletes your data.

If you prefer, the manual way still works: repeat steps 2–6 of "First install" with the new release, **over** the
existing app (do not uninstall first).

## Moving to a new phone

1. Old phone: Settings → *Backup & restore* → **Export backup** (choose Google Drive or another place you can reach).
2. New phone: install the app (steps above), then Settings → *Backup & restore* → **Restore from file** and pick that file.
3. Sign in to Lichess again — your Lichess sign-in is never stored in backups, on purpose.

## Checking that the file is genuine (optional, recommended)

Each release lists SHA-256 checksums in `SHA256SUMS.txt`. The release APK is signed with the project's one signing key;
its certificate fingerprint is recorded in the release build log ("Signing certificate SHA-256") and checked
against the required repository variable `ANDROID_CERT_SHA256`. If a future update refuses to install over your app with a
"signatures do not match" message, do not uninstall: back up first and ask the sponsor.

## If something goes wrong

- *"App not installed"* (also during an in-app update): you probably have a test build installed. Back up (**Export backup**), uninstall it, install the release, then **Restore from file**.
- *Install button greyed out*: close any screen-dimming or bubble apps (they block the install button), then retry.
- Anything else: note what you tapped and what you saw, and send it to the sponsor.

<!-- build trigger -->
