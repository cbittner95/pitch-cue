'use strict';

/* ------------------------------------------------------------------
 * Pitch Cue — random tone stream where pitch tells note length.
 * Rank 0 = shortest note = highest pitch; the last rank = longest = lowest.
 * ------------------------------------------------------------------ */

const NOTE_NAMES = ['C', 'C♯', 'D', 'E♭', 'E', 'F', 'F♯', 'G', 'A♭', 'A', 'B♭', 'B'];
const SCHEMES = {
  fifths:   k => 7 * k,
  octaves:  k => 12 * k,
  fifthOct: k => 12 * Math.floor(k / 2) + (k % 2 ? 7 : 0),
  triad:    k => 12 * Math.floor(k / 3) + [0, 4, 7][k % 3],
};
const STORE_KEY = 'pitchcue.v1';
const LOOKAHEAD = 0.25;   // seconds of audio scheduled ahead of time
const TICK_MS = 25;

const DEFAULTS = {
  bpm: 100,
  count: 4,
  ladder: 'dbl1',
  scheme: 'fifths',
  base: 50,               // MIDI note of the lowest (longest) tone: D3
  weighting: 'note',
  noRepeat: false,
  click: true,
  countIn: true,
  volume: 0.7,
  lockSeed: false,
  showLength: true,
  seed: '',
  custom: [1, 2, 4, 8],
  enabled: [],
};

let cfg = loadConfig();
let ctx = null;
let run = null;       // state of the current playback, null when stopped
let preview = null;   // state of a tone preview
let noiseBuf = null;
let wakeLock = null;

const $ = id => document.getElementById(id);

/* ---------------- config ---------------- */

function loadConfig() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORE_KEY) || '{}');
    return { ...DEFAULTS, ...saved };
  } catch {
    return { ...DEFAULTS };
  }
}
function saveConfig() {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(cfg)); } catch { /* private mode */ }
}

function ladderDurations(ladder, n) {
  const out = [];
  for (let r = 0; r < n; r++) {
    switch (ladder) {
      case 'dbl0.5': out.push(0.5 * 2 ** r); break;
      case 'dbl2':   out.push(2 * 2 ** r); break;
      case 'count':  out.push(r + 1); break;
      default:       out.push(2 ** r);
    }
  }
  return out;
}

function fitCustom() {
  const c = cfg.custom.slice(0, cfg.count);
  while (c.length < cfg.count) c.push(c.length ? c[c.length - 1] * 2 : 1);
  cfg.custom = c;
}

function durations() {
  if (cfg.ladder === 'custom') { fitCustom(); return cfg.custom.slice(); }
  return ladderDurations(cfg.ladder, cfg.count);
}

function midiName(m) { return NOTE_NAMES[((m % 12) + 12) % 12] + (Math.floor(m / 12) - 1); }
function midiFreq(m) { return 440 * 2 ** ((m - 69) / 12); }

function noteValue(beats) {
  const names = { 0.5: 'eighth', 1: 'quarter', 1.5: 'dotted quarter', 2: 'half', 3: 'dotted half', 4: 'whole', 6: 'dotted whole' };
  if (names[beats]) return names[beats];
  if (beats % 4 === 0) return `${beats / 4} whole notes`;
  return `${fmtBeats(beats)} beats`;
}
function fmtBeats(b) { return b === 0.5 ? '½' : (b % 1 === 0.5 ? `${Math.floor(b)}½` : String(b)); }
function beatsLabel(b) { return `${fmtBeats(b)} beat${b === 1 ? '' : 's'}`; }

/** The current set of tones, rank 0 = shortest/highest. */
function tones() {
  const durs = durations();
  const n = durs.length;
  const scheme = SCHEMES[cfg.scheme] || SCHEMES.fifths;
  while (cfg.enabled.length < n) cfg.enabled.push(true);
  return durs.map((beats, r) => {
    const midi = cfg.base + scheme(n - 1 - r);
    const hue = n === 1 ? 40 : Math.round(45 + (r / (n - 1)) * 220);
    return {
      rank: r,
      beats,
      midi,
      freq: midiFreq(midi),
      name: midiName(midi),
      color: `hsl(${hue} 75% 66%)`,
      enabled: cfg.enabled[r] !== false,
    };
  });
}

/* ---------------- random ---------------- */

function hashStr(s) {
  let h = 1779033703 ^ s.length;
  for (let i = 0; i < s.length; i++) {
    h = Math.imul(h ^ s.charCodeAt(i), 3432918353);
    h = (h << 13) | (h >>> 19);
  }
  return h >>> 0;
}
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function randomSeed() { return Math.random().toString(36).slice(2, 8); }

function pickTone(rng, last) {
  const all = tones();
  let pool = all.filter(t => t.enabled);
  if (!pool.length) pool = all;
  if (cfg.noRepeat && pool.length > 1 && last != null) pool = pool.filter(t => t.rank !== last);
  const weights = pool.map(t => (cfg.weighting === 'time' ? 1 / t.beats : 1));
  let x = rng() * weights.reduce((a, b) => a + b, 0);
  for (let i = 0; i < pool.length; i++) {
    x -= weights[i];
    if (x < 0) return pool[i];
  }
  return pool[pool.length - 1];
}

/* ---------------- audio ---------------- */

function ensureCtx() {
  if (!ctx) {
    ctx = new (window.AudioContext || window.webkitAudioContext)();
    noiseBuf = ctx.createBuffer(1, Math.floor(ctx.sampleRate * 0.05), ctx.sampleRate);
    const d = noiseBuf.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
  }
  if (ctx.state === 'suspended') ctx.resume();
  return ctx;
}

/** A plain tone with only a click-free start and a short gap at its end,
 *  so that two equal notes in a row are heard as two notes. */
function playTone(freq, t, dur, dest, nodes) {
  const gap = Math.min(0.06, dur * 0.15);
  const end = t + dur - gap;
  const rel = Math.min(0.03, (end - t) * 0.3);
  const peak = 0.32 * Math.min(1.6, Math.max(0.6, (262 / freq) ** 0.3));
  const osc = ctx.createOscillator();
  const g = ctx.createGain();
  osc.type = 'triangle';
  osc.frequency.value = freq;
  g.gain.setValueAtTime(0, t);
  g.gain.linearRampToValueAtTime(peak, t + 0.008);
  g.gain.setValueAtTime(peak, end - rel);
  g.gain.linearRampToValueAtTime(0, end);
  osc.connect(g).connect(dest);
  osc.start(t);
  osc.stop(end + 0.02);
  if (nodes) {
    nodes.add(osc);
    osc.onended = () => nodes.delete(osc);
  }
}

function playClick(t, accent, dest) {
  const src = ctx.createBufferSource();
  src.buffer = noiseBuf;
  const bp = ctx.createBiquadFilter();
  bp.type = 'bandpass';
  bp.frequency.value = accent ? 3200 : 2400;
  bp.Q.value = 4;
  const g = ctx.createGain();
  const level = accent ? 0.9 : 0.5;
  g.gain.setValueAtTime(level, t);
  g.gain.exponentialRampToValueAtTime(0.001, t + 0.035);
  src.connect(bp).connect(g).connect(dest);
  src.start(t);
  src.stop(t + 0.05);
}

/* ---------------- playback ---------------- */

function start() {
  if (run) return;
  stopPreview();
  ensureCtx();
  if (!cfg.lockSeed || !cfg.seed) {
    cfg.seed = randomSeed();
    $('seed').value = cfg.seed;
    saveConfig();
  }
  const master = ctx.createGain();
  master.gain.value = cfg.volume;
  master.connect(ctx.destination);
  const clickBus = ctx.createGain();
  clickBus.gain.value = cfg.click ? 0.35 : 0;
  clickBus.connect(master);

  const t0 = ctx.currentTime + 0.12;
  run = {
    master, clickBus,
    nodes: new Set(),
    rng: mulberry32(hashStr(cfg.seed)),
    last: null,
    events: [],
    nextTime: t0,
    beatPos: 0,
    musicStart: t0,
    count: 0,
    shown: null,
  };
  if (cfg.countIn) {
    const spb = 60 / cfg.bpm;
    for (let i = 0; i < 4; i++) {
      const t = t0 + i * spb;
      playClick(t, i === 0, master);
      run.events.push({ type: 'countin', time: t, end: t + spb, n: 4 - i });
    }
    run.nextTime = run.musicStart = t0 + 4 * spb;
  }
  schedule();
  run.timer = setInterval(schedule, TICK_MS);
  $('startBtn').textContent = 'Stop';
  $('startBtn').classList.add('stop');
  setPreviewButtonsDisabled(true);
  requestWakeLock();
  requestAnimationFrame(draw);
}

function stop() {
  if (!run) return;
  const r = run;
  run = null;
  clearInterval(r.timer);
  const now = ctx.currentTime;
  r.master.gain.cancelScheduledValues(now);
  r.master.gain.setValueAtTime(r.master.gain.value, now);
  r.master.gain.linearRampToValueAtTime(0, now + 0.05);
  setTimeout(() => {
    r.nodes.forEach(o => { try { o.stop(); } catch { /* already stopped */ } });
    r.master.disconnect();
  }, 120);
  $('startBtn').textContent = 'Start';
  $('startBtn').classList.remove('stop');
  setPreviewButtonsDisabled(false);
  releaseWakeLock();
  showIdle();
}

function schedule() {
  if (!run) return;
  while (run.nextTime < ctx.currentTime + LOOKAHEAD) scheduleNote();
}

function scheduleNote() {
  const tone = pickTone(run.rng, run.last);
  run.last = tone.rank;
  const spb = 60 / cfg.bpm;
  const t = run.nextTime;
  const dur = tone.beats * spb;
  playTone(tone.freq, t, dur, run.master, run.nodes);
  // clicks on every whole beat inside the note; the beat a note starts on is accented
  for (let b = Math.ceil(run.beatPos - 1e-9); b < run.beatPos + tone.beats - 1e-9; b++) {
    playClick(t + (b - run.beatPos) * spb, Math.abs(b - run.beatPos) < 1e-9, run.clickBus);
  }
  run.events.push({ type: 'note', time: t, end: t + dur, tone, beatPos: run.beatPos, spb, index: ++run.count });
  run.nextTime += dur;
  run.beatPos += tone.beats;
}

/* ---------------- display ---------------- */

function showIdle() {
  const now = $('now');
  now.classList.remove('active');
  now.style.removeProperty('--tone');
  $('nowLabel').textContent = 'Ready';
  $('nowDetail').textContent = 'Press Start (or the space bar)';
  $('beatDots').innerHTML = '';
  $('progressFill').style.width = '0';
  document.querySelectorAll('#key tr.playing').forEach(tr => tr.classList.remove('playing'));
}

function draw() {
  if (!run) return;
  const now = ctx.currentTime;
  const ev = run.events;
  while (ev.length > 1 && ev[1].time <= now) ev.shift();
  const cur = ev[0];
  if (cur && cur.time <= now) {
    if (run.shown !== cur) {
      run.shown = cur;
      enterEvent(cur);
    }
    updateEvent(cur, now);
    const notesSoFar = cur.type === 'note' ? cur.index : 0;
    $('clock').textContent = `${fmtTime(Math.max(0, now - run.musicStart))} · ${notesSoFar} note${notesSoFar === 1 ? '' : 's'}`;
  }
  requestAnimationFrame(draw);
}

function enterEvent(e) {
  const box = $('now');
  const dots = $('beatDots');
  document.querySelectorAll('#key tr.playing').forEach(tr => tr.classList.remove('playing'));
  if (e.type === 'countin') {
    box.classList.remove('active');
    $('nowLabel').textContent = String(e.n);
    $('nowDetail').textContent = 'count-in';
    dots.innerHTML = '';
    return;
  }
  const t = e.tone;
  box.classList.add('active');
  box.style.setProperty('--tone', t.color);
  const show = cfg.showLength;
  $('nowLabel').textContent = show ? beatsLabel(t.beats) : t.name;
  $('nowDetail').textContent = show ? `${t.name} · ${noteValue(t.beats)}` : '';
  const n = Math.max(1, Math.ceil(t.beats));
  let html = '';
  for (let i = 0; i < n; i++) html += `<span${t.beats < 1 ? ' class="half"' : ''}></span>`;
  dots.innerHTML = html;
  const row = document.querySelector(`#key tr[data-rank="${t.rank}"]`);
  if (row && row.dataset.midi === String(t.midi)) row.classList.add('playing');
  logEvent(e);
}

function updateEvent(e, now) {
  const frac = Math.min(1, (now - e.time) / (e.end - e.time));
  $('progressFill').style.width = (frac * 100).toFixed(2) + '%';
  if (e.type !== 'note') return;
  const beatIdx = Math.floor((now - e.time) / e.spb + 1e-6);
  const spans = $('beatDots').children;
  for (let i = 0; i < spans.length; i++) spans[i].classList.toggle('on', i <= beatIdx);
}

function fmtTime(s) {
  const m = Math.floor(s / 60);
  const sec = Math.floor(s % 60);
  return `${m}:${String(sec).padStart(2, '0')}`;
}

function barBeat(pos) {
  const bar = Math.floor(pos / 4) + 1;
  const inBar = pos - (bar - 1) * 4;
  const beat = Math.floor(inBar) + 1;
  return `${bar}.${beat}${inBar % 1 ? '&' : ''}`;
}

function logEvent(e) {
  const li = document.createElement('li');
  const t = e.tone;
  li.innerHTML = `<span class="n">${e.index}.</span> <b>${beatsLabel(t.beats)}</b> (${noteValue(t.beats)}) · ${t.name} · bar ${barBeat(e.beatPos)} · ${fmtTime(e.time - run.musicStart)}`;
  li.dataset.text = `${e.index}. ${beatsLabel(t.beats)} (${noteValue(t.beats)}), ${t.name}, bar ${barBeat(e.beatPos)}, ${fmtTime(e.time - run.musicStart)}`;
  if (e.index === 1) {
    const sep = document.createElement('li');
    sep.className = 'sep';
    sep.textContent = `— new run · seed ${cfg.seed} · ${cfg.bpm} BPM —`;
    sep.dataset.text = sep.textContent;
    $('log').appendChild(sep);
  }
  $('log').appendChild(li);
  $('log').scrollTop = $('log').scrollHeight;
}

/* ---------------- previews ---------------- */

function playPreview(rank) {
  if (run) return;
  stopPreview();
  ensureCtx();
  const tone = tones()[rank];
  const master = ctx.createGain();
  master.gain.value = cfg.volume;
  master.connect(ctx.destination);
  const nodes = new Set();
  const dur = tone.beats * 60 / cfg.bpm;
  const t = ctx.currentTime + 0.05;
  playTone(tone.freq, t, dur, master, nodes);
  preview = { master, nodes, timer: setTimeout(stopPreview, (dur + 0.2) * 1000) };
}
function stopPreview() {
  if (!preview) return;
  clearTimeout(preview.timer);
  preview.nodes.forEach(o => { try { o.stop(); } catch { /* ok */ } });
  preview.master.disconnect();
  preview = null;
}
function setPreviewButtonsDisabled(d) {
  document.querySelectorAll('#key button').forEach(b => { b.disabled = d; });
}

/* ---------------- wake lock ---------------- */

async function requestWakeLock() {
  try { if ('wakeLock' in navigator) wakeLock = await navigator.wakeLock.request('screen'); } catch { /* not allowed */ }
}
function releaseWakeLock() {
  if (wakeLock) { wakeLock.release().catch(() => {}); wakeLock = null; }
}
document.addEventListener('visibilitychange', () => {
  if (run && document.visibilityState === 'visible') requestWakeLock();
});

/* ---------------- UI wiring ---------------- */

function renderKey() {
  const body = document.querySelector('#key tbody');
  const list = tones();
  body.innerHTML = '';
  for (const t of list) {
    const tr = document.createElement('tr');
    tr.dataset.rank = t.rank;
    tr.dataset.midi = t.midi;
    if (!t.enabled) tr.className = 'off';
    tr.innerHTML = `
      <td><input type="checkbox" ${t.enabled ? 'checked' : ''} aria-label="Use this tone"></td>
      <td class="pitch"><span class="swatch" style="background:${t.color}"></span>${t.name}</td>
      <td><input type="number" min="0.5" max="128" step="0.5" value="${t.beats}" aria-label="Length in beats"></td>
      <td>${noteValue(t.beats)}</td>
      <td><button type="button" class="small" ${run ? 'disabled' : ''}>▶</button></td>`;
    const [chk, num] = tr.querySelectorAll('input');
    chk.addEventListener('change', () => {
      cfg.enabled[t.rank] = chk.checked;
      saveConfig();
      renderKey();
    });
    num.addEventListener('change', () => setDuration(t.rank, num.value));
    tr.querySelector('button').addEventListener('click', () => playPreview(t.rank));
    body.appendChild(tr);
  }
}

function setDuration(rank, value) {
  let v = Math.round(parseFloat(value) * 2) / 2;
  if (!isFinite(v) || v < 0.5) v = 0.5;
  const current = durations();
  const enabled = current.map((_, i) => cfg.enabled[i] !== false);
  current[rank] = v;
  // keep lengths sorted so the highest pitch is always the shortest note
  const order = current.map((d, i) => i).sort((a, b) => current[a] - current[b]);
  cfg.custom = order.map(i => current[i]);
  cfg.enabled = order.map(i => enabled[i]);
  cfg.ladder = 'custom';
  $('ladder').value = 'custom';
  saveConfig();
  renderKey();
}

function bindInputs() {
  const base = $('base');
  for (let m = 36; m <= 62; m++) {
    const o = document.createElement('option');
    o.value = m;
    o.textContent = `${midiName(m)} (${Math.round(midiFreq(m))} Hz)`;
    base.appendChild(o);
  }

  const setBpm = v => {
    v = Math.max(30, Math.min(220, Math.round(+v) || DEFAULTS.bpm));
    cfg.bpm = v;
    $('bpm').value = v;
    $('bpmNum').value = v;
    saveConfig();
  };
  $('bpm').addEventListener('input', e => setBpm(e.target.value));
  $('bpmNum').addEventListener('change', e => setBpm(e.target.value));

  $('count').addEventListener('change', e => {
    const n = Math.max(2, Math.min(8, Math.round(+e.target.value) || 4));
    e.target.value = n;
    cfg.count = n;
    saveConfig();
    renderKey();
  });
  $('ladder').addEventListener('change', e => {
    if (e.target.value === 'custom') cfg.custom = durations();
    cfg.ladder = e.target.value;
    saveConfig();
    renderKey();
  });
  for (const id of ['scheme', 'weighting']) {
    $(id).addEventListener('change', e => { cfg[id] = e.target.value; saveConfig(); renderKey(); });
  }
  base.addEventListener('change', e => { cfg.base = +e.target.value; saveConfig(); renderKey(); });

  for (const id of ['noRepeat', 'countIn', 'lockSeed', 'showLength']) {
    $(id).addEventListener('change', e => { cfg[id] = e.target.checked; saveConfig(); });
  }
  $('click').addEventListener('change', e => {
    cfg.click = e.target.checked;
    saveConfig();
    if (run) run.clickBus.gain.setTargetAtTime(cfg.click ? 0.35 : 0, ctx.currentTime, 0.01);
  });
  $('volume').addEventListener('input', e => {
    cfg.volume = +e.target.value;
    saveConfig();
    if (run) run.master.gain.setTargetAtTime(cfg.volume, ctx.currentTime, 0.02);
  });
  $('seed').addEventListener('change', e => {
    cfg.seed = e.target.value.trim();
    saveConfig();
  });
  $('newSeed').addEventListener('click', () => {
    cfg.seed = randomSeed();
    $('seed').value = cfg.seed;
    saveConfig();
  });

  $('startBtn').addEventListener('click', () => (run ? stop() : start()));
  document.addEventListener('keydown', e => {
    if (e.code !== 'Space') return;
    const tag = e.target.tagName;
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || tag === 'BUTTON') return;
    e.preventDefault();
    run ? stop() : start();
  });

  $('copyLog').addEventListener('click', async () => {
    const text = [...$('log').children].map(li => li.dataset.text).join('\n');
    try {
      await navigator.clipboard.writeText(text);
      $('copyLog').textContent = 'Copied';
      setTimeout(() => { $('copyLog').textContent = 'Copy'; }, 1200);
    } catch {
      prompt('Copy the log:', text);
    }
  });
  $('clearLog').addEventListener('click', () => { $('log').innerHTML = ''; });
}

function syncInputs() {
  $('bpm').value = cfg.bpm;
  $('bpmNum').value = cfg.bpm;
  $('count').value = cfg.count;
  $('ladder').value = cfg.ladder;
  $('scheme').value = cfg.scheme;
  $('base').value = cfg.base;
  $('weighting').value = cfg.weighting;
  $('noRepeat').checked = cfg.noRepeat;
  $('click').checked = cfg.click;
  $('countIn').checked = cfg.countIn;
  $('volume').value = cfg.volume;
  $('lockSeed').checked = cfg.lockSeed;
  $('showLength').checked = cfg.showLength;
  $('seed').value = cfg.seed;
}

bindInputs();
syncInputs();
renderKey();
