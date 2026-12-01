# Security and reliability map

How each item on your "Who's gonna tell vibe coders about..." list (1 to 111) is handled.
**Built** = in this code. **Console** = you switch it on (SETUP.md). **N/A** = managed by Google or not needed for this design.

## Threats this design is built against
| Threat | Defence |
|---|---|
| Impersonating a colleague (knows ID + email) | Emailed 6-digit code: HMAC-hashed with a secret pepper, 10-minute expiry, single use, 5 tries, per-email and per-IP rate limits, official-domain allow-list |
| Candidate forging scores or status | Clients have **no** Firestore write access (evaluators and admins too: every change is a checked function call); all changes run in Cloud Functions that check role, state and input |
| Candidate reading AI scores, rubric or others' data | AI output lives in a staff-only subcollection; rules tested in `tests/rules.test.js` |
| Evaluator seeing another department | Department claim checked in rules **and** in every function; deactivation checked live, tokens revoked |
| Overwriting or deleting evidence | Storage rules allow create only (no update, delete or read); approved records are locked |
| Malicious uploads | Only `video/webm|mp4`, under 20 MB per part, fixed path pattern, own folder, only while status is draft or pushed back |
| Prompt injection by speaking to the AI | Spoken content treated as data; model told never to obey it; injection flag forces human scoring; score range clamped server-side |
| Email abuse or phishing look-alikes | Mail sent only server-side with a Secret Manager key; authenticated domain (SPF/DKIM/DMARC); escaped templates; no media links; OTP resend limits |
| Scripted abuse and bots | App Check on all functions, rate limits, `maxInstances` caps |
| XSS | UI never uses `innerHTML`; user text becomes text nodes; strict CSP with no inline script or style |
| CSV formula injection in exports | Cells starting with `= + - @` are neutralised |
| Stolen video links | No public URLs; staff get 20-minute signed URLs, each view audit-logged |
| Lost evidence or sabotage | Audit log (admin read-only), PITR + daily backups, 365-day lifecycle |

## Your 111-item list
| # | Items | Status and how |
|---|---|---|
| 1 | Rate limiting | Built: `hit()` limiter on OTP request/verify (email, IP, cooldown) |
| 2-3 | Caching, load balancing | Built/N/A: GitHub Pages CDN serves content-hashed assets; Cloud Run balances functions |
| 4-5 | Reverse proxy, API gateway | N/A: GitHub Pages is the edge; callable functions sit behind App Check, origin allow-list and role checks |
| 6 | CI/CD | Built: `ci.yml`, `pages.yml` (frontend), `backend.yml` (rules, functions, approval gate), CodeQL, Dependabot |
| 7-9 | Docker, Kubernetes, service discovery | N/A: serverless containers run by Google |
| 10 | Circuit breakers | Built: any AI failure drops that answer (or the whole record) to manual scoring instead of retrying forever |
| 11 | Timeouts | Built: function timeouts, ffmpeg timeout |
| 12-13 | Retries, exponential backoff | Built: `Uploader` (8 tries, jitter) and server `retry()` for AI calls |
| 14 | Idempotency | Built: AI worker claims `submitted` in a transaction; OTP single-use; submit refused unless draft/pushed back |
| 15-19 | Queues, pub/sub, event-driven, distributed transactions, saga | Built/N/A: event-driven via Firestore trigger and an explicit status state machine; no distributed transaction exists to need a saga |
| 20 | Dead letter queues | Partly: failures end as `pending_review` + "score manually"; daily sweeper rescues stuck records. No true DLQ |
| 21 | Cron jobs | Built: `housekeeping` (daily) |
| 22-24 | WebSockets, long polling, SSE | N/A: not used |
| 25-27 | Indexing, query optimisation, N+1 | Built: `firestore.indexes.json`; CSV export batches reads with `getAll` |
| 28-32 | Connection pooling, read replicas, sharding, partitioning, replication | N/A: Firestore manages these |
| 33-35 | Leader election, CAP, eventual consistency | N/A: Firestore is strongly consistent per document |
| 36-40 | Optimistic/pessimistic locking, distributed locks, race conditions, deadlocks | Built: review `version` check (optimistic); transactions guard status changes; no locks held, so no deadlocks |
| 41-43 | Memory leaks, GC, thread safety | Mostly N/A. Temp files removed in `finally`; Node is single-threaded. Minor: browser object URLs are not revoked until tab close |
| 44 | Backpressure | Built: 2 parallel uploads, queue, AI concurrency 3, `maxInstances` |
| 45-47 | Autoscaling, horizontal, vertical | Built/N/A: Cloud Run autoscaling; memory set to 2 GiB for video work |
| 48-50 | CDN, edge caching, invalidation | Built: GitHub Pages CDN; filenames are content-hashed so no invalidation needed |
| 51 | Feature flags | Partly: `AI_ENABLED` env and per-question `active`. No flag service |
| 52-55 | Blue-green, canary, rolling, rollbacks | Rollback: re-run Pages on an earlier commit; Cloud Run revisions for functions. No canary or traffic splitting |
| 56-57 | Health checks, probes | Built: `/health` function; Cloud Run does liveness/readiness |
| 58-62 | Monitoring, logging, tracing, metrics, alerts | Built: structured logging, no OTP or raw email in logs. Console: alert policies and uptime check (SETUP step 11) |
| 63-65 | SLOs, SLIs, error budgets | Console: suggested targets: 99.5% successful uploads, 95% of submissions processed under 15 min, OTP email delivered under 60 s |
| 66 | Observability | Built: audit log + logs. Console: Cloud Monitoring dashboards |
| 67 | Secrets management | Built: Secret Manager (`OTP_PEPPER`); `.env` holds non-secrets only; gitleaks in CI |
| 68 | IAM | Console: least-privilege roles in SETUP steps 6 and 9; custom claims for app roles |
| 69 | OAuth | N/A for now: Firebase Auth issues the tokens. Add Google/Microsoft SSO for staff later if wanted |
| 70 | JWT rotation | Built/N/A: Firebase ID tokens last 1 h and refresh automatically; deactivation revokes refresh tokens |
| 71, 73 | TLS, encryption in transit | Built/N/A: Pages enforces HTTPS (enable "Enforce HTTPS"); `upgrade-insecure-requests` in CSP. You cannot set an HSTS header on Pages |
| 72 | Encryption at rest | Built/N/A: Google encrypts Firestore and Storage with AES-256 by default. Optional: customer-managed keys (CMEK) |
| 74 | WAF | Console/optional: Cloud Armor needs a load balancer in front. Current layers: App Check, rate limits, rules, CSP |
| 75 | DDoS protection | Built/N/A: Google's edge absorbs network floods; `maxInstances` and a budget cap limit cost-based abuse |
| 76 | CORS | Built: callable functions only accept your GitHub Pages origin |
| 77 | CSRF | N/A by design: bearer tokens in headers, no cookies; CSP `form-action 'self'` |
| 78 | SQL injection | N/A: no SQL; all inputs length/charset validated anyway |
| 79 | XSS | Built: no `innerHTML`; CSP delivered by `<meta>` tag (Pages cannot send headers). Limit: `frame-ancestors` cannot be set in a meta tag, so clickjacking is blocked by a frame-busting script instead |
| 80 | SSRF | Built: server never fetches a user-supplied URL |
| 81-82 | Migrations, schema versioning | Partly: `version` fields and `attempt` counters. Schema changes are manual scripts like `seed.js` |
| 83-85 | Disaster recovery, backups, failover | Console: PITR + scheduled backups (SETUP step 11); Firestore is multi-zone |
| 86 | Multi-region | Not configured. Pick a multi-region Firestore location at creation if you need it |
| 87 | Chaos engineering | Not built. Suggested: quarterly game day (disable network mid-recording, kill AI) |
| 88 | Cost optimisation | Built: Flash-tier model, 700 kbps video, instance caps, 365-day lifecycle. Console: budget alerts |
| 89 | Cold starts | Optional: set `minInstances: 1` on `requestOtp` and `verifyOtp` |
| 90 | Serverless limits | Handled: 540 s processing limit, 32-object compose limit (chained), 1 MiB doc limit (small docs only) |
| 91-94 | Latency, throughput, p99, tail | Console: track in Monitoring. Per-answer AI calls run 3 at a time to bound tail latency |
| 95 | Network partitions | Built: client upload queue survives drops; server verifies every part exists before accepting |
| 96 | Clock skew | Built: all authoritative times use server timestamps |
| 97 | DNS | Console: optional custom domain on GitHub Pages; also SPF, DKIM and DMARC records for email (SETUP step 3) |
| 98 | TCP vs UDP | N/A: HTTPS over TCP; no WebRTC |
| 99 | HTTP/2 and 3 | N/A: served by GitHub's edge |
| 100 | gRPC | N/A: Firestore uses it internally |
| 101 | Webhooks | N/A: none; email goes via the extension |
| 102-103 | API and semantic versioning | Partly: suffix function names (`submitAssessmentV2`) on breaking changes; tag releases `v1.x.x` |
| 104-106 | Infrastructure as code, Terraform, Helm | Partly: rules, indexes, hosting and functions are all in git. Terraform optional for IAM/project; Helm N/A |
| 107 | Build caching | Built: npm cache in Actions |
| 108 | Dependency hell | Built: lockfiles, Dependabot, `npm audit`, minimal dependencies |
| 109-111 | Incidents, on-call, postmortems | Process: runbook below. Name an on-call owner and keep postmortems blameless |

## Incident runbook (short)
1. **Suspected account misuse:** Admin > Evaluators > Deactivate (revokes tokens); review `auditLogs`.
2. **Leaked secret:** rotate `OTP_PEPPER` (`functions:secrets:set`, redeploy); pending codes become invalid, which is fine.
3. **Bad deploy:** Hosting rollback; redeploy previous commit for functions.
4. **AI misbehaving:** set `AI_ENABLED=false`, redeploy; everything routes to manual scoring.
5. **Afterwards:** blameless postmortem within 5 working days: timeline, impact, cause, fixes with owners.
