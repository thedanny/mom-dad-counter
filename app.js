"use strict";

// --- Config ---------------------------------------------------------------
// Small English Vosk model (~40 MB). Downloaded once, then cached in IndexedDB by vosk-browser.
// Audio itself never leaves the phone: recognition runs in a WebAssembly worker.
const MODEL_URL = "https://ccoreilly.github.io/vosk-browser/models/vosk-model-small-en-us-0.15.tar.gz";
const WORD_MAP = { mom: "mom", mommy: "mom", dad: "dad", daddy: "dad" };
// Restricting the grammar makes the recognizer only choose between these words (or "unknown").
const GRAMMAR = [...Object.keys(WORD_MAP), "[unk]"];
const STORE_KEY = "mdc.events.v1";
const SETTINGS_KEY = "mdc.settings.v1";

// --- Storage ----------------------------------------------------------------
function load(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}
function save(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage unavailable */ }
}

let events = load(STORE_KEY, []); // { id, t, who: "mom"|"dad", word, conf, src: "mic"|"manual" }
const settings = Object.assign({ minConf: 0.5, scope: "today" }, load(SETTINGS_KEY, {}));

// --- DOM ----------------------------------------------------------------------
const $ = (id) => document.getElementById(id);
const els = {
  mom: $("count-mom"), dad: $("count-dad"),
  barMom: $("bar-mom"), barDad: $("bar-dad"), versus: $("versus-text"),
  start: $("start"), status: $("status"), meter: $("meter-fill"), heard: $("heard"),
  log: $("log"), conf: $("conf"), confValue: $("conf-value"), wakeInfo: $("wakelock-info"),
};

function startOfToday() {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}
function inScope(e) {
  return settings.scope === "all" || e.t >= startOfToday();
}

function setStatus(text, isError = false) {
  els.status.textContent = text;
  els.status.classList.toggle("error", isError);
}

function render(bump) {
  const scoped = events.filter(inScope);
  const mom = scoped.filter((e) => e.who === "mom").length;
  const dad = scoped.filter((e) => e.who === "dad").length;
  els.mom.textContent = mom;
  els.dad.textContent = dad;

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

  if (bump) {
    const el = els[bump];
    el.classList.remove("bump");
    void el.offsetWidth; // restart animation
    el.classList.add("bump");
  }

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
    li.querySelector(".what").textContent = `"${e.word}"`;
    li.querySelector(".meta").textContent = `${time} · ${how}`;
    li.querySelector(".undo").addEventListener("click", () => removeEvent(e.id));
    els.log.appendChild(li);
  }
}

function addEvent(who, word, conf, src) {
  events.push({ id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), t: Date.now(), who, word, conf, src });
  save(STORE_KEY, events);
  render(who);
}
function removeEvent(id) {
  events = events.filter((e) => e.id !== id);
  save(STORE_KEY, events);
  render();
}

// --- Speech recognition ----------------------------------------------------
let modelPromise = null;
let audio = null; // { ctx, stream, source, processor, recognizer }
let listening = false;

function getModel() {
  if (!modelPromise) {
    modelPromise = Vosk.createModel(MODEL_URL).catch((err) => {
      modelPromise = null;
      throw err;
    });
  }
  return modelPromise;
}

function handleResult(message) {
  const words = message?.result?.result;
  if (!Array.isArray(words)) return;
  for (const w of words) {
    const who = WORD_MAP[w.word];
    if (!who) continue;
    if (w.conf >= settings.minConf) addEvent(who, w.word, w.conf, "mic");
    else console.log(`Ignored "${w.word}" (conf ${w.conf.toFixed(2)} < ${settings.minConf})`);
  }
  if (message?.result?.text) els.heard.textContent = message.result.text;
}

async function startListening() {
  els.start.disabled = true;
  // iOS only lets audio start inside the tap handler, so create and resume the context before any await.
  const ctx = new (window.AudioContext || window.webkitAudioContext)();
  ctx.resume();
  try {
    setStatus("Asking for microphone…");
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
    });

    setStatus("Loading speech model (first time downloads ~40 MB)…");
    const model = await getModel();

    const recognizer = new model.KaldiRecognizer(ctx.sampleRate, JSON.stringify(GRAMMAR));
    recognizer.setWords(true);
    recognizer.on("result", handleResult);
    recognizer.on("partialresult", (m) => {
      const partial = m?.result?.partial;
      if (partial) els.heard.textContent = partial;
    });

    const source = ctx.createMediaStreamSource(stream);
    const processor = ctx.createScriptProcessor(4096, 1, 1);
    processor.onaudioprocess = (e) => {
      const data = e.inputBuffer.getChannelData(0);
      let sum = 0;
      for (let i = 0; i < data.length; i++) sum += data[i] * data[i];
      els.meter.style.width = Math.min(100, Math.sqrt(sum / data.length) * 400) + "%";
      try { recognizer.acceptWaveform(e.inputBuffer); } catch (err) { console.error(err); }
    };
    source.connect(processor);
    processor.connect(ctx.destination); // required for onaudioprocess to fire; output is silent

    audio = { ctx, stream, source, processor, recognizer };
    listening = true;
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

function stopListening() {
  listening = false;
  if (audio) {
    audio.processor.onaudioprocess = null;
    try { audio.source.disconnect(); audio.processor.disconnect(); } catch { /* already disconnected */ }
    audio.stream.getTracks().forEach((t) => t.stop());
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
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible" || !listening) return;
  if (!wakeLock) requestWakeLock(); // the lock is dropped whenever the page is hidden
  checkHealth();
});

// --- Controls --------------------------------------------------------------------
els.start.addEventListener("click", () => (listening ? stopListening() : startListening()));

document.querySelectorAll("[data-adjust]").forEach((btn) => {
  btn.addEventListener("click", () => {
    const who = btn.dataset.adjust;
    if (btn.dataset.delta === "1") return addEvent(who, who, 1, "manual");
    const last = [...events].reverse().find((e) => e.who === who && inScope(e));
    if (last) removeEvent(last.id);
  });
});

document.querySelectorAll(".scope-btn").forEach((btn) => {
  btn.classList.toggle("active", btn.dataset.scope === settings.scope);
  btn.addEventListener("click", () => {
    settings.scope = btn.dataset.scope;
    save(SETTINGS_KEY, settings);
    document.querySelectorAll(".scope-btn").forEach((b) => b.classList.toggle("active", b === btn));
    render();
  });
});

els.conf.value = settings.minConf;
els.confValue.textContent = Number(settings.minConf).toFixed(2);
els.conf.addEventListener("input", () => {
  settings.minConf = Number(els.conf.value);
  els.confValue.textContent = settings.minConf.toFixed(2);
  save(SETTINGS_KEY, settings);
});

$("reset-today").addEventListener("click", () => {
  if (!confirm("Clear today's counts?")) return;
  const today = startOfToday();
  events = events.filter((e) => e.t < today);
  save(STORE_KEY, events);
  render();
});
$("reset-all").addEventListener("click", () => {
  if (!confirm("Clear ALL counts, forever?")) return;
  events = [];
  save(STORE_KEY, events);
  render();
});

if (!navigator.mediaDevices?.getUserMedia) {
  els.start.disabled = true;
  setStatus("Microphone needs HTTPS. Open this from the https:// link.", true);
}
if (typeof Vosk === "undefined") {
  els.start.disabled = true;
  setStatus("Speech library failed to load. Check your connection and reload.", true);
}

render();
