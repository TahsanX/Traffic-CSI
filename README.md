# Factory Floor Traffic & Bay Interlock System

An event-driven controller for a factory junction where forklifts, AGVs, delivery trucks and
emergency vehicles share a narrow corridor. Built for the CSI Smart Tech backend developer intern
assessment (V3).

```
apps/api    Express + Prisma + Zod backend, with a pure domain engine at its core
apps/web    Next.js operator console with a Three.js junction view
docs/       Architecture Decision Record (the reasoning behind eight open questions)
```

## Live

| | |
|---|---|
| Operator console | **https://traffic-csi.vercel.app** |
| API | **https://csi-factory-interlock-api.onrender.com** |
| Health | https://csi-factory-interlock-api.onrender.com/api/health |

> **The API is on Render's free plan, so it sleeps after 15 minutes idle and
> takes 30–60 seconds to wake.** The console shows a "Cannot reach the API"
> screen with a Retry button until it does.
>
> Waking runs crash recovery, which is the behaviour described in *Crash
> Recovery Protocol* below. If the junction happened to be mid-command when it
> slept, it comes back **DEGRADED** behind a red FAIL-SAFE banner and needs a
> **RECOVER** press — that is the protocol working, not a fault, but it is
> worth knowing before you judge the first screen you see.
>
> Running it locally avoids both. See *Quick start*.

---

## Quick start

```bash
# 1. install
npm install

# 2. configure
cp .env.example .env            # then set DATABASE_URL and DIRECT_URL (Supabase)

# 3. create the schema and a junction
npm run db:push
npm run db:seed

# 4. run
npm run dev:api                 # http://localhost:4000
npm run dev:web                 # http://localhost:3000
```

Redis is optional. With no `UPSTASH_REDIS_*` set, the API logs a warning and uses an in-memory
cache; every feature behaves identically because Redis is never a source of truth here.

```bash
npm test                        # 72 domain tests, no database or server required
```

---

## 1. Architecture & Concurrency Strategy

### Layer separation

| Layer | Location | Knows about |
|---|---|---|
| Transport | `apps/api/src/{routes,controllers,validators,middleware}` | HTTP, Zod, status codes |
| **Domain engine** | `apps/api/src/domain` | **nothing else — no Express, no Prisma, no `node:*`** |
| Persistence | `apps/api/src/models` | Prisma rows ↔ engine state |
| Controller adapter | `apps/api/src/infra/controllerAdapter.js` | the simulated PLC |

The engine is a pure reducer:

```js
reduce(state, event) -> { state, effects, result }
```

It performs no I/O. It returns a list of *effects* (`SEND_COMMAND`, `SCHEDULE_TIMER`, `AUDIT`) and
the service layer executes them. That is why `npm test` runs 72 scenarios — including crash
recovery and a 400-event randomised soak — in under a second with no database, no server and no
timers.

### Concurrency: a per-junction actor

Every mutation of a junction runs inside that junction's own single-threaded queue
(`apps/api/src/infra/actor.js`). Different junctions run in parallel; the same junction never does.

The dangerous interleaving in this system is not two writers racing on a column — it is a
*decision* made from stale state. Reading the junction, asking the engine what to do, sending a
command and writing the result is a read-modify-write spanning several `await`s. A row lock held
across all of that would serialise a database connection for the whole round trip; a lock held
across only the writes would leave the decision racy and could emit two commands for one junction,
which is exactly the conflicting-green scenario the invariants exist to prevent.

Serialising *turns* sidesteps it: while one event is being handled, the next cannot begin to read.
No lock ordering, no retry loop, no deadlocks.

Two properties fall out of this for free rather than needing careful coding:

- **At most one command is ever in flight.** `evaluate()` refuses to issue a command while
  `pendingCommandId` is set, so an in-flight clearance sequence can never be cancelled.
- **No `await` sits inside a decision.** The reducer is synchronous, so there is no window in
  which a second event observes half-applied state.

**Second line of defence.** The actor is in-process, so it covers one API instance. The `version`
column on `junction_state` is an optimistic lock: `commitTurn` updates
`WHERE junction_id = ? AND version = ?` and throws `VERSION_CONFLICT` (HTTP 409) on a miss. Within
one instance it never fires; with two instances it makes the failure loud instead of silent.

### Ordering rule: commit before command

`dispatch()` writes the transaction **before** the command reaches the controller. The other order
means that if the write fails, the physical hardware is acting on a command we have no record of —
the worst possible divergence. This way the worst case is a command the controller never receives,
which the ACK deadline turns into `DEGRADED`: unpleasant, but safe and visible.

### Idempotency

Two layers, with a deliberate division of labour:

- **Redis (fast path).** `SETNX evt:<event_id>` rejects a repeat before it costs a database round
  trip. Best-effort; if Redis is down this layer does nothing.
- **Postgres (truth).** `telemetry_events.event_id` is a `PRIMARY KEY`. Two identical events
  arriving in the same millisecond on two connections cannot both commit.

If the turn fails after the cache key was claimed, `telemetryService` deletes the key — otherwise a
client retry would be bounced as a duplicate of an event that was never applied.

Queues are **vehicleId-keyed lists, not counters**. Removal is by identity, so a queue can never go
below zero, and the same vehicle arriving twice under different `event_id`s is still counted once.

### Out-of-order events

A `VEHICLE_CLEARED` that overtakes its `VEHICLE_ARRIVED` leaves a **tombstone** in `pendingClears`.
When the late arrival turns up it cancels against the tombstone instead of enqueuing a vehicle that
has in fact already left. Simply ignoring the early clearance — the obvious reading of "handle
out-of-order safely" — would leak a phantom vehicle into the queue for the junction's lifetime.

`sequence_no` is tracked per direction and used to *flag* reordering in the audit log, not to drop
events. Reordering is not data loss.

---

## 2. Scheduling & State Machine

### The clearance machine

```
GREEN ──YELLOW(5s)──► YELLOW ──► ALL_RED(2s) ──► GREEN
```

Legal edges are declared in `domain/invariants.js`. `GREEN → GREEN` is rejected outright, and
`ALL_RED` is the only state from which `GREEN` is reachable. Yellow must be shown on the phase that
currently holds green — jumping it onto the incoming phase would leave the outgoing one green with
no clearance at all.

**The clearance clock starts at the controller's ACK, not when the command is sent.** Starting it at
send time would shorten a real yellow by the network round trip.

### Phase configuration is data, not code

A junction's `config.phases` doubles as its **conflict matrix**: two directions may be green
together if and only if they appear in the same phase.

```json
{ "phases": [
  { "id": "NS", "directions": ["NORTH", "SOUTH"] },
  { "id": "EW", "directions": ["EAST", "WEST"] }
] }
```

Nothing in the engine, the API or the 3D view mentions `JUNCTION_A`, `NORTH` or a four-way cross.
`POST /api/junctions` creates a junction with any geometry; the invariant checks, the scheduler and
the scene all follow it. A test asserts the conflicting-green rule against a junction with
`GATE_IN / DOCK_A / YARD_1` approaches.

### Scoring formula

```
score(phase) = 1.0  × queueLength
             + 10.0 × maxVehiclePriority
             + 0.5  × oldestWaitSeconds
             + 2.0  × starvationPenalty

starvationPenalty = max(0, starvedSeconds - 60)²
priority: EMERGENCY 100 · TRUCK 10 · FORKLIFT 5 · EMPLOYEE_VEHICLE 1
```

Weights live in each junction's `config`, so they are tunable per junction without a deploy.

The first three terms optimise throughput and honour the spec's priority order. Alone they are
unfair: a quiet phase can be starved forever by a busier neighbour. The fourth term fixes that, and
it is **quadratic on purpose** — a linear term can be out-shouted indefinitely by a large enough
queue, whereas a quadratic one is guaranteed to overtake any fixed competing score in bounded time.
That turns "we try to be fair" into "starvation is impossible", which is the property the test
asserts.

**EMERGENCY never reaches the formula.** It is preemption, resolved in `policies.governingPhase()`
before scores are compared. Its weight exists only to keep the ordering total.

Switching is also bounded by `minGreenMs` (8s, prevents flapping when one arrival flips the scores)
and `maxGreenMs` (45s, hands over if anything else is waiting). Emergency and manual bypass
`minGreen` — but never the clearance sequence.

### No blocking sleeps

No HTTP handler waits for a phase. The engine returns a single `nextWakeupAt` and
`infra/timers.js` delivers a `TICK` at that moment, which re-enters through the junction's actor
like any other event. One timer per junction, always replaced, never accumulated. Authoritative
deadlines live in Postgres, which is what makes them survive a restart.

### Mode arbitration

| Rule | Behaviour |
|---|---|
| Emergency vs manual | Emergency wins unconditionally; `previousMode` is stored and restored, and the manual lease clock is **paused** for the duration |
| Emergency vs DEGRADED | **DEGRADED wins.** See below |
| Conflicting operator commands | Last-write-wins; the superseded target is audited; no in-flight sequence is cancelled |
| Manual expiry | 30s idle **and** 120s hard cap, whichever fires first |

**Why manual loses to emergency:** manual depends on an operator being present and attentive, and
that is not a guarantee a life-safety path can rest on. But preemption *suspends* their intent
rather than discarding it.

**Why emergency loses to DEGRADED:** in fail-safe we do not know what the physical signals are
doing, so "give the ambulance a green" is a promise we cannot keep and could put it into a
conflicting movement. The vehicle still queues, and `RECOVER` hands it the junction first.

**Why the manual lease has two bounds:** a manual override is a *lease*, not a mode. An idle
timeout alone only protects against an operator walking away; it does not protect against an
operator — or a retrying client — holding the junction indefinitely. The hard cap is set at twice
the starvation threshold, and refreshing the lease extends the idle window but deliberately not the
cap.

---

## 3. Crash Recovery Protocol

### What is persisted

`junction_state` (mode, phase, both signal sets, every deadline, `version`), `vehicle_queue` (one
row per waiting vehicle), `telemetry_events`, `commands`, and the append-only `audit_log`. Timers
are in-memory delivery only; the deadlines themselves are columns.

### On boot, before the port opens

`recoverAllJunctions()` runs before `server.listen()`, so there is no window in which the API
accepts commands for a junction whose physical state is unresolved. Every junction restarts from
**ALL_RED** — never from a remembered green, because we cannot know how long ago it was, and a
stale green is the one thing that must never be re-asserted blindly.

Then one of two outcomes, and the distinction is the point:

| At shutdown | Outcome | Why |
|---|---|---|
| A command was in flight | **DEGRADED**, operator `RECOVER` required | We asked the controller for something and never learned the answer. The signals could be anything. That is exactly what DEGRADED is for. |
| Nothing in flight | **AUTOMATIC** after a full 2s ALL_RED | The last ACK is still our best information, and queues are intact, so normal scheduling resumes. |

Both paths write `RECOVERED_FROM_RESTART` to the audit log with the reason, and any orphaned
command is marked `TIMED_OUT`. Recovery goes through the same `commitTurn` path as any other turn,
so it is visible in the history a reviewer reads.

### Verify it

```bash
# kill the API during a yellow, then restart
# -> audit shows RECOVERED_FROM_RESTART, outcome DEGRADED, orphanedCommandId set
# -> mode is DEGRADED until you POST a RECOVER command
```

Two tests cover both branches (`faultTolerance.test.js`).

### Fail-safe behaviour

`DEGRADED` locks every approach at ALL_RED and issues no further commands. **Telemetry ingestion
keeps running** — the data plane stays up while the control plane is frozen — so the scheduler has
an accurate queue picture the moment recovery happens.

Re-entry is guarded: if the fail-safe ALL_RED command itself times out, the timeout is recorded but
no new command is issued, so an offline controller cannot produce a retry storm. A test asserts
that no further commands are sent across 20 ticks after degrading.

### Stale ACKs

Every command carries a `command_id` that acts as a **fencing token**. Once it times out it is
dead, and an ACK quoting it returns `409` and is audited as `STALE_ACK_REJECTED`.

A late ACK tells us something was true at an unknown point in the past, not what is true now.
Applying it would write a false `actual_state` and could, in the worst case, let two phases believe
they hold green. A grace window was considered and rejected: it relocates the race rather than
removing it.

---

## 4. Assumptions, Questions & Requirement Issues

Eight decisions the spec left open are argued in full — with the alternatives considered and the
trade-offs accepted — in **`docs/Architecture_Decision_Record.pdf`**. Summarised:

| # | Question | Decision |
|---|---|---|
| 1 | Emergency during manual | Emergency wins; `previousMode` restored; lease clock paused |
| 2 | Manual override expiry | 30s idle + 120s hard cap |
| 3 | Late ACK after timeout | 409, audited, stays DEGRADED |
| 4 | DEGRADED behaviour | ALL_RED lock, operator-gated `RECOVER` |
| 5 | Database layer | Prisma on Supabase Postgres (supabase-js cannot express `FOR UPDATE`) |
| 6 | Real-time transport | SSE (one-way data; commands want to be HTTP) |
| 7 | Redis | Upstash with in-memory fallback; cache may fail, database may not |
| 8 | 3D scope | Light 3D that makes desired-vs-actual legible; no vehicle animation |

### Ambiguities found in the spec

- **"Bay Interlock" is never modelled as a bay.** The document's title says bay, but the body
  describes a signalised junction with no bay capacity or occupancy concept. I implemented a
  junction controller with safety interlocks and did not invent a separate bay model.
- **"Handle out-of-order `sequence_no` safely" is underspecified.** Ignoring stale events is the
  literal reading but leaks a phantom vehicle when a clearance overtakes its arrival. I used
  vehicleId-keyed reconciliation with tombstones instead; `sequence_no` reports reordering.
- **Clearance timing origin is unstated.** I start the yellow/all-red clocks at the ACK, not the
  send, so network latency cannot shorten a real clearance.
- **"Queues never drop below 0" implies counters.** Identity-keyed removal makes it structural
  rather than a clamp.
- **Emergency direction vs phase.** The spec says an emergency triggers a transition "for the
  emergency direction"; since greens are only ever issued per phase, I give green to the *phase
  containing* that direction.
- **Resting state is unspecified.** With no demand anywhere the junction rests at ALL_RED rather
  than holding a default green. Safer and easier to explain; costs one 2s clearance before the
  first vehicle moves.

### Accepted trade-offs

- `DEGRADED` recovery is manual, so MTTR depends on a human. The production next step is
  hysteresis-based auto-recovery behind a circuit breaker.
- The in-memory cache fallback means **two code paths**; run the suite once with Redis absent so it
  cannot rot unnoticed.
- In-memory fallback is single-instance only. The API warns loudly at startup.
- `pendingClears` tombstones have no TTL. Bounded in practice by traffic volume; a sweep on a
  configurable horizon is the obvious follow-up.
- MQTT (listed as a bonus) is not implemented. The adapter boundary is where it would attach.

---

## 5. Implementation Status & Next Steps

### Complete

- Pure, framework-agnostic domain engine with all four safety invariants enforced as assertions
- Per-junction actor serialisation + optimistic `version` locking
- Idempotent ingestion (cache fast path + primary key), duplicate and out-of-order handling
- Desired/actual separation, command fencing tokens, ACK timeout → DEGRADED, stale-ACK rejection
- Non-blocking timer registry; no `sleep()` in any handler
- Emergency preemption, manual lease with dual expiry, full arbitration policy
- Crash recovery with the two-branch protocol, run before the port opens
- Append-only audit log with server-side filtering
- Dynamic junction creation with conflict-matrix validation
- Controller simulator: ACK / NACK / OFFLINE / delayed ACK / manual
- SSE live streaming
- Operator console: 3D view, live status, controls, concurrent stress test, filterable history,
  junction switching and creation
- **72 passing tests**, including a 400-event randomised soak asserting no invariant ever breaks
- **Verified end-to-end against live Supabase Postgres and Upstash Redis** — all 19 manual drills
  below pass, including the crash-recovery drill

### Found only by running it

Five defects survived both review and the domain suite, and were caught only by driving the real
stack. Each now has a regression test.

| Defect | Why the tests missed it |
|---|---|
| `dispatch()` built its event as `{ ...event, now, commandId }`, so a freshly minted id overwrote the one an ACK was quoting — **no ACK could ever be accepted**, and every junction eventually fell to DEGRADED on a controller answering in 120 ms | The domain tests call `reduce()` directly with the right id already in place |
| A spent `phaseDeadlineAt` was left in the past, so the timer fired immediately, changed nothing and rescheduled itself — an idle junction spun forever, one database transaction per spin | The test driver's `settle()` has a no-progress break |
| Entering fail-safe left stale `GREEN` values in `actualSignals`, so the console would paint a green lamp on a junction in DEGRADED | No test asserted on `actualSignals` *after* degrading |
| `controller.abandon()` on timeout cancelled the pending reply, deleting the exact scenario the simulator's DELAYED mode exists to produce | The simulator is not part of the domain layer |
| On Windows, `../components/JunctionScene` resolved to `junctionScene.js`, silently dropping the 3D view from the bundle | Case-insensitive filesystem; the build only warned |

### Not done

- MQTT transport (bonus)
- Multi-instance deployment (the optimistic lock is in place, but the timer registry and controller
  simulator are per-process)
- Integration tests against a live database

### Next steps, in priority order

1. Run against Supabase, confirm `db:push` / `db:seed` and the crash-recovery drill
2. Integration test suite with a throwaway Postgres container
3. Auto-recovery from DEGRADED with hysteresis and a circuit breaker
4. Full-state reconciliation with the controller rather than ACK-only confirmation
5. MQTT adapter alongside REST
6. Move timers to a durable scheduler so multiple instances can share them

---

## 6. AI / Tool Usage

Claude Code (Sonnet / Opus) was used throughout, as an assistant — every design decision below was
made and directed by me.

**Where it helped**

- Drafting the domain engine, repository, controllers and React components from my specifications
- Writing the test suite from scenarios I specified
- Producing the Architecture Decision Record from my decisions
- Checking current Three.js APIs against r186 via the `cloudai-x/threejs-skills` skill pack, which
  caught several deprecated patterns (`THREE.Clock` → `THREE.Timer`, `PCFSoftShadowMap` →
  `PCFShadowMap`, `requestAnimationFrame` → `setAnimationLoop`)
- Google's `modern-web-guidance` skill for the `content-visibility` / `contentvisibilityautostatechange`
  pattern used to park the WebGL loop off-screen

**Decisions I made myself**

The eight in `docs/Architecture_Decision_Record.pdf` — emergency vs manual precedence, lease
bounds, stale-ACK handling, DEGRADED semantics and recovery, the concurrency strategy, the scoring
formula and its weights, the stack, and the 3D scope.

**Bugs found by testing and running, not by generation**

Nine real defects survived AI generation and my own review. Four were caught by writing the tests:

1. A timer re-armed in the past after `maxGreen`, spinning the registry forever
2. An emergency arrival escaping `DEGRADED` — a safety hole
3. A manual command silently overwriting `EMERGENCY` mode when both landed in one burst
4. A synchronous throw in a timer callback crashing the whole process (`Promise.resolve(fn())` does
   not catch it)

Five more survived the test suite as well, and only appeared when the stack was driven against a
real database — including the worst one, where **no controller ACK could ever be accepted**. They
are listed in *Implementation Status* above, with why each was invisible to the tests.

That ratio is the honest lesson from this build: the generated code reads convincingly and the unit
tests agree with it, because both share the same assumptions. Running it is what disagrees. All
AI-generated code was reviewed, and in several places rewritten, before being committed.

---

## API reference

- **`docs/API_TESTING.md`** — a request-by-request walkthrough with payloads,
  headers and query params, and the response each one actually returns. Every
  example in it was executed against the live deployment.
- `docs/api-collection.json` — importable into Postman, Insomnia or Hoppscotch.

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/api/telemetry/events` | Ingest `VEHICLE_ARRIVED` / `VEHICLE_CLEARED`, idempotent |
| `POST` | `/api/telemetry/events/batch` | Batch ingest (stress test) |
| `POST` | `/api/controller/ack` | Controller reports `ACK` / `NACK` |
| `POST` | `/api/controller/mode` | Set simulator behaviour |
| `GET` | `/api/junctions` | List |
| `POST` | `/api/junctions` | Create with arbitrary phase geometry |
| `GET` | `/api/junctions/:id` | Full state snapshot |
| `POST` | `/api/junctions/:id/commands` | `MANUAL_GREEN_REQUEST` / `RETURN_TO_AUTOMATIC` / `RECOVER` |
| `GET` | `/api/junctions/:id/history` | Filterable audit log |
| `GET` | `/api/junctions/:id/stream` | SSE live state |
| `GET` | `/api/health` | Actor depths, timers, controller, SSE stats |

Errors share one shape:

```json
{ "error": { "code": "STALE_ACK", "message": "…", "details": [] }, "requestId": "…" }
```

```bash
curl -N http://localhost:4000/api/junctions/JUNCTION_A/stream
```

---

## Verification

```bash
npm test                        # 72 domain tests: invariants, policies, faults, telemetry, actor
```

### Drills run against live Supabase + Upstash

Every row below was executed against the real stack, not simulated. All are visible in the audit
log; "forcing a transition" means piling demand on whichever phase is *not* currently green, since
adding vehicles to the phase that already holds green correctly issues no command at all.

| Drill | Observed |
|---|---|
| Normal flow | `ALL_RED → GREEN` on the scheduled phase, ACK confirmed, `diverged` false |
| Same `event_id` twice, concurrently | one `APPLIED`, one `DUPLICATE` (cache), queue `+1` |
| `CLEARED` before its `ARRIVED` | queue unchanged — the tombstone cancelled the late arrival |
| Phase change | observed `GREEN → YELLOW → ALL_RED`, never two conflicting greens |
| Controller **Offline**, force a transition | `DEGRADED`, zero greens, `actualSignals` go *unknown* rather than stale green |
| Manual command while `DEGRADED` | `409 JUNCTION_DEGRADED` |
| Telemetry while `DEGRADED` | still ingested — data plane up, control plane frozen |
| 14 s idle while `DEGRADED` | `controller.sent` unchanged — no retry storm |
| `RECOVER` | back to `AUTOMATIC`, serves the queue it kept |
| Controller **Late ACK**, force a transition | `DEGRADED`, then the late ACK lands and is refused — `STALE_ACK_REJECTED` |
| Five concurrent requests | duplicate suppressed, emergency outranked the manual request, actor `maxObservedDepth = 3` |
| Clear the emergency | returned to `MANUAL` — the mode it had suspended |
| History filters | `event_type` and `direction` narrow server-side, correctly |
| Create junction with a direction in two phases | `422` — ambiguous conflict matrix |
| Create `GATE_IN / GATE_OUT / DOCK_A` junction | `201`, and the engine drives the new geometry |
| **Kill mid-YELLOW, restart** | `ALL_RED → DEGRADED`, 30 queued vehicles survived, orphaned command id audited, manual refused, `RECOVER` restored service |
| Second junction, nothing in flight, same restart | `ALL_RED → AUTOMATIC` — the other recovery branch |
| Idle junction | tick counter stops climbing; the junction genuinely rests |
| Remove `UPSTASH_*`, restart | warning logged, every endpoint behaves identically |
