# Setup: Firebase + GitHub (about 90 minutes the first time)

You need: a Google account, a GitHub account, Node 20, Git, and `npm i -g firebase-tools`.
Firebase must be on the **Blaze (pay-as-you-go)** plan: Cloud Functions and Vertex AI need it. Set a budget alert at once (step 11).

## 1. GitHub
1. Create a **private** repo (e.g. `video-assessment`). Unzip this project into it and push to `main`.
2. Repo **Settings > Branches**: protect `main` (require pull request, require the "CI" check, no force-push).
3. **Settings > Code security**: enable Dependabot alerts, secret scanning and **push protection**.
4. **Settings > Environments**: create `production` and add yourself as a required reviewer (manual gate before each backend deploy).
5. **Settings > Pages > Build and deployment > Source: GitHub Actions.** Your site will be `https://YOUR-GH-USER.github.io/YOUR-REPO/`. Note this URL; it is `APP_URL` below, and `https://YOUR-GH-USER.github.io` (no path) is the allowed origin.

## 2. Firebase project
1. console.firebase.google.com > Add project. Upgrade to Blaze.
2. **Build > Authentication > Get started > Email/Password: enable.** (Candidates never use this: they get a custom token after the emailed code.)
3. **Firestore Database > Create** in production mode, location `asia-south1` (Mumbai, closest to Karachi).
4. **Storage > Get started**, same location.
5. **Authentication > Settings > Authorized domains: add `YOUR-GH-USER.github.io`** (needed for password-reset links and sign-in from GitHub Pages).
6. **Project settings > Your apps > Web app (</>)**: register, copy the config values into `web/.env` (copy `web/.env.example`).
7. Edit `.firebaserc` with your project ID.

## 3. Email (OTP codes, receipts, review alerts, push-back notices)
Emails are sent only from Cloud Functions, using a provider API key held in Secret Manager. The code is written for **SendGrid** (v3 API); another provider means changing one function (`sendRaw` in `functions/lib/mail.js`).
1. Create the provider account and **authenticate your sending domain**: add the SPF and DKIM DNS records it gives you, and publish a DMARC record (start with `v=DMARC1; p=none; rua=mailto:you@yourcompany.com`, move to `quarantine` once reports look clean).
2. Create an API key with **Mail Send** permission only.
3. Store it: `firebase functions:secrets:set EMAIL_API_KEY`. Set `EMAIL_FROM` (an address on the authenticated domain) in `functions/.env`.
Emails use escaped templates and never contain video links; they only link to the app, where sign-in is required.

## 4. App Check (blocks scripts and bots that are not your real site)
1. Google Cloud console > reCAPTCHA Enterprise > create a **website** key for your hosting domain(s). Put it in `VITE_RECAPTCHA_ENTERPRISE_KEY`.
2. Add `YOUR-GH-USER.github.io` as an allowed domain on that key. Firebase console > App Check > register your web app with reCAPTCHA Enterprise.
3. After you have tested login once, press **Enforce** for Firestore and Storage. (Functions already enforce it in code.)
4. Local development: run the site once, copy the debug token from the browser console, add it under App Check > Manage debug tokens.

## 5. Configuration and secrets
```bash
cp functions/.env.example functions/.env      # set ALLOWED_EMAIL_DOMAINS, APP_URL, ALLOWED_ORIGINS
openssl rand -hex 32 | firebase functions:secrets:set OTP_PEPPER    # paste when asked; never commit it
```
`ALLOWED_ORIGINS` must be exactly your GitHub Pages origin. `ALLOWED_EMAIL_DOMAINS` is the official-email allow-list: only those domains can request a code or become evaluators.

## 6. Google Cloud permissions (one-time)
Replace `fir-desk-b6476` and `PROJECT_NUMBER` (Project settings). Cloud Functions v2 runs as the default compute service account.
```bash
gcloud config set project fir-desk-b6476
gcloud services enable aiplatform.googleapis.com iamcredentials.googleapis.com secretmanager.googleapis.com
SA=PROJECT_NUMBER-compute@developer.gserviceaccount.com
gcloud projects add-iam-policy-binding fir-desk-b6476 --member=serviceAccount:$SA --role=roles/aiplatform.user
gcloud iam service-accounts add-iam-policy-binding $SA --member=serviceAccount:$SA --role=roles/iam.serviceAccountTokenCreator   # signed playback URLs
```
Check the Gemini model named in `AI_MODEL` is available in `AI_LOCATION` (Vertex AI > Model Garden). Model names change; update the variable, not the code.

## 7. First deploy (backend from your laptop; frontend from GitHub)
```bash
npm ci --prefix functions
firebase deploy --only firestore,storage,functions       # rules, indexes, functions
gcloud storage buckets update gs://fir-desk-b6476.firebasestorage.app --lifecycle-file=storage-lifecycle.json   # 365-day video retention; match your HR policy
```
Then add the **Actions secrets** (GitHub > Settings > Secrets and variables > Actions > Secrets): `VITE_FIREBASE_API_KEY`, `VITE_FIREBASE_AUTH_DOMAIN`, `VITE_FIREBASE_fir-desk-b6476`, `VITE_FIREBASE_STORAGE_BUCKET`, `VITE_FIREBASE_APP_ID`, `VITE_RECAPTCHA_ENTERPRISE_KEY`, and push to `main`. The **Deploy frontend to GitHub Pages** workflow builds and publishes the site. These Firebase web values identify your project and end up in the public JavaScript by design; your protection is the rules, App Check and the functions, not hiding them.
If a function asks for an index, click the link in the log.

## 8. Load your data and create the first administrator
```bash
gcloud auth application-default login            # uses your login; no key file to leak
node scripts/seed.js fir-desk-b6476 "Engineering,Operations,HSE,Finance"        # your department names
node scripts/set-admin.js fir-desk-b6476 you@yourcompany.com                     # prints a password-set link
```
`seed.js` loads rubric `cohort-4-leadership-v1` (14 questions, 1/3/5 scoring guides, capability and value tags, cohort size 119) parsed from `Video_QA_Rubric_and_Scoring_Template`. **Re-running it overwrites admin edits to the rubric.** To release a new rubric version, change `rubricId` in `scripts/rubric.json` and set `active` on one rubric only.
Open `https://YOUR-GH-USER.github.io/YOUR-REPO/#staff`, sign in, and use **Evaluators** to add evaluators (they receive a single-use password link).

## 9. Backend auto-deploy from GitHub (no passwords or keys stored in GitHub)
```bash
gcloud iam workload-identity-pools create github --location=global
gcloud iam workload-identity-pools providers create-oidc repo --location=global --workload-identity-pool=github \
  --issuer-uri=https://token.actions.githubusercontent.com \
  --attribute-mapping=google.subject=assertion.sub,attribute.repository=assertion.repository \
  --attribute-condition="assertion.repository=='YOUR_GH_USER/video-assessment'"
gcloud iam service-accounts create gh-deployer
DEP=gh-deployer@fir-desk-b6476.iam.gserviceaccount.com
for R in roles/firebase.admin roles/cloudfunctions.admin roles/run.admin roles/iam.serviceAccountUser roles/secretmanager.viewer; do
  gcloud projects add-iam-policy-binding fir-desk-b6476 --member=serviceAccount:$DEP --role=$R; done
gcloud iam service-accounts add-iam-policy-binding $DEP --role=roles/iam.workloadIdentityUser \
  --member="principalSet://iam.googleapis.com/projects/PROJECT_NUMBER/locations/global/workloadIdentityPools/github/attribute.repository/YOUR_GH_USER/video-assessment"
```
In GitHub > Settings > Secrets and variables > Actions > **Variables** add: `WIF_PROVIDER` (`projects/PROJECT_NUMBER/locations/global/workloadIdentityPools/github/providers/repo`), `DEPLOY_SA`, `FIREBASE_fir-desk-b6476`, `ALLOWED_EMAIL_DOMAINS`, `ALLOWED_ORIGINS`, `APP_URL`, `EMAIL_FROM`, `EMAIL_FROM_NAME`, `AI_MODEL`, `AI_LOCATION`.
From now on: open a pull request, CI runs, merge; the frontend publishes to Pages, and backend changes wait at the `production` approval gate, then deploy.
**Rollback:** frontend: re-run the Pages workflow on the previous commit. Backend: redeploy the previous commit (or `gcloud run services update-traffic ... --to-revisions`).

## 10. Staff sign-in hardening (do this before go-live)
Firebase console > Authentication > Settings: upgrade to Identity Platform and turn on **TOTP multi-factor**; add a password policy (12+ chars) and
restrict sign-up (**Settings > User actions: disable "Enable create (sign-up)"**). Note: this build does not include an in-app MFA enrolment screen; enrol via the Firebase/Identity Platform flow or add it as a follow-up.

## 11. Backups, monitoring, cost
```bash
gcloud firestore databases update --database='(default)' --enable-pitr                       # 7-day point-in-time recovery
gcloud firestore backups schedules create --database='(default)' --recurrence=daily --retention=14w
```
Cloud console > Billing > Budgets: alert at 50/90/100% of a monthly cap. Monitoring > Alerting: error-rate on functions, 5xx on `health`,
and a log-based alert on `severity>=ERROR` with `processing failed`. Uptime check on the `health` function URL (shown after deploy).

## 12. Local testing
```bash
firebase emulators:start      # then set VITE_USE_EMULATORS=1 in web/.env; run the site with: npm run dev --prefix web
cd tests && npm i && cd .. && firebase emulators:exec --only firestore,storage --project demo-rules "npm test --prefix tests"
```

## Honest limits of this build
- I could not run it against a live Firebase project or install packages in my sandbox. I syntax-checked every file and parsed your rubric into the seed data. Expect to fix small things on first deploy; use the emulator first.
- A browser crash mid-recording cannot resume the same recording (uploaded parts are kept safe, but the candidate restarts). Chunked upload protects against lost Wi-Fi, not against a closed tab.
- GitHub Pages cannot send HTTP security headers, so the content security policy is set in the page itself and clickjacking is blocked by script. A custom header-capable front (Cloudflare, or Firebase Hosting) would be stronger.
- Cohort "Not started" counts people who signed in but have not begun recording. People who never signed in are shown only as a total (119 minus signed-in), because there is no roster of the 119 yet.
- Safari records MP4 and Chrome/Edge/Firefox record WebM; test both on a real iPhone before launch.
- Your scope has one evaluator approving. The rubric template describes two independent assessors plus a third rater; that is not built.
- Gemini on Vertex AI runs in `AI_LOCATION` (default US), so the audio of answers leaves Pakistan. Check this against your data-protection policy; choose another region or switch AI off with `AI_ENABLED=false` (everything routes to manual scoring).
- AI scores are a draft. A human always approves, and the app never shows AI scores to candidates.

## Your project: fir-desk-b6476
- `.firebaserc`, `web/.env.example` and every command above already use `fir-desk-b6476`.
- Check the storage bucket name in Firebase Console > Storage. New projects end in `.firebasestorage.app`, older ones in `.appspot.com`; use whichever you see.
- **Do not commit or upload an Admin SDK key file.** Nothing here needs one: local scripts use `gcloud auth application-default login`, and GitHub deploys use keyless Workload Identity Federation (step 9). `.gitignore` already blocks `*adminsdk*` style key files.
