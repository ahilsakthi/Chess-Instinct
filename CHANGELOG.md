# Changelog

What changed in each version, in plain words, one line per change a player can see.

The in-app update screen shows **only these bullets**, so this file is the release notes: `release.yml` publishes the
section for the tag being released as the GitHub release body and **fails the release** if that section is missing,
empty, longer than six bullets or not plain text. `android-floor: <minSdk>` is appended by the workflow below the
bullets; the updater reads it, the screen never shows it.

Add a section as part of the work, not on release day: a tag with no section here cannot ship.

## v1.0.22

- Start signing in without waiting for extra puzzles to load.
- Load your games from Drive with fewer checks on your phone.
- Start background work after Home opens.

## v1.0.21

- See when your backup is ready to save and when to choose a folder.
- Follow backup transfers and downloads with a progress bar.
- Get help when an update takes longer than expected.

## v1.0.20

- Find the download button above the update notes.
- Return to your game list while it refreshes.
- Use less data when restoring games from Drive.
- Keep complete backups in Drive without syncing to Google Sheets.

## v1.0.19

- See recent games while Google Drive restores your backup when a preview is available.
- See when Chess Boy is checking Drive, waiting to save or saving your games.

## v1.0.18

- Restore saved games from Google Drive faster on a new phone.
- Keep games played before sign-in separate from your Google saves.
- Open a game review without loading the full history first.
- Resume a pending game log update after restarting the app.

## v1.0.17

- The update screen shows a short list of what is new, and nothing else.
- Chess Boy opens with a new look, simpler menus and clearer coaching.
- Start with lessons and real puzzles, replay misses, and track your repeat rounds.
- Review your games, save your ideas and compare several moves in the Analysis Lab.
- Practise openings through to the middlegame and sharpen your play against the clock.
- Sign in with Google to save and restore progress across your devices.

## v1.0.16

- Review opens by saying what it is for.
- After a loss, Review names the move that cost you the game, and what to play instead.
- Every move gets a verdict: fine, inaccuracy, mistake or blunder, with the better move.
- Profile is no longer a tab. Four tabs: Play, Today, Train, Progress.
- Train's three cards say how many items are actually due.
- Progress drops the duplicate numbers, and the trend box only shows measures that moved this month.

## v1.0.15

- A new look throughout: one text size scale, edge to edge, larger labelled controls.
- Pick your own board and piece themes in Settings.
- Today is a step list, and the game screen shows what to do next.
- Profile says one short thing per idea, and what to do next.
- Hint is offered in casual games only.
- This version needs Android 14 or newer.
