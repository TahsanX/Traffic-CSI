# Deployment

The two halves go to different hosts, and the split is not arbitrary.

| Part | Host | Why |
|---|---|---|
| `apps/api` | **Render** (persistent web service) | The API is stateful between requests |
| `apps/web` | **Vercel** | A static-rendered Next.js app is exactly what Vercel is for |

## Why the API cannot be serverless

Three things in this design need a process that is still alive after a
response has been sent:

- **The clearance sequence is timer-driven.** `infra/timers.js` schedules the
  next `TICK` with `setTimeout`. A serverless function is frozen once it
  responds, so a timer set for five seconds later never fires — the junction
  would sit in `YELLOW` forever and no phase would ever advance.
- **The actor is an in-process `Map`.** `infra/actor.js` serialises turns per
  junction inside one heap. Two concurrent requests landing on two function
  instances would get two unrelated actors, which removes exactly the
  guarantee the actor exists to provide.
- **SSE holds a connection open.** Serverless execution limits cut it.

Moving to serverless would mean replacing the timer with an external scheduler
and the actor with Postgres advisory locks — a re-architecture, not a deploy.

---

## 1. Backend on Render

1. **New → Blueprint**, point it at this repository. Render reads
   `render.yaml` and creates the service.
   (Or **New → Web Service** and copy the build/start commands from that file.)

2. Set the environment variables Render marks as required:

   | Key | Value |
   |---|---|
   | `DATABASE_URL` | Supabase **session pooler**, port **5432** |
   | `DIRECT_URL` | the same session-pooler URL |
   | `UPSTASH_REDIS_REST_URL` | optional — omit and it falls back to memory |
   | `UPSTASH_REDIS_REST_TOKEN` | optional |
   | `CORS_ORIGIN` | `*` for the first deploy, then the Vercel URL |

   > Use the session pooler (`aws-0-<region>.pooler.supabase.com:5432`), not the
   > transaction pooler on 6543. This app commits each engine turn in a Prisma
   > interactive transaction, and PgBouncer in transaction mode cannot hold a
   > session across those statements. The direct `db.<ref>.supabase.co` host is
   > IPv6-only on new projects and may not resolve at all.

3. The schema must already exist. Run this **once from your own machine** —
   Render's build does not migrate:

   ```bash
   npm run db:push
   npm run db:seed
   ```

4. Check it is up:

   ```bash
   curl https://<your-service>.onrender.com/api/health
   ```

## 2. Frontend on Vercel

1. **Add New → Project**, import this repository.
2. Set **Root Directory** to `apps/web`. Everything else can stay on defaults.
3. Add one environment variable:

   | Key | Value |
   |---|---|
   | `NEXT_PUBLIC_API_URL` | `https://<your-service>.onrender.com` |

4. Deploy, then go back to Render and change `CORS_ORIGIN` from `*` to the
   Vercel URL.

---

## What to expect on Render's free plan

**The service sleeps after 15 minutes without traffic, and takes roughly 30–60
seconds to wake.** The first request after a quiet period will look like the
backend is down; the console shows a "Cannot reach the API" screen with a
Retry button until it comes back.

**On waking, crash recovery runs.** That is the designed behaviour, not a
fault, and the audit log records it as `RECOVERED_FROM_RESTART`:

- Nothing was in flight when it slept → the junction comes back **AUTOMATIC**
  from `ALL_RED`. This is the usual case: an idle junction holds no pending
  command.
- A command *was* in flight → the junction comes back **DEGRADED**, because we
  asked the controller for something and never learned the answer. Every
  approach is red and the console shows a large FAIL-SAFE banner until an
  operator presses **RECOVER**.

The second case is correct and is the protocol described in the README, but it
does look alarming on a first visit. If you are sending this link to someone,
open it yourself a minute beforehand and press **RECOVER** if the banner is
showing.

### Keeping it awake for a demo

A cron ping every 10 minutes to `/api/health` (cron-job.org, UptimeRobot) will
hold it open. Note that this burns the free plan's monthly hours, so turn it
off afterwards.

---

## Running it locally instead

Nothing about this project needs to be deployed to be reviewed, and locally it
behaves better — no cold starts and no sleep:

```bash
npm install
cp .env.example .env     # fill in DATABASE_URL and DIRECT_URL
npm run db:push
npm run db:seed
npm run dev:api          # http://localhost:4000
npm run dev:web          # http://localhost:3000
npm test                 # 72 domain tests, no database needed
```
