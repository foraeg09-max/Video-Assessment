# AI-Assisted Video Assessment Platform

Candidates record one continuous video with timestamped questions; AI transcribes and drafts scores against the rubric; evaluators review, adjust, approve or push back; administrators manage evaluators, questions and reports.

Stack: GitHub Pages (frontend), Firebase Auth (staff), Firestore, Storage, Cloud Functions v2 (Node 20, server-side email), Vertex AI Gemini, App Check, GitHub Actions.

- Setup: `docs/SETUP.md`
- Security and reliability map: `docs/SECURITY.md`
- Rubric data: `scripts/rubric.json` (versioned rubric parsed from the Video QA Rubric template), loaded by `scripts/seed.js`
