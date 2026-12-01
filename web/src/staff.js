import { signInWithEmailAndPassword, sendPasswordResetEmail, signOut, onAuthStateChanged } from 'firebase/auth';
import { collection, doc, getDoc, getDocs, getCountFromServer, onSnapshot, setDoc, query, where, orderBy, limit } from 'firebase/firestore';
import { auth, db, call } from './fb.js';
import { h, mount, toast, mmss, errMsg, field } from './dom.js';

const U = { role: null, departments: [] };
// Tracker groups. "Awaiting review" = AI graded or needs manual review.
const GROUPS = { awaiting: ['ai_graded', 'needs_manual_review'], pushed_back: ['pushed_back'], approved: ['approved'] };
const LABEL = { awaiting: 'Awaiting review', pushed_back: 'Pushed back', approved: 'Approved' };
let idle, unsub;
function armIdle() { clearTimeout(idle); idle = setTimeout(() => signOut(auth), 30 * 60e3); }   // 30 min inactivity sign-out
['click', 'keydown'].forEach((ev) => addEventListener(ev, () => auth.currentUser && armIdle()));

export function renderStaff() {
  onAuthStateChanged(auth, async (user) => {
    if (!user) return loginForm();
    const t = await user.getIdTokenResult(true);
    if (!['admin', 'evaluator'].includes(t.claims.role)) { await signOut(auth); toast('This account is not an evaluator or administrator.'); return; }
    Object.assign(U, { role: t.claims.role, departments: t.claims.departments || [] }); armIdle(); shell('dashboard');
  });
}
function loginForm() {
  const email = h('input', { type: 'email', autocomplete: 'username', required: true }), pw = h('input', { type: 'password', autocomplete: 'current-password', required: true });
  mount(h('form', { class: 'card stack', onsubmit: async (e) => { e.preventDefault();
    try { await signInWithEmailAndPassword(auth, email.value.trim(), pw.value); } catch { toast('Email or password is incorrect.'); } } },
    h('h1', {}, 'Evaluator and admin sign in'), field('Official email address', email), field('Password', pw), h('button', { type: 'submit' }, 'Sign in'),
    h('button', { type: 'button', class: 'ghost', onclick: async () => { if (!email.value) return toast('Enter your email first.'); try { await sendPasswordResetEmail(auth, email.value.trim()); } catch {} toast('If that account exists, a reset link is on its way.'); } }, 'Forgot password')));
}
function shell(tab) {
  unsub?.(); unsub = null;
  const tabs = [['dashboard', 'Submissions'], ['reports', 'Cohort progress and reports'], ...(U.role === 'admin' ? [['evaluators', 'Evaluators'], ['rubric', 'Rubric and departments']] : [])];
  const body = h('div');
  mount(h('div', { class: 'tabs' }, tabs.map(([k, l]) => h('button', { class: k === tab ? 'on' : 'ghost', onclick: () => shell(k) }, l)), h('button', { class: 'ghost', onclick: () => signOut(auth) }, 'Sign out')), body);
  ({ dashboard, evaluators, rubric, reports })[tab](body);
}
const deptFilter = () => (U.role === 'admin' ? [] : [where('candidate.department', 'in', U.departments.slice(0, 30))]);
const q = (extra = []) => query(collection(db, 'assessments'), ...extra, ...deptFilter());
const submitted = (a) => a.session.submittedAt?.toDate().toLocaleString() || '';

async function dashboard(body, group = 'awaiting') {
  const counts = await Promise.all(Object.entries(GROUPS).map(async ([g, sts]) =>
    [g, (await Promise.all(sts.map((s) => getCountFromServer(q([where('session.status', '==', s)]))))).reduce((n, r) => n + r.data().count, 0)]));
  const snaps = await Promise.all(GROUPS[group].map((s) => getDocs(q([where('session.status', '==', s), orderBy('session.submittedAt', 'desc'), limit(50)]))));
  const docs = snaps.flatMap((s) => s.docs).sort((x, y) => (y.data().session.submittedAt?.toMillis() || 0) - (x.data().session.submittedAt?.toMillis() || 0));
  body.replaceChildren(
    h('div', { class: 'grid' }, counts.map(([g, n]) => h('button', { class: g === group ? '' : 'ghost', onclick: () => dashboard(body, g) }, `${LABEL[g]}: ${n}`))),
    h('div', { class: 'card scroll' }, !docs.length ? h('p', {}, 'Nothing here yet.') : h('table', {}, h('thead', {}, h('tr', {}, ['Participant', 'Department', 'Language', 'Submitted', ''].map((t) => h('th', {}, t)))),
      h('tbody', {}, docs.map((d) => { const a = d.data(); return h('tr', {}, h('td', {}, a.candidate.name, h('div', { class: 'small muted' }, `${a.candidate.employeeId} · ${a.candidate.designation}`)), h('td', {}, a.candidate.department),
        h('td', {}, a.session.language === 'ur' ? h('span', { class: 'badge' }, 'Urdu: manual') : 'English', a.session.status === 'needs_manual_review' ? h('div', { class: 'badge' }, 'Needs manual scoring') : null),
        h('td', {}, submitted(a)), h('td', {}, h('button', { class: 'ghost', onclick: () => reviewScreen(d.id) }, 'Open'))); })))));
}

// ---------- review: video + rubric side by side ----------
async function reviewScreen(id) {
  const [aS, eS] = await Promise.all([getDoc(doc(db, 'assessments', id)), getDoc(doc(db, 'assessments', id, 'evaluation', 'main'))]);
  const a = aS.data(), ev = eS.data() || {}, ai = ev.aiEvaluation || {}, hu = ev.humanEvaluation || {}; let version = ev.version || 0;
  const locked = !GROUPS.awaiting.includes(a.session.status);
  const rub = (await getDoc(doc(db, 'rubrics', a.rubricId))).data() || { questions: [] };
  const RQ = Object.fromEntries(rub.questions.map((x) => [x.questionId, x]));
  const TS = Object.fromEntries((a.recording.timestamps || []).map((t) => [t.questionId, t]));
  let urls = {}; try { urls = (await call('getPlaybackUrls', { assessmentId: id })).urls; } catch (e) { toast(errMsg(e)); }
  const video = h('video', { controls: true, playsinline: true, preload: 'metadata' });
  const jump = (qid) => { const t = TS[qid], u = urls[t.clipPath]; if (!u) return toast('Video not ready.'); if (video.dataset.p !== t.clipPath) { video.dataset.p = t.clipPath; video.src = u; }
    const go = () => { video.currentTime = t.startSec; video.play(); video.ontimeupdate = () => { if (video.currentTime >= t.endSec) { video.pause(); video.ontimeupdate = null; } }; };
    video.readyState ? go() : video.addEventListener('loadedmetadata', go, { once: true }); };
  const form = {};
  const cards = a.questions.map((qq) => { const qid = qq.questionId, rq = RQ[qid] || {}, aq = ai.questionScores?.[qid], fin = hu.questionScores?.[qid];
    const f = form[qid] = { score: fin?.score ?? null, note: h('textarea', { maxlength: 1500, disabled: locked }, fin?.note || ''), quote: h('input', { maxlength: 300, value: fin?.quote || aq?.quote || '', disabled: locked }), time: h('input', { maxlength: 8, value: fin?.quoteTime || aq?.quoteTime || '', disabled: locked }) };
    const radios = [1, 2, 3, 4, 5].map((n) => h('label', {}, h('input', { type: 'radio', name: 'sc' + qid, disabled: locked, checked: f.score === n, onchange: () => (f.score = n) }), String(n)));
    return h('div', { class: 'card stack' }, h('h3', {}, `${qid} · ${rq.primaryCapability || ''}`), h('p', {}, qq.prompt),
      h('p', { class: 'small muted' }, [rq.secondaryCapability && `Also: ${rq.secondaryCapability}.`, (rq.alignedValues || []).length && `Values: ${rq.alignedValues.join(', ')}.`].filter(Boolean).join(' ')),
      h('div', { class: 'row' }, h('button', { class: 'ghost', onclick: () => jump(qid) }, `Watch ${mmss(TS[qid].startSec)}–${mmss(TS[qid].endSec)}`),
        aq?.score ? h('span', { class: 'badge' }, `AI score ${aq.score} of 5`) : h('span', { class: 'badge' }, 'Score manually'),
        aq?.score && !locked ? h('button', { class: 'ghost', onclick: () => { f.score = aq.score; radios[aq.score - 1].querySelector('input').checked = true; } }, 'Use AI score') : null),
      aq?.reason ? h('p', { class: 'alert' }, aq.reason) : null,
      aq?.transcript ? h('details', {}, h('summary', {}, 'AI transcript'), h('p', {}, aq.transcript)) : null,
      aq?.rationale ? h('p', { class: 'small muted' }, 'AI rationale: ' + aq.rationale) : null,
      h('details', {}, h('summary', {}, 'Scoring guide'), ['5', '3', '1'].map((k) => h('p', {}, h('b', {}, `Score ${k}: `), rq.scoringGuide?.[k] || '')), h('p', {}, h('b', {}, 'Red flags: '), (rq.redFlags || []).join('; '))),
      h('div', { class: 'scores' }, radios), field('Key evidence (quote)', f.quote), field('Timestamp (MM:SS)', f.time), field('Strength or gap noted', f.note)); });
  const summary = h('textarea', { maxlength: 3000, disabled: locked }, hu.finalSummary || ai.summary || '');
  const collect = () => Object.fromEntries(Object.entries(form).filter(([, f]) => f.score).map(([qid, f]) => [qid, { score: f.score, note: f.note.value, quote: f.quote.value, quoteTime: f.time.value }]));
  const save = async () => { version = (await call('saveReview', { assessmentId: id, version, questionScores: collect(), finalSummary: summary.value })).version; toast('Saved.'); };
  const hl = Object.entries(ai.valueHighlights || {});
  const actions = locked ? h('div', { class: 'row' }, h('p', { class: 'alert' }, `This record is ${a.session.status.replace('_', ' ')} and read-only.`),
      a.session.status === 'approved' ? h('button', { onclick: () => window.print() }, 'Print or save as PDF') : null)
    : h('div', { class: 'row' }, h('button', { onclick: () => save().catch((e) => toast(errMsg(e))) }, 'Save scores'),
      h('button', { onclick: async () => { try { await save(); await call('approveAssessment', { assessmentId: id }); toast('Approved and locked.'); shell('dashboard'); } catch (e) { toast(errMsg(e)); } } }, 'Approve and lock'),
      h('button', { class: 'danger', onclick: () => pushDialog(id, a) }, 'Push back for revision'));
  mount(h('button', { class: 'ghost', onclick: () => shell('dashboard') }, 'Back to list'),
    h('div', { class: 'split' }, h('div', { class: 'card stack' }, h('h2', {}, a.candidate.name), h('p', { class: 'muted' }, `${a.candidate.designation} · ${a.candidate.department} · ${a.candidate.employeeId}`),
      ai.fallbackReason ? h('p', { class: 'alert' }, 'Manual scoring and summary required: ' + ai.fallbackReason) : null, video,
      h('div', { class: 'row' }, a.questions.map((x) => h('button', { class: 'ghost', onclick: () => jump(x.questionId) }, x.questionId))),
      hl.length ? h('div', {}, h('h3', {}, 'AI value highlights'), hl.map(([k, v]) => h('p', { class: 'small' }, h('b', {}, k + ': '), v))) : null,
      (hu.pushBackHistory || []).length ? h('div', {}, h('h3', {}, 'Push-back history'), hu.pushBackHistory.map((p) => h('p', { class: 'small' }, `${p.questionIds.join(', ')}: ${p.reason}`))) : null),
      h('div', {}, cards, h('div', { class: 'card stack' }, field('Overall summary', summary, ai.summary ? 'Pre-filled with the AI draft. Edit or replace it.' : 'Write the summary yourself.'), actions))));
}
function pushDialog(id, a) {
  const checks = a.questions.map((x) => [x.questionId, h('input', { type: 'checkbox' })]); const c = h('textarea', { maxlength: 2000, placeholder: 'What was missed or needs correction?' });
  mount(h('div', { class: 'card stack' }, h('h2', {}, 'Push back for revision'), h('p', {}, 'The participant will re-record only the answers you select.'),
    checks.map(([qid, i], n) => h('label', { class: 'check' }, i, `${qid}: ${a.questions[n].prompt.slice(0, 80)}…`)), field('Feedback for the participant', c),
    h('div', { class: 'row' }, h('button', { class: 'danger', onclick: async () => { try { await call('pushBack', { assessmentId: id, questionIds: checks.filter(([, i]) => i.checked).map(([qid]) => qid), reason: c.value }); toast('Pushed back. The participant was emailed.'); shell('dashboard'); } catch (e) { toast(errMsg(e)); } } }, 'Send back'),
      h('button', { class: 'ghost', onclick: () => reviewScreen(id) }, 'Cancel'))));
}

// ---------- cohort tracker (live) + exports ----------
async function reports(body) {
  const rb = await getDocs(query(collection(db, 'rubrics'), where('active', '==', true), limit(1))); const target = rb.docs[0]?.data().targetCohortSize || 0;
  const COLS = [['Not started', (s, r) => s === 'draft' && !r], ['In progress / draft', (s, r) => s === 'draft' && r], ['Awaiting review', (s) => GROUPS.awaiting.includes(s)], ['Pushed back', (s) => s === 'pushed_back'], ['Approved', (s) => s === 'approved']];
  const card = h('div', { class: 'card scroll stack' }); body.replaceChildren(card);
  unsub = onSnapshot(query(collection(db, 'assessments'), ...deptFilter(), limit(1000)), (snap) => {
    const tally = {}; snap.docs.forEach((d) => { const a = d.data(), dep = a.candidate.department; tally[dep] ||= COLS.map(() => 0);
      COLS.forEach(([, f], i) => { if (f(a.session.status, a.session.recordingStarted)) tally[dep][i]++; }); });
    const tot = COLS.map((_, i) => Object.values(tally).reduce((n, r) => n + r[i], 0));
    card.replaceChildren(h('h3', {}, 'Cohort progress (live)'),
      U.role === 'admin' && target ? h('p', { class: 'muted' }, `${snap.size} of ${target} participants have signed in; ${Math.max(0, target - snap.size)} have not yet entered.`) : null,
      h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'Department'), COLS.map(([l]) => h('th', {}, l)))),
        h('tbody', {}, Object.entries(tally).map(([dep, r]) => h('tr', {}, h('td', {}, dep), r.map((n) => h('td', {}, n)))), h('tr', {}, h('th', {}, 'Total'), tot.map((n) => h('th', {}, n))))),
      h('div', { class: 'row' }, h('button', { onclick: async () => { try { const { csv } = await call('exportReport', {}); const u = URL.createObjectURL(new Blob([csv], { type: 'text/csv' })); const a = h('a', { href: u, download: 'assessment-report.csv' }); a.click(); URL.revokeObjectURL(u); } catch (e) { toast(errMsg(e)); } } }, 'Download CSV'),
        h('span', { class: 'small muted' }, 'For an individual PDF, open an approved record and choose Print or save as PDF.')));
  }, (e) => toast(errMsg(e)));
}

// ---------- admin ----------
async function evaluators(body) {
  const snap = await getDocs(collection(db, 'evaluators')); const cfg = (await getDoc(doc(db, 'config/public'))).data()?.departments || [];
  const name = h('input', { maxlength: 80 }), email = h('input', { type: 'email' }), deps = h('select', { multiple: true, size: Math.min(6, cfg.length || 2) }, cfg.map((d) => h('option', { value: d }, d)));
  body.replaceChildren(h('div', { class: 'card scroll' }, h('table', {}, h('tbody', {}, snap.docs.map((d) => { const e = d.data(); return h('tr', {}, h('td', {}, e.name, h('div', { class: 'small muted' }, e.email)), h('td', {}, e.departments.join(', ')),
    h('td', {}, h('button', { class: e.active ? 'danger' : 'ghost', onclick: async () => { try { await call('setEvaluatorActive', { uid: d.id, active: !e.active }); evaluators(body); } catch (er) { toast(errMsg(er)); } } }, e.active ? 'Deactivate' : 'Reactivate'))); })))),
    h('form', { class: 'card stack', onsubmit: async (ev) => { ev.preventDefault(); try { await call('createEvaluator', { name: name.value, email: email.value, departments: [...deps.selectedOptions].map((o) => o.value) }); toast('Evaluator created. A password link was emailed.'); evaluators(body); } catch (er) { toast(errMsg(er)); } } },
      h('h3', {}, 'Add an evaluator'), field('Name', name), field('Official email', email), field('Departments (hold Ctrl or Cmd to pick several)', deps), h('button', { type: 'submit' }, 'Create account')));
}
async function rubric(body) {
  const rs = await getDocs(collection(db, 'rubrics')); const cfg = (await getDoc(doc(db, 'config/public'))).data()?.departments || [];
  const depTa = h('textarea', {}, cfg.join('\n'));
  body.replaceChildren(h('div', { class: 'card stack' }, h('h3', {}, 'Departments (one per line)'), depTa,
    h('button', { onclick: async () => { try { await setDoc(doc(db, 'config/public'), { departments: depTa.value.split('\n').map((s) => s.trim()).filter(Boolean) }); toast('Saved.'); } catch (e) { toast(errMsg(e)); } } }, 'Save departments')),
    rs.docs.map((d) => { const r = d.data(), rows = r.questions.map((x) => ({ x, p: h('textarea', { maxlength: 1000 }, x.prompt), s: h('input', { type: 'number', min: 30, max: 600, value: x.recommendedSeconds }), on: h('input', { type: 'checkbox', checked: x.active !== false }) }));
      return h('div', { class: 'card stack' }, h('h3', {}, `${r.title} (${d.id})${r.active ? '' : ' · inactive'}`), h('p', { class: 'small muted' }, 'Scoring guides and capability/value tags change by seeding a new rubric version.'),
        rows.map(({ x, p, s, on }) => h('div', { class: 'stack' }, h('b', {}, `${x.questionId} · ${x.primaryCapability} · ${x.alignedValues.join(', ')}`), p, h('div', { class: 'row' }, field('Recommended seconds', s), h('label', { class: 'check' }, on, 'Shown to participants')))),
        h('button', { onclick: async () => { try { await call('saveRubric', { rubricId: d.id, questions: rows.map(({ x, p, s, on }) => ({ questionId: x.questionId, prompt: p.value, recommendedSeconds: Number(s.value), active: on.checked })) }); toast('Rubric saved.'); } catch (e) { toast(errMsg(e)); } } }, 'Save rubric')); }));
}
