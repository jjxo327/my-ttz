// Full-screen camera for making a video: record in one or more takes (tap to pause and resume),
// pick a length, flip camera, countdown timer, live colour filters and a sound to film along to.
// The finished clip goes to the upload editor (trim, cover, caption, post).
import { h } from '../lib/dom.js';
import { icon } from '../lib/icons.js';
import { api } from '../lib/api.js';
import { navigate } from '../lib/router.js';
import { FILTERS, filterCss } from '../lib/videoFx.js';
import { setPendingUpload } from '../lib/pendingUpload.js';
import { toast, toastError, actionSheet } from '../components/ui.js';

const LENGTHS = [[600, '10m'], [180, '3m'], [60, '60s'], [15, '15s']];
const FILTER_KEYS = ['', ...Object.keys(FILTERS)];
const MIN_SECONDS = 1;

function pickMime() {
  const opts = ['video/mp4;codecs=avc1,mp4a', 'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm', 'video/mp4'];
  return opts.find((m) => window.MediaRecorder && MediaRecorder.isTypeSupported(m)) || '';
}

export default function cameraPage() {
  let stream = null;
  let facing = 'user';
  let maxLen = 60;
  let timerSecs = 0;
  let filterIdx = 0;
  let sound = null;
  let rec = null;
  let chunks = [];
  let mime = '';
  let elapsed = 0; // seconds recorded across takes
  let takeStart = 0;
  let marks = []; // take boundaries (seconds), drawn on the progress bar
  let tick = 0;
  let countdown = 0;
  let closed = false;

  const preview = h('video.cam-preview', { playsInline: true, autoplay: true, muted: true });
  preview.muted = true;
  preview.setAttribute('playsinline', '');
  const soundAudio = h('audio', { preload: 'auto' });

  const bar = h('div.cam-progress-fill');
  const markLayer = h('div.cam-progress-marks');
  const progress = h('div.cam-progress', bar, markLayer);
  const timeLabel = h('div.cam-time.hidden');
  const countEl = h('div.cam-countdown.hidden');
  const filterName = h('div.cam-filter-name');
  const notice = h('div.cam-notice.hidden');

  // ---------- top ----------
  const soundBtn = h('button.cam-sound', { type: 'button', onclick: chooseSound }, icon('music', { size: 16 }), h('span', 'Add sound'));
  const closeBtn = h('button.cam-icon-btn.cam-close', { type: 'button', 'aria-label': 'Close camera', onclick: close }, icon('close', { size: 26 }));

  // ---------- right tools ----------
  const tool = (ic, label, onclick) => {
    const lbl = h('span.cam-tool-label', label);
    const b = h('button.cam-tool', { type: 'button', onclick, 'aria-label': label }, h('span.cam-tool-icon', icon(ic, { size: 26 })), lbl);
    b.setLabel = (t) => { lbl.textContent = t; };
    return b;
  };
  const flipBtn = tool('refresh', 'Flip', flip);
  const timerBtn = tool('clock', 'Timer', () => {
    timerSecs = timerSecs === 0 ? 3 : timerSecs === 3 ? 10 : 0;
    timerBtn.setLabel(timerSecs ? `${timerSecs}s` : 'Timer');
    timerBtn.classList.toggle('on', !!timerSecs);
  });
  const filterBtn = tool('wand', 'Filters', () => setFilter(filterIdx + 1));
  const tools = h('div.cam-tools', flipBtn, timerBtn, filterBtn);

  // ---------- bottom ----------
  const recBtn = h('button.cam-record', { type: 'button', 'aria-label': 'Record', onclick: onRecordTap }, h('span.cam-record-inner'));
  const uploadBtn = h('button.cam-side-btn', { type: 'button', onclick: () => navigate('/upload') }, h('span.cam-side-icon', icon('image', { size: 24 })), h('span', 'Upload'));
  const discardBtn = h('button.cam-side-btn.hidden', { type: 'button', onclick: discard }, h('span.cam-side-icon', icon('trash', { size: 22 })), h('span', 'Discard'));
  const doneBtn = h('button.cam-done.hidden', { type: 'button', 'aria-label': 'Done', onclick: finish }, icon('check', { size: 26 }));
  const lengthTabs = h('div.cam-lengths', { role: 'tablist' });
  const paintLengths = () => lengthTabs.replaceChildren(...LENGTHS.map(([s, label]) => h(`button.cam-length${s === maxLen ? '.active' : ''}`, {
    type: 'button', role: 'tab', 'aria-selected': String(s === maxLen),
    onclick: () => { if (elapsed > 0 || rec) return; maxLen = s; paintLengths(); },
  }, label)));
  paintLengths();

  const stage = h('div.cam-stage', preview, notice, countEl, filterName);
  const el = h('div.cam-page',
    stage,
    h('div.cam-top', closeBtn, soundBtn, h('span.cam-top-spacer')),
    progress, timeLabel, tools,
    h('div.cam-bottom',
      h('div.cam-controls', h('div.cam-left', discardBtn), recBtn, h('div.cam-right', uploadBtn, doneBtn)),
      lengthTabs));

  // ---------- camera ----------
  async function startCamera() {
    stopTracks();
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return showNotice('This browser can’t use the camera. You can still upload a video.');
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: facing, width: { ideal: 720 }, height: { ideal: 1280 }, aspectRatio: { ideal: 9 / 16 } },
        audio: { echoCancellation: true, noiseSuppression: true },
      });
      if (closed) return stopTracks();
      preview.srcObject = stream;
      preview.classList.toggle('mirror', facing === 'user');
      notice.classList.add('hidden');
      await preview.play().catch(() => {});
    } catch (e) {
      const denied = e && (e.name === 'NotAllowedError' || e.name === 'SecurityError');
      showNotice(denied ? 'Allow camera and microphone access to record. You can still upload a video.' : 'No camera found. You can still upload a video.');
    }
  }
  function stopTracks() { if (stream) stream.getTracks().forEach((t) => t.stop()); stream = null; }
  function showNotice(text) {
    notice.replaceChildren(icon('camera', { size: 40 }), h('p', text), h('button.btn.btn-primary', { type: 'button', onclick: () => navigate('/upload') }, 'Upload a video'));
    notice.classList.remove('hidden');
    recBtn.disabled = true;
  }
  async function flip() {
    if (rec && rec.state === 'recording') return;
    if (rec) return toast('Finish or discard this video to switch camera');
    facing = facing === 'user' ? 'environment' : 'user';
    await startCamera();
  }

  function setFilter(i) {
    filterIdx = ((i % FILTER_KEYS.length) + FILTER_KEYS.length) % FILTER_KEYS.length;
    const key = FILTER_KEYS[filterIdx];
    preview.style.filter = filterCss(key);
    filterBtn.classList.toggle('on', !!key);
    filterName.textContent = key ? FILTERS[key].label : 'Original';
    filterName.classList.remove('show');
    void filterName.offsetWidth;
    filterName.classList.add('show');
  }
  // Swipe left/right on the camera to change filter, like flicking through looks.
  let swipeX = null;
  stage.addEventListener('pointerdown', (e) => { swipeX = e.clientX; });
  stage.addEventListener('pointerup', (e) => {
    if (swipeX === null) return;
    const dx = e.clientX - swipeX;
    swipeX = null;
    if (Math.abs(dx) > 50) setFilter(filterIdx + (dx < 0 ? 1 : -1));
  });

  // ---------- sound ----------
  async function chooseSound() {
    if (rec) return toast('Choose a sound before you start recording');
    let sounds = [];
    try { ({ sounds } = await api.get('/sounds')); } catch (e) { return toastError(e); }
    actionSheet([
      sound ? { label: 'No sound', icon: 'close', onClick: () => setSound(null) } : null,
      ...sounds.map((s) => ({ label: `${s.title} · ${s.artist}`, icon: 'music', onClick: () => setSound(s) })),
    ], { title: sounds.length ? 'Add sound' : 'No sounds yet' });
  }
  function setSound(s) {
    sound = s;
    soundBtn.querySelector('span').textContent = s ? s.title : 'Add sound';
    soundBtn.classList.toggle('on', !!s);
    soundAudio.src = s && s.url ? s.url : '';
  }

  // ---------- recording ----------
  function paintProgress() {
    const pct = Math.min(100, (elapsed / maxLen) * 100);
    bar.style.width = `${pct}%`;
    markLayer.replaceChildren(...marks.map((m) => h('span.cam-mark', { style: { left: `${(m / maxLen) * 100}%` } })));
    timeLabel.textContent = `${Math.floor(elapsed / 60)}:${String(Math.floor(elapsed % 60)).padStart(2, '0')}`;
    timeLabel.classList.toggle('hidden', elapsed <= 0);
    const has = elapsed > 0 || !!rec;
    discardBtn.classList.toggle('hidden', !has);
    doneBtn.classList.toggle('hidden', elapsed < MIN_SECONDS || (rec && rec.state === 'recording'));
    uploadBtn.classList.toggle('hidden', has);
    lengthTabs.classList.toggle('locked', has);
  }

  function onRecordTap() {
    if (countdown) return;
    if (rec && rec.state === 'recording') return pauseTake();
    if (timerSecs) return runCountdown(timerSecs, startTake);
    startTake();
  }

  function runCountdown(n, then) {
    countdown = n;
    countEl.classList.remove('hidden');
    const step = () => {
      if (closed) return;
      if (countdown <= 0) { countEl.classList.add('hidden'); countdown = 0; then(); return; }
      countEl.textContent = String(countdown);
      countEl.classList.remove('pulse'); void countEl.offsetWidth; countEl.classList.add('pulse');
      countdown -= 1;
      setTimeout(step, 1000);
    };
    step();
  }

  function startTake() {
    if (!stream || elapsed >= maxLen) return;
    if (!rec) {
      mime = pickMime();
      if (!mime) return toastError(new Error('This browser can’t record video. Try uploading instead.'));
      chunks = [];
      rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 3_000_000 });
      rec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
      rec.start(500);
    } else rec.resume();
    takeStart = performance.now();
    if (sound && soundAudio.src) { soundAudio.currentTime = elapsed % (soundAudio.duration || Infinity) || 0; soundAudio.play().catch(() => {}); }
    el.classList.add('recording');
    recBtn.setAttribute('aria-label', 'Pause recording');
    clearInterval(tick);
    const base = elapsed;
    tick = setInterval(() => {
      elapsed = Math.min(maxLen, base + (performance.now() - takeStart) / 1000);
      paintProgress();
      if (elapsed >= maxLen) finish();
    }, 100);
    paintProgress();
  }

  function pauseTake() {
    if (!rec || rec.state !== 'recording') return;
    clearInterval(tick);
    rec.pause();
    soundAudio.pause();
    el.classList.remove('recording');
    recBtn.setAttribute('aria-label', 'Record');
    if (elapsed > 0 && elapsed < maxLen) marks.push(elapsed);
    paintProgress();
  }

  function reset() {
    clearInterval(tick);
    if (rec && rec.state !== 'inactive') { rec.ondataavailable = null; rec.onstop = null; rec.stop(); }
    rec = null; chunks = []; elapsed = 0; marks = [];
    soundAudio.pause();
    el.classList.remove('recording');
    paintProgress();
  }

  function discard() {
    pauseTake();
    actionSheet([
      { label: 'Start over', icon: 'refresh', danger: true, onClick: reset },
      { label: 'Keep recording', icon: 'camera', onClick: () => {} },
    ], { title: 'Discard this video?' });
  }

  function finish() {
    if (!rec) return;
    if (rec.state === 'recording') pauseTake();
    if (elapsed < MIN_SECONDS) return toast('Record at least 1 second');
    const r = rec;
    r.onstop = () => {
      const type = (mime.split(';')[0]) || 'video/webm';
      const blob = new Blob(chunks, { type });
      const ext = type.includes('mp4') ? 'mp4' : 'webm';
      setPendingUpload({ file: new File([blob], `clipzy-${Date.now()}.${ext}`, { type }), filter: FILTER_KEYS[filterIdx] || '' });
      rec = null;
      cleanup();
      navigate(sound ? `/upload?sound=${sound.id}` : '/upload');
    };
    r.stop();
  }

  function close() {
    if (elapsed > 0) {
      pauseTake();
      return actionSheet([
        { label: 'Discard and leave', icon: 'trash', danger: true, onClick: () => { reset(); leave(); } },
        { label: 'Keep recording', icon: 'camera', onClick: () => {} },
      ], { title: 'Discard this video?' });
    }
    leave();
  }
  function leave() { if (history.length > 1) history.back(); else navigate('/'); }

  function cleanup() {
    closed = true;
    clearInterval(tick);
    if (rec && rec.state !== 'inactive') { rec.ondataavailable = null; rec.onstop = null; try { rec.stop(); } catch { /* ignore */ } }
    soundAudio.pause();
    stopTracks();
  }

  const onKey = (e) => {
    if (document.body.classList.contains('modal-open')) return;
    if (e.key === ' ' || e.key === 'Enter') { if (e.target === document.body || e.target === recBtn) { e.preventDefault(); onRecordTap(); } }
    else if (e.key === 'Escape') close();
  };
  document.addEventListener('keydown', onKey);
  const onVis = () => { if (document.hidden) pauseTake(); };
  document.addEventListener('visibilitychange', onVis);

  paintProgress();
  startCamera();
  return {
    el,
    title: 'Create',
    cleanup: () => { document.removeEventListener('keydown', onKey); document.removeEventListener('visibilitychange', onVis); cleanup(); },
  };
}
