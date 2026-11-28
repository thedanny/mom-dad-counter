"use strict";

/*
 * Mom vs Dad counter
 *
 * How it works:
 *   1. The phone mic is read through the Web Audio API.
 *   2. Audio is fed to Vosk, an offline speech recognizer compiled to WebAssembly.
 *      It runs in a background worker inside the browser, so audio never leaves the phone.
 *   3. Vosk is limited to a tiny "grammar" (mom, mommy, dad, daddy, or unknown), so it only has
 *      to decide which of those words, if any, it just heard.
 *   4. Each recognized word becomes an "event" saved in localStorage, and the UI counts events.
 */

// --- Config ---------------------------------------------------------------

// Small English Vosk model (~40 MB). Downloaded once, then cached in IndexedDB by vosk-browser.
const MODEL_URL = "https://ccoreilly.github.io/vosk-browser/models/vosk-model-small-en-us-0.15.tar.gz";

// Every word we listen for, and which parent it counts toward.
const WORD_MAP = { mom: "mom", mommy: "mom", dad: "dad", daddy: "dad" };

// Restricting the grammar makes the recognizer only choose between these words, or "[unk]"
// (unknown) for any other speech. This is what keeps it fast and avoids random false hits.
const GRAMMAR = [...Object.keys(WORD_MAP), "[unk]"];

// localStorage keys. Bump the version suffix if the stored data shape ever changes.
const STORE_KEY = "mdc.events.v1";
const SETTINGS_KEY = "mdc.settings.v1";
const SESSIONS_KEY = "mdc.sessions.v1";

// While listening, the current session's end time is saved this often, so the listening time
// stays close to right even if iOS kills the page without warning.
const HEARTBEAT_MS = 5000;

// --- Storage ----------------------------------------------------------------

// Read JSON from localStorage. Falls back to a default if storage is missing, blocked
// (e.g. private browsing) or holds bad data.
function load(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

// Write JSON to localStorage. Failures are ignored; the app keeps working, it just won't remember.
function save(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage unavailable */ }
}

// Every detection is one event: { id, t (timestamp ms), who: "mom"|"dad", word, conf, src: "mic"|"manual" }.
// Counts are always computed from this list, so undo is just "delete the event".
let events = load(STORE_KEY, []);

// Listening sessions: [{ start, end }] timestamps. The calls-per-minute rate divides counts by the
// time actually spent listening, so hours when the app was closed don't drag the rate down.
let sessions = load(SESSIONS_KEY, []);

// User settings: minimum confidence, Today/All-time view, and which words are turned on.
const settings = Object.assign({ minConf: 0.5, scope: "today" }, load(SETTINGS_KEY, {}));

// Which words count (all on by default). Every word stays in the grammar either way, so a turned-off
// "mommy" is heard as "mommy" and ignored, rather than being forced to the closest enabled word ("mom").
settings.enabled = Object.assign(
  Object.fromEntries(Object.keys(WORD_MAP).map((w) => [w, true])),
  settings.enabled,
);
// Safety net: never allow a state where nothing is counted.
if (!Object.values(settings.enabled).some(Boolean)) settings.enabled.mom = true;

// --- DOM ----------------------------------------------------------------------

const $ = (id) => document.getElementById(id);

// Cached references to the elements we update often.
const els = {
  mom: $("count-mom"), dad: $("count-dad"),
  barMom: $("bar-mom"), barDad: $("bar-dad"), versus: $("versus-text"),
  start: $("start"), status: $("status"), meter: $("meter-fill"), heard: $("heard"),
  log: $("log"), conf: $("conf"), confValue: $("conf-value"), wakeInfo: $("wakelock-info"),
  rateMom: $("rate-mom"), rateDad: $("rate-dad"), listened: $("listened"),
};

// Midnight today in local time, as a timestamp. Used for the "Today" view.
function startOfToday() {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

// Whether an event belongs in the current view (Today or All time).
function inScope(e) {
  return settings.scope === "all" || e.t >= startOfToday();
}

// Total milliseconds spent listening within the current view. Sessions that started before
// midnight only count their part after midnight in the "Today" view.
function listenedMs() {
  const from = settings.scope === "all" ? 0 : startOfToday();
  return sessions.reduce((sum, s) => sum + Math.max(0, s.end - Math.max(s.start, from)), 0);
}

// "1.2 / min" style label. Shows a dash until there's at least 30 s of listening,
// because the rate is meaningless over a few seconds.
function formatRate(count, minutes) {
  if (minutes < 0.5) return "— / min";
  const rate = count / minutes;
  return `${rate < 10 ? rate.toFixed(1) : Math.round(rate)} / min`;
}

// "Listened 1 h 5 min" style label.
function formatDuration(ms) {
  const totalMin = Math.floor(ms / 60000);
  if (totalMin < 1) return `${Math.floor(ms / 1000)} s`;
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return h ? `${h} h ${m} min` : `${m} min`;
}

// Show a message under the Start button. Errors are shown in red.
function setStatus(text, isError = false) {
  els.status.textContent = text;
  els.status.classList.toggle("error", isError);
}

// Redraw counters, the comparison bar and the Recent list from `events`.
// `bump` ("mom" or "dad") plays a small pop animation on that counter.
function render(bump) {
  const scoped = events.filter(inScope);
  const mom = scoped.filter((e) => e.who === "mom").length;
  const dad = scoped.filter((e) => e.who === "dad").length;
  els.mom.textContent = mom;
  els.dad.textContent = dad;

  // Comparison bar: split 50/50 when there's nothing counted yet.
  const total = mom + dad;
  const momPct = total ? Math.round((mom / total) * 100) : 50;
  els.barMom.style.width = momPct + "%";
  els.barDad.style.width = 100 - momPct + "%";
  if (!total) els.versus.textContent = "No calls yet";
  else if (mom === dad) els.versus.textContent = `Tied at ${mom} each`;
  else {
    const leader = mom > dad ? "Mom" : "Dad";
    const pct = mom > dad ? momPct : 100 - momPct;
    els.versus.textContent = `${leader} leads ${Math.max(mom, dad)}–${Math.min(mom, dad)} (${pct}%)`;
  }

  // Calls per minute of listening, for each parent.
  const ms = listenedMs();
  const minutes = ms / 60000;
  els.rateMom.textContent = formatRate(mom, minutes);
  els.rateDad.textContent = formatRate(dad, minutes);
  els.listened.textContent = ms ? `Listened ${formatDuration(ms)}` : "";

  if (bump) {
    const el = els[bump];
    el.classList.remove("bump");
    void el.offsetWidth; // force a reflow so the animation restarts even if it's already running
    el.classList.add("bump");
  }

  // Recent list: newest 30 events first, each with an Undo button.
  const recent = scoped.slice(-30).reverse();
  els.log.innerHTML = "";
  if (!recent.length) {
    const li = document.createElement("li");
    li.className = "empty";
    li.textContent = "Nothing counted yet.";
    els.log.appendChild(li);
  }
  for (const e of recent) {
    const li = document.createElement("li");
    const time = new Date(e.t).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" });
    const how = e.src === "manual" ? "manual" : `conf ${e.conf.toFixed(2)}`;
    li.innerHTML = `<span class="dot ${e.who}"></span><span class="what"></span><span class="meta"></span><button class="undo">Undo</button>`;
    // Text is set with textContent (not innerHTML) so stored values can never inject markup.
    li.querySelector(".what").textContent = `"${e.word}"`;
    li.querySelector(".meta").textContent = `${time} · ${how}`;
    li.querySelector(".undo").addEventListener("click", () => removeEvent(e.id));
    els.log.appendChild(li);
  }
}

// Record one detection (from the mic or a +1 tap), save it and redraw.
function addEvent(who, word, conf, src) {
  events.push({ id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), t: Date.now(), who, word, conf, src });
  save(STORE_KEY, events);
  render(who);
}

// Delete one event by id (Undo, or a −1 tap), save and redraw.
function removeEvent(id) {
  events = events.filter((e) => e.id !== id);
  save(STORE_KEY, events);
  render();
}

// --- Speech recognition ----------------------------------------------------

let modelPromise = null; // the Vosk model loads once and is reused across Start/Stop
let audio = null;        // live audio pipeline while listening: { ctx, stream, source, processor, recognizer }
let listening = false;
let heartbeat = null;    // interval that keeps the current session's end time (and the rate) up to date

// Begin a new listening session and keep extending it while listening.
function startSession() {
  const now = Date.now();
  sessions.push({ start: now, end: now });
  save(SESSIONS_KEY, sessions);
  heartbeat = setInterval(touchSession, HEARTBEAT_MS);
}

// Move the current session's end time to now, save it, and refresh the rates on screen.
function touchSession() {
  const current = sessions[sessions.length - 1];
  if (!current) return;
  current.end = Date.now();
  save(SESSIONS_KEY, sessions);
  render();
}

// Close the current session when listening stops.
function endSession() {
  if (!heartbeat) return;
  clearInterval(heartbeat);
  heartbeat = null;
  touchSession();
}

// Load the speech model once. If loading fails (e.g. offline), clear the cache so Start can retry.
function getModel() {
  if (!modelPromise) {
    modelPromise = Vosk.createModel(MODEL_URL).catch((err) => {
      modelPromise = null;
      throw err;
    });
  }
  return modelPromise;
}

// Called by Vosk when it finishes a phrase (after a short pause in speech).
// `message.result.result` lists each recognized word with a confidence from 0 to 1.
// Only final results are counted; partial results are just shown as "Hearing: …".
function handleResult(message) {
  const words = message?.result?.result;
  if (!Array.isArray(words)) return;
  for (const w of words) {
    const who = WORD_MAP[w.word];
    if (!who) continue; // "[unk]" or anything else that isn't one of our words
    if (!settings.enabled[w.word]) console.log(`Ignored "${w.word}" (turned off)`);
    else if (w.conf >= settings.minConf) addEvent(who, w.word, w.conf, "mic");
    else console.log(`Ignored "${w.word}" (conf ${w.conf.toFixed(2)} < ${settings.minConf})`);
  }
  if (message?.result?.text) els.heard.textContent = message.result.text;
}

// Open the mic, load the model and start feeding audio to the recognizer.
// Must be called from the Start button's tap handler (iOS requires a user gesture for audio).
async function startListening() {
  els.start.disabled = true;
  // iOS only lets audio start inside the tap handler, so create and resume the context before any await.
  const ctx = new (window.AudioContext || window.webkitAudioContext)();
  ctx.resume();
  try {
    setStatus("Asking for microphone…");
    // Browser noise cleanup helps in a noisy house; mono is all the recognizer needs.
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
    });

    setStatus("Loading speech model (first time downloads ~40 MB)…");
    const model = await getModel();

    // One recognizer per listening session, matched to the phone's audio sample rate.
    const recognizer = new model.KaldiRecognizer(ctx.sampleRate, JSON.stringify(GRAMMAR));
    recognizer.setWords(true); // include per-word confidence in results
    recognizer.on("result", handleResult);
    recognizer.on("partialresult", (m) => {
      const partial = m?.result?.partial;
      if (partial) els.heard.textContent = partial;
    });

    // Audio pipeline: mic -> ScriptProcessor (hands us raw audio chunks) -> recognizer.
    const source = ctx.createMediaStreamSource(stream);
    const processor = ctx.createScriptProcessor(4096, 1, 1);
    processor.onaudioprocess = (e) => {
      // Mic level meter: root-mean-square loudness of this chunk, scaled to a 0–100% bar.
      const data = e.inputBuffer.getChannelData(0);
      let sum = 0;
      for (let i = 0; i < data.length; i++) sum += data[i] * data[i];
      els.meter.style.width = Math.min(100, Math.sqrt(sum / data.length) * 400) + "%";
      // Hand the chunk to the recognizer (it runs in its own worker, so this doesn't block the UI).
      try { recognizer.acceptWaveform(e.inputBuffer); } catch (err) { console.error(err); }
    };
    source.connect(processor);
    processor.connect(ctx.destination); // required for onaudioprocess to fire; output is silent

    audio = { ctx, stream, source, processor, recognizer };
    listening = true;
    startSession();
    // Watch for iOS pausing the audio or cutting the mic (see checkHealth below).
    ctx.onstatechange = checkHealth;
    stream.getAudioTracks().forEach((t) => (t.onended = checkHealth));

    await requestWakeLock();
    els.start.textContent = "Stop listening";
    els.start.classList.add("listening");
    setStatus("Listening… keep this screen open.");
  } catch (err) {
    console.error(err);
    ctx.close().catch(() => {});
    const msg = err?.name === "NotAllowedError"
      ? "Microphone blocked. Allow it in Settings → Safari → Microphone, then reload."
      : `Could not start: ${err?.message || err}`;
    setStatus(msg, true);
  } finally {
    els.start.disabled = false;
  }
}

// Tear down the audio pipeline and release the mic and the screen wake lock.
// The loaded model is kept, so the next Start is quick.
function stopListening() {
  listening = false;
  endSession();
  if (audio) {
    audio.processor.onaudioprocess = null;
    try { audio.source.disconnect(); audio.processor.disconnect(); } catch { /* already disconnected */ }
    audio.stream.getTracks().forEach((t) => t.stop()); // turns off the iPhone's orange mic dot
    try { audio.recognizer.remove(); } catch { /* ignore */ }
    audio.ctx.onstatechange = null;
    audio.ctx.close().catch(() => {});
    audio = null;
  }
  releaseWakeLock();
  els.meter.style.width = "0";
  els.heard.textContent = "—";
  els.start.textContent = "Start listening";
  els.start.classList.remove("listening");
  setStatus("Stopped.");
}

// iOS pauses audio on calls, Siri, other apps playing sound, or when Safari is backgrounded.
// This runs whenever that might have happened and tries to recover, or tells the user what to do.
function checkHealth() {
  if (!listening || !audio) return;
  const trackEnded = audio.stream.getAudioTracks().every((t) => t.readyState === "ended");
  if (trackEnded) {
    // The mic can't be reopened without a tap, so ask for one.
    stopListening();
    setStatus("iPhone turned off the mic. Tap Start to keep counting.", true);
    return;
  }
  if (audio.ctx.state !== "running") {
    // Audio is suspended/interrupted but the mic is still ours: try to resume it.
    audio.ctx.resume().then(
      () => setStatus("Listening… keep this screen open."),
      () => setStatus("Paused by iPhone. Tap the screen to resume.", true),
    );
    setStatus("Paused by iPhone. Tap the screen to resume.", true);
  } else {
    setStatus("Listening… keep this screen open.");
  }
}

// A tap anywhere is a user gesture, which lets iOS resume a suspended context.
document.addEventListener("touchend", () => {
  if (listening && audio && audio.ctx.state !== "running") audio.ctx.resume().then(checkHealth, () => {});
});

// --- Wake lock: keep the screen on --------------------------------------------
// If the screen sleeps, iOS stops the mic, so we ask the browser to keep the screen awake while listening.

let wakeLock = null;

async function requestWakeLock() {
  if (!("wakeLock" in navigator)) {
    els.wakeInfo.textContent = "This browser can't keep the screen on by itself. Set Settings → Display & Brightness → Auto-Lock to Never while counting.";
    return;
  }
  try {
    wakeLock = await navigator.wakeLock.request("screen");
    els.wakeInfo.textContent = "Screen will stay on while listening.";
    wakeLock.addEventListener("release", () => { wakeLock = null; });
  } catch (err) {
    els.wakeInfo.textContent = `Couldn't keep the screen on (${err.message}). Set Auto-Lock to Never while counting.`;
  }
}

function releaseWakeLock() {
  if (wakeLock) wakeLock.release().catch(() => {});
  wakeLock = null;
}

// When the app comes back to the front, take the wake lock again and check the audio is still alive.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible" || !listening) return;
  if (!wakeLock) requestWakeLock(); // the lock is dropped whenever the page is hidden
  checkHealth();
});

// --- Controls --------------------------------------------------------------------

// Start/Stop toggle.
els.start.addEventListener("click", () => (listening ? stopListening() : startListening()));

// +1 adds a manual event; −1 removes the newest event for that parent in the current view.
document.querySelectorAll("[data-adjust]").forEach((btn) => {
  btn.addEventListener("click", () => {
    const who = btn.dataset.adjust;
    if (btn.dataset.delta === "1") return addEvent(who, who, 1, "manual");
    const last = [...events].reverse().find((e) => e.who === who && inScope(e));
    if (last) removeEvent(last.id);
  });
});

// Today / All time switch.
document.querySelectorAll(".scope-btn").forEach((btn) => {
  btn.classList.toggle("active", btn.dataset.scope === settings.scope);
  btn.addEventListener("click", () => {
    settings.scope = btn.dataset.scope;
    save(SETTINGS_KEY, settings);
    document.querySelectorAll(".scope-btn").forEach((b) => b.classList.toggle("active", b === btn));
    render();
  });
});

// "Words to count" chips in Settings: tap to turn a word on or off.
// The last word that's still on can't be turned off.
const chips = $("word-chips");
function renderWords() {
  chips.innerHTML = "";
  const onCount = Object.values(settings.enabled).filter(Boolean).length;
  for (const [word, who] of Object.entries(WORD_MAP)) {
    const on = settings.enabled[word];
    const chip = document.createElement("button");
    chip.className = `chip ${who}${on ? " on" : ""}`;
    chip.textContent = word;
    chip.setAttribute("aria-pressed", String(on));
    chip.addEventListener("click", () => {
      if (on && onCount === 1) return setStatus("At least one word has to stay on.", true);
      settings.enabled[word] = !on;
      save(SETTINGS_KEY, settings);
      renderWords();
    });
    chips.appendChild(chip);
  }
  // Small caption under each counter listing the words it currently counts.
  for (const who of ["mom", "dad"]) {
    const words = Object.keys(WORD_MAP).filter((w) => WORD_MAP[w] === who && settings.enabled[w]);
    const el = $(`words-${who}`);
    el.textContent = words.length ? words.join(" · ") : "not counting";
    el.classList.toggle("off", !words.length);
  }
}
renderWords();

// Minimum confidence slider: detections below this value are ignored.
els.conf.value = settings.minConf;
els.confValue.textContent = Number(settings.minConf).toFixed(2);
els.conf.addEventListener("input", () => {
  settings.minConf = Number(els.conf.value);
  els.confValue.textContent = settings.minConf.toFixed(2);
  save(SETTINGS_KEY, settings);
});

// Reset buttons (each asks for confirmation first).
$("reset-today").addEventListener("click", () => {
  if (!confirm("Clear today's counts?")) return;
  const today = startOfToday();
  events = events.filter((e) => e.t < today);
  save(STORE_KEY, events);
  // Also drop today's listening time (cut sessions that span midnight), so the rate starts fresh.
  sessions = sessions
    .filter((s) => s.start < today)
    .map((s) => ({ start: s.start, end: Math.min(s.end, today) }));
  if (listening) sessions.push({ start: Date.now(), end: Date.now() }); // keep timing the live session
  save(SESSIONS_KEY, sessions);
  render();
});
$("reset-all").addEventListener("click", () => {
  if (!confirm("Clear ALL counts, forever?")) return;
  events = [];
  save(STORE_KEY, events);
  sessions = listening ? [{ start: Date.now(), end: Date.now() }] : [];
  save(SESSIONS_KEY, sessions);
  render();
});

// --- Startup checks ----------------------------------------------------------------

// Browsers only allow the mic on HTTPS (or localhost).
if (!navigator.mediaDevices?.getUserMedia) {
  els.start.disabled = true;
  setStatus("Microphone needs HTTPS. Open this from the https:// link.", true);
}
// vosk.js comes from a CDN; without it there's no speech recognition.
if (typeof Vosk === "undefined") {
  els.start.disabled = true;
  setStatus("Speech library failed to load. Check your connection and reload.", true);
}

render();
