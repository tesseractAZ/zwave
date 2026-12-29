# Learned Remediation Engine — Design

Status: **M1 rev 2 — post design-review.** Reconciled against `RESEARCH.md`
(M0, verified), then adversarially attacked by a 52-agent design review before
implementation (2026-07-16): 39 confirmed + 7 partial findings — 3 blockers —
all folded into this revision. Section references like *(RESEARCH §0)* point at
the load-bearing finding grounding a decision; *(DR)* marks a rule that exists
because the design review proved its absence was exploitable.

## 1. Purpose

Turn the add-on from a *diagnostic console* into a *diagnostic technician*:
detect Z-Wave mesh symptoms from evidence, explain the probable cause with
provenance, recommend (and — behind explicit opt-in — execute) the remediation
with the best measured track record, and verify whether it actually helped.

Design tenets (inherited from the ecoflow-panel engine, battle-tested there):

1. **Advisory first.** The engine earns trust by being right while doing
   nothing. Automated execution is a separately gated, off-by-default final
   step — never the starting posture.
2. **Evidence or silence.** Every symptom carries provenance (which samples,
   which window, which baseline). No fabricated numbers: an unknown renders as
   `—`, never a guess (honest-nulls rule).
3. **Coherence over single signals.** No detector fires off one counter. A
   symptom requires agreeing signals (e.g. timeout-rate ∧ dwell ∧ fresh
   evidence), the lesson of the ecoflow transient-zero SoC cascade.
4. **Measure before/after or it didn't happen.** Every executed action gets a
   before-window snapshot and an after-window verdict. Outcomes feed learning;
   unverifiable actions never count as successes.
5. **Collapse method, never measurement.** If an input becomes unavailable,
   the detector that needs it goes dormant and says so — it does not
   approximate from a different quantity.
6. **Blast-radius discipline.** Per-node cooldowns, global rate limits, no
   network-wide actions on a schedule, no action on stale evidence, and flap
   suppression so the engine can never oscillate a mesh.
7. **Confidence is part of the answer** *(DR)*. Every symptom narrative and
   every plan candidate carries a `basis` label (measured vs inferred vs
   lore); the UI must never render an inference or a construction-class
   heuristic in the same voice as a measurement.

## 2. Where it sits

```
        HA Core WS (zwave_js/*)          driver WS ws://core-zwave-js:3000
        actions + telemetry              READ-ONLY telemetry (v0.13, §2.1)
                 │                                   │
                 └───────────┬───────────────────────┘
                    zwaveData.ts (snapshots, stats + node-status subscriptions)
                             │
        ┌────────────────────┼──────────────────────────────┐
        │                    │                              │
  historyStore.ts   evidenceStore.ts (M2)             health.ts (scores)
  (sparkline rings)  fine ring + coarse tier +              │
        │            event accumulators + coverage          │
        │                    │                              │
        │            baselines.ts (M3)                      │
        │            per-node learned normals (persisted aggregates)
        │                    │
        │            symptoms.ts (M3)
        │            detectors: dwell+hysteresis+provenance+basis
        │                    │
        │            planner.ts (M4)  ←── outcomes.ts (M5, advisory)
        │            symptom → ranked plan    episodes (action AND no-action)
        │                    │                          ▲
        │            executor.ts (DECIDED v0.72.0: none)  │
        │            gates, cooldowns  ·  human type-CONFIRM populates ┘
        │                    │  (advisory-only: operator runs actions)
        │                    ▼
        │        zwaveActions.ts (EXISTING chokepoint — unchanged gate)
        │
        └────────────► TUI screens: REMEDY (M4) + INTERFERENCE (M6)
                       + Activity Log lines for every engine event
```

The engine **only** mutates the mesh through the existing `ActionRunner`, and
**all actions ride the HA WS** — the driver WS is never used for anything that
transmits RF or mutates state. `write_actions_enabled=false` hard-disables the
executor exactly as it disables the Actions Menu — one gate, two callers.

### 2.1 Read-only driver-WS evidence client (v0.13) *(DR — pulled forward)*

The design review's data-source comparison was decisive: the driver WS is a
strict diagnostic superset of HA Core WS. Decisive driver-only items:
**background RSSI / noise floor** (the only path to real SNR margin and the
DrZWave jamming recipe — HA's `api.py` verifiably strips it), lifeline/route
**health checks** (the real 0-10 rating, with the only mark-dead-safe ping),
**neighbor tables**, **cached lifeline + priority-route reads** (the documented
pre-rebuild safety check), node `last_seen`, and `isListening`/FLiRS flags.
Interference monitoring — a top user priority — is *impossible* via HA alone.

Therefore a **strictly read-only** driver-WS evidence client is pulled forward
from "phase-2 someday" to **v0.13, before M3's baseline schema freezes**, under
hard conditions:

- **Closed command allowlist**: `initialize`/`set_api_schema`,
  `start_listening` (state + statistics events incl. `backgroundRSSI`),
  `controller.get_known_lifeline_routes`, cached priority-route reads. As built
  (`DRIVER_WS_ALLOWLIST`) the list is `set_api_schema`, `start_listening` and
  the log-stream pair `start_listening_logs`/`stop_listening_logs` (v0.26 — the
  S2 SPAN-resync watch; since v0.65.0 also the controller's
  `Turning RF off`/`on` blackout reading; since v0.74.0 also the S2
  duplicate-frame drops behind `repeated-frames`). Since v0.73.0 the
  `start_listening` state dump and its value events also supply each sleeping
  node's declared report interval to `missed-report`, with no new command. The
  lifeline and priority-route reads were never added. **NO health checks, NO
  pings, NO route surgery, nothing that transmits RF.**
  Active health checks stay behind the consent/quiet-window machinery M4/M5
  build.
- **All actions stay on HA WS** through M5 (and beyond, until a separate
  design pass).
- Config: `driver_ws_url` defaulting to `ws://core-zwave-js:3000`;
  empty = disabled. Z-Wave JS UI users point it at their server or disable it.
- **Unreachable / schema-mismatch ⇒ dependent detectors go dormant and say
  so** (collapse method, never measurement) — never a startup failure.
- Pin `schemaVersion ≥ 32` (command renames at 32); refuse outside the tested
  range, log the negotiated schema.
- The socket is unauthenticated: treat it as privileged, **never proxy or
  re-expose it** (not to the TUI, not to ingress, not to logs verbatim).

The M2 evidence schema **reserves fields now** for what v0.13 will feed
(per-channel `bgRssi` in controller samples; per-node `lastSeen`,
`isListening`) so the client lands without a schema migration or baseline
re-learn.

## 3. Module contracts

### 3.1 `evidenceStore.ts` (M2 — reworked per DR)

Persistent, bounded, per-node time-series on `/data`, following the
`historyStore.ts` discipline (atomic temp+rename, schema `v`, host-boot grace
for no-RTC clocks) — plus the disciplines the design review proved necessary:

**Two tiers, both M2 exit criteria** *(DR blocker: baselines had no substrate)*:

- **Fine ring**: one sample per node per evidence tick (`route_poll_interval`, default 10 s),
  ~40 min horizon — feeds recent-window detectors, the baseline fold (each
  engine tick folds the sample it just recorded) and the after-window
  verifier.
- **Coarse tier**: 30-minute buckets × 14 days per node — feeds the
  INTERFERENCE screen's diurnal heatmap, measured route stability, DETAIL's
  EVIDENCE section and, since v0.82.0, one detector, `missed-replies`, which
  judges its last 24 h. Baselines are not built from it: they fold each new fine
  sample directly and persist on their own (§3.2). Each bucket: sample count,
  fresh count, invalid-window count, Σ of each valid delta, flap +
  route-change counts, min/sum/max of *fresh* rssi, count/sum of *fresh* rtt,
  min rate. Staleness is **per-tier**: the 1 h `maxAge` applies to the fine
  ring only; coarse buckets are pruned individually to the 14-day horizon. A
  3-day-old coarse bucket is valid history, not stale state. Under
  **boot-grace** (untrusted clock) the coarse tier and coverage metadata still
  load — only the recency-dependent fine ring is discarded; a daily power blip
  must not wipe two weeks of coarse history.

**Per-sample shape** (fine tier):

| field | source | why *(ref)* |
| --- | --- | --- |
| `dFlaps` | **event-driven accumulator** from `zwave_js/subscribe_node_status`, drained per sample | the hard RF-failure event — level-sampling misses sub-window flaps *(DR)* |
| `dRouteChanges` | accumulator from the existing route-change diff | route churn *(§2.1)* |
| `dS2Resync` | **event-driven accumulator** of S2 SPAN-resync lines from the driver-WS log stream (v0.26), drained per sample; **null** while the log lane is not listening | the S2 nonce-desync fault moves no statistics counter; null rather than 0, so a stopped lane never reads as "none happened" *(DOCS.md §6.11)* |
| `dTx dTimeout dDropTx dRx` | counter deltas w/ guards | rate math; dTimeout is the primary signal *(§0)* |
| `fresh` | was the node **heard** since the previous sample (the HA-side arrival stamp advanced — since v0.64.6 only `commandsTX`, `commandsRX` or `commandsDroppedRX` moves it) AND did `commandsTX`, `commandsRX`, `timeoutResponse` or `commandsDroppedTX` move? A timeout-only, dropped-send-only or dropped-RX-only interval, a (re)subscribe replay with unchanged counters, and a node's first-ever sample are not fresh | pseudo-replication guard: EMAs re-sampled without new events carry no information *(DR)* |
| `lastSeen`, `isListening`, `isFrequentListening` | driver-WS (since v0.13; reserved and null before; null without the link) | schema stability *(§2.1)* |
| `rateKbps`, `routeKey` | LWR | rate-fallback + churn *(§2.2)* |
| `rtt`, `rssi` | node stats (EMA; sentinels ≥125 ⇒ null) | trend — **meaningful only when `fresh`** *(§1.11, DR)* |
| `status` | roster level at capture | dwell context only — **never diffed for flaps** *(DR)* |

Separately, a small per-node **route-failure ring** captures
`routeFailedBetween` event-driven at the moment it appears (it is transient —
overwritten on the next OK transmission, §2.3), never by polling.

**Counter discipline** *(§0, §1.11, DR)*:

- Counters are cumulative since driver start; deltas come from `(t, snapshot)`
  pairs.
- **Whole-window invalidation**: if ANY counter moved backwards, ALL deltas
  for that sample are null — one driver, one restart, one shared lifetime.
  (Per-field nulling let cross-lifetime deltas through.)
- **Max-window bound**: if the gap since the previous sample exceeds ~3× the
  cadence, all deltas null and the window re-baselines — long gaps are not
  time-attributable.
- **Plausibility bound**: a delta exceeding what Z-Wave's shared ~10–20 msg/s
  bandwidth could physically carry in the window ⇒ null + log. This is the
  backstop against fabricated deltas (e.g. a malformed event coerced to 0
  becoming a full-lifetime delta on the next sample).
- **Counters are validated at the source**: `onNodeStats` rejects an event
  whose counter fields are missing/non-finite rather than coercing to 0 — the
  coercion was the fabrication path.
- `null` means "cannot know this window" — absence of evidence, never
  evidence of health.

**Integrity + coverage** *(DR)*:

- The persisted envelope carries the controller **`homeId`**; on the first
  poll that reveals the live home id, a mismatch discards restored evidence
  (and `reset()` immediately rewrites the on-disk file, so a crash cannot
  resurrect the old network's rings).
- **Coverage metadata** that survives ring eviction and restarts: store-level
  `recordingSince`, per-node `firstSeenAt` (its first roster appearance, set
  before any sample) + cumulative sample/fresh counts. "No evidence rows"
  must be distinguishable from "node never communicated" — the ghost
  detector depends on this (§3.5).
- **Wedge guard**: when the roster/stats feed itself is stale (no successful
  poll within max(2× the refresh cadence, 10 s): 10 s at the default 2 s
  cadence), sampling **skips the tick** — a gap in the ring is honest; a
  fabricated healthy window is not. The shutdown flush saves but does not
  synthesize a fresh-timestamped sample from stale caches.
- **Settle deferral** (v0.64.6): a node whose newest statistics event is under
  300 ms old (`STATS_SETTLE_MS`) is sampled on the next tick instead, at most
  one tick in a row; its counter deltas carry into that sample. zwave-js emits
  statistics through a 250 ms leading-and-trailing throttle and increments
  `commandsTX` before it rewrites the route rate, so a sample taken between the
  two events would pair this transmission's counter with the previous frame's
  rate *(§1.11)*.
- Per-node statistics subscriptions are **retried** on failure, not
  fire-and-forgotten; subscription state is part of coverage.

**Controller ring** (one, not per-node): controller serial-link stats
(NAK/CAN/timeoutACK/timeoutResponse/messages) through the same delta+guard
path, with reserved per-channel `bgRssi` fields (v0.13) — the interference
watch (M6) and the controller-degraded detector read these.

**Bounds, enforced not asserted** *(DR)*: on-disk format is genuinely columnar
(parallel arrays per field per node); rtt rounded; all-quiet coarse buckets
older than a day are omitted (a missing bucket = no fresh observations and no
counter deltas, so the readings and delta sums the screens take from the tier
are unchanged; only the sample and bucket counts behind DETAIL's Windows and
History rows, and the spans measured from the first bucket, lose a quiet
stretch older than a day after a restart). Those of the last day are kept
(v0.82.0, `SAMPLED_KEEP_MS`): missed-replies counts the half-hours of the day
a node was sampled in, so an empty half-hour is a recorded one. Honest
math (re-measured after the review caught the first estimate under-populating
columns): worst case ≤ 80 KB/
node serialized (fine 240×10 s + coarse 672×30 min, every column at maximal
width), so **≈3 MB for a 39-node mesh, scaling linearly** (a 232-node mesh
≈ 19 MB on /data — bounded and documented, not the old aspirational "1 MB"
which the review showed was arithmetic fiction; typical real files run far
smaller thanks to sparse buckets and quiet columns). A unit test enforces the
per-node worst case. Flushes are dirty-flagged on a ~15-minute
cadence (5 min until v0.26), plus the symptom engine's prompt save (v0.79.3,
DOCS §7.2.4) and shutdown — not a fixed full-file rewrite every 30 s (SD-card
write amplification). A changed engine carry also writes without a new sample
(v0.79.3), and so does every save while the carry holds a driver link the
server ended that no handshake has followed (v0.79.5).

### 3.2 `baselines.ts` (M3 — statistics specified per series, DR)

Per-node learned "normal", split by **time-of-day band** and — for rssi/rtt —
**stratified by `routeKey`** (a route change legitimately shifts both; a
mixture baseline both false-fires on benign re-routes and mask-inflates MAD).
Baselines are **persisted aggregates** (incremental quantile structures per
node × series × band), updated from each new fine sample (rssi/rtt from
fresh samples only), in their own schema-versioned file (`baselines.json`) — they must
survive restarts and outages; the raw fine ring's 1 h staleness cap does NOT
apply to them.

**The statistic is per-series — one formula does not fit** *(DR)*:

| series class | statistic | degenerate-case rule |
| --- | --- | --- |
| continuous (rssi, rtt) | median + MAD over **fresh samples only** | **MAD floor tied to instrument precision** (≥3 dB rssi, ≥1 EMA step rtt — §1.11); MAD below floor ⇒ "insufficient dispersion evidence", never infinite precision |
| counting (dTimeout, dDropTx, flaps, route changes) | **rate over an aggregation window with a minimum-traffic denominator** (Σd/ΣdTx over ≥T min, ΣdTx ≥ D), tested with a Poisson/binomial tail | mostly-zero series ⇒ MAD is 0 by construction — never use location/scale on counts |
| discrete (rateKbps, routeKey) | categorical change/dwell detection | never location/scale |

**Honest learning units** *(DR)*: minimum-evidence counts **independent
observations** — windows containing actual traffic (`fresh` / dTx > 0), with
coverage across ≥K distinct days per band — never raw 10 s snapshots (which
are ~99% autocorrelated duplicates of driver EMAs). The dormant state renders
as `learning: 3/7 days × active windows`, and detectors stay dormant until
their band graduates (except `rtt-degraded`, which since v0.79.0 judges a
node a confirmation probe can reach against a fixed 300 ms ceiling meanwhile,
§3.3).

**Baseline lifecycle** *(DR)*:

- **Quarantine**: windows inside an active symptom's dwell are excluded from
  baseline updates — the baseline must not chase the pathology. Quarantine is
  bounded: after K weeks of continuous symptom, force a logged re-baseline
  rather than diverge forever.
- **Decay**: aggregates decay with a stated half-life so improvements are
  absorbed deliberately, not never.
- **Forced re-baseline triggers**, each logged: routeKey change (for
  rssi/rtt strata), re-interview, `replace_failed_node` (node-id reuse means a
  different physical device), controller home-id change.

> **As built (v0.14; mesh identity since v0.64.0).** Quarantine is unbounded: a
> node that stays symptomatic keeps its last-healthy normal, and the K-week
> forced re-baseline is not built. Decay is per observation (α = 0.01, `DECAY`
> in `baselines.ts`), not a time half-life. rssi/rtt are not stratified by
> `routeKey`: all their bands are reset when one known route changes to
> another, and since v0.47.0 a route that cannot be seen does not count as a
> change. A node this add-on removes (`removeFailed`), or absent from the roster
> for 5 minutes, loses its baselines. `replace_failed_node` keeps the id; it
> takes it off the roster only from the failed node's removal to the new
> node's addition, which outlasts the 5 minutes only for a slow S2 security
> bootstrap, and is then a departure. Since v0.79.5 a node whose own device
> changes in Home Assistant loses the old device's baselines, evidence, dwells
> and open episodes at the registry load that shows it while the add-on keeps
> running (the roster asks for one when the node becomes ready; after an
> add-on restart before that load there is nothing to compare against, and
> they stay). A change is the
> device id or the hardware id (`<home_id>-<node_id>-<mfr>:<type>:<id>`)
> differing from the record of the last load that listed the node's own
> device: a replacement by another product, or another product included on
> the id inside the eviction dwell (Home Assistant gives it back the device id
> it deleted at the exclusion). One of the same product is the same device
> and keeps them, and so does one carrying a hardware id the node already had
> since it last left the network. An interview that misreads the hardware ids
> is filed under a new device too, which neither Home Assistant nor the
> add-on tells from a replacement: a reset once for each misread value while
> the add-on runs, none when the correct read comes before the next load. The
> device compared is the node's own (a `zwave_js` identifier exactly
> `<home_id>-<node_id>`), whatever the list order: an endpoint child or the
> orphan Home Assistant leaves maps its entities to the node but stands for it
> only while the node's own device is not listed (before v0.79.5 the last
> device listed did). Another config entry's devices are not joined, nor,
> once the home id is known and any of that network's own devices is listed,
> another network's (DOCS §2.3). A home-id mismatch does not decide a
> re-baseline on its own: the learned stores wipe memory, stop saving and ask
> the operator to start fresh, keep, or resume an archive (`homeTag.ts`, DOCS
> §11.13). Of the counting series only the timeout rate is learned: flaps and
> route changes are judged on absolute counts (`dead-flap`, `route-churn`,
> §3.3), and `dDropTx` has no baseline.
> The relative timeout test is a proxy, not a Poisson/binomial tail: the
> window rate must reach max(3 × baseline, 7.5 %) and exceed the baseline by
> 2 points.

**Division of labor — written down** *(DR)*: the health score answers "how is
this node NOW, in absolute terms"; relative detectors answer "did it CHANGE
from its own normal"; the **chronic-absolute detector** (§3.3) bridges the gap
a compare-to-own-baseline engine cannot see — a node that has been bad since
inclusion. All three surface on REMEDY; none substitutes for another.

### 3.3 `symptoms.ts` (M3)

Pure functions `(evidence, baselines) → Symptom[]`. Each symptom:

```ts
interface Symptom {
  kind: SymptomKind;
  nodeId: number | null;        // null = mesh/controller-scoped
  severity: 'watch' | 'warn' | 'crit';
  sinceMs: number;              // dwell start
  evidence: EvidenceRef[];      // provenance: series+window+values
  basis: 'measured' | 'inferred'; // is this observed or a diagnosis-of-exclusion? (DR)
  subsumedBy?: string;          // active mesh-event id demoting (not deleting) this row (DR)
  narrative: string;            // one-line technician-grade explanation
}
```

Initial detector set (thresholds reuse the zwave-js health-check rubric
verbatim where one exists — §3.5):

| kind | fires when (sketch) | confound it must reject *(ref)* |
| --- | --- | --- |
| `chatty-device` | dRx rate ≫ mesh median (orders of magnitude) | normal reporter; S0 3×-airtime *(§4.7)* |
| `chronic-return-path` | per-command timeout rate above the **absolute** health-check-rubric threshold, sustained D days — baseline-independent | the bad-since-inclusion node invisible to relative detectors *(DR)* |
| `controller-degraded` | rising controller NAK/CAN/timeoutACK (serial link) | one node's RF problem *(§2.11)* |
| `dead-flap` | ≥ K transitions/window from the **`dFlaps` event counter** — never from diffing the status column | driver restart (reset guard); silent node ≠ healthy *(§0, DR)* |
| `diurnal-degradation` **(DECIDED 2026-09: NOT BUILT — M6 shipped the diurnal *view* only.** The specified failure series is `dDropTx`, the per-sample delta of `commandsDroppedTX`. On zwave-js 15.29.0 that counter has one increment site (`Driver.ts` `handleSerialAPICommandResult`), and a plain NoAck or a non-jammed Fail never reaches it. It does tick on S0/S2 nonce-report races, which are successful exchanges. The detector as specified could not fire on the failures it is named for, and any fire would call good deliveries failures (DOCS §2.7). A rebuild would need a different failure series, such as the coarse `flaps` column (Alive↔Dead onsets) with acknowledged transmissions as the exposure. That is a new design, not this row.**)** | a node's band median vs its own other-band medians AND vs the mesh same-band norm — persistent night-vs-day asymmetry | time-of-day banding otherwise makes recurring diurnal interference *permanently invisible* — the banding rationale, inverted *(DR)* |
| `edge-cluster` | a **small correlated subset** with shared-signature evidence: shared repeater/`routeFailedBetween` hop, same-band co-movement, co-onset (as built, v0.82.2: a node joins by a problem it has now that began within one sweep plus 30 min of another's on that repeater, and then counts there with any problem until a day after it last did) — the explicit tier between per-node and mesh-level | coincidence (two nodes breaching different metrics at unrelated hours) *(§6, DR)*; a node that has left the repeater (its previous route, v0.82.1) |
| `ghost-suspect` | requires **proven coverage**: store recording the node ≥N days with live subscriptions, zero successful comms AND zero non-dead status in that span; a young/empty store yields `insufficient history (n/N days)`, never a ghost verdict | rarely-woken battery node; store just wiped; subscription failure *(DR blocker)* |
| `mesh-correlated` **(built as `mesh-interference`: ≥ 35 % of ≥ 8 active nodes with ≥ 3 degraded, a 5-min dwell, held until it dips below 20 %; the penalty hold and duty-cycle annotation below are not built)** | breadth over **nodes-with-observable-traffic-in-window** (≥30–40% of active nodes, never an absolute K), sustained ≥2–3 consecutive windows, or corroborating controller-stats degradation | pipeline artifacts: post-gap windows are invalid for correlation (queued deltas aren't time-attributable); single-window unanimity after silence is evidence about the pipeline, not the mesh *(DR)* |
| `missed-replies` | over the last 24 h of coarse buckets, ≥ 4 reply timeouts at ≥ 25 % of acknowledged sends in ≥ 3 half-hours, the newest two judged half-hours missed and the half-hour of the newest miss begun recently (within the longer of 3 h and the sweep cadence plus 1 h), and either misses averaging ≥ 15 % per judged half-hour or the newest two closed judged half-hours each ≥ 50 % missed with every miss of the day in the newest run of misses, with the hold true on the same window, so a raise never rests on one lightly missed half-hour (v0.82.0). `warn` after the dwell; holds while its misses average ≥ 15 % per half-hour that gave a verdict, or its newest judged half-hour missed ≥ 15 % (an answered half-hour counts once, so reported Sets dilute it only by the half-hours they fill, and old misses leaving the day do not clear one still missing at the line), until three judged half-hours in a row are answered, the newest begun 6 h after the half-hour of the newest miss (fewer, or the clock alone, let a node losing replies in pairs flap; random loss near half can still clear and re-raise now and then); once raised, judged on any day that holds an acknowledged send and a half-hour that gave a verdict; listening, non-Dead nodes only | a quiet node's thin 10-min window (the return-path detectors cannot rate it); sleepers and FLiRS (not judged); unsettled open buckets (never "answered"); a day whose half-hours gave no verdict (only Sets or NoOp pings) and a stepped-back clock (cannot judge; a raised one is held) |
| `missed-report` | a **sleeping** node silent past the report interval it **declares**: its Wake Up interval, or else a Configuration parameter labelled as a heartbeat, read from the driver's value DB over the driver-WS (v0.73.0). `watch` past 1.5 intervals, `warn` past 2.5, and one more interval when the silence spans a controller radio-off or a stretch the log stream did not watch. Watched only while the node is not Dead, has been heard at least once, declares an interval above 0, and the driver-WS link is live. Nothing is learned from traffic | a device that declares no interval (never watched: a learned cadence cannot tell a device's timer from a household routine); a heartbeat lost during the nightly NVM-backup radio-off; a node Dead now (node-down owns it) *(DOCS §11.12)* |
| `node-down` | the driver reports the node Dead, sustained through the 5-min dwell (v0.37.0); since v0.79.2 a node not known to be listening (FLiRS, sleeping, capability unknown) first seen Dead within 10 min of a known driver start dwells 90 min instead (known starts only since v0.79.3), and since v0.79.3 a raised node-down is carried across a restart of the add-on — the ordinary outage, whose one or two transitions never reach `dead-flap`'s ≥ K | silence alone: Dead is set only after a failed transmission, and silence past a cadence is `quiet-node` *(§0)* |
| `quiet-node` | mains **listening** node whose last-activity age ≫ its own learned reporting cadence — emits honest "unreachability unknown, no traffic attempted" (state ≠ healthy) (operationally, v0.38, cadence-derived since v0.63.0: no learned cadence — a listening node not Dead now whose `lastSeen` is older than 3 × the configured liveness-sweep cadence, floored at 6 h; a node with no `lastSeen` at all is never accused); since the v0.82.0 review a SHOWN quiet-node stays shown while node-down arms on a node that now reads Dead, and is handed to node-down on the tick that is raised — logged handed over, not cleared | battery/FLiRS within wake interval; nodes with no learned cadence yet; a node Dead now (node-down owns it; a quiet-node already shown is handed to it, not ended) *(DR; §3.7)* |
| `rate-fallback` | the **same routeKey** that previously sustained 100k now persistently below 100k (operationally, v0.64.6: at least 2 separate acknowledged transmissions on that routeKey since its newest 100k reading, the newest below 100k; a detour of up to 2.5 h over one other route does not restart the count, v0.82.2) — same-route regression needs no capability data *(fail-closed: cross-route comparison excluded until driver-WS capability data exists — DR)* | legacy/FLiRS capability cap; single-exchange retry *(§2.2)* |
| `repeated-frames` | the driver drops a node's S2 frames as duplicates in bursts of ≥ 5 drops within a minute, matched in the driver-WS log stream (v0.74.0). `watch` after the dwell while the node has had two bursts in 24 h, or one of ≥ 15. The node is not hearing the controller's acknowledgements, so the link works one way | a single small burst; a node Dead now; a dark log lane (detection is off, and ENGINE says so); drop times are held in memory only, so a restart restarts the count *(DOCS §11.12)* |
| `return-path-degraded` | windowed per-command timeout **rate** (ΣdTimeout/ΣdTx, min denominator) ≫ own baseline, dwell ≥ D | tiny samples; traffic-volume shifts (rate not count — DR); unsupervised-SET-only nodes that need no nonce exchange, and traffic-mix shifts between reply-expecting commands and unsupervised Sets — either direction moves the rate (toward reply-expecting commands can inflate it, toward unsupervised Sets can mask a breach) *(§0)* — supervised Sets DO accrue timeouts, and so does a secure send whose nonce Get is acknowledged but never answered (source-traced on zwave-js 15.27.1; empirical repro still open — RESEARCH §7 item 11) |
| `route-churn` | routeKey churn ≫ baseline + rate/RTT corroboration (**routeSchemeState does not exist on either WS — dropped**; explorer detection only ever as a labelled best-effort log parse) (operationally, v0.30.0: an absolute ≥ 4 LWR route changes in 10 min, at least one within the last 5 min — no baseline and no rate/RTT corroboration; Long-Range nodes excluded) | one legit re-route after topology change *(§2.1, DR)* |
| `rtt-degraded` | RTT median over **fresh** samples ≫ route-stratified baseline, dwell (operationally, v0.14: the newest fresh reading, which is the driver's running average, above the band's median + 4 × its MAD-derived scale, after taking out what a driver restart can still add: the smaller of 0.75^(commandsTX − 1) × (2 s − median) and 0.75^(commandsTX − k0) × (a0 − median) for the first fresh reading a0 of the lifetime, at k0, v0.77.1; the evidence store carries a0/k0 over an add-on restart while the driver keeps running, v0.77.3, so a deploy no longer re-takes a mid-lifetime reading as the seed. The rtt baseline is reset on a route change rather than stratified by route (§3.2 above). Since v0.78.0 the average starts a breach only with corroboration: the two newest raw round trips in the 10-min lookback (`rawRttFrames`, the per-sample recovery the ledger has scored since v0.74.3, §3.6) both above the same line, or, on a node no confirmation can reach (not a ping candidate, or no auto-ping runner), the newest one; once started the average alone holds it. Since v0.79.0, on a node a confirmation probe can reach, a time-of-day band that has not graduated is judged against a fixed 300 ms ceiling (`RTT_CEILING_MS`), and a learned line above 300 ms is capped there. Since v0.79.1, on such a node with the sweep on, a matured breach with no fresh reading left in the window is held on its last slow round trip for up to the sweep cadence + 30 min after it (`RTT_HOLD_MARGIN_MS`); since v0.79.2 one normal round trip owes one confirmation probe, a slow answer keeps the hold, a second normal one ends it, and while it is owed the breach is not held. One slow round trip with nothing behind it owes one verification-lane probe, no other until that round trip leaves the 10-min lookback; the ledger scores the episode on raw round trips, §3.6 below) | route change (settle window); EMA lag; driver restart re-seeds the average (v0.77.1); one slow frame lifts the average over the line alone (v0.78.0); wake latency *(§1.11, DR)* |
| `s2-desync` | ≥ 12 S2 SPAN resyncs in 30 min from the `dS2Resync` accumulator, at least one within the last 5 min — an absolute threshold, not baseline-relative (v0.26; watch, warn at ≥ 3×) | an occasional resync after a missed frame is normal S2 behaviour; a stopped log lane, which reads null rather than zero. Since v0.76.0 it counts the OUTGOING retry alone (the incoming family streams only at `verbose`), at `info` and finer, and a stretch the lane could not see holds a matured symptom instead of clearing it *(DOCS.md §6.11, §7)* |
| `weak-signal` | low RSSI **on a direct (non-routed) node** + delivery corroboration: a ≥5 % timeout rate, or — when too few sends to rate — a failed delivery in the last 30 min (v0.69.0) | routed node (RSSI = last hop, not the device) *(§1.3)*; on an unmeasured window, a node Dead now (node-down owns it) |

**Detection vs advice — two layers, never conflated** *(DR)*:

- **Detection/evidence**: every detector always computes; dwell accumulates
  from the evidence store continuously and is **never reset, paused, or
  suppressed** by another symptom's state. *As built*, that holds for the
  per-node detectors, which a mesh event only demotes (`subsumedBy`). The
  mesh-scoped ladder is exclusive at detection time: an active
  `controller-degraded` event resets a `mesh-interference` dwell still arming,
  and while a mesh or controller event is active no `edge-cluster` starts or
  matures (an arming one's dwell is cleared). One exception (v0.82.0 review): a
  `mesh-interference` or `edge-cluster` already SHOWN when the higher rung
  matures is held — its dwell kept, flagged held and not shown, still judged on
  its own breadth or members, its episode open — and on the tick the event ends
  it is judged afresh (mesh-interference at the raise line; edge-cluster at
  quorum, with the healthy-head gate): shown from its first since, withdrawn, or
  ended. An `edge-cluster` whose head leaves the roster is held the same way
  (its head cannot be gated, its members can): one shown is held, judged on
  its members alone, until the head is back, evicted or replaced by another
  device, or its members fall below the quorum; one arming is
  dropped. Holding is not suppressing: it
  keeps a problem that did not end from being logged as ended and announced
  again. The same holds across kinds on one
  node: a shown `quiet-node` is handed to `node-down`, not ended, on the tick
  `node-down` is raised for that node, not at the first Dead reading; while
  `node-down` arms, a shown `quiet-node` takes node-down's card on each tick
  that reads the node Dead.
- **Advice/presentation**: when a mesh-level event is active, per-node
  symptoms are still emitted but annotated `subsumedBy` — the planner and TUI
  demote them, never delete them. `edge-cluster` reads the evidence store and
  per-node detector state directly, never the post-gate symptom list.

**Mesh-level disambiguation is a ladder, not a label** *(DR)* — evidence
strength first, and never two mesh-scoped symptoms at once:

1. **controller-degraded** (direct serial-link counters — deterministic
   evidence) wins and subsumes mesh-correlated;
2. **flooding** — a `chatty-device` whose dRx outlier onset precedes/coincides
   with the fleet degradation; the chatty symptom is a CAUSE hypothesis and is
   **exempt from suppression by construction**; advice targets the offender;
3. **interference** — the explicit residual, `basis: 'inferred'`, severity
   capped at `warn`, and the narrative must state that no noise-floor
   measurement confirms it — the v0.13 driver-WS client measures the floor, but
   this residual does not consume it yet.

The mesh gate has its own dwell plus an RFC-2439-style decaying-penalty hold
with burst-tolerant thresholds *(§5.3)*: a duty-cycled interferer produces ONE
sustained mesh event with a duty-cycle annotation — one Activity Log line at
open, one at close, flap count folded in.

Every RSSI read rejects sentinels ≥125; every counter read honors null
windows; rssi/rtt ingestion uses **fresh samples only**.

### 3.4 `planner.ts` (M4)

`Symptom → Plan` — a pure, ranked list of candidates (as-built, M4):

```ts
interface Plan {
  kind: SymptomKind;
  nodeId: number | null;
  headline: string;                  // one-line lead recommendation
  candidates: Array<{
    action: ActionKind | null;       // existing verb, or null = PHYSICAL guidance (the majority)
    title: string;
    rationale: string;               // grounded in the RESEARCH causal table; NO numeric dB claims
    basis: 'spec' | 'source' | 'empirical' | 'lore' | 'inference' | 'learned'; // worst-of when chained (DR)
    cost: 'physical' | 'safe' | 'caution' | 'disruptive' | 'destructive';
    blocked: string | null;          // terse reason it can't run now (gate, protocol, precondition)
  }>;
}
```

> `expectedEfficacy` and the `OutcomeLedger` input join in M5 (the learned
> reweighting needs the episode ledger + no-action control arm; §3.6). The M4
> planner is pure `Symptom → Plan` — no history dependency, so it is trivially
> testable and can't regress on a cold ledger. Note the added `action: null`
> case: most correct Z-Wave remediations are **physical** (place a repeater,
> move the stick), not executable verbs — so physical guidance is a first-class
> candidate, and the executable actions are the minority.

The REMEDY screen must render `basis` (e.g. *likely — construction-class
heuristic* vs *confirmed — driver behavior*); **no numeric dB claims in any
rationale template** (M7 ships a lint for this). The causal table is
machine-readable and keyed to RESEARCH sections.

| symptom | first-line recommendation | explicitly NOT | why *(ref)* |
| --- | --- | --- | --- |
| chatty-device / flooding | tune reporting / re-include S2 | any RF remedy | traffic floods the mesh; fix the cause *(§4.7)* |
| controller-degraded | USB-2 extension, relocate stick | per-node action | serial-link symptom ⇒ controller side *(§4.5)* |
| dead-flap | reachability runbook (ping→power-cycle→re-include) | rebuild | a dead node can't be repaired *(§4.4)* |
| edge-cluster | shared-path diagnosis: repeater/placement for the cluster | treating as N independent faults, or as mesh-wide | the exterior-wall pair *(RESEARCH §6, DR)* |
| ghost-suspect (coverage-proven) | `remove_failed_node` — **advise-only, always type-CONFIRM** | rebuild a dead node; any auto path | destructive; the removal attempt is itself the only in-band verification *(§4.4, DR)* |
| mesh-correlated (interference residual) | environment survey; driver-WS noise floor when available | per-node actions | inferred-by-exclusion until measured *(DR)* |
| missed-replies (v0.82.0) | power-cycle the device, then check the path; a value refresh re-measures | re-interview, rebuild, ping | requests are acknowledged, so the device hears; the counters cannot say why replies go missing, and an interview needs the replies that are missing |
| quiet-node | consented, rate-limited ping (never background) | marking unhealthy outright | absence of traffic ≠ absence of node *(§3.4, DR)* |
| rate-fallback (same-route regression) | repeater / relocate | rebuild-first | 9k6 = degraded route, not a routing-table bug *(§2.2)* |
| return-path-degraded, good RSSI, edge-wall | **repeater placement** (interior path) — basis: lore | rebuild | rebuild can't fix a physically bad link *(§4.1, §6)* |
| route-churn **with topology-change evidence** | targeted `rebuild_node_routes` | scheduled/mesh-wide rebuild | rebuild helps *only* on topology change *(§4.1, §4.2)* |

**Hard gates in the planner**: protocol predicate removes route/repeater/
priority candidates for **LR nodes** (rebuild *throws*); rebuild candidates
require **topology-change evidence** and carry the **"may delete manual
priority routes"** warning unconditionally — v0.13 shipped without the
cached-route read that would replace it with a real check; learned reweighting
only after §3.6's controls are met.

The planner is **pure and always-on** — it powers the advisory REMEDY screen
even when execution is fully disabled.

### 3.5 `executor.ts` (DECIDED (v0.72.0): risk-first admission; automatic set empty)

> **Decision (v0.72.0, 2026-09).** The executor tier is decided rather than
> deferred. A verb may run with no operator present only if it passes five
> properties **as this add-on is wired**:
>
> | | Property |
> |---|---|
> | P1 | no effect on a device, or on Home Assistant state that automations trigger on |
> | P2 | an in-band result: the add-on can tell, from the call, what happened |
> | P3 | a fixed frame count, at no more than Normal priority, with no queue-blocking controller command |
> | P4 | nothing persistent to undo |
> | P5 | an effect the outcome ledger can measure apart from what the control arm already receives |
>
> **No verb passes, so the automatic set is empty** — pinned by the type
> checker (`AutoVerb = never` in `server/src/zwave/admission.ts`), not by a
> comment. The table, verb by verb, with the source line that fails each:
>
> | Verb | Fails | Why (source) |
> |---|---|---|
> | `ping` | P2, P3, P5 | HA's ping button drops whether the node responded (`ha/button.py`); Ping priority outranks Normal (`NoOperationCC.ts`, `MessagePriority.ts`); as a remedy its effect cannot be scored, and it began 100 of 106 mains Dead episodes on the reference mesh |
> | `routedRead` | P1, P2, P5 | a Report correcting a stale HA state is a state change (`ha/entity.py`); `refresh_value` only dispatches the poll; both arms already receive it (verification bursts) |
> | `refreshValues` | P1, P2, P5 | the same state correction; sent with `wait_for_result=False`; on 35 of 38 nodes it is the routed read's single Get |
> | `reInterview` | P1, P4 | clears stored values; writes lifeline associations and configuration (`Node.ts`) |
> | `healNode` | P1, P2, P3, P4 | deletes every return route, priority routes included; a true result can hide a failed, unretried SUC-return-route assignment; neighbour discovery blocks the send queue ~2 min per attempt, up to five (`Controller.ts`) |
> | `rebuildAll` | P1, P3, P4 | the same, for every listening node in turn |
> | `stopRebuild` | P4 | can abort a node between route deletion and assignment |
> | `removeFailed` | P4 | permanent; the device must be reset and re-included by hand |
> | `controlEntity` | P1 | switches, dims, locks or opens a real device |
> | `setConfigParam` | P1, P4 | changes device behaviour, persisted in the device |
>
> `ping` and `routedRead` **predate the rule and fail it**. They keep running
> only as auto-ping — the dead-node ladder, the sweep and the verification
> probes (bursts, and since v0.78.0 one rtt-degraded confirmation) — under
> auto-ping's gates and the autonomy pause (DOCS §11.12), and the table says so (`alreadyAutonomousAs`) rather than pretending they pass.
>
> **Evidence qualifies efficacy, never safety.** `NEVER_AUTO` —
> `healNode`, `rebuildAll`, `stopRebuild`, `removeFailed`, `reInterview`,
> `controlEntity`, `setConfigParam` — is a fixed set no option, ledger reading or
> efficacy claim reaches: a repair that deletes routes, wipes an interview,
> removes a device, switches a load or rewrites a setting does not become safe
> because it measured well.
>
> **The safety model, stated completely.** What runs with no one present is
> auto-ping's three lanes and, only while `refresh_trial_enabled` is on, the
> refresh trial's randomized `refreshValues` (as built, below), and nothing
> else. Those frames never command a device, but (a) an answer that corrects a
> wrong Home Assistant state is a state change that state-triggered
> automations react to; (b) a routed read that fails over leaves the
> controller on the route that worked; (c) a listening device that misses a
> frame is marked Dead, and the driver rejects every command queued to it at
> that moment. One switch pauses all of them, and the trial also refuses at
> send time while paused; while paused, a mains device that fails when nothing
> talks to it is not noticed: `quiet-node` fires only after max(6 h, 3 sweep
> intervals) of silence plus its dwell, and then for every idle mains node. A
> pause older than 24 h raises the degraded alarm while auto-ping is running
> for it to stop. Apart from the `p` ping shortcut (safe tier, sent at once),
> every operator action that sends to the mesh runs behind the typed
> `CONFIRM`.
>
> **Any future admission must, all of:** delete that verb's failure rows in
> review; pass the pre-registered randomized trial below; be handed to an
> executor only as a **narrowed handle** holding the admitted verbs — never the
> `ActionRunner` (for the refresh trial:
> `{ refreshValues: (n) => actions.refreshValues(n, 'engine') }`); sit behind
> its own default-off option, independent of `write_actions_enabled`; and be
> explicitly re-consented to.
>
> **The pre-registered protocol** — the only path by which any verb may later
> be admitted:
>
> - episode-level randomization at p = 0.5 at the decision tick, persisted
>   before any send;
> - the before-window frozen at decision time in both arms;
> - experiment tallies undecayed, and kept apart from the operator and ladder
>   arms;
> - a death within 30 min counted as harm in both arms, never filed as
>   confounded;
> - one verdict, at 30 + 30 scoreable closures: pass only if
>   `wilsonLower(treated) ≥ held rate + 0.05` **and** treated deaths ≤ held
>   deaths + 1;
> - a 120-day deadline, after which the pair retires as *not measurable here*;
> - the first direct kill (Dead ≤ 5 min after an automatic send) excludes the
>   node for 7 days; a second within 7 days latches everything off until the
>   owner acts;
> - limits: ≤ 1 per node per 24 h, ≤ 2 per hour, ≤ 6 per day, 09:00–20:00, one
>   in flight, never within 10 min of an operator action, and only while
>   auto-ping runs unsuppressed and unpaused;
> - a permanent ≥ ⅓ holdout after a pass.
>
> **Revisit condition.** A verb is worth trialling only when ENGINE's live-span
> bit for the candidate kind shows ≥ 30 scored closures live ≥ 10 min within
> 30 days (DOCS §9.3 — counted from the dwell start, the clock an executor's
> eligibility would use), **and** the candidate verb differs from what the
> verification lane already sends to both arms.
>
> **As built (v0.75.0, 2026-10).** `server/src/zwave/refreshTrial.ts`, behind
> `refresh_trial_enabled` (default off; DOCS §11.14). Where the build sharpens
> the protocol above:
>
> - **Origin `trial`, not `engine`.** The narrowed handle is
>   `trialHandle((n) => actions.refreshValues(n, 'trial'), refuse)` — frozen,
>   one call — and `refuse` declines at send time when the owner has paused,
>   the node is not Alive, or the Home Assistant socket is not authenticated
>   (a send queued behind the reconnect could outlive a pause set meanwhile). The ledger credits a trial send to no arm, confounds
>   every other episode open on that node, and leaves deaths and route episodes
>   after it to the trial.
> - **Every limit is pre-coin eligibility.** The gates (switch, phase, latch,
>   write actions, the pause read directly, a stable home id, auto-ping fresh
>   and unsuppressed, local hours, an operator action running or within 10 min,
>   one in flight, hourly and daily caps) and the episode filter (live,
>   unconfounded, nothing yet acted on it, ≥ 10 min from its dwell start, mains,
>   Alive, the refresh profile below, a scoreable before-window, no kill
>   exclusion, no decision on the node in 24 h) are all checked before the coin,
>   so both arms face one filter.
> - **Scored at a fixed horizon, not at closure.** When the detector closes an
>   episode depends on traffic, and the treatment supplies traffic, so closure
>   time is itself an effect. Both arms get a verification burst at +20 min and
>   are scored on the round trips of +20–30 min against the before-window frozen
>   at the decision, by the ledger's own `scoreRecovery`; filed at +30. A pause,
>   a route rebuild, or an operator action on the node or the whole mesh inside
>   the window makes the decision unscoreable, and so does a gap of more than
>   2 min between engine ticks inside it (the pause and a rebuild are sampled,
>   so either could have come and gone unseen; operator actions are stamped and
>   caught at any tick); a restart, the node leaving or a mesh change makes it
>   lost.
> - **"One in flight" lasts until filed** (+30 min), not until sent.
> - **The verdict reads the first 30 scoreable decisions per arm**; later ones
>   are counted and shown as "past 30", never analysed.
> - **A direct kill needs a send that may have left** — succeeded, pending, or
>   failed without proof nothing was sent; a refused send kills nothing. It is
>   a safety rule apart from scoring, so it holds for a decision a restart
>   already filed as lost, and a kill that cannot be saved latches the run
>   until the save succeeds. The latch stops the trial only (auto-ping's lanes keep their own gates), and
>   "until the owner acts" is concrete: it clears only when the add-on starts
>   with the option off. An unreadable or malformed trial file, a missing path
>   or an unwritable `/data` latch too, each naming its own remedy, and the file
>   is never overwritten.
> - **The revisit condition's second half is checked per node.** zwave-js's
>   `Node.refreshValues` queries every actuator and sensor CC instance on every
>   endpoint (not every CC); the verification lane sends one Get on the node's
>   switch/light value, or a ping where it has none. A node is eligible only
>   when its refresh sends at least two Gets where the probe reads a value, or
>   at least one where it pings (`refreshQueriesOf`, from the driver's state
>   dump, Notification excluded). On the reference mesh every mains node has one
>   actuator CC and no sensor CC — none is eligible — so the trial, run as
>   pre-registered, sends nothing there and retires at 120 days.
> - **The post-pass ⅓ holdout belongs to admission**, not to the trial: a pass
>   ends the trial and admits nothing.

> **Since written (v0.30, 2026-08):** one narrow autonomous write ships OUTSIDE
> this design — **auto-ping** (`autoPing.ts`, DOCS.md §11.12): opt-in, off by
> default, and it never reads the planner's recommendations. It is not this
> executor. *(Superseded in part by the v0.72.0 decision above: the tier list
> below is the design of record, but no verb — `refresh_values` included —
> passes the admission rule, so `auto_safe` admits nothing.)*
>
> **Amendment (v0.71.0, 2026-09).** Two statements in this document no longer
> describe the shipped build. The liveness sweep has been a background prober of
> every mains node since v0.37 (the §3.4 table's "never background" and the gate
> stack's "never a background poller" describe the planner's consented ping, not
> auto-ping). And auto-ping is no longer ping-only: since v0.70.0 the dead-node
> ladder follows an unanswered ping with one routed read, and since v0.71.0 the
> sweep and the verification bursts send that routed read
> (`zwave_js.refresh_value` on the node's own switch/light value — a single Get,
> read-only) instead of the ping to every node that has such a value (a node with
> none, or one whose read failed to launch in the last 30 min, still gets the
> ping), because an unanswered ping marks a working node Dead and the add-on's
> own pings began 100 of 106 mains Dead episodes over 67 days on the reference
> mesh. The only background writes remain these probes and
> the dead ladder, under the same gates; neither can remove a node or change a
> device's configuration.

> **As-built status.** M4 shipped the planner (§3.4) + advisory REMEDY surface;
> **M5 (v0.16) shipped the learning loop (§3.6) — also advisory-only.** In
> `advise` mode there is **no new execution path**: the planner surfaces
> recommendations and the human runs the executable ones through the *existing*
> type-CONFIRM Actions Menu (v0.9); the outcome ledger's "action arm" is
> populated by those operator actions and by the dead-node ladder's pings
> (booked per actor since v0.72.0, with claims from the operator's arm only). `executor.ts` — the gate-stack
> below — and the `auto_remediation` config knob only earn their existence when
> an **auto** tier drives actions itself. **The engine is kept advisory-only
> by decision, so this module and `auto_remediation` are NOT built**
> and remain a future opt-in; if they are ever built, auto-execution's safety
> must be surfaced and agreed first. The gate-stack below is the design of record
> for that future tier.

The (future) module that would call `ActionRunner` autonomously, behind stacked gates — kept as the design of record; the v0.72.0 decision above narrows it to a handle holding admitted verbs only, and adds the pre-registered trial:

1. `write_actions_enabled` (existing master gate).
2. `auto_remediation: list(off|advise|auto_safe)` — default `off`. `advise` =
   plans surface in TUI + log; human executes via type-CONFIRM. **`auto_safe`
   = refresh-class reads only** (`refresh_values`) — *superseded v0.72.0: the
   admission table fails `refresh_values` on P1, P2 and P5, so the automatic
   set is empty.* *(DR blocker resolved:)*
   **`remove_failed_node` is destructive and NEVER auto-tier** — it is
   advise-only behind type-CONFIRM, requires §3.3's coverage-proven ghost
   evidence, and `isFailedNode` is **not queryable via HA WS**: the removal
   attempt is the only in-band verification, which is precisely why it can
   never be automated. A driver refusal (node responded) is recorded as
   **diagnosis refuted**, not action failure (§3.6). `rebuild_node_routes`
   stays NEVER auto-tier; ping is consented + rate-limited, never a background
   poller *(§3.4)*.
3. **Protocol predicate** — LR nodes: route/repeater/priority candidates
   removed *(§1.10)*.
4. **Topology-change precondition** for any rebuild; **empty/degenerate
   node-selection refuses** (Diskerase — §5.2).
5. Per-node cooldown (≤1× / `engine_cooldown_hours`, default 24 h) +
   exponential backoff *(§5.3)*.
6. Global budget: ≤ `engine_max_actions_per_hour` + a daily cap; **one action
   in flight per mesh** *(§3.6)*.
7. Evidence freshness — no action on stale inputs; quiet abort on WS
   wedge/reconnect.
8. **Busy-mesh precondition** — no diagnostic/rebuild while flooding is
   active *(§3.5, §4.7)*.
9. **Battery/FLiRS guard** — no test-frame actions against battery/FLiRS
   nodes; sleeping-node actions queue until wake; their after-windows key off
   the next wake report *(§4.6, §5.5)*.
10. **`backup_nvm` pre-step** before any disruptive action *(§3.8)*.
11. **Act while the user is awake** (quiet *traffic* window ≠ 2 am) *(§5.2)*.

Execution protocol: before-window snapshot → act via ActionRunner → settle →
after-window → `Outcome`. Every step is an Activity Log line (source
`engine`). Rebuilds are observed via `subscribe_rebuild_routes_progress`
(live-probed) — the after-window starts when the rebuild *finishes*. An
after-window without fresh evidence (wedge, no traffic) yields
**`unverifiable`**, never `improved` *(DR)*.

### 3.6 `outcomes.ts` (M5 — episodes, not just actions; DR)

> **As-built (v0.16, advisory-only by decision).** The ledger is
> `server/src/zwave/outcomes.ts` — a pure store wired into `runEngine`'s symptom
> lifecycle: an episode OPENS when a non-subsumed symptom appears (a subsumed
> one's fate belongs to the mesh event, so counting it would pollute the base
> rate; since v0.37 `node-down`, which the ledger cannot score, opens none;
> since v0.38.1 neither does a node not known to be listening, which also keeps
> out the sleeping nodes `missed-report` (v0.73.0) watches; and since v0.74.0
> neither does `repeated-frames`, a 24-hour burst count that no per-sample
> window can score, whose episode would queue verification reads to the node
> whose link is failing; and since v0.82.0 neither does `missed-replies`, a
> 24-hour count of missed replies, whose verification reads would go to a node
> that does not answer them) and RESOLVES
> only after the symptom has stayed gone through a 10-min
> confirmation window (a blink of improvement is not a recovery, and the dwell
> lets the after-window settle past the transition). An episode of a kind
> whose recovery metric is `none` (`ghost-suspect`, `chatty-device`,
> `edge-cluster`, and the mesh-scoped `mesh-interference` and
> `controller-degraded`) still opens and closes, though no reading can score
> it; since v0.82.0 it books no verification burst at its open or its
> confirmation (DOCS §9.7), and ENGINE and REMEDY say it cannot be scored and
> feeds no arm, rather than that it is being scored (DOCS §4.15). A burst owed to a node auto-ping does not probe
> (Dead, off the roster, not a candidate, not ready) is held, not spent
> unsent: it goes if the node can be probed again first, and is withdrawn on
> the record when the node's last open episode closes or at the first drain
> 10 minutes into the hold (DOCS §9.7). The "action arm" is
> populated through the ActionRunner's `onOutcome` hook (attributed to every
> open episode on the acted node) — by operator type-CONFIRM actions and, since
> v0.30, by the dead-node ladder's pings; since v0.72.0 each is booked to its
> actor, and claims come from the operator's arm alone (DOCS §9.3). `expectedEfficacy` feeds the planner (§3.4) and the
> Remedy screen renders "✓ helped X% (n≈W · N nodes) vs Y% self-heal" or "≈ not
> distinguishable from self-healing" — never a claim while `n < min`. As of
> v0.43.1 the withheld case also names the Wilson lower bound and the bar it
> fell short of ("even pessimistically 52%, short of the 65% bar"), since that
> bound decides every claim and used to be discarded at the ledger boundary.
> `n≈` is written with a decimal because it is a decayed weight saturating near
> 33, not a tally — the node count beside it IS a cumulative tally.
>
> Since v0.74.3 an `rtt-degraded` episode's before- and after-windows are
> scored on raw round trips, not on the driver's running average. Each fresh
> sample contributes the mean raw round trip of its new transmissions,
> recovered from the average and the transmit count as
> `(rtt − 0.75^k·rtt_prev)/(1 − 0.75^k)` with k = dTx (`rawRttOf`), and the
> window takes the median of those. The average forgets a slow command faster
> the more commands follow it, so scoring it credited traffic. A sample with no
> new transmission adds nothing, and tallies learned before v0.74.3 decay out
> with use. The detector (§3.3) tests the average, and since v0.78.0 starts a
> breach only when its two newest raw round trips are over the line too, or,
> where no confirmation can reach the node, its newest one.

The ledger records **every symptom episode**, action taken or not — the
no-action episodes are the control arm the learned layer cannot be honest
without:

- **Verdicts**: `improved | no-change | worse | refused-misdiagnosis |
  unverifiable`. `refused-misdiagnosis` (a driver refusal — e.g.
  `remove_failed_node` on a node that responds — keyed to the **symptom**,
  raising that detector's false-positive bar without touching action efficacy)
  is **auto-detected as of v0.43.1**. It was deferred for two reasons, both now
  addressed:
  - *The hook could not tell a genuine refusal from a transient WS error.* The
    classification happens in the action runner and keys on the **Z-Wave error
    code**, not on message prose — `ZWaveErrorCodes` exists, in the library's
    own words, "to identify errors without relying on the specific wording of
    the error message". The code arrives twice over (`ZWaveError` appends
    ` (ZW0361)`; `FailedZWaveCommand` prefixes `Z-Wave error 361 - `), and HA's
    `async_handle_failed_command` forwards both unchanged.

    `RemoveFailedNode_NodeOK` (361) is the unambiguous refusal.
    `RemoveFailedNode_Failed` (360) covers six outcomes, of which exactly one —
    the standalone "…could not be started because the node responded to a
    ping." — means the device answered; zwave-js pings **three times** before
    asking the controller, so this is the likeliest refusal in practice.
    `· Node N is not in the list of failed nodes` reads like a refusal and is
    **not** one: that branch is reached only after all three pings failed, so
    the device is already proven silent, and scoring it would indict the
    detector for being right. Anything unmatched is `transport` and indicts
    nothing; an unrecognised 360 reason is flagged in the log so the rule can be
    corrected on first sighting.
  - *A node-scoped stamp would wrongly mark non-ghost symptoms.* Refusal
    attribution is scoped by `REFUSAL_INDICTS` (planner.ts) to the symptom kinds
    whose own plan offers that action, so a refused `remove_failed_node` reaches
    `ghost-suspect` and nothing else. The table is asserted against `planFor`
    itself, so it cannot drift from the plans it summarises. **Success**
    attribution is deliberately unscoped and stays node-wide: an action that
    worked may well have fixed every symptom on the node.

  A *successful* action still records via the recovery window as before.
- **Spontaneous-recovery base rate** per symptom kind, measured from episodes
  that resolved with no action — the control arm. *(As-built:)* it is collected
  by **this ledger once it runs (M5+), advisory-only**, from live operator
  behaviour; the two exterior-wall switches that healed unaided (RESEARCH §6)
  are exactly this datum. (The
  design originally slated collection for M3's advisory weeks, but the ledger
  itself is M5, so that is where the base rate accrues.)
- **Success** = the symptom's own *per-command rate* (never a count) improved
  past its release threshold in the after-window, **exceeded the base rate by a
  minimum effect size** (and cannot claim to beat a base rate that has not yet
  been measured), and the before/after windows carried **comparable traffic**
  (tx within a factor band, both above a floor) — otherwise `unverifiable`
  *(DR: traffic-mix shifts must not poison stats in either direction)*. The
  "stayed through a confirmation window" requirement is enforced upstream: the
  episode only resolves after the symptom is gone for 10 minutes.
- `expectedEfficacy` stays null until the action **beats the no-action arm**
  — not merely until minimum-attempts — and renders with its n and a
  "not distinguishable from self-healing" state.
- Exponential (per-episode) decay; the action arm is keyed by
  `(symptom.kind, action, time-of-day band)`. *(Superseded: the arms are not
  banded — a band-summed action rate against an un-banded base rate is a
  Simpson's-paradox confound; DOCS §9.8. Since v0.72.0 they are keyed by actor
  as well.)*

### 3.7 TUI surfaces (M4 advisory + M6 interference)

- **REMEDY screen** (`7`/`y`): symptoms **severity-sorted** (crit→warn→watch,
  recency tiebreak) so the worst are never buried — chronic-absolute rows rank
  alongside anomalies *(DR)*. Each block shows evidence, a one-line narrative
  with `basis`, then the planner's ranked candidates: a marker (▸ executable /
  · physical), title, `[cost · basis]` tag, and — when blocked — a terse inline
  `⊘` reason. Executable candidates run through the existing action keys
  against the node under the screen's own symptom cursor (`↑↓`/`j`/`k`, `▶`):
  `a` opens the Actions Menu; with write actions on, `p` pings at once as the
  one safe-tier shortcut and every other verb arms type-CONFIRM. Subsumed
  rows render demoted
  under their mesh event and carry **no standalone plan** (the mesh event owns
  the recommendation). The screen builds a window worst-first that always
  holds the cursor, and ends with an honest "▾ N more not shown" footer
  (`▴N ▾M` once cards have scrolled off the top) rather than dropping a
  critical silently. Per-candidate learned efficacy annotations shipped in M5
  (v0.16): a runnable candidate shows "✓ helped X% vs Y% self-heal (n)" once the
  action beats the control arm, or "≈ not distinguishable". Since v0.35 a
  blocked candidate, an anti-pattern one included, shows the measurement too,
  never as "✓ helped": "⚠ ledger measured X% here — the block above still
  applies" (in yellow), or "≈ …: measured — not distinguishable from
  self-healing".
- **INTERFERENCE screen** (M6, v0.17 — key `8`/`f`): as-built it shows the
  measured per-channel **background-RSSI noise floor** (median = the masthead
  value) + a fixed-scale −110..−80 dBm trend spark; **controller serial-link
  health** (NAK/CAN/timeout-ACK per-hour, shown apart because a serial fault
  mimics mesh-wide RF trouble — reply-timeout is reported but never sets the
  band); a **diurnal (hour-of-day) heatmap of the mesh-wide RAW timeout rate**
  summed across every node's coarse buckets — deliberately **NOT
  baseline-relative** *(DR: banded baselines are blind to recurring diurnal
  interference by construction — the heatmap is the human's view of what the
  bands absorbed)*, absolute-scaled (0→5%) with an honest "building" state until
  the coarse tier spans the day and null (·) cells for no-traffic hours; and the
  current **correlated-degradation** state from the mesh-interference detector
  (v0.82.0 review: one held under `controller-degraded` reads held, not clear).
  The heavy coarse fold is memoized in `data.interference()` for 10 s and until
  the next engine tick (the screen is pure render). ~~The edge-cluster
  detector/view is not built.~~ **Shipped in v0.20.0** — see `symptoms.ts`
  (`kind: 'edge-cluster'`, gated by `EDGE_MIN_MEMBERS`), surfaced on the Remedy
  screen.

## 4. Config surface (additions, all safe-defaulted for strangers' meshes)

```yaml
# auto_remediation: not built — see the §3.5 decision (v0.72.0): no verb is
#   admitted. It lands only with a verb that passes the pre-registered trial.
engine_enabled: true          # PROPOSED, NEVER IMPLEMENTED — the detectors and
#                             # advisory compute are unconditionally on; there is
#                             # no such add-on option. Listed here as design
#                             # intent only.
driver_ws_url: "ws://core-zwave-js:3000"  # read-only telemetry; empty = disabled (v0.13)
# advanced — not built, see the §3.5 decision; not add-on options:
engine_cooldown_hours: 24     # int(1,168) per-node same-action cooldown
engine_max_actions_per_hour: 2  # int(1,10) global engine-initiated cap
```

Everything else (dwell windows, thresholds, bands) ships as tuned constants —
options only for knobs a stranger genuinely needs.

## 5. Milestones

| | ships | proves |
| --- | --- | --- |
| ~~executor~~ | `executor.ts` gate-stack + `auto_remediation` (off/advise/auto_safe) — **DECIDED v0.72.0: no verb admitted** (§3.5 admission rule, `admission.ts`); the pre-registered trial is the only path to admitting one | — |
| M2 (v0.12) | reworked evidence substrate: fine+coarse tiers, event-driven flaps/route accumulators, freshness, homeId binding, coverage metadata, controller ring, columnar persistence w/ size test | evidence is trustworthy across restarts/resets/wedges — every DR substrate finding closed |
| M3 (v0.14) | baselines (per-series statistics) + detectors + REMEDY advisory | symptoms are right — detectors arm only after their bands graduate (days × active windows) |
| M4 (v0.15) | planner (pure, always-on) + advisory REMEDY surface — severity-sorted, cost/basis-tagged candidates, honest overflow; `advise` runs via the existing type-CONFIRM Actions Menu (no new execution path) | recommendations grounded + auditable, with `basis` labels; rebuild never offered as a runnable candidate |
| M5 (v0.16) | episode ledger (`outcomes.ts`) + learned efficacy on the Remedy screen — **advisory-only**: the action arm is populated by operator type-CONFIRM actions and (since v0.30) the dead-node ladder's pings, booked per actor since v0.72.0 with claims from the operator arm only; the spontaneous-recovery control arm accrues from untouched recoveries | the loop learns honestly against a no-action control arm; an action is credited only when it beats self-healing by a real margin with comparable traffic |
| M6 (v0.17) | interference-watch screen (key `8`/`f`): measured noise floor + trend, controller serial-link health, diurnal raw-timeout-rate heatmap, correlated-degradation state | correlated/diurnal interference visible; measured (driver-WS noise floor), not inferred; heatmap raw not baseline-relative |
| M7 (v0.18) | complete `DOCS.md` system & engine reference (12 chapters) + `SECURITY.md` + a printable `.docx`/`.pdf` manual built in CI (`scripts/build-docs-docx.py`). The no-dB-numbers guard already ships as a planner test (`no candidate fabricates a numeric dB / dBm claim`, `planner.test.ts`); defaults are safe-defaulted for strangers' meshes (read-only, driver-WS empty=disabled) | the whole system is documented from source; the offline manual stays current; safe for other users' meshes |
| v0.13 | read-only driver-WS evidence client (§2.1) | noise floor + last_seen + capability flags feed the reserved schema before baselines learn |

Each lands as its own `vX.Y`, typecheck+tests+adversarial review, same
pipeline as v0.5–v0.11. The repository is **public**, and each version is cut
as a GitHub Release with the printable manual attached (`publish-release.yml`).
That workflow also builds and pushes a **multi-arch container image** to GHCR
(`ghcr.io/<owner>/{arch}-zwave-tui`), which is what `image:` in `config.yaml`
points the Supervisor at — so an install pulls a prebuilt image rather than
building from source. (An earlier revision of this section said the opposite;
`config.yaml:25` and `publish-release.yml` are the record.)

### 5.1 After M7 — the honesty milestones

M2–M7 built the engine. Everything after is about the same question asked of
the engine itself: **can a screen be trusted to mean what it says?** Grouped by
what each run proved, rather than listed per release.

| | ships | proves |
| --- | --- | --- |
| coverage is not health (v0.46–v0.48) | partial-coverage empty state; the route-change baseline wipe fixed; dossier yardsticks bridged | "no symptoms" is separated from "no detector could fire" |
| fleet verdicts agree with their own screen (v0.52, v0.58, v0.60) | empty-state token keyed to the branch that rendered; the mesh meter counts what the scorer failed; symptoms on the roster; ordering claims that match the sort | the summary line and the detail beneath it cannot contradict each other |
| measurements are measurements (v0.54, v0.59, v0.61) | RSSI domain rule applied at the store; fail-closed on an unknown route; a floored reliability denominator; one spelling per reading; the score declares how much of itself is assumption | a number on screen is a measurement or is labelled as not one |
| nothing clips into a lie (v0.45, v0.51, v0.55–v0.56) | whole-token shedding (`shedLine`/`fieldStrip`/`fitBits`), then `clipWords` for prose; ladders that shed whole *forms* | degradation is disclosed, never silent — a row that runs out of room says so rather than ending mid-claim |
| the ledger's voice (v0.41–v0.44) | ENGINE screen; `worse` tallied apart from `no-change`; harm gated on the control arm's own regression rate; provenance (`n` + node count) beside every rate | a learned claim carries the evidence behind it, and an idle ledger is distinguishable from an absent one |
| the log can be read (v0.50, v0.53) | severity written to the sink; `LogSink` for silent subsystems; `fatal` for the bootstrap catch; descriptor reclaim; session teardown on both transports | an operator grepping the container log can find the one line that matters |
| the machine-readable boundary (v0.57, v0.65–v0.68) | engine conclusions as HA entities + enriched `/api/health`, from one shared builder; a blind statistics feed raises `degraded` (v0.65); a `published_at` heartbeat so a stopped publisher can be told apart from a healthy mesh (v0.66); `detectors_unmeasured` beside `detectors_ready` (v0.67); route failures as a fifth entity (v0.68) | what the engine concludes is reachable by something other than a person at a terminal |

The verification gate grew with them: **mutation coverage** (`zwave_tui/server/scripts/mutation-check.mjs`)
is now the release gate, with `MISSING`, `AMBIGUOUS`, `INVALID`, `HUNG` (its
tests were stopped after 15 minutes) and `RELABEL` (a mutant still marked
equivalent that the suite now kills) all counted as failures and a pre-flight
that refuses to run over a stale anchor, over a test name with no test file
(`UNMAPPED`) or over two entries that make the same edit (`DUPLICATE`).
