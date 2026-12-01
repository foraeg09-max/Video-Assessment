// Usage: node scripts/seed.js fir-desk-b6476 "Dept A,Dept B,Dept C"   (after: gcloud auth application-default login)
// Loads the versioned rubric (parsed from Video_QA_Rubric_and_Scoring_Template) and the department list. Safe to re-run.
const admin = require('../functions/node_modules/firebase-admin');
const rubric = require('./rubric.json');
const [project, deptCsv] = process.argv.slice(2);
if (!project || !deptCsv) { console.error('usage: node scripts/seed.js fir-desk-b6476 "Dept A,Dept B"'); process.exit(1); }
admin.initializeApp({ projectId: project });
const db = admin.firestore(), { FieldValue } = admin.firestore;
(async () => {
  const ref = db.doc(`rubrics/${rubric.rubricId}`), exists = (await ref.get()).exists;
  await ref.set({ ...rubric, ...(exists ? {} : { createdAt: FieldValue.serverTimestamp() }), updatedAt: FieldValue.serverTimestamp() }, { merge: false });
  await db.doc('config/public').set({ departments: deptCsv.split(',').map((s) => s.trim()).filter(Boolean) });
  console.log(`Seeded rubric ${rubric.rubricId} (${rubric.questions.length} questions, cohort ${rubric.targetCohortSize}) and departments.`);
})();
