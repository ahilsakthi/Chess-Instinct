# Chess Boy v1.0.17 · Android release checks

Use a test phone and a disposable test account. Keep personal devices and accounts out of deletion and restore tests.
Record the build hash, Android version, pass or failure and evidence for each check. Never record passwords or tokens.
**Any "No" blocks the release** — write down which step failed and what you saw.

Tick each box. Times are a guide.

## 1. Install and first launch (2 min)
- [ ] Start with the signed previous release and sample games. Record the rating, history, lesson progress and settings. Check the package, signing certificate and increasing version code before upgrading.
- [ ] On the approved release channel, verify the required update blocks the next game. Cancel installation, reopen and verify the gate remains. Install through the existing updater without uninstalling. Check saved data against the baseline.
- [ ] On a separate clean installation, connect to the internet, sign in with Google and verify the correct account loads.
- [ ] The Today screen appears with four tabs at the bottom (Today, Play, Train, Progress) (no error banner about the engine). The phone speed test does **not** run by itself: you start it in section 2.
- [ ] Settings → About Chess Boy shows Mrityun Labs and developer Ahil Prasanth S.

## 2. Level check (2 min)
- [ ] Progress → **Level check** (or the big button on Today) → card *1 · Phone speed test* → tap **Run speed test** (about 10 seconds, the button says "Measuring…"). The card gets a tick. (Settings → *Engine* also has **Re-run phone speed test**.)
- [ ] Card *3 · Puzzle test* → **Start puzzle test** (it unlocks only after the speed test); answer at least the first puzzle. Progress is saved if you leave.

## 3. One game with a force-stop and resume (4 min)
- [ ] Play tab → **Play** (optionally open *Options* to pick a time control). The opponent is chosen automatically. The screen stays on while you think.
- [ ] Play 5 moves. The computer replies each time within a few seconds.
- [ ] Note the position and both clocks. Press Home, then open Settings → Apps → Chess Boy → **Force stop**. Wait 30 seconds.
- [ ] Open the app again: you are back in the **same game**, same position, and the clocks show the same
      times as when you left (frozen while away). No move is missing or doubled.
- [ ] Check that a casual bot game offers three takebacks, rejects a fourth and gives a free first hint. Serious and live online games must not expose those aids or an evaluation.
- [ ] Ask a friend to phone you mid-game (or receive any call): after the call the clock was frozen and the
      app says "Paused — tap to resume".
- [ ] Finish the game (or resign). The review screen opens with free navigation.
- [ ] The first time a game is analysed in the background, Android asks to allow notifications (this is when the question appears, not at install). Allow it, then leave the app while "Analysing your game" runs: a progress notification appears with a Cancel button,
      and the analysis finishes (or continues) when you come back.

## 4. Opening drill (1 min)
- [ ] Train → **Openings** → *Practice*: do one session of at least 3 positions.

## 5. One puzzle (1 min)
- [ ] Train → **Puzzles**: solve (or fail) one puzzle; the result is recorded.

## 6. Connection loss and cloud recovery
- [ ] Disconnect during a save. Verify a clear reconnect route, retained local progress and safe retry after the network returns.
- [ ] Confirm the Drive save restores the correct games, progress and rating on a second phone. Conflicting changes must prompt a choice before overwriting data.
- [ ] Check one row per game in the correct monthly Sheet and a sanitised test error in the Errors tab. Switching accounts must not expose the first player's records.
- [ ] Stop one game analysis while another job waits. Confirm the notification changes to the next job, stale taps cannot stop it and the original game can be restarted from Review.

## 7. Backup and restore (3 min)
- [ ] Settings → *Backup & restore* → **Export backup**, save to Google Drive (or Files). The app says "Backup saved: <file name>" only after the file really exists there (if you close the save window it says "Not saved" instead).
- [ ] Open the backup file's name/size: it is not empty. (Your Lichess sign-in is never inside it.)
- [ ] Settings → *Backup & restore* → **Restore from file**, choose the same file: the app says "Backup restored (N games)." and your games, drills and
      puzzle history are unchanged.
- [ ] **Uninstall, reinstall, restore:** with the backup file saved outside the app, uninstall the app, install the
      same release APK again, open it and use **Restore from file**. Games, drills and puzzle history are back.
      (Lichess sign-in is *not* restored; that is intended.)

## 8. Delete all data (1 min)
- [ ] Only if you are signed in to Lichess: Settings → **Delete all data…** → type DELETE → confirm.
- [ ] The app says "All data deleted." and returns to first-run, and Settings → *Lichess account* shows the **Sign in with Lichess** button again instead of "Signed in as …" (the sign-in was removed,
      not just hidden). Signing in again asks Lichess for permission afresh.
- [ ] Logcat/diagnostics check (optional, by a helper with a USB cable): no line of `adb logcat` contains your Lichess token.

## Optional (only if you use Lichess)
- [ ] Settings → *Lichess account* → **Sign in with Lichess**; your recent games import when the app opens (or tap **Import games now**).
- [ ] **Lichess bot game** (needs the bot-sparring switch on): Train → **Special games** → *Against a Lichess bot*: start a game against a Lichess BOT account, play a few
      moves, press Home for 10 seconds and come back: the game is still live and moves continue. Turn Wi-Fi off and
      on mid-game: the game recovers (or ends cleanly) and analysis stays locked until Lichess says the game is over.
      This exercises the native streaming plugin, which cannot be tested by the free test machines.
- [ ] **Offline lock (only after a Lichess bot game was started):** if the phone is offline or you are signed out, the app cannot ask
      Lichess whether your game has finished, so analysis stays locked (fair play) until you confirm. Settings → **My game is over** (then confirm with "Yes, my game is over")
      lifts it (never while Lichess itself reports a game in progress). Check that the button is present and that analysis unlocks only after
      you press it.
- [ ] Leave the app closed overnight on Wi-Fi: the next morning new games appear shortly after opening.

Result: ☐ All passed  ☐ Failed at step ____ — details: __________________________
