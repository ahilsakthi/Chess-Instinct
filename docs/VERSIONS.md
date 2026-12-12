# Pinned versions (BRD §2.2 "Version pinning")

Every tool and engine used to build Chess Instinct is pinned here. CI reads the rows whose first
column is a `KEY` in backticks (`android/scripts/fetch_stockfish.sh`). **Hashes are never guessed**: a value
of `TO FILL IN CI ON FIRST RUN` means "not pinned yet". The build/emulator workflows then print the
computed value as a warning (copy it here in a commit); the release workflow refuses to run until it is
filled in. A filled-in value that does not match always fails CI.

## Engines

| Key | Value | Notes |
| :--- | :--- | :--- |
| `SF_TAG` | sf_19 | Official Stockfish release tag (Stockfish 19, Sept 2026). |
| `SF_COMMIT` | edb0d9db6731067ec50ce619ff372b463bc4dd5d | Git commit of `SF_TAG`; checked after cloning the source for the x86_64 (and any arm64 fallback) NDK build. |
| `SF_ARM64_ASSET_NAME` | stockfish-android-arm64-universal.tar.gz | Exact name of the official arm64 release asset (selected by exact match, never by pattern). Source: build guide H-6; confirm against the `Release assets for sf_19` list in the CI log. |
| `SF_ARM64_ASSET_SHA256` | ebb24051aa4a222b4daaf049b882ecf1163d370c128fe02316602643f4d5e426 | SHA-256 of the official Android armv8 release asset (archive). Also checked against GitHub's own published asset digest. |
| `SF_ARM64_SO_SHA256` | ffd8fc2004d3d19f9fdab95d84c92709aea92e8d3af405eda0b281b23cf1daf8 | SHA-256 of the extracted arm64 executable shipped as `libstockfish.so` (AGP is told not to strip it). |
| x86_64 Stockfish | built from `SF_COMMIT` with NDK below, `ARCH=x86-64-sse41-popcnt COMP=ndk` | Emulator testing only (NFR-PLATFORM). Binary hash recorded in the CI job summary, not enforced (input is pinned by commit). |
| stockfish.wasm fallback | npm `stockfish` 19.0.1 | Pinned in `package.json` / `package-lock.json` (ENGINE workstream). |
| Lc0 / Maia | not bundled | Decided by the M1 feasibility spike; `Lc0Plugin` reports `unavailable` until a binary + weights (with licence + SHA-256 rows here) are added. |

## Build toolchain

| Item | Version | Where pinned |
| :--- | :--- | :--- |
| Node.js | 22.20.0 | `NODE_VERSION` in `.github/workflows/*.yml` (a root `.nvmrc`, if added, takes precedence) |
| npm | bundled with Node 22.20.0; lockfile `package-lock.json` | `npm ci` |
| Capacitor (core, android, cli) | 8.6.2 | `package.json` |
| @capacitor-community/sqlite | 8.1.1 (bundles SQLCipher for Android 4.17.0) | `package.json`, `android/variables.gradle` |
| @capacitor/preferences | 8.0.1 | `package.json` |
| @capacitor/app | 8.1.2 | `package.json` (app lifecycle: pause / resume freeze the clock, D-17; deep links) |
| @capacitor/network | 8.0.1 | `package.json` (online / offline detection for Lichess features) |
| @capacitor/local-notifications | 8.3.1 | `package.json` (analysis progress, tournament and backup reminders) |
| JDK | Temurin 21 | `JAVA_VERSION` in workflows |
| Gradle (wrapper) | 8.14.3 | `android/gradle/wrapper/gradle-wrapper.properties` |
| Android Gradle Plugin | 8.13.0 | `android/build.gradle` |
| Kotlin Gradle Plugin | 2.2.20 | `android/build.gradle` |
| compileSdk / targetSdk | 36 / 36 | `android/variables.gradle` |
| minSdk | 34 (Android 14, D-19 as amended) | `android/variables.gradle` |
| Android NDK | 27.3.13750724 (r27d) | `android/variables.gradle`, `ANDROID_NDK_VERSION` in workflows |
| androidx.work | 2.10.1 | `android/variables.gradle` |
| androidx core / appcompat / activity / webkit | 1.17.0 / 1.7.1 / 1.11.0 / 1.14.0 | `android/variables.gradle` (Capacitor 8.6.2 defaults) |
| androidx.test runner / ext.junit / espresso | 1.7.0 / 1.3.0 / 3.7.0 | `android/variables.gradle` |

## CI runners and actions

| Item | Version |
| :--- | :--- |
| Runner image | `ubuntu-24.04` |
| actions/checkout | v5.0.0 |
| actions/setup-node | v5.0.0 |
| actions/setup-java | v5.0.0 |
| actions/cache | v4.2.3 |
| actions/upload-artifact | v4.6.2 |
| reactivecircus/android-emulator-runner | v2.35.0 |
| Emulator images | `system-images;android-34;google_apis;x86_64` (the floor, Android 14), `system-images;android-35;google_apis;x86_64`, `system-images;android-36;google_apis;x86_64` (Android 16). API 29 is no longer built or tested: the app declares minSdk 34. |

## Release signing (BRD §2.2)

The release keystore is generated **once**, kept by the sponsor (one backup copy, e.g. his Google Drive), and
stored only as encrypted GitHub Actions secrets — never in the repository:

| Secret | Content |
| :--- | :--- |
| `ANDROID_KEYSTORE_BASE64` | `base64 -w0 release.jks` |
| `ANDROID_KEYSTORE_PASSWORD` | keystore password |
| `ANDROID_KEY_ALIAS` | key alias |
| `ANDROID_KEY_PASSWORD` | key password |

Keep the original v1.0.16 keystore. A replacement key prevents installation over the existing app.
Before tagging, verify a trusted copy of the original APK using
`apksigner verify --verbose --print-certs chessboom-v1.0.16-arm64-v8a.apk`.
Set the repository variable `ANDROID_CERT_SHA256` to the signing **certificate** SHA-256 digest
(64 hexadecimal digits, optionally separated into byte pairs with colons). The 31-byte checklist value is incomplete.
Do not use the APK file hash or take the value from the new build. Missing or malformed pins block signing,
and any mismatched signer stops publication.

If automatic dispatch fails after creating a tag, rerun the failed automatic workflow while that commit
is still the tip of main. It reuses the matching tag, skips any existing release or active signing run,
and stops on lookup errors. Check a changed tag or multiple tags manually before proceeding.

## Promotion is a gate decision, not an archiving side effect

`release.yml` publishes every release as a **pre-release**, and the app ignores pre-releases (GitHub's "latest" never
returns one). A build reaches phones only when someone promotes it:

`gh release edit vX.Y.Z --prerelease=false --latest`

That flip is the moment a build is put in front of devices, so it carries the gate:

1. the tap crawl (`tools/qa/crawl.mjs`, the failing gate in `qa-android.yml`) has passed on **API 34, 35 and 36** for
   that exact build;
2. only then is it promoted, and promotion is what makes the in-app updater offer it;
3. the archiver keeps **promoted releases only**, so nothing depends on flipping early.

Promoting early is not a cosmetic mistake: `/releases/latest` is what the in-app updater reads, so an unverified build
goes straight to phones, and a build whose `minSdk` is above a phone's Android version produces a blocking update screen
that phone can never clear.

## Release versioning

Tags must be exactly `vMAJOR.MINOR.PATCH`. `versionName` is the tag; `versionCode = MAJOR*1000000 + MINOR*1000 + PATCH`
(v1.0.0 = 1000000, v1.2.3 = 1002003), so it never depends on the workflow run number and always increases with the tag.

The `CHANGELOG.md` section for the tag is written as part of the work, not on release day: `release.yml` refuses a tag
whose section is missing, empty or not a plain 1-6 bullet list.

## Preparing signed builds and optional content

The default signed APK uses the pinned Stockfish WASM engine and includes the 700 curated practice puzzles. The APK build uses
the established signing secrets. Optional packs publish independently under the `puzzle-packs` prerelease, which leaves the latest APK update unchanged.

1. **Optional native Stockfish.** Set the repository variable `CHESS_BOY_NATIVE_ENGINE` to `1` only for the larger engine build. Run `build` on `main`. In its "Fetch + verify Stockfish binaries" step (and job summary) copy the
   **full** computed values into the rows above: `SF_COMMIT` (full 40-character git commit of `sf_19`), `SF_ARM64_ASSET_SHA256`
   (64 hex characters, sha256 of the `SF_ARM64_ASSET_NAME` archive) and `SF_ARM64_SO_SHA256` (64 hex characters, sha256 of the extracted
   executable). Never type a value from memory. Also confirm `SF_ARM64_ASSET_NAME` appears in the "Release assets for sf_19" list.
2. **Optional puzzle pack refresh.** Run `puzzle-pin` to verify the CC0 dump for the `Optional puzzle packs` workflow. It downloads the dump named in
   `tools/puzzle_pack.pin.json` and prints its SHA-256 and row count in the job summary. Copy the 64-hex SHA-256 into `input_sha256` in that
   file and check the row count against `expected_rows` (if Lichess published a newer dump, update `dump_date`, `expected_rows` and
   `input_sha256` together). `Optional puzzle packs` publishes the smaller hashed rating shards and their catalog. Players choose them in Tactics.
3. **Signing secrets** (section above) and the required `ANDROID_CERT_SHA256` repository variable.
4. **A protected release environment (to be created by the sponsor in the repository settings).** Settings > Environments > New
   environment, name it `release`, tick "Required reviewers" and add yourself. Until it exists `release.yml` does not reference it (a
   reference to a missing environment would create an unprotected one silently); once it exists, add `environment: release` to the `build`
   job so every release waits for your approval. `release.yml` already refuses a tag that is not on `main`.

## Database schema and backups (pre-release notes)
- The database is at `PRAGMA user_version` 14 (`app/src/data/migrations/001` through `014`). Complete file backups are validated and older supported SQLite
  schemas are migrated before restoring. Google Drive snapshots from v11 through v13 receive the newer nullable/default field semantics without changing prior
  progress hashes. Starter puzzles are carried through older cloud restores.
- Analysed games keep the numbers they were analysed with. Rows analysed before decision D-24 (BO-03 counts Blunders in Moves 13-35) keep
  their old BO-03 counts until the games are analysed again.

## Licences

Component licences: `LICENSES/` (index `LICENSES/README.md`) and the user-facing `docs/NOTICES.md`.

### Every update must be signed with the SAME keystore (D-26)

Android only installs an update over an existing app if the new APK is signed with the same key as the installed one.
Every release (including the very first one the sponsor installs) must therefore be built by `release.yml` with these
four secrets unchanged. A different key makes the in-app update fail with "App not installed" and the only way out
is uninstalling, which deletes the player's data (unless backed up). Never rotate the key without a backup + migration plan.

## In-app update contract (D-26)

| Item | Rule | Where enforced |
| :--- | :--- | :--- |
| Tag | strictly `vMAJOR.MINOR.PATCH` (MINOR, PATCH < 1000; MAJOR <= 2100). Other tags are ignored by the app and rejected by CI. | `release.yml` "Derive version from tag", `parseReleaseTag` in `app/src/platform/appUpdate.ts` |
| versionCode | `MAJOR*1000000 + MINOR*1000 + PATCH` (e.g. v1.2.3 = 1002003). Must be strictly greater than the previous published release, or the release job fails. | `release.yml` "Verify update contract", `versionCodeFromTag` |
| versionName | the tag (e.g. `v1.2.3`) | `release.yml` |
| Assets | `chessboom-<tag>-arm64-v8a.apk` and `SHA256SUMS.txt` (lists that file name). The emulator APK is also uploaded. | `release.yml`, `checkForUpdate` |
| Endpoints the app calls | `https://api.github.com/repos/ahilsakthi/Chess-Instinct/releases/latest`, then the asset URLs on `github.com` (redirecting to `objects.githubusercontent.com` / `release-assets.githubusercontent.com`). No token, no account. | `tools/check_forbidden.mjs`, `UpdateUrlPolicy.kt` |
| Pre-releases and drafts | ignored by the app (GitHub's "latest" never returns them) | `evaluateRelease` |
| Android floor | a release's notes carry `android-floor: <minSdk>`. A phone whose Android version is below it is never offered that release and never gets a blocking gate: it sees one dismissible line instead. `ANDROID_FLOOR_SDK` in `app/src/platform/appUpdate.ts` must equal `minSdkVersion` in `android/variables.gradle`; `release.yml` fails if they disagree. | `releaseFloorSdk`, `androidSdkFromUserAgent`, `shouldBlockForUpdate` in `app/src/platform/appUpdate.ts`; `release.yml` "Assert the app's Android floor matches minSdkVersion" |
| Release body (what the update screen shows) | the version's `CHANGELOG.md` section: one `- ` bullet per user-visible change, in plain words, 1-6 lines, then the `android-floor:` line. Nothing else goes in the body - no sideload instructions, no source link, no checksums - and the screen renders only the bullets. | `CHANGELOG.md`, `tools/changelog_section.mjs`, `release.yml` "What's new: CHANGELOG.md must have a section for this tag", `plainNotes` in `app/src/platform/appUpdate.ts`, `UpdateGate` |

