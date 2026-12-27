# Smart Parking System — Backend

Java 21 + Spring Boot 3 REST API that runs on **AWS EC2**. **Supabase** provides the PostgreSQL database and the live (Realtime) parking map.

## Architecture

```
 Mobile app / web demo ──HTTPS/HTTP──►  AWS EC2  (nginx :80 → Spring Boot :8080)
 Exit-gate phone/camera ──plate──────►   • auth (bcrypt + JWT), host PIN, device key
                                          • all business rules (pay, fines, QR, reservations)
                                                    │ JDBC (Session pooler, SSL)
                                                    ▼
                                         Supabase PostgreSQL
                                          • tables, constraints, RLS
                                          • Realtime on `spots` ──► app / LED signs get live map updates
```

| Layer | Runs on | Responsibilities |
|---|---|---|
| API | **EC2** | Every endpoint in the spec, validation, transactions, auth, fine calculation |
| Database | **Supabase** | Source of truth; unique indexes make double-booking impossible even under race conditions |
| Live map | **Supabase Realtime** | Clients subscribe to `spots` changes directly, with no polling of EC2 |

Why this split works:
- **Writes only go through EC2.** The anon key can only *read* `spots`. Every other table has RLS turned on and no policies, so it can't be reached from the client.
- **`spots` holds no personal data.** Plates are stored in `parking_sessions` and `reservations`, so the public map is safe to expose.
- **No IP is hard-coded.** The EC2 address, DB credentials and secrets all come from `.env`. nginx uses `server_name _`, so a new public IP after a server reset needs no config change.

## 1. Database

By default `docker-compose.yml` starts PostgreSQL in its own container (`db`) and runs the SQL files on first start, so no Supabase account is needed. Data is kept in the `pgdata` volume on the server; `docker compose down -v` deletes it.

### Using Supabase instead

1. Create a project at supabase.com.
2. In **SQL Editor**, run the files in `supabase/migrations/` in order: `001_schema.sql`, `002_seed_and_realtime.sql`, `003_camera_events.sql`, `004_grant_spots_read.sql`.
3. Go to **Project Settings → Database → Connect** and copy the **Session pooler** connection details. EC2 is IPv4-only by default, and Supabase's direct host is IPv6, so you need the pooler.
   - JDBC URL: `jdbc:postgresql://aws-0-<region>.pooler.supabase.com:5432/postgres?sslmode=require`
   - User: `postgres.<project-ref>`

## 2. Run locally

```bash
cp .env.example .env      # fill in the values
set -a; source .env; set +a
mvn spring-boot:run       # → http://localhost:8080/api/spots
mvn test                  # unit tests for the parking rules
```

## 3. Deploy to EC2

1. Security group: open inbound **22** (your IP only) and **80** (and 443 if you add HTTPS). Do **not** open 8080.
2. Copy the project to the server: `scp -r smart-parking-backend ec2-user@<EC2_PUBLIC_IP>:~` (or use `git clone`).
3. On the server:
   ```bash
   cd smart-parking-backend
   ./deploy/ec2-setup.sh     # installs Docker + nginx, adds swap, creates .env
   nano .env                 # fill in Supabase + secrets
   ./deploy/deploy.sh        # builds and starts; prints the public URL
   ```
4. To ship an update: pull/copy the new code, then run `./deploy/deploy.sh` again. For logs: `sudo docker compose logs -f api`.

### ⚠️ HTTPS / mixed content
The web demo runs on `https://ranakaraca.github.io`. Browsers **block** an HTTPS page from calling a plain `http://<EC2_IP>` API. The native mobile app is not affected. To make the web demo work, use one of these:
- a free domain (e.g. DuckDNS) pointed at the EC2 IP, plus `sudo certbot --nginx`;
- an **AWS API Gateway HTTP API** in front of EC2, which gives an HTTPS URL; or
- testing the frontend from `http://localhost`.

## 4. Frontend / mobile integration

Keep the API address as a config value, never hard-coded:

```js
// config.js
export const API_BASE_URL = "<API_BASE_URL>";   // e.g. http://<EC2_PUBLIC_IP> or https://your-domain

async function api(path, { method = "GET", body, token } = {}) {
  const res = await fetch(`${API_BASE_URL}${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...(token && { Authorization: `Bearer ${token}` }) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error);
  return data;
}
```

Live map with Supabase Realtime (read-only, anon key):

```js
import { createClient } from "@supabase/supabase-js";
const supabase = createClient("<SUPABASE_URL>", "<SUPABASE_ANON_KEY>");

supabase.channel("spots")
  .on("postgres_changes", { event: "UPDATE", schema: "public", table: "spots" },
      ({ new: spot }) => updateSpotOnMap(spot.id, spot.status))
  .subscribe();
```

## 5. API reference

Base path: `/api`. Errors always look like `{ "error": "message", "status": 4xx }`.

**Who can call what**

| Caller | How | Plate rule |
|---|---|---|
| Customer | `Authorization: Bearer <token from login/register>` | `?plate=` is optional and must equal the account's own plate (otherwise 403) |
| Host | `Authorization: Bearer <token from /host/login>` | must pass `plate` explicitly |
| Exit-gate device | `X-Device-Key: <DEVICE_API_KEY>` | must pass `plate` explicitly |

These differ from the original spec, which accepted any `?plate=`. Without the plate check, anyone could read or end another driver's session.

| Endpoint | Auth | Notes |
|---|---|---|
| `POST /auth/register` | public | 409 if email **or plate** is already used. Plate is upper-cased, email lower-cased, bcrypt hash |
| `POST /auth/login` | public | 401 on bad credentials |
| `GET/PATCH /customer/profile` | customer | PATCH fields are all optional. A plate change moves sessions, reservations, payments, fines and support requests to the new plate |
| `GET /spots` | public | A host token adds `plate` / `reservedBy` per spot |
| `GET /qr/resolve?code=` | customer / staff | Accepts `P06`, `Q06`, `p6`, `…?qr=P06`, `…/spot/P06`. Returns `canProceed` plus a `reason` when it's false |
| `POST /reservations` | customer / staff | One active reservation per plate. Fails if the vehicle is already parked |
| `DELETE /reservations/current` | customer / staff | |
| `POST /parking/sessions/pay` | customer | `paidMinutes` ∈ 60/120/240/720 → ₺50/90/160/250 (or the dynamic price, see `GET /pricing`). The **server sets the price**; a mismatched `paidAmount` gets a 400. Paying again at the same spot **extends** the session |
| `GET /parking/sessions/active` | customer / staff | `remainingMs`, `overdueMinutes`, `estimatedPenalty` |
| `POST /parking/sessions/end` | customer / staff | Creates an unpaid fine of `ceil(over/60)·60` when overdue |
| `GET /parking/history` | customer / staff | Latest 200 sessions |
| `GET /fines` | customer / staff | Includes `unpaidTotal` and `estimatedActiveFine` |
| `POST /fines/{id}/pay` | customer (own) / host | |
| `POST /exit/check` | host / device | Read-only. `simulatedMinutes` works only when `DEMO_MODE=true` |
| `POST /exit/leave` | host / device | **Exit camera saw the car leave.** Body `{ "plate": "34ABC123" }`. Ends the session, creates the fine if overdue, and frees the spot (the live map updates through Realtime). Returns the `/exit/check` fields plus `sessionEnded`, `completedSession`, `fineCreated` (null if none) and `spotStatus`. 404 if the plate has no active session. Also accepts `simulatedMinutes` (demo mode) |
| `POST/GET /support/requests` | customer (own) / host (all) | |
| `POST /host/login` | public | PIN from `HOST_PIN` |
| `PATCH /host/spots/{id}/status` | host | 403 for P37/P38. `occupied` requires `plate`. Optional `paidMinutes` (0 = unmetered, never fined) |
| `POST /host/spots/{id}/pre-arrival` | host | `{ "plate", "entryTimestamp" }`. Atomically creates an unmetered host session and a `source: manual`, `direction: entry` camera-log row |
| `POST /host/spots/{id}/camera-entry` | host | `{ "plate" }`. Assigns the latest camera entry to the selected cell using its timestamp; does not create a second camera event |
| `POST /host/reset` | host | Ends all sessions and reservations and restores the default map |
| `GET/POST/DELETE /host/vehicles` | host | DELETE gets a 409 while the vehicle is parked or reserved |
| `PATCH /host/support/{id}` | host | `{ "status": "Completed" }` |
| `GET /pricing` | public | Current prices: `dynamic`, `occupancyPercent`, `level`, `prices[] {minutes, price, basePrice}`, `penaltyPerHour`, `levels` |
| `POST /camera/events` | device / host | **The camera endpoint.** `{ "plate": "34ABC123" }` is enough; the backend decides entry or exit. Optional `timestamp`, `lot`, `note`, `direction`. See "Camera entry/exit log" below |
| `GET /camera/events` | host | The raw log, newest first. Filters `from`, `to`, `plate`, `direction`, `limit` (default 500). `?format=csv` downloads it |
| `DELETE /camera/events/{id}` | host | Remove a wrong read |
| `GET /camera/visits` | host | Entries paired with exits: `type` = `complete` / `entry_only` / `exit_only`, `durationMinutes`. `?format=csv` downloads it |
| `GET /camera/stats` | host | Totals, stay time (avg/median/min/max), traffic `byHour` (0–23) and `byDay`, in Istanbul time |
| `GET /actuator/health` | public | For monitoring |

**Time format:** `entryTimestamp`, `expireTimestamp` and `endedAt` are epoch **milliseconds**. All other timestamps are ISO-8601 strings.

## Camera entry/exit log (real-life data)
**One endpoint for the camera.** The phone sends **every** plate it reads to `POST /api/camera/events` with the `X-Device-Key` header. The plate is enough, because **the backend decides whether it's an entry or an exit**:
```json
{ "plate": "34ABC123" }
```
Optional fields: `"timestamp": "2026-12-11T21:57:00+03:00"`, `"lot": "Gate 1"`, `"note"`, and `"direction": "entry"|"exit"` if the phone ever knows it better.

How the backend decides when there's no `direction`:
1. If the car's last read was an **entry** less than 24 h ago, this read is an **exit**.
2. Otherwise, if the car has an **active parking session** (QR or host assigned), this read is an **exit**.
3. Otherwise it's an **entry**.

The response has `event.direction` (what was decided) and `directionInferred: true`. A car that was already inside when collection started has no entry, so its first read counts as an entry. The admin can delete or add reads by hand to fix that.

- **Every read is stored**, whether or not the car has a QR parking session. 201 = stored.
- `timestamp` is when the camera saw the car. It can be ISO-8601 (a time without an offset counts as Istanbul time) or epoch milliseconds. If you leave it out, the server time is used. Times more than 10 minutes in the future are rejected, so check the phone's clock.
- The same plate again within **2 minutes** counts as a double read: the response is 200 with `"duplicate": true`, and nothing new is stored. Without this, a second quick read would be logged as the car leaving.
- An **exit** also ends the car's QR parking session if it has one, the same as `/exit/leave`: the fine is created if it overstayed and the spot is freed. The details are in `parking`, which is null when there was no session.
- `direction` also accepts `in`/`out` and `giriş`/`çıkış`.
- The **admin adds reads by hand** with the same endpoint and a host token. Those rows get `source: "manual"`.
- Entries and exits **don't have to match**. Cars that were already inside when collection started, or that use the second road, show up as `exit_only` or `entry_only` in `/camera/visits` and are still counted.
- **For the stats/graphs:** download `GET /api/camera/visits?format=csv` (one row per visit, with duration) and `GET /api/camera/events?format=csv` (every read). Both open in Excel. You can filter by date with `?from=2026-12-11&to=2026-12-12` (whole days, Istanbul time).
- The log lives in the private `camera_events` table (`supabase/migrations/003_camera_events.sql`). The anon key can't read it.

## Dynamic pricing
`DYNAMIC_PRICING=false` (the default) keeps the fixed tariff. With `true`, the price follows how full the lot is (occupied + reserved spots out of the usable ones):

| Occupancy | Level | Factor | 1 h / 2 h / 4 h / 12 h |
|---|---|---|---|
| 0–29 % | low | ×0.8 | ₺40 / 70 / 130 / 200 |
| 30–69 % | normal | ×1.0 | ₺50 / 90 / 160 / 250 |
| 70–89 % | busy | ×1.2 | ₺60 / 110 / 190 / 300 |
| 90–100 % | full | ×1.5 | ₺75 / 135 / 240 / 375 |

Prices are rounded to the nearest ₺5. These numbers are placeholders until the team agrees on its own; they are in `ParkingRules.PRICE_LEVELS`. **Before turning it on, the frontend must show the prices from `GET /api/pricing`.** Otherwise it sends the old fixed amount and gets a 400. The penalty stays ₺60 per started hour.

## Things to align with the team
- **Zone names**: only "North Row (Building Side)" is known (P06). The other zone names in `002_seed_and_realtime.sql` (`zone_for_spot`) are placeholders.
- **Payments are recorded, not charged.** There is no payment gateway; card or cash is only stored.
- **Reservations never expire** unless you set `RESERVATION_TTL_MINUTES`.
