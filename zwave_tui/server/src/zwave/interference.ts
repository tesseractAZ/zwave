/**
 * INTERFERENCE view (M6, DESIGN.md §3.7) — a pure summary of the mesh's RF
 * environment for the INTERFERENCE screen. Nothing here detects or acts; it
 * assembles what the evidence store + driver-WS already measured into one
 * cached, render-ready view:
 *
 *   • the background 900 MHz NOISE FLOOR (per channel + a representative value)
 *     and its recent trend — the only path to real interference measurement
 *     (HA's WS strips backgroundRSSI; the driver-WS client, v0.13, restores it);
 *   • CONTROLLER SERIAL-LINK health (host↔stick NAK/CAN/timeout rates) — a
 *     serial fault masquerades as mesh-wide RF trouble, so it is shown apart;
 *   • a DIURNAL (hour-of-day) heatmap of the mesh-wide RAW timeout rate, summed
 *     across every node's coarse buckets. This is deliberately NOT
 *     baseline-relative (DESIGN, DR): time-of-day-banded baselines are blind to
 *     recurring diurnal interference by construction, so this heatmap is the
 *     human's view of exactly what the bands absorbed — a persistently hot hour
 *     (a smart meter at 02:00, a baby monitor overnight) stands out;
 *   • the current CORRELATED-degradation state from the mesh-interference
 *     detector — inferred-by-exclusion until the noise floor corroborates it.
 *
 * Interpretation thresholds are rules-of-thumb for 800-series 900 MHz Z-Wave: a
 * background floor near −100 dBm is quiet; the near-radio ideal is ≈ −110.
 */

import type { InterferenceView } from '../types';
import type { ControllerSample, CoarseBucket, CtrlCoarseBucket } from './evidenceStore';
import type { Symptom } from './symptoms';
import { medianNoiseFloor } from './health';

export interface InterferenceInput {
  now: number;
  /** Current per-channel background RSSI (ch0..3), or null when no live reading. */
  bgChannels: (number | null)[] | null;
  /** Controller serial-link samples (newest last) — bg trend + serial rates. */
  controllerSamples: ControllerSample[];
  /** Long-horizon controller noise-floor buckets (30-min, oldest first) — the
   *  multi-day floor trend that survives restarts. Empty ⇒ no coarse trend yet. */
  controllerCoarse: CtrlCoarseBucket[];
  /** Per-node coarse buckets (30-min × 14-day) for the diurnal heatmap. */
  coarseByNode: Map<number, CoarseBucket[]>;
  /** Live symptoms — the correlated-degradation state + degraded-node count. */
  symptoms: Symptom[];
  /** A shown mesh-interference HELD under controller-degraded (v0.82.0
   *  review): live, its breadth still over the release line, but not among
   *  `symptoms`. Absent reads as false. */
  heldMesh?: boolean;
}

const HOURS = 24;
/** Below this an hour's rate is not meaningful → null.
 *
 *  EXPORTED (v0.49.0) so the screen can name the floor it renders against. The
 *  screen's HEAT_MAX and this were set independently, and their product is the
 *  one-timeout saturation artefact: at 20 tx a SINGLE timeout is a 5% rate,
 *  which is exactly HEAT_MAX — so one dropped frame in a quiet hour paints a
 *  fully-saturated cell that reads like sustained interference. */
export const MIN_HOUR_TX = 20;
const MIN_SERIAL_SAMPLES = 2;

/** Classify a background RSSI floor (dBm). Higher (less negative) = noisier. */
function noiseBand(floor: number | null, real: boolean): InterferenceView['noise']['band'] {
  if (!real || floor == null) return 'unknown';
  if (floor <= -98) return 'clean';
  if (floor <= -88) return 'elevated';
  return 'noisy';
}

/** MEDIAN of the representative channels — `medianNoiseFloor`, the one rule
 *  (health.ts, v0.75.2) the masthead, the health score and the detectors also
 *  use: the leading contiguous run of channels (a null ends it), the values
 *  that are readings (finite, negative, above -120 dBm). One function, so no two
 *  screens can show two different "noise floor" numbers. */
function medianFloor(channels: (number | null)[] | null | undefined): number | null {
  return channels ? medianNoiseFloor(channels) : null;
}

export function computeInterference(input: InterferenceInput): InterferenceView {
  // ── Noise floor + trend ────────────────────────────────────────────────
  const channels = input.bgChannels ?? [null, null, null, null];
  const floor = medianFloor(channels); // median — matches the masthead noiseFloor
  const real = floor != null;
  const band = noiseBand(floor, real);
  // Trend = per-channel median per controller sample that carried a bg reading
  // (the ~40-min fine ring).
  const trend: number[] = [];
  for (const s of input.controllerSamples) {
    const m = medianFloor([s.bg0, s.bg1, s.bg2, s.bg3]);
    if (m != null) trend.push(m);
  }
  // Long-horizon coarse trend = one MEAN floor per 30-min bucket (oldest first),
  // the persisted multi-day tier. `trendCoarseDays` is the honest span it covers.
  const trendCoarse: number[] = [];
  // THE NOISIEST SAMPLE IN EACH BUCKET (v0.49.0), carried alongside the mean.
  // `floorMax` is folded and persisted per 30-minute bucket and was averaged
  // away before any screen saw it — so a five-minute interference burst,
  // diluted across 30 minutes of quiet, drew a flat line. The burst is the
  // thing an operator is looking for; the mean is what hides it.
  //
  // The fallback is the MEAN, never 0: 0 dBm would paint the top of a
  // -110..-80 scale as a permanent alarm.
  const trendCoarseMax: number[] = [];
  // AND THE QUIETEST (v0.62.0) — the one member of the v0.49.0 "nothing is
  // folded, persisted and then averaged away" sweep that was missed. The peak
  // answers "was there a burst?"; the FLOOR of the floor answers a different
  // question the mean cannot: has the background itself risen, so that even the
  // quiet moments are noisier than they were? That is a persistent degradation
  // rather than an event, and it is the one an operator cannot see coming.
  const trendCoarseMin: number[] = [];
  let firstBucketT0: number | null = null;
  let lastBucketT0: number | null = null;
  for (const b of input.controllerCoarse) {
    if (b.floorN <= 0) continue;
    const mean = b.floorSum / b.floorN;
    trendCoarse.push(mean);
    // Index-aligned with trendCoarse by construction — both pushed inside the
    // same guard, so a consumer can zip them without a length check.
    trendCoarseMax.push(b.floorMax ?? mean);
    trendCoarseMin.push(b.floorMin ?? mean);
    if (firstBucketT0 == null) firstBucketT0 = b.t0;
    lastBucketT0 = b.t0;
  }
  const trendCoarseDays =
    firstBucketT0 != null && lastBucketT0 != null ? (lastBucketT0 - firstBucketT0) / 86_400_000 : 0;

  // ── Controller serial-link health ──────────────────────────────────────
  const cs = input.controllerSamples.filter((s) => s.fresh);
  let nak = 0, can = 0, tmoAck = 0, tmoResp = 0, spanMs = 0;
  if (cs.length >= MIN_SERIAL_SAMPLES) {
    spanMs = Math.max(0, cs[cs.length - 1].t - cs[0].t);
    // Fencepost: sum deltas from the SECOND sample on. cs[0]'s delta covers the
    // window BEFORE the span (up to cs[0].t) and must not be attributed to it;
    // each of cs[1..last]'s deltas covers a sub-window inside [cs[0].t, last].
    for (let i = 1; i < cs.length; i++) {
      const s = cs[i];
      nak += s.dNak ?? 0; can += s.dCan ?? 0;
      tmoAck += s.dTimeoutAck ?? 0; tmoResp += s.dTimeoutResponse ?? 0;
    }
  }
  const spanH = spanMs / 3_600_000;
  const perH = (x: number): number | null => (spanH > 0 ? x / spanH : null);
  const nakPerH = perH(nak), canPerH = perH(can), tmoAckPerH = perH(tmoAck), tmoRespPerH = perH(tmoResp);
  // "strained": any of the true serial-fault counters (NAK/CAN/timeoutACK) is
  // non-trivial. timeoutResponse is a per-node reply timeout, NOT a serial
  // fault, so it is reported but does NOT set the band.
  let serialBand: InterferenceView['serial']['band'] = 'unknown';
  if (spanH > 0) {
    const worst = Math.max(nakPerH ?? 0, canPerH ?? 0, tmoAckPerH ?? 0);
    serialBand = worst >= 5 ? 'strained' : 'healthy';
  }

  // ── Diurnal heatmap (raw mesh-wide timeout rate by hour-of-day) ─────────
  const toByHour = new Array<number>(HOURS).fill(0);
  const txByHour = new Array<number>(HOURS).fill(0);
  let minT0 = Infinity, maxT0 = -Infinity;
  for (const buckets of input.coarseByNode.values()) {
    for (const b of buckets) {
      const h = new Date(b.t0).getHours(); // LOCAL hour-of-day
      if (h < 0 || h >= HOURS) continue;
      toByHour[h] += b.dTimeout;
      txByHour[h] += b.dTx;
      if (b.t0 < minT0) minT0 = b.t0;
      if (b.t0 > maxT0) maxT0 = b.t0;
    }
  }
  const diurnal = toByHour.map((to, hour) => ({
    hour,
    tx: txByHour[hour],
    rate: txByHour[hour] >= MIN_HOUR_TX ? to / txByHour[hour] : null,
  }));
  const coverageDays = Number.isFinite(minT0) ? Math.max(0, (maxT0 - minT0) / 86_400_000) : 0;

  // ── Correlated degradation ─────────────────────────────────────────────
  // The mesh-interference detector owns the coherent "degraded X of Y active"
  // ratio (its narrative carries it). We do NOT re-derive a ratio here — a
  // separately-computed numerator/denominator can be incoherent (X > Y, X of 0).
  // We only count distinct symptomatic nodes for the honest inactive-case label.
  const mesh = input.symptoms.find((s) => s.kind === 'mesh-interference');
  // Count distinct DEGRADED nodes. Exclude controller-degraded (the stick, not a
  // node) and edge-cluster (its nodeId is the shared repeater the detector
  // requires to be HEALTHY — counting it would mislabel a node the engine just
  // declared fine; the cluster's degrading members are already counted via their
  // own per-node symptoms).
  const degradedNodes = new Set(
    input.symptoms.filter((s) => s.nodeId != null && s.kind !== 'controller-degraded' && s.kind !== 'edge-cluster').map((s) => s.nodeId),
  ).size;
  // HELD (v0.82.0 review): a shown mesh event whose breadth goes on while
  // controller-degraded is raised is not emitted, so it is not in `symptoms`;
  // read from them alone it drew the green all-clear, or "not correlated",
  // while the engine kept it live and its episode open. Its narrative states
  // the ladder's rank and claims no cause: the held event may be the flooding
  // variant, whose own text names that traffic as the likely cause.
  const held = mesh == null && input.heldMesh === true;
  const correlated = {
    active: mesh != null,
    held,
    degradedNodes,
    narrative: mesh
      ? mesh.narrative
      : held
        ? 'Many nodes are still degraded together, but controller-degraded is raised and outranks a mesh event, so the mesh event is held — live, but not among the shown symptoms.'
        : degradedNodes > 0
          ? `${degradedNodes} node${degradedNodes === 1 ? '' : 's'} degraded, but not correlated into a mesh event.`
          : 'No correlated mesh degradation.',
  };

  return {
    noise: { channels, floor, real, trend, trendCoarse, trendCoarseMax,
    trendCoarseMin, trendCoarseDays, band },
    serial: { nakPerH, canPerH, tmoAckPerH, tmoRespPerH, band: serialBand, spanH },
    diurnal,
    coverageDays,
    correlated,
  };
}
