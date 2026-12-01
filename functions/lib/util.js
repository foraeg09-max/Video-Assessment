'use strict';
const crypto = require('crypto');
const { HttpsError } = require('firebase-functions/v2/https');

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const normEmail = (e) => String(e || '').trim().toLowerCase();
const EMAIL_RE = /^[a-z0-9._%+-]{1,64}@[a-z0-9.-]{1,190}\.[a-z]{2,}$/;
const QID_RE = /^[A-Z][0-9]$/;
const CLIP_RE = /^(main|rr_[A-Z][0-9]_[0-9]{1,2})$/;
const MAX_CLIP_SEC = 3600, MAX_ANSWER_SEC = 900, MAX_CHUNKS = 400;

function text(v, name, { min = 1, max = 100 } = {}) {
  if (typeof v !== 'string') throw new HttpsError('invalid-argument', `${name} is required.`);
  const t = v.normalize('NFC').replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim();
  if (t.length < min || t.length > max) throw new HttpsError('invalid-argument', `${name} must be ${min}-${max} characters.`);
  return t;
}
const bad = (m) => new HttpsError('invalid-argument', m);
const candidateUid = (email) => 'c_' + sha(normEmail(email)).slice(0, 32);
const safeEq = (a, b) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function retry(fn, tries = 4, base = 800) {
  let last;
  for (let i = 0; i < tries; i++) {
    try { return await fn(); } catch (e) { last = e; if (e.noRetry) throw e; await sleep(base * 2 ** i + Math.random() * 300); }
  }
  throw last;
}

// Rubric Sheet 2 / Sheet 3 mappings (from the Video QA Rubric and Scoring Template).
const VALUES = { 'Safety': ['S1', 'S2'], 'Accountability & Ownership': ['A1', 'A2'], 'Leadership': ['L1', 'L2'],
  'Team Work': ['T1', 'T2'], 'Open Communication': ['O1', 'O2'], 'Continuous Improvement': ['C1', 'C2'] };
const AREAS = { 'Business judgment and decisions (J)': ['S1', 'S2', 'L1', 'C1', 'C2', 'I2'],
  'Competing priorities and trade-offs (T)': ['S1', 'L1', 'T1', 'I1'],
  'Influence and cross-functional working (I)': ['A2', 'L1', 'L2', 'T1', 'T2', 'O2'],
  'Ownership of decisions and consequences (O)': ['S2', 'A1', 'A2', 'O2', 'C1', 'I1'],
  'Response to feedback, uncertainty, change (F)': ['A1', 'O1', 'C2', 'I2'] };
const avg = (ids, s) => { const v = ids.map((i) => s[i]).filter((n) => Number.isInteger(n)); return v.length ? +(v.reduce((a, b) => a + b, 0) / v.length).toFixed(2) : null; };
function computeSummary(final) {
  const values = {}, areas = {}, flags = [];
  for (const [k, ids] of Object.entries(VALUES)) {
    const sc = ids.map((i) => final[i]).filter(Number.isInteger);
    values[k] = { avg: avg(ids, final), gap2plus: sc.length === 2 && Math.abs(sc[0] - sc[1]) >= 2 };
    if (values[k].gap2plus) flags.push(`Gap of 2+ within ${k}`);
  }
  for (const [k, ids] of Object.entries(AREAS)) areas[k] = avg(ids, final);
  if (final.S1 === 1 || final.S2 === 1) flags.push('Safety question scored 1 - review required regardless of average');
  return { values, areas, flags };
}
module.exports = { sha, normEmail, EMAIL_RE, QID_RE, CLIP_RE, MAX_CLIP_SEC, MAX_ANSWER_SEC, MAX_CHUNKS,
  text, bad, candidateUid, safeEq, sleep, retry, VALUES, computeSummary };
