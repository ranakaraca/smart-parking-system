# CLAUDE.md — Smart Parking System backend

## Project context
- University team project (Istanbul Okan University, "P09 Smart Parking System" / Okan Park).
- I (Amro) own the **backend**. Other teammates build the frontend (web demo at https://ranakaraca.github.io/smart-parking-system/), the mobile app, and the plate-recognition/camera part.
- The API contract the team agreed on is documented in README.md → "API reference". Do not change endpoint paths or response field names without flagging it — the frontend depends on them.
- I'm developing on a **Windows laptop** (PowerShell, VS Code). Give Windows/PowerShell commands, not bash, unless we're on the EC2 server.

## Architecture (decided — keep it)
- **Java 21 + Spring Boot 3** (team asked for Java), JdbcTemplate (no JPA), Maven.
- **AWS EC2** runs the API: Docker + nginx reverse proxy (port 80 → 8080). Deploy scripts in `deploy/`.
- **Supabase** = PostgreSQL database (via **Session pooler**, IPv4) + Realtime on the `spots` table for the live map.
- Business logic lives in the Java services; the DB enforces integrity with partial unique indexes (one active session/reservation per plate and per spot).
- `spots` table must stay free of personal data (no plates) because the anon key can read it. All other tables: RLS on, no policies.
- Auth: bcrypt + JWT issued by our API (not Supabase Auth). Roles: customer (JWT), host (JWT from PIN login), device (X-Device-Key header for the exit-gate phone).
- Customers may only access their own plate; the server sets prices from the tariff (60/120/240/720 min → ₺50/90/160/250). Penalty = ceil(overMinutes/60) × ₺60.

## New team requirements (Emre, WhatsApp 2026-12-11)
**Built 2026-12-11 (1–4 + 6):** `POST/GET/DELETE /api/camera/events`, `GET /api/camera/visits`, `GET /api/camera/stats` (JSON + `?format=csv`), `GET /api/pricing`, `DYNAMIC_PRICING` env flag (default **false** so the current frontend keeps working; placeholder levels ×0.8/1.0/1.2/1.5 at 0/30/70/90 % occupancy, rounded to ₺5). New table `camera_events` (migration `003_camera_events.sql`, **already applied to Supabase** 2026-12-11, RLS on, no policies). A camera exit also ends the plate's QR session (like `/exit/leave`). Double reads (same plate + direction within 2 min) are not stored. The smoke test deletes its own camera reads so they don't pollute the real stats. 98/98 smoke checks + 9 unit tests pass locally; dynamic pricing checked by hand (0 % → ₺40/1 h, old ₺50 rejected). Docs in README → "Camera entry/exit log" and "Dynamic pricing".
**Emre follow-up (22:22):** "one endpoint for the camera, backend should identify entry or exit" → `direction` is now optional on `POST /api/camera/events`: last read was an entry < 24 h ago → exit; else active QR session → exit; else entry. Dedupe is then per plate (any direction) within 2 min. 98/98 pass locally with plate-only reads. Committed `a5c1007`, pushed, deployed to EC2 (server `.env` has no `DYNAMIC_PRICING` → off); smoke test against https://okanpark.duckdns.org = **ALL 98 CHECKS PASSED** (2026-12-11).
Original list:
1. **Camera entry/exit log ("like logs")**: record *every* plate read the exit/entry phone sends (entry or exit + timestamp from the phone), for real-life stats. Cihan Hoca (instructor) wants real data; an industrial engineer will make stats/graphs from it → needs an export (e.g. CSV/JSON list with filters).
2. The camera system is real, but QR payments are fictional (nobody will really pay by QR) → the log must work **independently of QR sessions** (a plate read with no session must still be logged, not rejected).
3. **Cars already in the lot when collection starts, or coming from the second road**: an exit may have no matching entry (and an entry no exit) → log must tolerate unmatched reads.
4. **Admin can add cars/entries manually** (host panel).
5. QR flow stays: pay first for a duration, fined if you stay longer (current model, `/exit/leave` ends it). Camera/QR lots: probably only 1 (maybe 3–4).
6. **Dynamic pricing** planned: fewer cars → cheaper, more cars → more expensive per hour. Conflicts with the fixed tariff below → needs the team's formula before building.

## Hard rules from the team
- **Never hard-code the EC2 IP** (teammate Emre: it changes when the server is reset). Everything environment-specific comes from `.env` (see `.env.example`).
- **Never commit `.env`**, the DB password, JWT secret, or the Supabase `service_role` key.
- For now, **keep the backend separate** (run locally against Supabase); deploy to EC2 only when the team is ready to integrate.

## Status
- ✅ **Step 1 done (2026-12-09):** Oracle JDK 21 (`C:\Program Files\Java\jdk-21`, set as user `JAVA_HOME`), Maven 3.10.2 (`C:\Users\OMER\tools\apache-maven-3.10.2`, on user PATH), Git 2.56, VS Code Java + Spring Boot extensions. Java 26 is still installed and first on PATH for `java`; Maven/VS Code use `JAVA_HOME` (21).
- `mvn test` builds against real Spring Boot 3.4.1 and the 3 `ParkingRules` unit tests pass. Schema was tested on local Postgres.
- Added `.gitattributes` (LF for deploy files) and `scripts/smoke-test.ps1` (end-to-end test, see step 8).
- ✅ **Step 2 done (2026-12-10):** code pushed to private repo https://github.com/omarrisam19/smart-parking-backend (branch `main`, initial commit `015fd7f`, 41 files; `.env` and `target/` not included). Git identity: `omarrisam19` / `omarrisam19@users.noreply.github.com`. GitHub login saved in Windows via Git Credential Manager (sign-in tip: choose "Sign in with your browser"; the Authorize button is greyed out for a few seconds).
- ✅ **Step 3 done (2026-12-09):** Supabase project created (Frankfurt, free plan). DB password saved by Amro outside the repo.
- ✅ **Step 4 done (2026-12-09):** `001_schema.sql` + `002_seed_and_realtime.sql` run in Supabase SQL Editor; `spots` check = 59 available / 2 disabled.
- ✅ **Step 5 done (2026-12-09):** Session pooler host `aws-0-eu-central-1.pooler.supabase.com:5432`, user `postgres.kwcmlyquevojifneieei`. DB password was pasted in chat once → Amro to reset it; the new one lives only in `.env`.
- ✅ **Step 6 done (2026-12-09):** `.env` created (no inline comments; random `JWT_SECRET` 64 chars + `DEVICE_API_KEY` 32 chars generated locally; `HOST_PIN=1234`, `DEMO_MODE=true` for local only). New DB password filled in by Amro.
- ✅ **Step 7 done (2026-12-10):** API runs locally from VS Code (F5, "Smart Parking API (uses .env)") against Supabase. `/actuator/health` = UP, `/api/spots` = 61 spots (59 available, 2 disabled). No code changes were needed.
- ✅ **Step 8 done (2026-12-10):** `scripts/smoke-test.ps1` = ALL 66 CHECKS PASSED against local API + Supabase (auth, plate ownership, QR, reservations, pay/extend, exit check incl. device key + simulated penalty, end session, history, fines, support, host actions). Only fix needed was in the test script itself (PS 5.1 returns actuator JSON as bytes). Not yet covered: a real overdue session creating a fine + paying it (`POST /fines/{id}/pay`), Supabase Realtime updates, anon-key access to non-`spots` tables. Test users `smoke.*@example.com` / plates `TA…`/`TB…` remain in the DB.
- ⏭️ **Step 9 skipped for now (2026-12-10):** WhatsApp team message drafted (endpoints, Supabase URL + anon key placeholder, Realtime snippet, open questions) but not sent. Device key + host PIN to be shared privately, never in the group.
- ✅ **Step 10 done (2026-12-11):** SSH works: `ssh -i $env:USERPROFILE\.ssh\quiz-key.pem ec2-user@<EC2_PUBLIC_IP>` (IP is in Emre's WhatsApp, not stored here). Server = fresh Amazon Linux 2023, 1.9 GB RAM, 8 GB disk (6.2 GB free), nothing on ports 80/443. SG shows 22/80/443 open. The `.pem` is shared with the team chat (all members are on the project, OK by Amro). Teammates asking for repo access: Ali `alitunahanbaser`, Emre `emresurgun`.
- ✅ **Steps 11–15 done (2026-12-11):** Repo cloned to `~/smart-parking-backend` on the server via a read-only GitHub **deploy key** (`~/.ssh/github_deploy`, titled "EC2 server" on GitHub). `ec2-setup.sh` ran (Docker 25, compose v5, nginx 1.30, 2 GB swap). Had to install the **docker buildx** plugin by hand (compose needs ≥0.17) → added to `ec2-setup.sh` locally (not yet committed). Server `.env` = copy of local with **new** JWT_SECRET, DEVICE_API_KEY and HOST_PIN (6 digits), `DEMO_MODE=true` (only enables `simulatedMinutes` on exit check, for the class demo). Amro has the server PIN/device key; share privately only. `deploy.sh` → health UP; smoke test against `http://<EC2_PUBLIC_IP>` = **ALL 66 CHECKS PASSED**. Next: HTTPS (DuckDNS + certbot) so the GitHub Pages frontend can call it.
- ✅ **HTTPS done (2026-12-11):** public API URL = **https://okanpark.duckdns.org** (DuckDNS account = Amro's GitHub login; Let's Encrypt cert via `certbot --nginx`, expires 2027-03-11, `certbot-renew.timer` enabled). Plain HTTP still works (no redirect). CORS preflight from `https://ranakaraca.github.io` OK; smoke test over HTTPS = ALL 66 CHECKS PASSED. `ec2-setup.sh` buildx fix committed (`73268eb`).
  - If the server IP changes: update "current ip" on duckdns.org; the URL stays the same.
  - Do not re-run `ec2-setup.sh` on this server without re-running certbot afterwards: it overwrites the nginx config that certbot edited (`server_name` + port 443 block).
- ✅ **Team decision + new endpoint (2026-12-11):** Emre: when the exit camera reads the plate (the car's 2nd read, at the exit), the backend should end the session and free the spot, so the frontend shows the box empty. Probably only for the 3–4 QR lots, which is the camera's choice. Added **`POST /api/exit/leave`** (host/device; same fields as `/exit/check` + `sessionEnded`, `completedSession`, `fineCreated`, `spotStatus`). `/exit/check` is unchanged (still read-only). Smoke test now has 76 checks, incl. exit leave + `POST /fines/{id}/pay`; **all pass locally**. Committed `e61ed15`, pushed, deployed to EC2; smoke test against https://okanpark.duckdns.org = **ALL 76 CHECKS PASSED**. Ali should call `/exit/leave` (not `/exit/check`) at the exit.
  - Server update routine (works now): `ssh` in → `cd ~/smart-parking-backend && git pull && ./deploy/deploy.sh`. The server repo has `git config core.fileMode false` (chmod +x on the deploy scripts used to block `git pull`).
- (Step 10 history, 2026-12-10): messaged Emre privately asking for: server public IP, SSH username, `.pem` key (privately), security group = 22 from Amro's IP only (92.44.149.94 at home, changes per network), 80 + 443 open, 8080 closed; and whether anything else runs on port 80. Waiting for his reply.
- To handle at step 11 (not Emre's job): the repo is private → server needs a read-only deploy key or token to clone; Amazon Linux 2023 has no git by default (`sudo dnf install -y git`); check nginx's default server block doesn't clash with our `listen 80 default_server`.
- Open items: real zone names (only P06 = "North Row (Building Side)" is known; others in `002_seed_and_realtime.sql` are placeholders), HTTPS for the GitHub Pages frontend (mixed content), payments are recorded but not actually charged.

## Plan (step by step — I say "done" after each)
1. Install JDK 21, Maven, Git, VS Code Java + Spring Boot extensions
2. Put the code on GitHub (private repo)
3. Create the Supabase project (Frankfurt region)
4. Run `001_schema.sql` then `002_seed_and_realtime.sql` in Supabase SQL Editor
5. Copy the Session pooler connection details
6. Create `.env` from `.env.example`
7. Run locally (VS Code launch config with `envFile`)
8. Test the main flow (register → QR resolve → pay → exit check)
9. Share API docs + Supabase URL/anon key with the team
10–18. EC2: get SSH access from Emre, clone, `deploy/ec2-setup.sh`, fill `.env`, `deploy/deploy.sh`, test, HTTPS via DuckDNS + certbot, update with `git pull && ./deploy/deploy.sh`

## Useful commands
- Run tests: `mvn test`
- Run app: VS Code Run/Debug (launch.json uses `.env`), or `mvn spring-boot:run` with env vars set
- Health check: `GET http://localhost:8080/actuator/health`
- End-to-end smoke test (step 8, API must be running): `powershell -ExecutionPolicy Bypass -File scripts\smoke-test.ps1` (add `-BaseUrl http://<EC2_PUBLIC_IP> -DeviceKey <key>` to test the server)
- `.gitattributes` keeps `*.sh`, `Dockerfile`, `*.yml`, `*.conf`, `*.sql` as LF so the deploy scripts work on EC2 when committed from Windows
