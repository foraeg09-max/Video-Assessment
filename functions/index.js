'use strict';
const { onCall, onRequest, HttpsError } = require('firebase-functions/v2/https');
const { onDocumentUpdated } = require('firebase-functions/v2/firestore');
const { onSchedule } = require('firebase-functions/v2/scheduler');
const { defineSecret } = require('firebase-functions/params');
const { logger } = require('firebase-functions/v2');
const admin = require('firebase-admin');
const crypto = require('crypto');
const U = require('./lib/util');
const { composeClip, remux } = require('./lib/media');
const { scoreAnswer, summarize } = require('./lib/ai');
const { sendMail, EMAIL_API_KEY, esc } = require('./lib/mail');

admin.initializeApp();
const db = admin.firestore(), auth = admin.auth();
const { FieldValue, Timestamp } = admin.firestore;
const bucket = () => admin.storage().bucket();
const OTP_PEPPER = defineSecret('OTP_PEPPER');
const EMU = process.env.FUNCTIONS_EMULATOR === 'true';
const REGION = 'asia-south1';
const ORIGINS = EMU ? true : (process.env.ALLOWED_ORIGINS || '').split(',').filter(Boolean);
const CALL = { region: REGION, enforceAppCheck: !EMU, cors: ORIGINS, maxInstances: 10, timeoutSeconds: 60 };
const MAILCALL = { ...CALL, secrets: [EMAIL_API_KEY] };
const domains = () => (process.env.ALLOWED_EMAIL_DOMAINS || '').split(',').map((d) => d.trim().toLowerCase()).filter(Boolean);
const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
const AWAITING = ['ai_graded', 'needs_manual_review'];
const appLink = (hash, label) => ({ label, url: `${(process.env.APP_URL || '').replace(/\/$/, '')}/#${hash}` });
const safeMail = (to, subject, body) => sendMail(to, subject, body).catch((e) => logger.error('mail failed', { err: e.message }));   // notifications never block the workflow

// ---------- helpers ----------
const audit = (action, actor, target, meta = {}) =>
  db.collection('auditLogs').add({ action, actor, target, meta, at: FieldValue.serverTimestamp() }).catch((e) => logger.error('audit failed', e.message));

async function hit(key, limit, windowMs) {   // fixed-window rate limiter (per recipient / per IP)
  const ref = db.doc(`rateLimits/${key}`);
  return db.runTransaction(async (t) => {
    const s = await t.get(ref), now = Date.now();
    let d = s.exists ? s.data() : { start: now, count: 0 };
    if (now - d.start > windowMs) d = { start: now, count: 0 };
    if (d.count >= limit) return false;
    t.set(ref, { start: d.start, count: d.count + 1, expireAt: Timestamp.fromMillis(d.start + windowMs) });
    return true;
  });
}
const ipOf = (req) => String(req.rawRequest?.headers?.['x-forwarded-for'] || req.rawRequest?.ip || 'unknown').split(',')[0].trim();
const need = (req, roles) => {
  if (!req.auth) throw new HttpsError('unauthenticated', 'Sign in required.');
  if (!roles.includes(req.auth.token.role)) throw new HttpsError('permission-denied', 'Not allowed.');
};
async function staffFor(req, assessment) {      // role + live "still active" + department check
  need(req, ['evaluator', 'admin']);
  if (req.auth.token.role === 'evaluator') {
    const e = await db.doc(`evaluators/${req.auth.uid}`).get();
    if (!e.exists || !e.data().active) throw new HttpsError('permission-denied', 'Account deactivated.');
    if (assessment && !(req.auth.token.departments || []).includes(assessment.candidate.department)) throw new HttpsError('permission-denied', 'Outside your departments.');
  }
}
const getAssessment = async (id) => {
  if (typeof id !== 'string' || !/^c_[a-f0-9]{32}$/.test(id)) throw U.bad('Invalid assessment.');
  const s = await db.doc(`assessments/${id}`).get();
  if (!s.exists) throw new HttpsError('not-found', 'Assessment not found.');
  return s;
};
const base = (a, id, attempt) => `assessments/${a.candidate.deptSlug}/${id}/a${attempt}`;
const clipKey = (p) => p.replace(/[/.]/g, '_');
const avgOf = (o) => { const v = Object.values(o || {}).map((x) => x?.score).filter(Number.isInteger); return v.length ? +(v.reduce((x, y) => x + y, 0) / v.length).toFixed(2) : null; };

// ---------- candidate: passwordless entry with email OTP ----------
exports.requestOtp = onCall({ ...MAILCALL, secrets: [OTP_PEPPER, EMAIL_API_KEY] }, async (req) => {
  const d = req.data || {};
  const profile = { fullName: U.text(d.fullName, 'Full name', { min: 2, max: 80 }), designation: U.text(d.designation, 'Designation', { max: 80 }),
    department: U.text(d.department, 'Department', { max: 60 }), employeeId: U.text(d.employeeId, 'Employee ID', { max: 30 }) };
  const email = U.normEmail(d.email);
  if (!U.EMAIL_RE.test(email)) throw U.bad('Enter a valid official email address.');
  const allowed = domains();
  if (allowed.length && !allowed.includes(email.split('@')[1])) throw U.bad('Use your official company email address.');
  const cfg = await db.doc('config/public').get();
  if (!(cfg.data()?.departments || []).includes(profile.department)) throw U.bad('Choose a department from the list.');
  const h = U.sha(email);
  if (!(await hit(`otp_cd_${h}`, 1, 60e3))) throw new HttpsError('resource-exhausted', 'Wait a minute before requesting another code.');
  if (!(await hit(`otp_em_${h}`, 5, 3600e3)) || !(await hit(`otp_ip_${U.sha(ipOf(req))}`, 20, 3600e3)))
    throw new HttpsError('resource-exhausted', 'Too many attempts. Try again later.');
  const code = String(crypto.randomInt(0, 1e6)).padStart(6, '0');
  const mac = crypto.createHmac('sha256', OTP_PEPPER.value()).update(`${email}:${code}`).digest('hex');   // only a keyed SHA-256 hash is stored
  await db.doc(`otps/${h}`).set({ mac, profile, attempts: 0, expireAt: Timestamp.fromMillis(Date.now() + 10 * 60e3) });
  try { await sendMail(email, 'Your assessment verification code', { lines: [`Your verification code is ${code}.`, 'It expires in 10 minutes and works once. If you did not request it, ignore this email.'] }); }
  catch (e) { logger.error('otp mail failed', { err: e.message }); throw new HttpsError('unavailable', 'We could not send the email. Try again shortly.'); }
  return { ok: true };
});

exports.verifyOtp = onCall({ ...CALL, secrets: [OTP_PEPPER] }, async (req) => {
  const email = U.normEmail(req.data?.email), code = String(req.data?.code || '');
  if (!U.EMAIL_RE.test(email) || !/^[0-9]{6}$/.test(code)) throw U.bad('Enter the 6-digit code.');
  if (!(await hit(`ver_ip_${U.sha(ipOf(req))}`, 30, 3600e3))) throw new HttpsError('resource-exhausted', 'Too many attempts.');
  const ref = db.doc(`otps/${U.sha(email)}`);
  const profile = await db.runTransaction(async (t) => {
    const s = await t.get(ref);
    if (!s.exists || s.data().expireAt.toMillis() < Date.now()) throw new HttpsError('failed-precondition', 'Code expired. Request a new one.');
    const o = s.data();
    if (o.attempts >= 5) { t.delete(ref); throw new HttpsError('resource-exhausted', 'Too many wrong codes. Request a new one.'); }
    const mac = crypto.createHmac('sha256', OTP_PEPPER.value()).update(`${email}:${code}`).digest('hex');
    if (!U.safeEq(mac, o.mac)) { t.update(ref, { attempts: o.attempts + 1 }); throw new HttpsError('permission-denied', 'Incorrect code.'); }
    t.delete(ref);                                   // single use
    return o.profile;
  });
  const uid = U.candidateUid(email);
  const clash = await db.collection('assessments').where('candidate.employeeId', '==', profile.employeeId).limit(2).get();
  if (clash.docs.some((x) => x.id !== uid)) throw new HttpsError('already-exists', 'This Employee ID is linked to a different email. Contact HR.');
  const ref2 = db.doc(`assessments/${uid}`);
  await db.runTransaction(async (t) => {
    const s = await t.get(ref2);
    if (s.exists) { if (s.data().candidate.employeeId !== profile.employeeId) throw new HttpsError('already-exists', 'Employee ID does not match this email.'); return; }
    t.set(ref2, { assessmentId: `assess_${profile.employeeId.replace(/[^A-Za-z0-9]/g, '')}_v1`, rubricId: null, candidateUid: uid,
      candidate: { name: profile.fullName, designation: profile.designation, department: profile.department, deptSlug: slug(profile.department), employeeId: profile.employeeId, email, emailVerified: true },
      session: { language: 'en', urduConfirmed: false, attemptNumber: 1, status: 'draft', recordingStarted: false, startedAt: null, submittedAt: null, updatedAt: FieldValue.serverTimestamp() },
      recording: { timestamps: [] }, version: 1 });
  });
  await audit('candidate_login', uid, uid);
  return { token: await auth.createCustomToken(uid, { role: 'candidate' }) };
});

exports.startAssessment = onCall(CALL, async (req) => {
  need(req, ['candidate']);
  const language = req.data?.language === 'ur' ? 'ur' : 'en';
  if (language === 'ur' && req.data?.urduConfirmed !== true) throw U.bad('Please confirm that you will answer in Urdu.');
  const rb = await db.collection('rubrics').where('active', '==', true).limit(1).get();
  if (rb.empty) throw new HttpsError('failed-precondition', 'No active rubric configured.');
  const rubric = rb.docs[0].data();
  const questions = (rubric.questions || []).filter((q) => q.active !== false).sort((a, b) => a.order - b.order)
    .map((q) => ({ questionId: q.questionId, order: q.order, prompt: q.prompt, recommendedSeconds: q.recommendedSeconds || 180 }));
  if (!questions.length) throw new HttpsError('failed-precondition', 'Rubric has no active questions.');
  const ref = db.doc(`assessments/${req.auth.uid}`);
  const attempt = await db.runTransaction(async (t) => {
    const a = (await t.get(ref)).data();
    if (a.session.status !== 'draft') throw new HttpsError('failed-precondition', 'This assessment is locked.');
    const n = a.session.recordingStarted ? a.session.attemptNumber + 1 : a.session.attemptNumber;   // restart => fresh storage path
    t.update(ref, { rubricId: rubric.rubricId, questions, 'session.language': language, 'session.urduConfirmed': language === 'ur', 'session.attemptNumber': n,
      'session.recordingStarted': true, 'session.startedAt': FieldValue.serverTimestamp(), 'session.updatedAt': FieldValue.serverTimestamp(), 'recording.timestamps': [], pending: FieldValue.delete() });
    return n;
  });
  return { attempt, questions };
});

exports.submitAssessment = onCall(MAILCALL, async (req) => {
  need(req, ['candidate']);
  const { segments, clips } = req.data || {};
  if (!segments || typeof segments !== 'object' || !clips || typeof clips !== 'object') throw U.bad('Invalid submission.');
  const uid = req.auth.uid, ref = db.doc(`assessments/${uid}`);
  const a = (await ref.get()).data(), st = a.session.status, att = a.session.attemptNumber;
  if (!['draft', 'pushed_back'].includes(st)) throw new HttpsError('failed-precondition', 'Already submitted.');
  const qids = (a.questions || []).map((q) => q.questionId), order = Object.fromEntries((a.questions || []).map((q) => [q.questionId, q.order]));
  const required = st === 'pushed_back' ? a.pushBack.questionIds : qids;
  for (const q of required) if (!segments[q]) throw U.bad(`Missing answer for ${q}.`);
  const entries = [], pending = new Set(), prefix = base(a, uid, att);
  for (const [q, s] of Object.entries(segments)) {
    if (!qids.includes(q) || !U.CLIP_RE.test(s.clip) || !(s.start >= 0) || !(s.end > s.start) || s.end > U.MAX_CLIP_SEC || s.end - s.start > U.MAX_ANSWER_SEC || !clips[s.clip])
      throw U.bad(`Invalid segment for ${q}.`);
    const clipPath = `${prefix}/${s.clip}`;
    entries.push({ questionId: q, order: order[q], startSec: +s.start.toFixed(2), endSec: +s.end.toFixed(2), nextClickedAtSec: +s.end.toFixed(2), clip: s.clip, attempt: att, clipPath });
    pending.add(clipPath);
  }
  for (const [clip, meta] of Object.entries(clips)) {          // integrity: every announced chunk really exists
    if (!U.CLIP_RE.test(clip) || !Number.isInteger(meta.chunks) || meta.chunks < 1 || meta.chunks > U.MAX_CHUNKS) throw U.bad('Invalid clip.');
    const [files] = await bucket().getFiles({ prefix: `${prefix}/${clip}/chunk_` });
    if (files.length !== meta.chunks) throw new HttpsError('failed-precondition', 'Some video parts have not finished uploading. Keep this page open and retry.');
  }
  const changed = new Set(Object.keys(segments));
  const timestamps = [...(a.recording?.timestamps || []).filter((t) => !changed.has(t.questionId)), ...entries].sort((x, y) => x.order - y.order);
  const main = entries.filter((e) => e.clip === 'main');
  await ref.update({ 'recording.timestamps': timestamps, ...(main.length ? { 'recording.storagePath': `${prefix}/main`, 'recording.durationSeconds': Math.max(...main.map((e) => e.endSec)) } : {}),
    'session.status': 'submitted', 'session.submittedAt': FieldValue.serverTimestamp(), 'session.updatedAt': FieldValue.serverTimestamp(), 'session.aiClaimedAt': FieldValue.delete(),
    pending: { clips: [...pending], qids: Object.keys(segments) }, version: FieldValue.increment(1) });
  await audit('submitted', uid, uid, { attempt: att });
  safeMail(a.candidate.email, 'We received your video assessment', { lines: [`Hello ${a.candidate.name}, your video assessment was submitted successfully.`, 'It will be reviewed by your evaluator. You will be emailed if anything else is needed.'] });
  return { ok: true };
});

// ---------- AI pipeline (idempotent: only one worker can claim a "submitted" record) ----------
exports.processSubmission = onDocumentUpdated({ document: 'assessments/{id}', region: REGION, memory: '2GiB', timeoutSeconds: 540, maxInstances: 5, secrets: [EMAIL_API_KEY] }, async (ev) => {
  const before = ev.data.before.data(), after = ev.data.after.data();
  if (before.session.status === 'submitted' || after.session.status !== 'submitted') return;
  const id = ev.params.id, ref = db.doc(`assessments/${id}`), evRef = db.doc(`assessments/${id}/evaluation/main`);
  const claimed = await db.runTransaction(async (t) => {
    const s = (await t.get(ref)).data(); if (s.session.status !== 'submitted' || s.session.aiClaimedAt) return false;
    t.update(ref, { 'session.aiClaimedAt': FieldValue.serverTimestamp() }); return true;
  });
  if (!claimed) return;
  const a = after, prior = (await evRef.get()).data() || {};
  const prevAi = prior.aiEvaluation || {}, prevHuman = prior.humanEvaluation || {};
  const requeued = new Set(a.pending?.qids || []);
  try {
    const clipInfo = {};
    for (const p of a.pending?.clips || []) {
      const { ext, contentType } = await composeClip(bucket(), p);
      try { await remux(bucket(), p, ext, contentType); } catch (e) { logger.warn('remux skipped', e.message); }
      clipInfo[clipKey(p)] = { ext, mime: contentType };
    }
    const clipsAll = { ...(a.recording?.clips || {}), ...clipInfo };
    await ref.update({ 'recording.clips': clipsAll, 'recording.mimeType': Object.values(clipInfo)[0]?.mime || a.recording?.mimeType || null });
    const rubric = (await db.doc(`rubrics/${a.rubricId}`).get()).data() || { questions: [] };
    const Q = Object.fromEntries(rubric.questions.map((q) => [q.questionId, q]));
    const tsMap = Object.fromEntries((a.recording.timestamps || []).map((t) => [t.questionId, t]));
    const scores = Object.fromEntries(Object.entries(prevAi.questionScores || {}).filter(([q]) => !requeued.has(q)));
    const manualLang = a.session.language === 'ur' || process.env.AI_ENABLED === 'false';
    let summary = '', valueHighlights = {}, fallbackReason = manualLang ? (a.session.language === 'ur' ? 'Participant answered in Urdu' : 'AI scoring disabled') : null;
    if (!manualLang) {
      const queue = [...requeued];
      const worker = async () => {
        for (let q; (q = queue.shift());) {
          const t = tsMap[q], info = clipsAll[clipKey(t.clipPath)];
          try { scores[q] = await scoreAnswer({ gsUri: `gs://${bucket().name}/${t.clipPath}/full.${info.ext}`, mime: info.mime, start: t.startSec, end: t.endSec, question: Q[q] || { questionId: q, prompt: '' } }); }
          catch (e) { logger.error('ai question failed', { q, err: e.message }); scores[q] = { needsManual: true, reason: 'Automatic scoring error', score: null, maxScore: 5 }; }
        }
      };
      await Promise.all([worker(), worker(), worker()]);
      const r = await summarize(scores, Q).catch(() => ({ summary: '', valueHighlights: {} }));
      summary = r.summary; valueHighlights = r.valueHighlights;
      const bad = Object.entries(scores).filter(([, s]) => s.needsManual);
      if (bad.length) fallbackReason = `Unclear or unscorable answers: ${bad.map(([q]) => q).join(', ')}`;
      else if (!summary) fallbackReason = 'Automatic summary could not be completed';
    }
    const manual = !!fallbackReason;
    const human = { status: 'pending_approval', assignedDepartment: a.candidate.department, reviewedByUid: prevHuman.reviewedByUid || null, reviewedByEmail: prevHuman.reviewedByEmail || null,
      finalSummary: prevHuman.finalSummary || '', manualSummaryRequired: manual,
      questionScores: Object.fromEntries(Object.entries(prevHuman.questionScores || {}).filter(([q]) => !requeued.has(q))), finalTotalScore: null,
      pushBackCount: prevHuman.pushBackCount || 0, pushBackReason: prevHuman.pushBackReason || '', pushBackHistory: prevHuman.pushBackHistory || [], approvedAt: null };
    const aiEval = { eligible: !manualLang, model: manualLang ? null : (process.env.AI_MODEL || 'gemini-2.5-flash'), summary: summary || prevAi.summary || '', valueHighlights: summary ? valueHighlights : (prevAi.valueHighlights || {}),
      questionScores: scores, totalScore: avgOf(scores), manualSummaryRequired: manual, fallbackReason, evaluatedAt: Timestamp.now() };
    await evRef.set({ aiEvaluation: aiEval, humanEvaluation: human, version: (prior.version || 0) + 1 });
    await ref.update({ 'session.status': manual ? 'needs_manual_review' : 'ai_graded', 'session.updatedAt': FieldValue.serverTimestamp(), pending: FieldValue.delete() });
    await notifyEvaluators(a.candidate.department, a.candidate.name, manual);
  } catch (e) {
    logger.error('processing failed', { id, err: e.message });                       // never leave a record stuck
    await evRef.set({ aiEvaluation: { eligible: false, manualSummaryRequired: true, fallbackReason: 'Automatic processing failed', questionScores: prevAi.questionScores || {}, summary: '', valueHighlights: {}, totalScore: null, evaluatedAt: Timestamp.now() },
      humanEvaluation: { ...prevHuman, status: 'pending_approval', assignedDepartment: a.candidate.department, manualSummaryRequired: true, finalSummary: prevHuman.finalSummary || '', questionScores: prevHuman.questionScores || {}, pushBackCount: prevHuman.pushBackCount || 0, pushBackHistory: prevHuman.pushBackHistory || [] },
      version: (prior.version || 0) + 1 }, { merge: false });
    await ref.update({ 'session.status': 'needs_manual_review', 'session.updatedAt': FieldValue.serverTimestamp() });
  }
});
async function notifyEvaluators(department, name, manual) {
  const es = await db.collection('evaluators').where('active', '==', true).where('departments', 'array-contains', department).get();
  await Promise.all(es.docs.map((d) => safeMail(d.data().email, 'New assessment ready for review', { lines: [`${name} (${department}) submitted a video assessment.`, manual ? 'It needs manual scoring and a written summary.' : 'AI scores are ready for your review and approval.'], link: appLink('staff', 'Sign in to review') })));
}

// ---------- evaluator ----------
exports.getPlaybackUrls = onCall(CALL, async (req) => {
  const s = await getAssessment(req.data?.assessmentId); const a = s.data();
  await staffFor(req, a);
  const urls = {};
  for (const t of a.recording?.timestamps || []) {
    const info = (a.recording.clips || {})[clipKey(t.clipPath)]; if (!info || urls[t.clipPath]) continue;
    const [url] = await bucket().file(`${t.clipPath}/full.${info.ext}`).getSignedUrl({ version: 'v4', action: 'read', expires: Date.now() + 20 * 60e3 });
    urls[t.clipPath] = url;
  }
  await audit('video_view', req.auth.uid, s.id);
  return { urls };
});

exports.saveReview = onCall(CALL, async (req) => {
  const { assessmentId, version, questionScores = {}, finalSummary = '' } = req.data || {};
  const s = await getAssessment(assessmentId); const a = s.data(); await staffFor(req, a);
  if (!AWAITING.includes(a.session.status)) throw new HttpsError('failed-precondition', 'This record is locked.');
  const qids = a.questions.map((q) => q.questionId), clean = {};
  for (const [q, f] of Object.entries(questionScores)) {
    if (!qids.includes(q) || !Number.isInteger(f.score) || f.score < 1 || f.score > 5) throw U.bad(`Invalid score for ${q}.`);
    clean[q] = { score: f.score, maxScore: 5, note: String(f.note || '').slice(0, 1500), quote: String(f.quote || '').slice(0, 300), quoteTime: String(f.quoteTime || '').slice(0, 8) };
  }
  const evRef = db.doc(`assessments/${assessmentId}/evaluation/main`);
  const v = await db.runTransaction(async (t) => {          // optimistic locking: refuse stale edits
    const r = await t.get(evRef); if ((r.data()?.version || 0) !== version) throw new HttpsError('aborted', 'Someone else changed this record. Reload.');
    t.set(evRef, { humanEvaluation: { questionScores: clean, finalSummary: String(finalSummary).slice(0, 3000), reviewedByUid: req.auth.uid, reviewedByEmail: req.auth.token.email || null } }, { merge: true });
    t.update(evRef, { version: version + 1 });
    return version + 1;
  });
  return { version: v };
});

exports.approveAssessment = onCall(CALL, async (req) => {
  const { assessmentId } = req.data || {};
  const s = await getAssessment(assessmentId); await staffFor(req, s.data());
  const evRef = db.doc(`assessments/${assessmentId}/evaluation/main`);
  await db.runTransaction(async (t) => {
    const cur = (await t.get(s.ref)).data(), r = (await t.get(evRef)).data() || {}, h = r.humanEvaluation || {};
    if (!AWAITING.includes(cur.session.status)) throw new HttpsError('failed-precondition', 'Already finalised.');
    const qids = cur.questions.map((q) => q.questionId), missing = qids.filter((q) => !Number.isInteger(h.questionScores?.[q]?.score));
    if (missing.length) throw U.bad(`Score every question first (missing: ${missing.join(', ')}).`);
    if (!h.finalSummary || h.finalSummary.trim().length < 20) throw U.bad('Write or confirm the summary before approving.');
    const plain = Object.fromEntries(Object.entries(h.questionScores).map(([q, f]) => [q, f.score]));
    const computed = U.computeSummary(plain);
    t.set(evRef, { humanEvaluation: { status: 'approved', finalTotalScore: avgOf(h.questionScores), approvedAt: Timestamp.now(), reviewedByUid: req.auth.uid, reviewedByEmail: req.auth.token.email || null }, computed }, { merge: true });
    t.update(s.ref, { 'session.status': 'approved', 'session.updatedAt': FieldValue.serverTimestamp(), safetyFlag: computed.flags.some((f) => f.startsWith('Safety')) });
  });
  await audit('approved', req.auth.uid, assessmentId);
  return { ok: true };
});

exports.pushBack = onCall(MAILCALL, async (req) => {
  const { assessmentId, questionIds, reason } = req.data || {};
  const s = await getAssessment(assessmentId); const a = s.data(); await staffFor(req, a);
  const text = U.text(reason, 'Feedback', { min: 10, max: 2000 });
  if (!Array.isArray(questionIds) || !questionIds.length || !questionIds.every((q) => a.questions.some((x) => x.questionId === q))) throw U.bad('Pick at least one question to redo.');
  const evRef = db.doc(`assessments/${assessmentId}/evaluation/main`);
  await db.runTransaction(async (t) => {
    const cur = (await t.get(s.ref)).data(); if (!AWAITING.includes(cur.session.status)) throw new HttpsError('failed-precondition', 'Only records awaiting review can be pushed back.');
    const n = (((await t.get(evRef)).data()?.humanEvaluation?.pushBackCount) || 0) + 1;
    t.update(s.ref, { 'session.status': 'pushed_back', 'session.attemptNumber': cur.session.attemptNumber + 1, 'session.updatedAt': FieldValue.serverTimestamp(), pushBack: { reason: text, questionIds, at: Timestamp.now(), count: n } });
    t.set(evRef, { humanEvaluation: { status: 'pushed_back', pushBackCount: n, pushBackReason: text,
      pushBackHistory: FieldValue.arrayUnion({ reason: text, questionIds, byUid: req.auth.uid, byEmail: req.auth.token.email || null, at: Timestamp.now() }) } }, { merge: true });
  });
  await safeMail(a.candidate.email, 'Your video assessment needs a revision', { lines: [`Your evaluator asked you to re-record: ${questionIds.join(', ')}.`, `Feedback: ${text}`], link: appLink('candidate', 'Open my assessment') });
  await audit('pushed_back', req.auth.uid, assessmentId, { questionIds });
  return { ok: true };
});

// ---------- admin ----------
exports.createEvaluator = onCall(MAILCALL, async (req) => {
  need(req, ['admin']);
  const email = U.normEmail(req.data?.email), name = U.text(req.data?.name, 'Name', { min: 2, max: 80 });
  if (!U.EMAIL_RE.test(email)) throw U.bad('Invalid email.');
  if (domains().length && !domains().includes(email.split('@')[1])) throw U.bad('Email domain is not allowed.');
  const cfg = (await db.doc('config/public').get()).data()?.departments || [];
  const deps = req.data?.departments;
  if (!Array.isArray(deps) || !deps.length || !deps.every((d) => cfg.includes(d))) throw U.bad('Pick valid departments.');
  const user = await auth.createUser({ email, displayName: name, password: crypto.randomBytes(24).toString('base64url'), emailVerified: true });
  await auth.setCustomUserClaims(user.uid, { role: 'evaluator', departments: deps });
  await db.doc(`evaluators/${user.uid}`).set({ email, name, departments: deps, active: true, createdAt: FieldValue.serverTimestamp(), createdBy: req.auth.uid });
  const link = await auth.generatePasswordResetLink(email, { url: (process.env.APP_URL || '') });
  await sendMail(email, 'Your evaluator account', { lines: ['An administrator created an evaluator account for you.', 'Use the single-use button below to set your password.'], link: { label: 'Set my password', url: link } });
  await audit('evaluator_created', req.auth.uid, user.uid);
  return { uid: user.uid };
});

exports.setEvaluatorActive = onCall(CALL, async (req) => {
  need(req, ['admin']);
  const { uid, active } = req.data || {};
  if (typeof uid !== 'string' || typeof active !== 'boolean') throw U.bad('Invalid request.');
  const ref = db.doc(`evaluators/${uid}`); if (!(await ref.get()).exists) throw new HttpsError('not-found', 'No such evaluator.');
  await auth.updateUser(uid, { disabled: !active });
  if (!active) await auth.revokeRefreshTokens(uid);
  await ref.update({ active });
  await audit(active ? 'evaluator_enabled' : 'evaluator_deactivated', req.auth.uid, uid);
  return { ok: true };
});

// Admin edits question wording, timing and visibility. Scoring guides and capability/value tags are changed by re-seeding a new rubric version.
exports.saveRubric = onCall(CALL, async (req) => {
  need(req, ['admin']);
  const { rubricId, questions } = req.data || {};
  if (typeof rubricId !== 'string' || !Array.isArray(questions)) throw U.bad('Invalid request.');
  const ref = db.doc(`rubrics/${rubricId}`);
  await db.runTransaction(async (t) => {
    const s = await t.get(ref); if (!s.exists) throw new HttpsError('not-found', 'Rubric not found.');
    const edits = Object.fromEntries(questions.map((q) => [q.questionId, q]));
    const next = s.data().questions.map((q) => { const e = edits[q.questionId]; if (!e) return q;
      const secs = Number(e.recommendedSeconds); if (!Number.isInteger(secs) || secs < 30 || secs > 600) throw U.bad(`Seconds for ${q.questionId} must be 30-600.`);
      return { ...q, prompt: U.text(e.prompt, 'Prompt', { min: 10, max: 1000 }), recommendedSeconds: secs, active: e.active !== false }; });
    t.update(ref, { questions: next, updatedAt: FieldValue.serverTimestamp() });
  });
  await audit('rubric_updated', req.auth.uid, rubricId);
  return { ok: true };
});

// CSV for admins (all departments) and evaluators (own departments): summaries, timestamps, evaluator notes, approved scores.
const csvCell = (v) => { let s = String(v ?? ''); if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; return `"${s.replace(/"/g, '""')}"`; };  // blocks CSV/Excel formula injection
const mmss = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
exports.exportReport = onCall({ ...CALL, timeoutSeconds: 120 }, async (req) => {
  await staffFor(req);
  const isAdmin = req.auth.token.role === 'admin';
  const deps = isAdmin ? (req.data?.department ? [String(req.data.department)] : null) : (req.auth.token.departments || []).filter((d) => !req.data?.department || d === req.data.department);
  if (deps && !deps.length) throw new HttpsError('permission-denied', 'Outside your departments.');
  let q = db.collection('assessments'); if (deps) q = q.where('candidate.department', 'in', deps.slice(0, 30));
  const snap = await q.limit(1000).get();
  const evs = []; for (let i = 0; i < snap.docs.length; i += 300) evs.push(...await db.getAll(...snap.docs.slice(i, i + 300).map((d) => db.doc(`assessments/${d.id}/evaluation/main`))));
  const qids = [...new Set(snap.docs.flatMap((d) => (d.data().questions || []).map((x) => x.questionId)))].sort();
  const head = ['Employee ID', 'Name', 'Designation', 'Department', 'Email', 'Status', 'Language', 'Submitted', 'Approved', 'Final total (of 5)', 'Safety flag', 'Final summary', 'Evaluator', ...qids.map((x) => `Score ${x}`), 'Answer timestamps', 'Evaluator notes', 'Push-backs'];
  const lines = [head.map(csvCell).join(',')];
  snap.docs.forEach((d, i) => {
    const a = d.data(), e = evs[i].data() || {}, h = e.humanEvaluation || {}, ok = a.session.status === 'approved';
    lines.push([a.candidate.employeeId, a.candidate.name, a.candidate.designation, a.candidate.department, a.candidate.email, a.session.status, a.session.language,
      a.session.submittedAt?.toDate().toISOString(), h.approvedAt?.toDate().toISOString(), ok ? h.finalTotalScore : '', a.safetyFlag ? 'YES' : '', ok ? h.finalSummary : '', ok ? h.reviewedByEmail : '',
      ...qids.map((x) => (ok ? h.questionScores?.[x]?.score : '')), (a.recording?.timestamps || []).map((t) => `${t.questionId} ${mmss(t.startSec)}-${mmss(t.endSec)}`).join('; '),
      ok ? Object.entries(h.questionScores || {}).map(([x, f]) => `${x}: ${f.note || ''}`).join(' | ') : '', h.pushBackCount || 0].map(csvCell).join(','));
  });
  await audit('export', req.auth.uid, 'report', { rows: snap.size });
  return { csv: lines.join('\n') };
});

// ---------- ops ----------
exports.health = onRequest({ region: REGION, cors: false, maxInstances: 2 }, async (_req, res) => {
  try { await db.doc('config/public').get(); res.status(200).json({ ok: true }); } catch { res.status(503).json({ ok: false }); }
});

exports.housekeeping = onSchedule({ region: REGION, schedule: 'every 24 hours', timeZone: 'Asia/Karachi' }, async () => {
  const now = Timestamp.now();
  for (const col of ['otps', 'rateLimits']) {
    const old = await db.collection(col).where('expireAt', '<', now).limit(400).get();
    const b = db.batch(); old.docs.forEach((d) => b.delete(d.ref)); await b.commit();
  }
  const sub = await db.collection('assessments').where('session.status', '==', 'submitted').get();   // crashed workers: send to manual review
  let stuck = 0;
  for (const d of sub.docs) { const c = d.data().session.aiClaimedAt; if (c && c.toMillis() < Date.now() - 30 * 60e3) { stuck++; await d.ref.update({ 'session.status': 'needs_manual_review' }); } }
  const cutoff = Timestamp.fromMillis(Date.now() - 7 * 864e5);
  const stale = await db.collection('assessments').where('session.status', '==', 'draft').where('session.startedAt', '<', cutoff).limit(100).get();
  for (const d of stale.docs) {                                                                  // abandoned recordings
    const a = d.data(); await bucket().deleteFiles({ prefix: `${base(a, d.id, a.session.attemptNumber)}/` });
    await d.ref.update({ 'session.recordingStarted': false, 'session.startedAt': null, 'recording.timestamps': [] });
  }
  logger.info('housekeeping done', { stuck, stale: stale.size });
});
