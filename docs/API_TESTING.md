# API Testing Guide

Every request below was executed against the live deployment, and the expected
results are what actually came back — not what the code is supposed to do.

## Setup

**Base URL** — pick one:

| | |
|---|---|
| Live | `https://csi-factory-interlock-api.onrender.com` |
| Local | `http://localhost:4000` |

> The live API is on Render's free plan. If it has been idle for 15 minutes the
> first request takes 30–60 seconds while it wakes. Send `GET /api/health`
> once and wait before starting.

In Hoppscotch, create an environment with:

| Variable | Value |
|---|---|
| `baseUrl` | `https://csi-factory-interlock-api.onrender.com` |
| `junctionId` | `JUNCTION_A` |

Then write URLs as `<<baseUrl>>/api/health`.

**Headers** — every `POST` needs exactly one:

```
Content-Type: application/json
```

`GET` requests need no headers at all.

**About `event_id`** — it is the idempotency key, so a value that has been used
once will come back as `DUPLICATE` forever. When a test below says *change the
id*, edit the last digit before re-sending.

---

# Part 1 — Happy path

Work through these in order.

### 1.1 Health

```
GET  <<baseUrl>>/api/health
```

**Expect 200.** Look at `actors` — one entry per junction, with `processed`
counting the engine turns taken so far.

### 1.2 List junctions

```
GET  <<baseUrl>>/api/junctions
```

**Expect 200**, with `JUNCTION_A` in the list.

### 1.3 Full state snapshot

```
GET  <<baseUrl>>/api/junctions/<<junctionId>>
```

**Expect 200.** The fields that matter:

| Field | Meaning |
|---|---|
| `desiredSignals` | what we have commanded |
| `actualSignals` | what the controller has confirmed |
| `diverged` | true while a command is in flight |
| `mode` | `AUTOMATIC` / `MANUAL` / `EMERGENCY` / `DEGRADED` |
| `phaseState` | `GREEN` / `YELLOW` / `ALL_RED` |
| `phases[].score` | why the scheduler picked what it picked |

### 1.4 Reset the controller to healthy

```
POST  <<baseUrl>>/api/controller/mode
```

```json
{ "junction_id": "JUNCTION_A", "mode": "AUTO_ACK" }
```

**Expect 200.** Do this before anything else, in case a previous test left the
simulator offline.

### 1.5 A vehicle arrives

```
POST  <<baseUrl>>/api/telemetry/events
```

```json
{
  "event_id": "test-001",
  "junction_id": "JUNCTION_A",
  "type": "VEHICLE_ARRIVED",
  "direction": "NORTH",
  "vehicle_id": "truck-001",
  "vehicle_type": "TRUCK",
  "sequence_no": 1,
  "timestamp": "2026-12-07T10:00:00.000Z"
}
```

**Expect 200**, `"status": "APPLIED"`.

Now re-send **1.3** a few times over the next 20 seconds. You should see
`ALL_RED → GREEN` on `NS`, and `diverged` flicking true then false as the
command is confirmed.

---

# Part 2 — Idempotency

### 2.1 The same event twice

Send **1.5 again, unchanged**.

**Expect 200**, `"status": "DUPLICATE"`, `"detectedBy": "cache"`.

Check `GET /api/junctions/JUNCTION_A` — `queues.NORTH.count` has **not** gone
up. The `event_id` primary key is the real guarantee; the cache only saves a
database round trip.

### 2.2 Same vehicle, different event id

```json
{
  "event_id": "test-002",
  "junction_id": "JUNCTION_A",
  "type": "VEHICLE_ARRIVED",
  "direction": "NORTH",
  "vehicle_id": "truck-001",
  "vehicle_type": "TRUCK",
  "sequence_no": 2,
  "timestamp": "2026-12-07T10:00:01.000Z"
}
```

**Expect 200**, `"status": "DUPLICATE"` — but note `detectedBy` is absent this
time. The cache did not catch it (new `event_id`); the *engine* did, because
queues are keyed by `vehicle_id`. One truck cannot be in the queue twice.

---

# Part 3 — Out-of-order events

This is the pair that would leak a phantom vehicle in a naive implementation.

### 3.1 A clearance that overtakes its arrival

```
POST  <<baseUrl>>/api/telemetry/events
```

```json
{
  "event_id": "ooo-001",
  "junction_id": "JUNCTION_A",
  "type": "VEHICLE_CLEARED",
  "direction": "WEST",
  "vehicle_id": "ghost-1",
  "sequence_no": 500,
  "timestamp": "2026-12-07T10:05:00.000Z"
}
```

**Expect 200**, `"status": "OUT_OF_ORDER"`. We have never seen `ghost-1`, so a
tombstone is recorded.

Check `queues.WEST.count` first — note the number.

### 3.2 The arrival turns up late

```json
{
  "event_id": "ooo-002",
  "junction_id": "JUNCTION_A",
  "type": "VEHICLE_ARRIVED",
  "direction": "WEST",
  "vehicle_id": "ghost-1",
  "vehicle_type": "FORKLIFT",
  "sequence_no": 499,
  "timestamp": "2026-12-07T10:04:59.000Z"
}
```

**Expect 200**, `"status": "OUT_OF_ORDER"`.

**Now check `queues.WEST.count` again — it must be the same number as before.**
The late arrival cancelled against the tombstone instead of enqueuing a vehicle
that has already left.

### 3.3 Clearing a vehicle that never existed

```json
{
  "event_id": "ooo-003",
  "junction_id": "JUNCTION_A",
  "type": "VEHICLE_CLEARED",
  "direction": "EAST",
  "vehicle_id": "never-existed",
  "sequence_no": 501,
  "timestamp": "2026-12-07T10:06:00.000Z"
}
```

**Expect 200.** Check `queues.EAST.count` — it must not be negative. Removal is
by identity, never by decrementing a counter.

---

# Part 4 — Validation (all should be refused)

Every one of these returns **422** with
`{ "error": { "code": "VALIDATION_FAILED", "details": [...] } }`. Read
`details` — it names the exact field and problem.

| # | Change to the 1.5 payload | Why it is refused |
|---|---|---|
| 4.1 | delete `"event_id"` | required |
| 4.2 | `"direction": "north"` | must be UPPER_SNAKE_CASE |
| 4.3 | `"timestamp": "not-a-date"` | must be ISO-8601 or epoch ms |
| 4.4 | `"vehicle_type": "HELICOPTER"` | not one of the four types |
| 4.5 | delete `"vehicle_type"` | required on `VEHICLE_ARRIVED` |
| 4.6 | add `"nickname": "bob"` | schemas are `.strict()` |
| 4.7 | `"sequence_no": -5` | must be non-negative |
| 4.8 | `"event_id": ""` | must not be empty |

### 4.9 Unknown junction

Set `"junction_id": "NO_SUCH_JUNCTION"`.

**Expect 404**, code `JUNCTION_NOT_FOUND`.

### 4.10 Unknown direction

Set `"direction": "UPWARDS"` (valid format, but not configured on this
junction).

**Expect 422**, code `UNKNOWN_DIRECTION`. Note this is caught by the *engine*,
not the schema — the schema cannot know which directions a junction has.

---

# Part 5 — Operator commands

### 5.1 Manual override

```
POST  <<baseUrl>>/api/junctions/<<junctionId>>/commands
```

```json
{ "type": "MANUAL_GREEN_REQUEST", "phase_id": "NS" }
```

**Expect 202.** In the returned `state`, `mode` is `MANUAL` and `manual` has
`msUntilIdleExpiry` ≈ 30000 and `msUntilHardExpiry` ≈ 120000.

### 5.2 Conflicting command (last-write-wins)

Immediately send the same request with `"phase_id": "EW"`.

**Expect 202.** Then check the audit log (Part 8) for `COMMAND_SUPERSEDED` —
the old target was replaced, but any clearance already running was allowed to
finish rather than being cancelled.

### 5.3 Release it

```json
{ "type": "RETURN_TO_AUTOMATIC" }
```

**Expect 202**, `mode` back to `AUTOMATIC`.

### 5.4 Release when not in manual

Send 5.3 again straight away.

**Expect 409**, code `NOT_IN_MANUAL`. Refused rather than silently ignored.

### 5.5 Recover when nothing is wrong

```json
{ "type": "RECOVER" }
```

**Expect 409**, code `NOT_DEGRADED`.

### 5.6 Unknown phase

```json
{ "type": "MANUAL_GREEN_REQUEST", "phase_id": "DIAGONAL" }
```

**Expect 422**, code `UNKNOWN_PHASE`.

### 5.7 Try to write a signal directly

```json
{ "type": "SET_SIGNALS", "signals": { "NORTH": "GREEN" } }
```

**Expect 422.** There is no endpoint in this API that accepts a raw signal
state — Safety Invariant #3 is enforced by the shape of the schema, so this
request has nowhere to land.

### 5.8 Command on an unknown junction

```
POST  <<baseUrl>>/api/junctions/NO_SUCH/commands
```

**Expect 404.**

---

# Part 6 — Controller faults

This is the part worth spending time on.

### 6.1 Take the controller offline

```
POST  <<baseUrl>>/api/controller/mode
```

```json
{ "junction_id": "JUNCTION_A", "mode": "OFFLINE" }
```

**Expect 200.**

### 6.2 Force a transition it cannot answer

First `GET /api/junctions/JUNCTION_A` and note `activePhaseId`. Send two
vehicles to a direction belonging to **the other** phase.

> This matters: adding vehicles to the phase that already holds green correctly
> issues no command at all, so nothing would time out and the test would look
> like it failed.

```json
{
  "event_id": "fault-001",
  "junction_id": "JUNCTION_A",
  "type": "VEHICLE_ARRIVED",
  "direction": "EAST",
  "vehicle_id": "fault-truck-1",
  "vehicle_type": "TRUCK",
  "sequence_no": 600,
  "timestamp": "2026-12-07T10:10:00.000Z"
}
```

Now poll `GET /api/junctions/JUNCTION_A` for about 10 seconds.

**Expect:** `diverged` goes true, then after the ACK deadline:

- `mode` → `DEGRADED`
- every `desiredSignals` value → `RED`
- `actualSignals` for the directions that were moving → **`null`**, not `RED`

That last one is deliberate. We commanded them red and never heard back, so the
honest answer is *unknown*. Showing `RED` would be claiming something we cannot
verify, and showing `GREEN` would paint a green lamp on a junction in fail-safe.

### 6.3 Manual is refused in fail-safe

```json
{ "type": "MANUAL_GREEN_REQUEST", "phase_id": "NS" }
```

**Expect 409**, code `JUNCTION_DEGRADED`.

### 6.4 But telemetry keeps flowing

Send another vehicle (new `event_id`). **Expect 200**, and the queue count goes
up. The data plane stays up while the control plane is frozen, so the scheduler
has an accurate picture the moment recovery happens.

### 6.5 No retry storm

Note `controller.sent` from `GET /api/health`. Wait 30 seconds. Check again.

**Expect the number to be unchanged.** An offline controller must not produce
an endless stream of retries.

### 6.6 Recover

```json
{ "junction_id": "JUNCTION_A", "mode": "AUTO_ACK" }
```
then
```json
{ "type": "RECOVER" }
```

**Expect 202**, `mode` → `AUTOMATIC`, and within ~20 seconds a phase holds green
again — serving the queue it kept throughout.

### 6.7 A stale ACK

```
POST  <<baseUrl>>/api/controller/ack
```

```json
{
  "junction_id": "JUNCTION_A",
  "command_id": "00000000-0000-0000-0000-000000000000",
  "result": "ACK"
}
```

**Expect 409**, code `STALE_ACK`.

The `command_id` is a fencing token. A late ACK describes a moment in the past;
applying it would write a false `actual_state` and could, in the worst case, let
two phases believe they hold green.

### 6.8 Drive the controller by hand

```json
{ "junction_id": "JUNCTION_A", "mode": "MANUAL" }
```

Now send a vehicle to force a transition, then `GET /api/junctions/JUNCTION_A`
and copy `pendingCommand.id`. Send:

```json
{ "junction_id": "JUNCTION_A", "command_id": "PASTE_THE_ID_HERE", "result": "ACK" }
```

**Expect 200.** You are the PLC. Send `"NACK"` instead and the junction drops
straight to `DEGRADED`.

Set the mode back to `AUTO_ACK` when you are done.

### 6.9 Invalid values

| Request | Expect |
|---|---|
| `{"junction_id":"JUNCTION_A","command_id":"x","result":"MAYBE"}` | 422 |
| `{"junction_id":"JUNCTION_A","mode":"EXPLODE"}` | 422 |

---

# Part 7 — Creating junctions

These prove no geometry is hardcoded.

### 7.1 A three-approach junction

```
POST  <<baseUrl>>/api/junctions
```

```json
{
  "id": "JUNCTION_DOCK",
  "name": "Dock bay",
  "config": {
    "phases": [
      { "id": "MAIN", "directions": ["GATE_IN", "GATE_OUT"] },
      { "id": "DOCK", "directions": ["DOCK_A"] }
    ]
  }
}
```

**Expect 201.** Not a four-way cross, and no compass names. Then
`GET /api/junctions/JUNCTION_DOCK` and send a vehicle to `DOCK_A` — the engine
drives the new geometry without a code change.

### 7.2 Rejections

All **422** except the last.

| # | Body change | Why |
|---|---|---|
| 7.2a | `phases: [{id:"A",directions:["NORTH","SOUTH"]},{id:"B",directions:["SOUTH","EAST"]}]` | `SOUTH` in two phases → "may these be green together?" has two answers |
| 7.2b | one phase only | a junction needs at least two to be worth signalling |
| 7.2c | two phases both `id: "A"` | phase ids must be unique |
| 7.2d | `"minGreenMs": 20000, "maxGreenMs": 10000` | max must exceed min |
| 7.2e | `"manualIdleMs": 60000, "manualHardMs": 30000` | the hard cap must exceed the idle window |
| 7.2f | `"id": "has spaces!"` | letters, digits, `_` and `-` only |
| 7.2g | `"id": "JUNCTION_A"` | **409** `JUNCTION_EXISTS` |

---

# Part 8 — Audit log and filters

### 8.1 Everything

```
GET  <<baseUrl>>/api/junctions/<<junctionId>>/history?limit=50
```

**Query params**

| Key | Value |
|---|---|
| `limit` | `50` |

### 8.2 Filter by event type

| Key | Value |
|---|---|
| `event_type` | `ENTERED_DEGRADED` |
| `limit` | `20` |

Other useful values: `STALE_ACK_REJECTED`, `EMERGENCY_PREEMPTION_STARTED`,
`COMMAND_SUPERSEDED`, `OUT_OF_ORDER_IGNORED`, `RECOVERED_FROM_RESTART`,
`MANUAL_HARD_EXPIRED`.

### 8.3 Filter by direction and mode

| Key | Value |
|---|---|
| `direction` | `NORTH` |
| `mode` | `DEGRADED` |

Filtering is server-side — the log is append-only and unbounded, so paging it
all to the client in order to hide most of it would be the wrong shape.

### 8.4 Which event types exist

```
GET  <<baseUrl>>/api/junctions/<<junctionId>>/history/facets
```

### 8.5 Bad params

| Params | Expect |
|---|---|
| `limit=0` | 422 |
| `limit=501` | 422 (the cap is 500) |
| `mode=SLEEPING` | 422 |

---

# Part 9 — Emergency

### 9.1 Emergency outranks everything (except fail-safe)

Take manual control first:

```json
{ "type": "MANUAL_GREEN_REQUEST", "phase_id": "NS" }
```

Then send an ambulance to a direction in the **other** phase:

```json
{
  "event_id": "emg-001",
  "junction_id": "JUNCTION_A",
  "type": "VEHICLE_ARRIVED",
  "direction": "EAST",
  "vehicle_id": "ambulance-1",
  "vehicle_type": "EMERGENCY",
  "sequence_no": 700,
  "timestamp": "2026-12-07T10:20:00.000Z"
}
```

**Expect 200**, and in the state:

- `mode` → `EMERGENCY`
- `previousMode` → `MANUAL` (suspended, not discarded)
- `emergency.vehicleId` → `ambulance-1`
- `manual.paused` → `true` — the lease clock is frozen, so a long preemption
  does not silently eat the operator's override window

Watch the clearance: it still goes `GREEN → YELLOW → ALL_RED → GREEN`. Emergency
changes *which* phase is chosen and *when*, never the sequence.

### 9.2 Manual is refused during an emergency

```json
{ "type": "MANUAL_GREEN_REQUEST", "phase_id": "NS" }
```

**Expect 409**, code `EMERGENCY_IN_PROGRESS`.

### 9.3 Clear it

```json
{
  "event_id": "emg-002",
  "junction_id": "JUNCTION_A",
  "type": "VEHICLE_CLEARED",
  "direction": "EAST",
  "vehicle_id": "ambulance-1",
  "sequence_no": 701,
  "timestamp": "2026-12-07T10:21:00.000Z"
}
```

**Expect 200**, and `mode` returns to **`MANUAL`** — the mode it suspended, not
`AUTOMATIC`. The remaining lease time resumes from where it was paused.

---

# Part 10 — Concurrency

Hoppscotch sends one request at a time, so use the batch endpoint, which
dispatches with `Promise.all` on the server.

```
POST  <<baseUrl>>/api/telemetry/events/batch
```

```json
{
  "events": [
    { "event_id": "burst-1", "junction_id": "JUNCTION_A", "type": "VEHICLE_ARRIVED", "direction": "NORTH", "vehicle_id": "b1", "vehicle_type": "TRUCK", "sequence_no": 800, "timestamp": "2026-12-07T10:30:00.000Z" },
    { "event_id": "burst-1", "junction_id": "JUNCTION_A", "type": "VEHICLE_ARRIVED", "direction": "NORTH", "vehicle_id": "b1", "vehicle_type": "TRUCK", "sequence_no": 800, "timestamp": "2026-12-07T10:30:00.000Z" },
    { "event_id": "burst-2", "junction_id": "JUNCTION_A", "type": "VEHICLE_ARRIVED", "direction": "EAST", "vehicle_id": "b2", "vehicle_type": "EMERGENCY", "sequence_no": 801, "timestamp": "2026-12-07T10:30:00.100Z" },
    { "event_id": "burst-3", "junction_id": "JUNCTION_A", "type": "VEHICLE_ARRIVED", "direction": "EAST", "vehicle_id": "b3", "vehicle_type": "FORKLIFT", "sequence_no": 802, "timestamp": "2026-12-07T10:30:00.200Z" },
    { "event_id": "burst-4", "junction_id": "JUNCTION_A", "type": "VEHICLE_ARRIVED", "direction": "SOUTH", "vehicle_id": "b4", "vehicle_type": "EMPLOYEE_VEHICLE", "sequence_no": 803, "timestamp": "2026-12-07T10:30:00.300Z" }
  ]
}
```

**Expect 200**, and in the response:

- `applied: 3`, `duplicates: 1` — exactly one copy of `burst-1` survived
- `results[]` shows what the engine decided for each

Then `GET /api/health` and look at `actors[0].maxObservedDepth` — above 1 means
requests really did queue behind each other rather than running in parallel.

Finally check the audit log: one clean ordered sequence, and no two conflicting
directions ever green together.

---

# Cleanup

```json
{ "junction_id": "JUNCTION_A", "mode": "AUTO_ACK" }
```

If the junction is left in `DEGRADED`, send `{ "type": "RECOVER" }`. If an
ambulance is still queued, clear it by `vehicle_id` — `mode` will stay
`EMERGENCY` until you do.

To remove a junction you created:

```
DELETE  <<baseUrl>>/api/junctions/JUNCTION_DOCK
```

**Expect 204.**
