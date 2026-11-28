# Mom vs Dad

A web app that listens through the phone's mic and counts how many times the kids say
**mom / mommy** and **dad / daddy**.

- **The audio stays on the phone.** Speech recognition runs in the browser via
  [vosk-browser](https://github.com/ccoreilly/vosk-browser) (WebAssembly). The only network traffic is the
  one-time download of the library and the ~40 MB English model. The library caches the model in IndexedDB.
- The recognizer only chooses between `mom`, `mommy`, `dad`, `daddy` and "unknown", so other speech is ignored.
- Counts are saved in the browser's `localStorage`, with Today and All-time views. Use +1/−1 or Undo to fix mistakes.
- A screen wake lock keeps the phone awake while it's listening.

## Files
- `index.html`, `styles.css`, `app.js`: the whole app. There's no build step and no backend.

## Run locally (desktop)
```
python -m http.server 8123
```
Open http://localhost:8123. Browsers allow the mic on `localhost`, but **an iPhone needs HTTPS**.

## Put it on the iPhone
1. Host the folder on any static HTTPS host, e.g. GitHub Pages (Settings → Pages → deploy from `main`).
2. Open the https link in **Safari** and tap **Start listening**. Allow the microphone.
3. Leave it on a counter, plugged in, with Safari in front.

### Keeping it listening on iOS
- iOS cuts the mic when the screen locks, when you switch apps, or during calls or Siri. If the app shows
  "Paused" or "turned off the mic", tap the screen or tap Start.
- The wake lock keeps the screen on in a Safari tab (iOS 16.4+). From the Home Screen it needs iOS 18.4+.
  As a backup, set **Settings → Display & Brightness → Auto-Lock → Never** while counting.
- **Guided Access** (Settings → Accessibility → Guided Access, then triple-click the side button) locks the
  phone to this app so the kids can't swipe away.

## Tuning
- Each detection in **Recent** shows its confidence. In this word-restricted mode most hits come through at
  1.00, so the confidence slider in Settings only filters out borderline guesses.
- It counts anyone who says the words, adults and the TV included.

## License
[MIT](LICENSE): anyone can use, copy, modify and share it, including commercially, as long as they keep
the copyright notice. The speech library ([vosk-browser](https://github.com/ccoreilly/vosk-browser)) and
the Vosk model it loads are separate projects under the Apache 2.0 license.
