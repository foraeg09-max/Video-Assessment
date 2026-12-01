import { signInWithCustomToken, signOut } from 'firebase/auth';
import { doc, getDoc } from 'firebase/firestore';
import { ref, uploadBytes } from 'firebase/storage';
import { auth, db, storage, call } from './fb.js';
import { h, mount, toast, mmss, sleep, errMsg, field } from './dom.js';

const S = { uid: null, a: null, questions: [], stream: null, uploader: null, seg: {}, clips: {}, blobs: {}, lang: 'en' };

// ---------- chunked, retrying background uploader ----------
class Uploader {
  constructor(uid, attempt, dept) { Object.assign(this, { uid, attempt, dept, q: [], active: 0, pending: 0, done: 0, failed: 0, onChange: () => {} }); }
  add(clip, idx, blob, mime) { this.pending++; this.q.push({ clip, idx, blob, mime, tries: 0 }); this.pump(); this.onChange(); }
  pump() { while (this.active < 2 && this.q.length) { const j = this.q.shift(); this.active++; this.send(j).finally(() => { this.active--; this.pump(); }); } }
  async send(j) {
    const ext = j.mime.includes('mp4') ? 'mp4' : 'webm';
    const path = `assessments/${this.dept}/${this.uid}/a${this.attempt}/${j.clip}/chunk_${String(j.idx).padStart(6, '0')}.${ext}`;
    try { await uploadBytes(ref(storage, path), j.blob, { contentType: j.mime }); this.pending--; this.done++; }
    catch (e) {
      if (j.tries > 0 && e.code === 'storage/unauthorized') { this.pending--; this.done++; }      // earlier try actually landed (no-overwrite rule)
      else if (++j.tries > 8) { this.pending--; this.failed++; }
      else setTimeout(() => { this.q.push(j); this.pump(); }, Math.min(30000, 1000 * 2 ** j.tries) + Math.random() * 500);
    }
    this.onChange();
  }
  async drain() { while (this.pending > 0) await sleep(400); if (this.failed) throw new Error('Some video parts could not be uploaded. Check your connection and restart the assessment.'); }
}

// ---------- recorder (10 s chunks) ----------
const pickMime = () => ['video/webm;codecs=vp8,opus', 'video/webm', 'video/mp4'].find((m) => MediaRecorder.isTypeSupported(m));
class Recorder {
  constructor(stream, clip) { this.clip = clip; this.n = 0; this.blobs = []; this.mime = pickMime(); this.rec = new MediaRecorder(stream, { mimeType: this.mime, videoBitsPerSecond: 700000, audioBitsPerSecond: 64000 });
    this.rec.ondataavailable = (e) => { if (e.data.size) { this.blobs.push(e.data); S.uploader.add(clip, ++this.n, e.data, this.mime); } };
    this.rec.onstart = () => (this.t0 = performance.now()); }
  start() { this.rec.start(10000); }
  now() { return (performance.now() - (this.t0 || performance.now())) / 1000; }
  stop() { return new Promise((res) => { const d = this.now(); this.rec.onstop = () => res({ chunks: this.n, blob: new Blob(this.blobs, { type: this.mime }), duration: d }); this.rec.stop(); }); }
}

// MediaRecorder files report duration=Infinity until forced to scan to the end.
async function fixDuration(v) {
  if (v.duration !== Infinity) return;
  await new Promise((r) => { v.onseeked = r; v.currentTime = 1e101; });
  v.currentTime = 0;
}

export async function renderCandidate() {
  if (auth.currentUser?.getIdTokenResult && S.uid) return loadState();
  entryForm();
}

// ---------- 1. passwordless entry with email code ----------
async function entryForm() {
  let depts = []; try { depts = (await getDoc(doc(db, 'config/public'))).data()?.departments || []; } catch {}
  const f = { fullName: h('input', { autocomplete: 'name', maxlength: 80, required: true }), designation: h('input', { maxlength: 80, required: true }),
    department: h('select', { required: true }, h('option', { value: '' }, 'Select…'), depts.map((d) => h('option', { value: d }, d))),
    employeeId: h('input', { maxlength: 30, required: true }), email: h('input', { type: 'email', autocomplete: 'email', maxlength: 254, required: true }) };
  const go = h('button', { type: 'submit' }, 'Email me a code');
  const form = h('form', { class: 'stack', novalidate: true, onsubmit: async (e) => {
    e.preventDefault(); go.disabled = true;
    try { await call('requestOtp', Object.fromEntries(Object.entries(f).map(([k, el]) => [k, el.value]))); toast('Code sent. Check your inbox.'); codeForm(f.email.value); }
    catch (er) { toast(errMsg(er)); go.disabled = false; } } },
    field('Full name', f.fullName), field('Designation', f.designation), field('Department', f.department), field('Employee ID', f.employeeId),
    field('Official email address', f.email, 'We send a 6-digit code to confirm it is you. No password needed.'), go);
  mount(h('div', { class: 'card' }, h('h1', {}, 'Before you begin'), form));
}
function codeForm(email) {
  const code = h('input', { inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: 6, pattern: '[0-9]{6}' });
  const go = h('button', { type: 'submit' }, 'Verify and continue');
  mount(h('form', { class: 'card stack', onsubmit: async (e) => { e.preventDefault(); go.disabled = true;
    try { const { token } = await call('verifyOtp', { email, code: code.value.trim() }); const c = await signInWithCustomToken(auth, token); S.uid = c.user.uid; loadState(); }
    catch (er) { toast(errMsg(er)); go.disabled = false; } } },
    h('h1', {}, 'Enter your code'), h('p', {}, 'We emailed a 6-digit code to ' + email + '. It expires in 10 minutes.'), field('Verification code', code), go));
}

// ---------- 2. resume / lock logic ----------
async function loadState() {
  S.a = (await getDoc(doc(db, 'assessments', S.uid))).data();
  S.questions = (S.a.questions || []).map((q) => ({ id: q.questionId, prompt: q.prompt, timeLimitSec: q.recommendedSeconds }));
  const st = S.a.session.status;
  if (['submitted', 'ai_graded', 'needs_manual_review'].includes(st)) return lockedScreen('Your assessment is submitted and is being reviewed. You can close this page.');
  if (st === 'approved') return lockedScreen('Your assessment has been approved. No further action is needed.');
  if (st === 'pushed_back') return reviseScreen();
  setupScreen(S.a.session.recordingStarted ? 'Your earlier recording was interrupted, so you will start again from the beginning.' : undefined);
}
const lockedScreen = (msg) => mount(h('div', { class: 'card stack' }, h('h1', {}, 'All done'), h('p', {}, msg), h('button', { class: 'ghost', onclick: () => signOut(auth).then(() => location.reload()) }, 'Sign out')));

// ---------- 3. pre-flight: camera, mic level, connection, language, consent ----------
async function setupScreen(note) {
  const video = h('video', { autoplay: true, muted: true, playsinline: true }), meter = h('progress', { max: 1, value: 0, 'aria-label': 'Microphone level' });
  const status = h('p', { class: 'alert' }, 'Allow camera and microphone when your browser asks.');
  const ur = h('input', { type: 'checkbox' }), consent = h('input', { type: 'checkbox' });
  const start = h('button', { disabled: true }, 'Start recording');
  let heard = false;
  try {
    S.stream = await navigator.mediaDevices.getUserMedia({ video: { width: 640, height: 480, facingMode: 'user' }, audio: { echoCancellation: true, noiseSuppression: true } });
    video.srcObject = S.stream;
    const ac = new AudioContext(), an = ac.createAnalyser(); an.fftSize = 512; ac.createMediaStreamSource(S.stream).connect(an); const buf = new Uint8Array(an.fftSize);
    (function tick() { an.getByteTimeDomainData(buf); let m = 0; for (const b of buf) m = Math.max(m, Math.abs(b - 128) / 128); meter.value = Math.min(1, m * 2);
      if (m > 0.06) heard = true; ok(); if (video.isConnected) requestAnimationFrame(tick); })();
  } catch { status.textContent = 'Camera or microphone is blocked. Allow access in your browser settings, then reload.'; status.classList.add('bad'); }
  function ok() { const good = heard && navigator.onLine && consent.checked; start.disabled = !good;
    status.textContent = !navigator.onLine ? 'You are offline. Reconnect to continue.' : !heard ? 'Say a few words. The bar should move.' : 'Camera and microphone are working.'; }
  consent.addEventListener('change', ok); addEventListener('online', ok); addEventListener('offline', ok);
  start.onclick = async () => { start.disabled = true; try { const r = await call('startAssessment', { language: ur.checked ? 'ur' : 'en', urduConfirmed: ur.checked }); S.lang = ur.checked ? 'ur' : 'en'; S.attempt = r.attempt; S.questions = r.questions.map((q) => ({ id: q.questionId, prompt: q.prompt, timeLimitSec: q.recommendedSeconds })); recordScreen(); }
    catch (e) { toast(errMsg(e)); start.disabled = false; } };
  mount(h('div', { class: 'split' }, h('div', { class: 'card' }, video, meter, status),
    h('div', { class: 'card stack' }, h('h1', {}, 'Check your setup'), note && h('p', { class: 'alert' }, note),
      h('p', { class: 'alert' }, 'Answer in English. Your answers are transcribed and scored automatically in English, then reviewed by a person.'),
      h('label', { class: 'check' }, ur, h('span', {}, 'I will answer in Urdu. A person will score my answers instead of the automatic English scoring.')),
      h('label', { class: 'check' }, consent, h('span', {}, 'I agree to be video-recorded. Only my assigned evaluators and administrators can view the recording.')), start)));
}

// ---------- 4. continuous recording with question navigation ----------
function recordScreen() {
  S.uploader = new Uploader(S.uid, S.attempt, S.a.candidate.deptSlug); S.seg = {}; S.clips = {}; S.blobs = {};
  const rec = new Recorder(S.stream, 'main'); let i = 0, qStart = 0;
  const video = h('video', { autoplay: true, muted: true, playsinline: true }); video.srcObject = S.stream;
  const clock = h('span'), qclock = h('span'), qtext = h('p'), qhead = h('h2'), next = h('button', {}, 'Next question'), up = h('p', { class: 'small muted' });
  const unload = (e) => { e.preventDefault(); e.returnValue = ''; }; addEventListener('beforeunload', unload);
  S.uploader.onChange = () => { up.textContent = !navigator.onLine ? 'Offline. Keep recording; uploads resume when you reconnect.' : S.uploader.failed ? 'Some parts failed to upload.' : `Saved ${S.uploader.done} video parts`; };
  const show = () => { const q = S.questions[i]; qhead.textContent = `Question ${i + 1} of ${S.questions.length}`; qtext.textContent = q.prompt; next.textContent = i === S.questions.length - 1 ? 'Finish and review' : 'Next question'; };
  next.onclick = async () => { const t = rec.now(); S.seg[S.questions[i].id] = { clip: 'main', start: qStart, end: t }; qStart = t;
    if (++i < S.questions.length) return show();
    clearInterval(timer); next.disabled = true; const r = await rec.stop(); removeEventListener('beforeunload', unload);
    S.clips.main = { chunks: r.chunks }; S.blobs.main = r.blob; S.seg[S.questions.at(-1).id].end = Math.min(S.seg[S.questions.at(-1).id].end, r.duration); reviewScreen(); };
  const timer = setInterval(() => { const t = rec.now(), lim = S.questions[i].timeLimitSec || 150, e = t - qStart; clock.textContent = mmss(t);
    qclock.textContent = `${mmss(e)} of about ${mmss(lim)}`; qclock.className = e > lim ? 'over' : ''; }, 500);
  const restart = h('button', { class: 'ghost', onclick: async () => { if (!confirm('Discard this recording and start again from the beginning?')) return; clearInterval(timer); removeEventListener('beforeunload', unload); try { await rec.stop(); } catch {} setupScreen(); } }, 'Start over');
  rec.start(); show();
  mount(h('div', { class: 'split' }, h('div', { class: 'card stack' }, video, h('div', { class: 'row' }, h('span', { class: 'rec' }, 'REC'), clock), up),
    h('div', { class: 'card stack' }, qhead, qtext, h('p', {}, 'Time on this question: ', qclock), h('div', { class: 'row' }, next, restart))));
}

// ---------- 5. review, per-question re-record, submit ----------
function reviewScreen() {
  const video = h('video', { controls: true, playsinline: true }); const urls = {}; let onTime;
  const play = async (q) => { const s = S.seg[q]; urls[s.clip] ||= URL.createObjectURL(S.blobs[s.clip]);
    if (video.dataset.clip !== s.clip) { video.dataset.clip = s.clip; video.src = urls[s.clip]; await new Promise((r) => (video.onloadedmetadata = r)); await fixDuration(video); }
    video.ontimeupdate = null; video.currentTime = s.start; video.play(); video.ontimeupdate = () => { if (video.currentTime >= s.end) { video.pause(); video.ontimeupdate = null; } }; };
  const submit = h('button', {}, 'Submit my assessment');
  submit.onclick = async () => { if (!confirm('Submit now? You will not be able to change your answers unless your evaluator asks for a revision.')) return; submit.disabled = true; submit.textContent = 'Uploading…';
    try { await S.uploader.drain(); const used = new Set(Object.values(S.seg).map((s) => s.clip)); const clips = Object.fromEntries([...used].map((c) => [c, S.clips[c]]));
      await call('submitAssessment', { segments: S.seg, clips }); lockedScreen('Submitted. Thank you. You will be emailed if your evaluator needs anything else.'); }
    catch (e) { toast(errMsg(e)); submit.disabled = false; submit.textContent = 'Submit my assessment'; } };
  const rows = S.questions.map((q) => h('tr', {}, h('td', {}, q.id), h('td', {}, q.prompt.slice(0, 90) + '…'), h('td', {}, mmss(S.seg[q.id].start) + '–' + mmss(S.seg[q.id].end)),
    h('td', { class: 'row' }, h('button', { class: 'ghost', onclick: () => play(q.id) }, 'Play'), h('button', { class: 'ghost', onclick: () => reRecord(q, reviewScreen) }, 'Re-record'))));
  mount(h('div', { class: 'split' }, h('div', { class: 'card stack' }, video), h('div', { class: 'card stack' }, h('h1', {}, 'Review your answers'),
    h('p', {}, 'Play each answer to check sound and picture. Re-record any single answer you are not happy with.'), h('div', { class: 'scroll' }, h('table', {}, h('tbody', {}, rows))), submit)));
}
async function reRecord(q, back) {
  const n = Object.keys(S.clips).filter((c) => c.startsWith(`rr_${q.id}_`)).length + 1, clip = `rr_${q.id}_${n}`;
  const rec = new Recorder(S.stream, clip), video = h('video', { autoplay: true, muted: true, playsinline: true }), clock = h('span');
  video.srcObject = S.stream; rec.start(); const t = setInterval(() => (clock.textContent = mmss(rec.now())), 500);
  const done = h('button', {}, 'Stop and save answer'); done.onclick = async () => { clearInterval(t); done.disabled = true; const r = await rec.stop();
    S.clips[clip] = { chunks: r.chunks }; S.blobs[clip] = r.blob; S.seg[q.id] = { clip, start: 0, end: r.duration }; back(); };
  mount(h('div', { class: 'split' }, h('div', { class: 'card stack' }, video, h('div', { class: 'row' }, h('span', { class: 'rec' }, 'REC'), clock)), h('div', { class: 'card stack' }, h('h2', {}, `Re-record ${q.id}`), h('p', {}, q.prompt), done)));
}

// ---------- 6. pushed back by an evaluator: redo only the flagged answers ----------
async function reviseScreen() {
  S.attempt = S.a.session.attemptNumber; S.uploader = new Uploader(S.uid, S.attempt, S.a.candidate.deptSlug); S.seg = {}; S.clips = {}; S.blobs = {};
  if (!S.stream) S.stream = await navigator.mediaDevices.getUserMedia({ video: { width: 640, height: 480 }, audio: true });
  const need = S.a.pushBack.questionIds, submit = h('button', { disabled: true }, 'Submit revisions');
  const list = h('div', { class: 'stack' });
  const draw = () => { list.replaceChildren(...need.map((id) => { const q = S.questions.find((x) => x.id === id);
    return h('div', { class: 'card' }, h('h3', {}, id), h('p', {}, q.prompt), S.seg[id] ? h('span', { class: 'badge' }, 'Re-recorded ' + mmss(S.seg[id].end)) : null,
      h('button', { class: 'ghost', onclick: () => reRecord(q, () => { reviseScreen2(); }) }, S.seg[id] ? 'Record again' : 'Record answer')); })); submit.disabled = !need.every((id) => S.seg[id]); };
  const reviseScreen2 = () => { mount(wrap); draw(); };
  submit.onclick = async () => { submit.disabled = true; try { await S.uploader.drain(); const clips = Object.fromEntries(Object.values(S.seg).map((s) => [s.clip, S.clips[s.clip]]));
    await call('submitAssessment', { segments: S.seg, clips }); lockedScreen('Revisions submitted. Thank you.'); } catch (e) { toast(errMsg(e)); submit.disabled = false; } };
  const wrap = h('div', { class: 'card stack' }, h('h1', {}, 'Your evaluator asked for a revision'), h('div', { class: 'alert' }, S.a.pushBack.reason), list, submit);
  reviseScreen2();
}
