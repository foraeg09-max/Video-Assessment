// Run: cd tests && npm i && firebase emulators:exec --only firestore,storage "npm test"   (from repo root, with emulators configured)
const { test, before, after } = require('node:test');
const { initializeTestEnvironment, assertFails, assertSucceeds } = require('@firebase/rules-unit-testing');
const fs = require('fs');
let env;
before(async () => {
  env = await initializeTestEnvironment({ projectId: 'demo-rules',
    firestore: { rules: fs.readFileSync('../firestore.rules', 'utf8'), host: '127.0.0.1', port: 8080 },
    storage: { rules: fs.readFileSync('../storage.rules', 'utf8'), host: '127.0.0.1', port: 9199 } });
  await env.withSecurityRulesDisabled(async (c) => {
    const db = c.firestore();
    await db.doc('assessments/c_a').set({ candidate: { department: 'ops', deptSlug: 'ops' }, session: { status: 'draft', attemptNumber: 1 } });
    await db.doc('assessments/c_a/evaluation/main').set({ aiEvaluation: { summary: 'secret' } });
    await db.doc('assessments/c_b').set({ candidate: { department: 'hr', deptSlug: 'hr' }, session: { status: 'draft', attemptNumber: 1 } });
    await db.doc('rubrics/r1').set({ questions: [] });
  });
});
after(() => env.cleanup());
const cand = (uid) => env.authenticatedContext(uid, { role: 'candidate' });

test('candidate reads own assessment but not others', async () => {
  await assertSucceeds(cand('c_a').firestore().doc('assessments/c_a').get());
  await assertFails(cand('c_a').firestore().doc('assessments/c_b').get());
});
test('candidate cannot read AI review, rubrics, or write anything', async () => {
  const db = cand('c_a').firestore();
  await assertFails(db.doc('assessments/c_a/evaluation/main').get());
  await assertFails(db.doc('rubrics/r1').get());
  await assertFails(db.doc('assessments/c_a').update({ 'session.status': 'approved' }));
});
test('anonymous gets nothing except public config', async () => {
  const db = env.unauthenticatedContext().firestore();
  await assertFails(db.doc('assessments/c_a').get());
  await assertFails(db.doc('rubrics/r1').get());
});
test('evaluator is limited to own departments', async () => {
  const db = env.authenticatedContext('e1', { role: 'evaluator', departments: ['ops'] }).firestore();
  await assertSucceeds(db.doc('assessments/c_a').get());
  await assertSucceeds(db.doc('assessments/c_a/evaluation/main').get());
  await assertFails(db.doc('assessments/c_b').get());
  await assertFails(db.doc('assessments/c_a').update({ 'session.status': 'approved' }));
});
test('candidate role cannot self-promote via a forged client write', async () => {
  await assertFails(cand('c_a').firestore().doc('evaluators/c_a').set({ active: true }));
});
test('storage: only own folder, only while editable, no overwrite or read', async () => {
  const blob = Buffer.from('x');
  const meta = { contentType: 'video/webm' };
  const mine = cand('c_a').storage().ref('assessments/ops/c_a/a1/main/chunk_000001.webm');
  await assertSucceeds(mine.put(blob, meta));
  await assertFails(mine.put(blob, meta));                                              // overwrite
  await assertFails(mine.getDownloadURL());                                              // read
  await assertFails(cand('c_a').storage().ref('assessments/hr/c_b/a1/main/chunk_000001.webm').put(blob, meta));
  await assertFails(cand('c_a').storage().ref('assessments/hr/c_a/a1/main/chunk_000001.webm').put(blob, meta));   // wrong department folder
  await assertFails(cand('c_a').storage().ref('assessments/ops/c_a/a1/main/evil.exe').put(blob, { contentType: 'application/x-msdownload' }));
  await assertFails(cand('c_a').storage().ref('assessments/ops/c_a/a9/main/chunk_000001.webm').put(blob, meta));   // wrong attempt
});
