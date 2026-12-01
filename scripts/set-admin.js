// Usage: GOOGLE_APPLICATION_CREDENTIALS=key.json node scripts/set-admin.js fir-desk-b6476 admin@company.com
// Creates (or promotes) the FIRST administrator. Run locally, once. Then delete the key file.
const admin = require('../functions/node_modules/firebase-admin');
const crypto = require('crypto');
const [project, email] = process.argv.slice(2);
if (!project || !email) { console.error('usage: node scripts/set-admin.js fir-desk-b6476 <email>'); process.exit(1); }
admin.initializeApp({ projectId: project });
(async () => {
  let u; try { u = await admin.auth().getUserByEmail(email); } catch { u = await admin.auth().createUser({ email, emailVerified: true, password: crypto.randomBytes(24).toString('base64url') }); }
  await admin.auth().setCustomUserClaims(u.uid, { role: 'admin' });
  console.log('Admin set. Send the reset link to the admin:', await admin.auth().generatePasswordResetLink(email));
})();
