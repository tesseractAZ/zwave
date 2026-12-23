/**
 * NODE DETAIL — the per-node dossier (v0.22, scrollable full-screen).
 *
 * A full-frame card for the node the operator has selected on the Overview.
 * Stacked sections, top to bottom:
 *
 *   header        [8] Kitchen Lamp — alive — 100 (A)          W F
 *   IDENTITY      manufacturer/model · security · radio caps · power · area
 *   LIVE LINK     status glyph + lastSeen · RTT · RSSI + SNR margin · timeout %
 *   LIVE ENTITIES every HA entity on the node + its CURRENT state (v0.22)
 *   CONFIG PARAMS the device's Z-Wave configuration parameters (v0.22)
 *   ROUTES        LWR (and NLWR) repeater chains, per-hop RSSI, data rate, fails
 *   TRAFFIC       commands TX/RX, dropped TX/RX, response timeouts
 *
 * The dossier is taller than a terminal, so it SCROLLS: `view.detailScroll` is
 * the first visible body row. The renderer clamps it to the real range and
 * writes the clamped value back (same sticky-window pattern the Log screen
 * uses). `↑↓`/`j`/`k` scroll; `<`/`>` step to the adjacent node (top of its
 * dossier). The flag legend is pinned at the very bottom, outside the scroll.
 *
 * Everything is coloured by the same health discipline the Overview uses:
 * green healthy, yellow weak, red failing, cyan asleep/info, grey no-data/mains.
 * The renderer is pure aside from the documented scroll write-back; it reads the
 * cached DataProvider values and returns exactly view.rows lines ≤ view.cols.
 */

import { honestPct } from '../ledgerText';
import { c, clipWords, lr, padEnd, truncate, visLen } from '../ansi';
import { gauge, meter, signalBars, sparkline } from '../gauges';
import {
  NodeStatus,
  type ConfigParam,
  type ConfigParamsResult,
  type EntityLiveState,
  type FirmwareInfo,
  type NodeSnapshot,
  type RouteStat,
  type ScreenCtx,
} from '../../types';
import { centeredNotice } from './overview';
import { downsampleMean } from './interference';
import { frame, hstack, splitCols, type Keycap, type StackCol, shedLine } from '../chrome';
import { responseTimeoutPct } from '../../zwave/health';
import { isPingCandidate } from '../../zwave/autoPing';
import { RTT_CEILING_MS } from '../../zwave/symptoms';
import { rssiColor, marginColor, rttColor, timeoutPctColor, rssiReading } from '../bands';


/** protocolDataRate → human label (shared vocabulary with the Overview). */
const DATA_RATE_LABEL: Record<number, string> = { 1: '9.6k', 2: '40k', 3: '100k', 4: 'LR' };

/** One-line meaning for each health flag, shown in the footer for this node. */
const FLAG_MEANING: Record<string, string> = {
  D: 'dead',
  S: 'stale',
  W: 'weak signal',
  F: 'response timeouts',
  R: 'route failed',
  L: 'high latency',
  I: 'interview incomplete',
  B: 'battery low',
  U: 'firmware update',
};

/** How long fleet-wide statistics silence must last before the dossier says so
 *  (v0.48.0). Two poll intervals of headroom over the ~2-minute cadence, so a
 *  single missed event is not reported as a dead feed. */
const STATS_STALE_MS = 10 * 60_000;

export function renderDetail(ctx: ScreenCtx): string[] {
  // Set inside the EVIDENCE block; rendered in frame()'s telemetry slot, which
  // sits outside the scroll window.
  let pinned: string | null = null;
  const { view, data, visibleNodes } = ctx;
  const W = view.cols;
  const H = view.rows;

  // Guard: nothing selected (empty roster / out-of-range index).
  const n = visibleNodes[view.selected];
  // Guard against a pathologically small frame the box couldn't fit into. This
  // runs FIRST: below ~6 rows there is no room for a command bar either.
  if (W < 24 || H < 6) {
    return centeredNotice(view, 'NODE DETAIL', [c.grey(n ? 'terminal too small' : '[no node selected]')]);
  }
  if (!n) {
    // Name the REASON. A filter committed on the Overview can empty the roster,
    // and the bare "[no node selected]" card gave no hint that a filter was why.
    const why = view.filter
      ? `No node matches “${view.filter}”`
      : 'No node selected — pick one on the Overview';
    return centeredNotice(view, 'NODE DETAIL', [c.grey(why)], [['1-9', 'SCREENS'], ['Q', 'BACK']]);
  }

  const health = data.scoreFor(n.nodeId);
  const noise = data.noiseFloor();
  const inner = W - 2; // interior width (2 = the left/right gutter)

  // Kick the lazy per-node config-parameter fetch (idempotent + throttled in the
  // data layer). The result surfaces on a later frame via data.configParams().
  data.requestConfigParams(n.nodeId);

  /* ── build the full (unwindowed) interior content rows ───────────────────── */
  const body: string[] = [];
  const sep = () => body.push(SEP); // marker → a full-width rule when rendered
  const pushG = (s: string | null): void => {
    if (s != null) body.push(s); // graphic augment; null ⇒ didn't fit its columns
  };

  // Flagship graphic — a wide health gauge. The node's identity, status, and
  // score live in the title rule (chrome), so they aren't repeated here.
  if (!dead(n)) pushG(healthGauge(health.score, health.grade, inner));
  // HOW MUCH OF THAT GAUGE IS ASSUMPTION (v0.61.0). Signal (25%) and Route
  // (20%) fall back to a NEUTRAL 0.7 when there is nothing to measure, so up to
  // 45% of a grade can stand on defaults — and the composite discarded every
  // lane contribution, so nothing said so. A `C` built half out of defaults and
  // a `C` built out of measurements are different claims about a device, and
  // only one is worth acting on. Directly under the gauge, in the SCROLLING
  // content, so it is inside the row budget rather than appended past it.
  if (!dead(n) && (health.assumedPct ?? 0) > 0) {
    body.push(truncate(
      c.yellow(`  ⚠ ${health.assumedPct}% of this grade is assumed`) +
      c.grey(` — ${(health.assumedLanes ?? []).join(' + ')} not measured; credited at neutral`), W));
  }
  sep();

  // IDENTITY — device, security, radio capabilities, power, location.
  body.push(section('IDENTITY'));
  {
    const dev = [n.manufacturer, n.model].filter(Boolean).join(' ').trim();
    body.push(kv('Device', dev || c.grey('unknown device'), inner));
    const fwRow = firmwareRow(n.firmware, inner);
    if (fwRow) body.push(fwRow);

    let sec: string;
    if (n.isSecure === true) {
      sec = c.green('secure') + (n.securityClass ? c.grey(' · ') + c.white(n.securityClass) : '');
    } else if (n.isSecure === false) {
      sec = c.yellow('unencrypted');
    } else {
      sec = c.grey('security unknown');
    }
    body.push(kv('Security', sec, inner));

    const caps: string[] = [];
    caps.push(n.isController ? c.cyanB('controller') : n.isRouting ? c.white('routing') : c.grey('end-device'));
    caps.push(n.isLongRange ? c.blue('Long-Range') : c.grey('mesh'));
    if (n.ready) caps.push(c.grey('interviewed'));
    else caps.push(c.yellow('interviewing'));
    body.push(kv('Radio', caps.join(c.grey(' · ')), inner));

    body.push(kv('Power', powerLabel(n), inner));
    // Battery gauge for battery-powered nodes (level% also shown in Power text).
    if (n.battery != null) {
      pushG(batteryGauge(n.battery.level, n.battery.isLow, inner));
    }

    const loc =
      (n.area ? c.white(n.area) : c.grey('no area')) +
      c.grey(' · ') +
      c.grey(`${n.entities.length} entit${n.entities.length === 1 ? 'y' : 'ies'}`);
    body.push(kv('Area', loc, inner));
    // The HA device_registry id (v0.35). Carried on every snapshot since v0.3
    // and displayed nowhere — while being the exact string you need for a
    // `device_id:` target in an automation or a template, and one that HA's own
    // UI makes awkward to copy. Shown last: identity you occasionally need,
    // not a number you read at a glance. Omitted when the registry join failed
    // rather than printing an empty field.
    if (n.deviceId) body.push(kv('HA id', c.grey(n.deviceId), inner));
  }
  sep();

  // LIVE LINK — reachability + RF quality of the last exchange.
  body.push(section('LIVE LINK'));
  {
    const s = n.stats;
    const glyph = statusGlyph(n.status);
    const seen = s.lastSeen != null ? c.grey(`seen ${fmtAge(Date.now() - s.lastSeen)} ago`) : c.grey('never seen');
    const statusVal = glyph.color(glyph.ch + ' ' + n.statusLabel) + c.grey('  ') + seen;
    // A DEAD/UNKNOWN node's cached RTT is the last reading BEFORE it stopped
    // answering. Overview, Topology and the Heatmap all grey their stale RF
    // cells; this dossier — the one screen you open to diagnose a dead node —
    // was the fourth consumer of that rule and never got it, so it reported
    // `RTT 20 ms` in health green two rows above its own `RSSI —`.
    // Band the DISPLAYED value, not the raw one. The driver reports fractional
    // milliseconds; the Overview rounds before banding, so 99.6 ms printed
    // "100 ms" in two different colours on two screens for one reading.
    const rttShown = s.rtt == null ? null : Math.round(s.rtt);
    const rttVal =
      rttShown == null ? c.grey('—')
        : dead(n) ? c.grey(`${rttShown} ms`)
        : rttColor(rttShown)(`${rttShown} ms`);
    body.push(twoCol('Status', statusVal, 'RTT', rttVal, inner));

    // RSSI + SNR margin (rssi − noiseFloor). Sentinels read as no-signal. A
    // DEAD/UNKNOWN node's cached RSSI is stale (it hasn't answered) → '—', so the
    // dossier never shows a strong signal beside an unreachable status. A ROUTED
    // node's `stats.rssi` is the LAST-HOP (repeater→controller) ACK reading, not
    // the device's own signal, so it is shown NEUTRAL grey rather than health-
    // coloured — mirroring the score's refusal to grade it (health.ts).
    const rssi = dead(n) ? null : validRssi(s.rssi);
    const routed = !n.isLongRange && (s.lwr?.repeaters?.length ?? 0) > 0;
    let rssiVal: string;
    let marginVal: string;
    if (rssi == null) {
      rssiVal = c.grey('—');
      marginVal = c.grey('—');
    } else {
      // Rounded before display: the live noise floor is fractional, so an
      // unrounded margin renders as "+35.062 dB" and can overflow its cell.
      const m = Math.round(rssi - noise);
      const rc = routed ? c.grey : rssiColor(rssi);
      const mc = routed ? c.grey : marginColor(m);
      rssiVal = rc(`${rssi} dBm`) + (routed ? c.grey(' last-hop') : '');
      marginVal = mc(`${m >= 0 ? '+' : ''}${m} dB`) + (data.hasRealNoise() ? '' : c.grey(' est'));
    }
    body.push(twoCol('RSSI', rssiVal, 'Margin', marginVal, inner));

    // Graphics: SNR-margin quality meter + RSSI/RTT trend sparklines. Skip the
    // live SNR meter for a routed node (its margin is last-hop, not the device's);
    // the historical trends below stay, being clearly past readings.
    if (rssi != null && !routed) pushG(snrRow(Math.round(rssi - noise), data.hasRealNoise(), inner));
    const hist = data.history(n.nodeId);
    const rssiHist = hist.rssi.filter((v) => rssiReading(v) != null);
    const rttHist = hist.rtt.filter((v) => Number.isFinite(v) && v >= 0);
    // Same stale rule as the RTT/RSSI/Timeouts rows around them: a DEAD/UNKNOWN
    // node's history rings end at its last healthy answer (kept on purpose,
    // zwaveData never clears them), and lastColor graded that final sample —
    // so the dossier drew health-green sparklines directly under its own
    // greyed `RSSI —`, while the Overview greyed the identical trend cell for
    // the same node. Grey EXPLICITLY: `undefined` would hand sparkline its
    // relative zoneColor default, not neutrality.
    const trendColor = (vals: number[], band: (v: number) => (s: string) => string) =>
      dead(n) ? c.grey : lastColor(vals, band);
    pushG(trendRow('Signal', rssiHist, 'dBm', trendColor(rssiHist, rssiColor), inner));
    pushG(trendRow('Latency', rttHist, 'ms', trendColor(rttHist, rttColor), inner));
    // Long-horizon coarse RSSI trend (~2h, 1 pt/min); needs a few points first.
    const longRssi = data.historyLong(n.nodeId).rssi.filter((v) => rssiReading(v) != null);
    // NOT a fixed span (v0.41): the coarse ring is 1 point per minute of the
    // node's OWN samples, so 120 points is two hours on a chatty node and five
    // days on the quiet ones this detector exists for. Label what it is — a
    // long-horizon trend — rather than a duration nothing measures.
    if (longRssi.length >= 3) pushG(trendRow('Sig long', longRssi, 'dBm', trendColor(longRssi, rssiColor), inner));
    // The coarse RTT trend was accumulated, persisted, restored AND bridged —
    // and read by no screen (v0.49.0). Its RSSI twin above has rendered since
    // v0.41; this is the same data on the same horizon for the series that
    // actually arms a detector. `trendColor`, never the raw band: shipping
    // lastColor once already drew health-green sparklines under a greyed
    // `RSSI —` for a dead node.
    const longRtt = data.historyLong(n.nodeId).rtt.filter((v) => Number.isFinite(v) && v >= 0);
    if (longRtt.length >= 3) pushG(trendRow('RTT long', longRtt, 'ms', trendColor(longRtt, rttColor), inner));

    // Response-timeout % via the SHARED responseTimeoutPct — the same figure the
    // Overview TMO column shows. Numerator is timeoutResponse (an ACKed
    // reply-expecting command — a Get, a supervised Set, or a secure send's
    // nonce Get — whose reply was lost), NOT commandsDroppedTX (RESEARCH.md §0);
    // the raw drop counters live honestly in the TRAFFIC section below.
    const pct = responseTimeoutPct(s);
    const timeouts = Math.min(s.timeoutResponse, s.commandsTX);
    // Same rule, and the SHARED band (this had a fourth private copy of the
    // timeout thresholds — 5/15 — that bands.ts was meant to retire).
    const tmoColor = dead(n) ? c.grey : timeoutPctColor(pct ?? 0);
    let dropVal =
      pct == null
        ? c.grey('— (no TX yet)')
        : tmoColor(`${pct.toFixed(1)}%`) + c.grey(` (${timeouts} of ${s.commandsTX} tx)`);
    if (pct != null) {
      const va = inner - 11;
      const dm = meter(pct / 100, 8, { dir: 'lowGood', color: tmoColor });
      if (va - visLen(dropVal) >= 10) dropVal = lr(dropVal, dm, va);
    }
    body.push(kv('Timeouts', dropVal, inner));
  }
  sep();

  // LIVE ENTITIES — every HA entity on this node + its CURRENT state (v0.22).
  {
    const ents = [...data.entityStates(n.nodeId)].sort(
      (a, b) => a.domain.localeCompare(b.domain) || a.name.localeCompare(b.name),
    );
    body.push(section('LIVE ENTITIES') + c.grey(`  ${ents.length}`));
    if (ents.length === 0) {
      body.push(note('no entities on this node', inner));
    } else {
      // Multi-up on wide frames (v0.27). Entity rows are short, so at 200 cols
      // a one-per-line list wasted most of the width AND pushed everything
      // below it off the visible window — the dossier scrolls, so rows spent
      // here are rows the operator has to page past. Two or three columns cut
      // the section's height by the same factor and reveal more of the node.
      for (const line of columnize(ents, (e, w) => entityRow(e, w), inner)) body.push(line);
    }
  }
  sep();

  // CONFIG PARAMETERS — the device's Z-Wave configuration values (v0.22).
  {
    const cfg = data.configParams(n.nodeId);
    body.push(section('CONFIG PARAMETERS') + configCountTag(cfg));
    // Same treatment: a device with 20+ parameters is otherwise 20+ rows of a
    // scrolling document, each using a fraction of the available width. Only
    // the PARAMETER ROWS are columnised — status/empty notes stay full width so
    // an explanation is never split across a column boundary.
    if (cfg.status === 'ready' && cfg.params.length > 1) {
      // Columnise the PARAMS, re-rendering each at its own column width.
      // Passing pre-rendered full-width rows through columnize was a real
      // defect: configParamRow right-aligns the value at `inner` via lr(), so
      // hstack's left-anchored cut at the narrower column width deleted every
      // VALUE while the labels still rendered — silent, undisclosed loss of the
      // only content the section exists to show, at 80 cols and wider.
      for (const line of columnize(cfg.params, (prm, w) => configParamRow(prm, w), inner)) {
        body.push(line);
      }
    } else {
      // Status/empty notes and the single-param case stay full width, so an
      // explanation is never split across a column boundary.
      for (const row of configRows(cfg, inner)) body.push(row);
    }
  }
  sep();

  // ROUTES — the last working route (and next-to-last, if present).
  body.push(section('ROUTES'));
  {
    const lwr = n.stats.lwr;
    if (n.isLongRange) {
      body.push(kv('LWR', c.blue('direct to controller (Long-Range star)'), inner));
    } else if (!lwr) {
      body.push(kv('LWR', c.grey('no route data yet'), inner));
    } else {
      pushRoute(body, 'LWR', lwr, inner, dead(n));
    }
    if (!n.isLongRange && n.stats.nlwr) {
      pushRoute(body, 'NLWR', n.stats.nlwr, inner, dead(n));
    }
  }
  sep();

  // TRAFFIC — command counters (per-node lifetime, from node statistics).
  body.push(section('TRAFFIC'));
  {
    const s = n.stats;
    const dTx = s.commandsDroppedTX > 0 ? c.yellow(String(s.commandsDroppedTX)) : c.grey('0');
    const dRx = s.commandsDroppedRX > 0 ? c.yellow(String(s.commandsDroppedRX)) : c.grey('0');
    const to = s.timeoutResponse > 0 ? c.yellow(String(s.timeoutResponse)) : c.grey('0');
    const line =
      c.label('TX ') + c.white(String(s.commandsTX)) + c.grey(' · ') +
      c.label('RX ') + c.white(String(s.commandsRX)) + c.grey('  ·  ') +
      c.label('dropped ') + c.grey('tx ') + dTx + c.grey(' rx ') + dRx + c.grey('  ·  ') +
      c.label('timeouts ') + to;
    body.push(truncate('  ' + line, inner));
  }

  // EVIDENCE — what the ENGINE can see for this node (v0.35). Everything above
  // is what the node reports; this is whether anyone was listening. The store
  // has tracked it since M2 and no screen has ever read it back.
  {
    const cov = data.evidenceCoverage?.(n.nodeId) ?? null;
    const coarse = data.evidenceCoarse?.(n.nodeId) ?? [];
    if (cov) {
      sep();
      body.push(section('EVIDENCE'));
      // Hoisted (v0.59.0) so BOTH RSSI rows in this dossier can qualify
      // themselves. `stats.rssi` is the signal from whatever repeater relayed
      // the frame, so for a routed node every RSSI row here describes a link
      // the device is not on either end of.
      const routedHere = !n.isLongRange && (n.stats?.lwr?.repeaters?.length ?? 0) > 0;
      const feeds =
        feedTag('status', cov.statusFeedLive) + c.grey(' · ') + feedTag('stats', cov.statsFeedLive);
      const watched = fmtAge(Date.now() - cov.firstSeenAt);
      body.push(twoCol('Feeds', feeds, 'Watched', c.white(watched), inner));
      // Fresh vs total is CUMULATIVE since first sight — a chronic share, not
      // a now-reading (the counters are lifetime, so it cannot move fast). It
      // is labelled "lifetime" for exactly that reason: a node that went stale
      // yesterday still shows last month's green here, and pretending
      // otherwise was the review's finding, not a feature (v0.35).
      const pct = cov.samples > 0 ? Math.round((cov.freshSamples / cov.samples) * 100) : null;
      const freshTone = pct == null ? c.grey : pct >= 80 ? c.green : pct >= 40 ? c.yellow : c.red;
      const samples =
        c.white(String(cov.samples)) +
        c.grey(' · fresh ') + freshTone(pct == null ? '—' : `${cov.freshSamples} (${honestPct(cov.freshSamples, cov.samples)} lifetime)`);
      const span =
        coarse.length > 0
          // "span", deliberately: first-bucket-to-now, NOT continuous coverage —
          // a gap in observation lives inside this number (v0.35 review).
          ? c.white(fmtAge(Date.now() - coarse[0].t0) + ' span') + c.grey(` · ${coarse.length} bucket(s)`)
          : c.grey('none yet');
      body.push(twoCol('Samples', samples, 'History', span, inner));
      // THE PERSISTED RF ENVELOPE (v0.49.0). The coarse tier folds and persists
      // per-bucket rssi/rtt/rate extremes across a multi-day horizon, and every
      // one of them was averaged away before reaching a screen — 14 of the 18
      // CoarseBucket fields had zero consumers. The MEAN is the least useful of
      // them: a node whose signal collapsed for an hour has the same mean as one
      // that never moved, and the WORST is the reading an operator is looking
      // for.
      //
      // Its own row rather than twoCol: twoCol ends in truncate(), which clips
      // mid-digit — and a clipped dBm reads as a plausible, wrong measurement.
      {
        const rN = coarse.reduce((s, b) => s + b.rssiN, 0);
        const rSum = coarse.reduce((s, b) => s + b.rssiSum, 0);
        const mins = coarse.map((b) => b.rssiMin).filter((v): v is number => v != null);
        const maxs = coarse.map((b) => b.rssiMax).filter((v): v is number => v != null);
        const rates = coarse.map((b) => b.rateMin).filter((v): v is number => v != null);
        if (rN > 0 && mins.length > 0) {
          const mean = Math.round(rSum / rN);
          const worst = Math.min(...mins);
          const best = Math.max(...maxs);
          // THE ENVELOPE IS LAST-HOP TOO (v0.59.0). This row rendered
          // BYTE-IDENTICALLY for a routed and a direct node, in the same bright
          // white the dossier uses for the device's own measurements — while
          // every other RSSI row on the same screen says whose signal it is.
          // A multi-day worst…best envelope reads as the device's radio history
          // and is a repeater's.
          const bits = [
            (routedHere ? c.grey : c.white)(`${worst}…${best} dBm`) + (routedHere ? c.grey(' last-hop') : ''),
            c.grey(`mean ${mean}`),
            ...(rates.length ? [c.grey(`worst rate ${Math.min(...rates)}k`)] : []),
          ];
          body.push(...shedLine('  ' + c.label('Long RF'), '', bits, inner));
        }
      }
      // EVIDENCE QUALITY (v0.49.0). `invalidW` counts windows whose counter
      // arithmetic was void — a driver restart or a gap long enough that the
      // deltas mean nothing. It is folded and persisted and was read by nobody,
      // so a node whose evidence is largely garbage looked identical to one
      // whose evidence is clean. Rendered only above zero: a permanent "0
      // invalid" is noise that trains an operator to stop reading the row.
      {
        const invalid = coarse.reduce((s, b) => s + b.invalidW, 0);
        const nw = coarse.reduce((s, b) => s + b.n, 0);
        if (invalid > 0 && nw > 0) {
          const share = invalid / nw;
          const tone = share <= 0.05 ? c.grey : share <= 0.2 ? c.yellow : c.red;
          // `(0%)` beside a non-zero count is a share that is not true — it
          // rendered live as `37 of 32053 invalid (0%)`. A rounded-to-zero
          // share says "<1%", which is the honest reading of 0.1%.
          const pct = share >= 0.005 ? `${Math.round(share * 100)}%` : '<1%';
          body.push(kv('Windows', tone(`${invalid} of ${nw} invalid (${pct})`) +
            c.grey(' — counter arithmetic void; driver restart or an over-long gap'), inner));
        }
      }
      // The LIVENESS SWEEP's verdict on this node (v0.37). Every listening node
      // is asked the same question on the same cadence, so this rate is a fact
      // about the device rather than about how talkative it is — which is
      // exactly what a sample taken only when a node happened to be silent
      // could never be. It also measures something the driver cannot: Dead is
      // set REACTIVELY, only on a failed transmission, so a node nobody
      // addresses reads Alive indefinitely.
      if (cov.probesAsked > 0) {
        const pct = Math.round((cov.probesAnswered / cov.probesAsked) * 100);
        const tone = pct >= 95 ? c.green : pct >= 75 ? c.yellow : c.red;
        // Probes the node had already answered for itself are called out: a
        // device whose own traffic keeps proving it alive is in a different
        // condition from one whose only evidence is the probe, and a bare
        // answered/asked ratio hides that difference entirely.
        const self = cov.probesSelfProven > 0
          ? c.grey(` · ${cov.probesSelfProven} self-proven`)
          : '';
        // These counters are CUMULATIVE across the add-on's whole life and are
        // deliberately never migrated, so on a long-lived install they blend
        // definitions that changed under them (v0.41.2): before v0.40.2 every
        // lane fed the denominator, not just the fixed-cadence sweep, and every
        // restart credited one fabricated "self-proven" per node from the
        // previous process's own probe echoes. An audit found 13 of 35 nodes
        // whose ONLY self-proven credit is one such boot wave. The number is
        // still the best evidence there is — but it is a lifetime tally, not a
        // clean measurement, and the screen must not present it as the latter.
        // Gated on the ratio it QUALIFIES (v0.45.0), not on the self-proven
        // counter. The pre-v0.40.2 blend inflated probesAsked/probesAnswered
        // for exactly the nodes under investigation — an effect independent of
        // whether any self-proven credit ever landed — so a node with a fully
        // blended history and zero self-proven credits was the worst case and
        // the one case that got no caveat at all. Two forms, because the long
        // one clips at the modal 80 columns and a caveat cut mid-claim is a
        // sentence that stops meaning what it says.
        const caveatLong = ' — lifetime tally; pre-v0.40.2 counts blend probe lanes and boot credits';
        const caveatShort = ' — lifetime tally; mixed probe lanes pre-v0.40.2';
        // kv() spends 11 columns on its indent + label cell before the value,
        // and the caveat row is emitted through it — so the budget is
        // `inner - 11`, not `inner`. Getting that wrong is what let the long
        // form be chosen at 80 columns and then clipped by kv itself.
        const KV_GUTTER = 11;
        // THE CAVEAT CAN RETIRE (v0.63.1). Its gate was `probesAsked > 0` —
        // inside a branch that already requires exactly that — so it was
        // unconditional, and a node first seen long after the v0.40.2 upgrade
        // carried a permanent disclosure about data it does not contain. The
        // store now stamps when single-lane counting began; a node whose
        // counting started at or after it has nothing to disclose.
        //
        // CONSERVATIVE BY CONSTRUCTION: `firstSeenAt` is roster-first-sight,
        // not probe-counting start, so a node that existed before the upgrade
        // but was first probed after it KEEPS the caveat. Over-disclosing is
        // the right direction to be wrong in.
        const preEpoch = cov.laneEpoch == null || cov.firstSeenAt < cov.laneEpoch;
        const caveat = preEpoch
          ? c.grey(inner - KV_GUTTER >= caveatLong.trim().length ? caveatLong : caveatShort)
          : '';
        // THE WINDOW RIDES ON THE VALUE (v0.80.0). The ratio is cumulative over
        // the add-on's life, and the only word that said so was the pre-v0.40.2
        // caveat three rows below — which retires for a node first seen after
        // the epoch, leaving a bare ratio that reads as a recent rate. Each form
        // is whole, longest first; the self-proven count is shed with `+1`.
        {
          const a = cov.probesAnswered;
          const k = cov.probesAsked;
          const p = honestPct(a, k);
          const room = inner - KV_GUTTER;
          const forms = [`${a}/${k} reached (${p}, lifetime)`, `${a}/${k} (${p}, lifetime)`, `${a}/${k} lifetime`];
          const ratio = forms.find((f) => f.length <= room) ?? forms[forms.length - 1];
          const tail = self === '' ? '' : visLen(ratio) + visLen(self) <= room ? self : c.grey(' +1');
          body.push(kv('Probes', tone(ratio) + (visLen(ratio) + visLen(tail) <= room ? tail : ''), inner));
        }
        // THE FRAME (v0.71.0). The sweep sends a routed read wherever the node
        // has a switch/light value, and an answered read is a different fact
        // from an answered ping: the ping could use only the stored routes, the
        // read any route the controller finds in one send. The lifetime ratio
        // above blends both on an upgraded install, so the split rides beside it
        // — each form whole, never cut, from the longest that fits.
        {
          const ra = Math.min(cov.probesReadAsked ?? 0, cov.probesAsked);
          const rk = Math.min(cov.probesReadAnswered ?? 0, ra, cov.probesAnswered);
          const na = cov.probesAsked - ra;
          const nk = cov.probesAnswered - rk;
          const room = inner - KV_GUTTER;
          const pctOf = (k: number, a: number): number => Math.round((k / a) * 100);
          const toneOf = (p: number): ((s: string) => string) => (p >= 95 ? c.green : p >= 75 ? c.yellow : c.red);
          let frameText: string;
          if (ra === 0) {
            const long = 'all NoOp pings: reached = on a stored route';
            frameText = c.grey(room >= long.length ? long : 'all NoOp pings (stored routes only)');
          } else if (na === 0) {
            const long = 'all routed reads: reached = by any route, reply or not';
            frameText = c.grey(room >= long.length ? long : 'all routed reads (any route)');
          } else {
            const p = pctOf(rk, ra);
            const q = pctOf(nk, na);
            const forms: [string, string][] = [
              [`read ${rk}/${ra} (${honestPct(rk, ra)}, any route)`, `ping ${nk}/${na} (${honestPct(nk, na)}, stored routes)`],
              [`read ${rk}/${ra} (${honestPct(rk, ra)})`, `ping ${nk}/${na} (${honestPct(nk, na)})`],
              [`read ${rk}/${ra}`, `ping ${nk}/${na}`],
            ];
            const [a, b] = forms.find(([x, y]) => x.length + 3 + y.length <= room) ?? forms[forms.length - 1];
            frameText = toneOf(p)(a) + c.grey(' · ') + toneOf(q)(b);
          }
          body.push(kv('Frame', frameText, inner));
        }
        // THE VERIFICATION DEBT FOR *THIS* NODE (v0.62.0). ENGINE carries one
        // fleet number, which cannot answer the question an operator asks while
        // looking at a dossier: is THIS node's evidence going to be confirmed,
        // or is it queued behind something? A debt that never drains is the
        // starvation this lane exists to prevent, and it was legible nowhere
        // per-node.
        const owed = data.verifyOwedFor?.(n.nodeId) ?? 0;
        // HELD (v0.82.0 review): the last drain found the node one auto-ping
        // does not probe at all, so none of them is being sent. The reason
        // goes whole or not at all: the count and "held" are the news.
        if (owed > 0 && data.verifyHeld?.(n.nodeId) === true) {
          const head = `${owed} verification probe${owed === 1 ? '' : 's'} held, not sent`;
          const tail = [' — the verification lane is not probing this node', ' — the lane is not probing it', '']
            .find((x) => head.length + x.length <= inner - KV_GUTTER) ?? '';
          body.push(kv('', c.yellow(head) + c.grey(tail), inner));
        } else if (owed > 0) {
          body.push(kv('', c.yellow(`${owed} verification probe${owed === 1 ? '' : 's'} owed`) +
            c.grey(' — episode evidence is not yet confirmed for this node'), inner));
        }
        if (caveat) body.push(kv('', c.grey(caveat.trim()), inner));
        // REVIVAL CREDITS (v0.64.4) — a second disclosure, on its own row because
        // it retires on its own stamp. v0.50.0–v0.64.2 re-probed a node one tick
        // after a sweep probe knocked it Dead; the revival advanced lastSeen
        // inside the 90 s answer grace, so the probe that KILLED the node was
        // counted as answered. Those credits land on exactly the weakest nodes:
        // the reference mesh's worst outlet read 25/25 where it had answered
        // about 22 — green where it should have read yellow.
        const preCredit = cov.creditEpoch == null || cov.firstSeenAt < cov.creditEpoch;
        const creditLong = ' — before v0.64.4 a sweep that knocked the node Dead could count as reached';
        // 46 wide, one under the lane caveat's short form: at the 60-column
        // console floor kv() leaves exactly 47 (v0.64.4 review — the first cut
        // was 54 and clipped).
        const creditShort = ' — pre-v0.64.4 a killing probe may read reached';
        if (preCredit) {
          body.push(kv('', c.grey((inner - KV_GUTTER >= creditLong.trim().length ? creditLong : creditShort).trim()), inner));
        }
        // STORED-ROUTE FAILOVERS (v0.71.0). A NoOp sweep turned a failing
        // stored route into a missed probe and a Dead episode; a read survives
        // it, so the reply rate above no longer shows it. This does: each is a
        // sweep read whose stored route failed on the way and was delivered by
        // another. Rendered only above zero, like the other disclosures here.
        if ((cov.probeReroutes ?? 0) > 0) {
          const rr = cov.probeReroutes!;
          const s = rr === 1 ? '' : 's';
          const long = `${rr} sweep read${s} failed over from a stored route to another`;
          const short = `${rr} stored-route failover${s} on our sweep`;
          body.push(kv('Rerouted', c.yellow(inner - KV_GUTTER >= long.length ? long : short), inner));
        }
        // THE OTHER THREE ARMS (v0.49.0). The sweep's judgment is four-way and
        // only `self-proven` was ever recorded; the rest were computed,
        // described in a log line, and discarded every tick — so the difference
        // between "this node never speaks except to answer us" and "this node
        // is genuinely silent" was invisible, and those are opposite readings
        // of the SAME answered/asked ratio.
        {
          const bits: string[] = [];
          if (cov.probesEchoOnly > 0) bits.push(c.yellow(`${cov.probesEchoOnly} echo-only`));
          if (cov.probesUnheard > 0) bits.push(c.grey(`${cov.probesUnheard} unheard`));
          if (cov.probesAttribUnknown > 0) bits.push(c.grey(`${cov.probesAttribUnknown} unattributed`));
          if (bits.length) {
            body.push(...shedLine('  ' + c.label('Probe cls'), '', bits, inner));
          }
        }
      } else {
        // ZERO IS FOUR DIFFERENT STATEMENTS (v0.47.0), and this rendered as
        // NOTHING at every width — so "the sweep is off", "this device can
        // never be probed", "the sweep is suppressed" and "it is due but has
        // not run yet" were indistinguishable. The first two are permanent and
        // the last two are transient; an operator reading a blank row cannot
        // tell whether waiting will help.
        //
        // `isPingCandidate` is IMPORTED rather than re-derived: the screen's
        // notion of "candidate" must be the sweep's own, or the two drift.
        const ap = data.autoPingState?.() ?? null;
        const why =
          ap == null ? 'no probe evidence — the liveness sweep is not running'
          : ap.config.staleMs === 0 ? 'no probe evidence — the liveness sweep is disabled'
          : !isPingCandidate(n) ? 'not a sweep candidate — sleeping device, never probed'
          : ap.suppressed !== 'none' ? `no probe evidence yet — sweep suppressed (${ap.suppressed})`
          : 'no probe evidence yet — due, but the sweep has not reached this node';
        body.push(kv('Probes', c.grey(why), inner));
      }
      // The engine's LEARNED yardstick for this node. Every per-node signal
      // verdict ("below its own normal") is measured against this and it was
      // readable from nowhere, which made those verdicts unfalsifiable on
      // screen: you could see the accusation but never the baseline. An
      // un-graduated band says so rather than quoting a median nobody should
      // act on yet.
      // A ROUTED node's RSSI is the LAST HOP's, not the device's (v0.48.0).
      // `stats.rssi` is the signal from whatever repeater relayed the frame, so
      // for a routed node this row describes a link the device is not on either
      // end of. Rendered grey rather than in health colours, because a "good"
      // number here says nothing about the device's own radio.
      const rn = data.rssiNormal?.(n.nodeId) ?? null;
      if (rn) {
        const normC = routedHere ? c.grey : c.white;
        // THE QUALIFIER IS WELDED TO THE NUMBER (v0.56.0), not appended after
        // the prose. `kv()` ends in a bare truncate, so a trailing qualifier is
        // the FIRST thing cut: at the modal 80x24 this row printed
        // `· last-hop, not the devi` — cut mid-word, unmarked — and at <=55
        // columns the routed row was BYTE-IDENTICAL to a direct node's, the
        // screen silently presenting a REPEATER's signal as the device's own.
        // Same two words the live RSSI row uses eleven lines up, so the two
        // rows now agree; the long explanation moves to a shedding tail where
        // losing it costs context, not the claim.
        const hop = routedHere ? c.grey(' last-hop') : '';
        const hopWhy = routedHere ? c.grey(' · not the device') : '';
        const band = rn.ready
          ? normC(`${Math.round(rn.median)} dBm`) + hop + c.grey(` ±${Math.round(rn.scale)} dB`) +
            // The store keeps a separate normal per 4-hour time-of-day band and
            // this row answers for the band you are IN — ask at 3am and at 3pm
            // and the yardstick legitimately differs. Unlabelled, that reads as
            // the baseline contradicting itself (v0.35 review).
            c.grey(` · ${rn.days}d · this time-of-day band`) + hopWhy
          : c.yellow('still learning') + hop + c.grey(` · ${rn.days}d so far — not yet a yardstick`) + hopWhy;
        body.push(kv('Normal', band, inner));
      }
      // THE OTHER TWO YARDSTICKS (v0.48.0). rssi was bridged and these were not,
      // which is backwards: `grep -n 'baselines\.' src/zwave/symptoms.ts` returns
      // exactly `timeoutNormal` and `rttNormal` — the two that actually ARM a
      // detector — while `rssiNormal` arms none. So the two numbers every
      // "above its own normal" verdict is measured against were the two the
      // screen could not show, and the one it could show decides nothing.
      const rtn = data.rttNormal?.(n.nodeId) ?? null;
      // The line the verdict is actually measured against (v0.79.0), which is
      // not always the learned one: the detector's own rule, via the engine.
      const ry = data.rttYardstick?.(n.nodeId) ?? null;
      if (rtn) {
        // 8-character labels: kv pads to 8, so a longer one overflows the cell
        // and pushes its value out of the column every other row lines up on.
        body.push(kv('Norm RTT', rtn.ready
          ? c.white(`${Math.round(rtn.median)} ms`) + c.grey(` ±${Math.round(rtn.scale)} ms`) +
            c.grey(` · ${rtn.days}d · this time-of-day band`) +
            (ry?.basis === 'capped' ? c.grey(` · line capped at ${RTT_CEILING_MS} ms`) : '')
          : c.yellow('still learning') + c.grey(ry?.basis === 'ceiling'
            ? ` · ${rtn.days}d so far — held to the ${RTT_CEILING_MS} ms ceiling meanwhile`
            : ` · ${rtn.days}d so far — not yet a yardstick`), inner));
        // WHY IT MAY NEVER GRADUATE (v0.79.0). The RTT bands are learned per
        // route and emptied on every route change, so a node that re-routes
        // more often than a band can fill stays "still learning" for good. The
        // count is the coarse tier's, the same one TOPOLOGY ranks by.
        const rs = rtn.ready ? null : data.routeStability?.(n.nodeId) ?? null;
        if (rs && rs.changes > 0) {
          const span = rs.hours >= 48 ? `${Math.round(rs.hours / 24)}d` : `${Math.round(rs.hours)}h`;
          body.push(note(`The RTT normal restarts on every route change: ${rs.changes} in the last ${span}`, inner));
        }
      } else if (ry?.basis === 'ceiling') {
        // A node the store has never folded has no band at all, and the
        // detector still holds it to the ceiling (v0.79.0). Without this row
        // DETAIL showed nothing where the engine and HA counted it as judged.
        body.push(kv('Norm RTT', c.yellow('no normal yet') +
          c.grey(` — held to the ${RTT_CEILING_MS} ms ceiling meanwhile`), inner));
      }
      const tn = data.timeoutNormal?.(n.nodeId) ?? null;
      if (tn) {
        body.push(kv('Norm TMO', tn.ready
          // `trials` is DECAYED (`r.trials * (1 - DECAY) + trials`), so it is a
          // weight and not a tally — it rendered as `184.865275555814 tx`,
          // fifteen decimals of precision the number does not have. Marked `≈`
          // and rounded, the same rule v0.43.1 set for the ledger's `n`.
          ? c.white(`${(tn.rate * 100).toFixed(1)}%`) + c.grey(` of ≈${Math.round(tn.trials)} tx`) +
            c.grey(` · ${tn.days}d · this time-of-day band`)
          : c.yellow('still learning') + c.grey(` · ${tn.days}d so far — not yet a yardstick`), inner));
      }
      // LEARNING IS PAUSED, and the rows above do not show it (v0.48.0). The
      // baseline is deliberately not folded while a symptom is live or arming —
      // it must not chase the pathology — so a held node's "3d so far" is not
      // advancing, and without this the row implies it is. The engine computed
      // this set every tick and stored it nowhere.
      const hold = data.baselineHold?.(n.nodeId) ?? null;
      if (hold) {
        body.push(note(hold === 'symptomatic'
          ? 'Learning is PAUSED — a symptom is live, so the baseline is not folding (it must not chase the fault)'
          // v0.82.0 review: a matured symptom not shown this tick (held) was
          // read as arming, beside a REMEDY with no card for the node.
          : hold === 'held'
            ? 'Learning is PAUSED — a held symptom (live, not shown) holds the baseline'
          : hold === 'arming'
            ? 'Learning is PAUSED — this node is arming a symptom, so the baseline is held until it settles'
            // v0.78.0: one slow round trip lifts the average but starts nothing.
            : 'Learning is PAUSED — the RTT average is over its line with no breach started, so the baseline is held until it settles',
          inner, c.yellow));
      }
      // RTT learning alone can be paused too (v0.77.1): right after a driver
      // restart the average still carries the restart burst's measurements.
      const seedHold = data.rttSeedHold?.(n.nodeId) ?? null;
      if (seedHold != null) {
        body.push(note(`RTT learning is PAUSED — the driver restarted ${seedHold} tx ago, and its first round trips still weigh in this node's average`,
          inner, c.yellow));
      }
      // A node the engine cannot see must SAY so here, because every quiet
      // verdict elsewhere on this screen silently depends on it.
      if (!cov.statusFeedLive && !cov.statsFeedLive) {
        body.push(note('Both feeds are down — silence from this node is a MONITORING HOLE, not health', inner, c.red));
        pinned = c.red('  ⚠ BOTH FEEDS DOWN — silence from this node is a monitoring hole, not health');
      } else if (cov.samples === 0) {
        body.push(note('No samples yet — the engine has nothing to judge this node on', inner, c.yellow));
        pinned = c.yellow('  ⚠ No samples yet — the engine has nothing to judge this node on');
      } else {
        // A SUBSCRIPTION IS NOT A FEED (v0.48.0). The badges above prove the
        // add-on is subscribed; they say nothing about whether statistics are
        // actually arriving. `lastStatsUpdated` is the only number that can,
        // and it reached /api/health and no screen. Silence here is exactly the
        // condition under which every quiet verdict on this dossier is worthless.
        const lastStats = data.lastStatsUpdated?.() ?? null;
        const ageMs = lastStats == null ? null : Date.now() - lastStats;
        if (ageMs != null && ageMs > STATS_STALE_MS) {
          const mins = Math.round(ageMs / 60_000);
          body.push(note(`No statistics fleet-wide for ${mins}m — the feed is subscribed but silent`, inner, c.yellow));
          pinned = c.yellow(`  ⚠ No statistics fleet-wide for ${mins}m — subscribed, but nothing is arriving`);
        }
      }
    }
  }

  /* ── window the body into the scrollable content area ────────────────────── */
  // frame() reserves masthead + rule + command bar (3 rows). We reserve one more
  // for the flag legend pinned at the bottom, and scroll everything else.
  // The pinned verdict lives OUTSIDE the scroll window, in frame()'s telemetry
  // slot (v0.48.0) — the EVIDENCE block is LAST in a dossier that does not fit
  // 80x24 for any device shape, so its verdict was unreachable without
  // scrolling, and an operator who never scrolls never learns the node is
  // unmonitored. frame() spends one more row when telemetry is present, so the
  // body budget must shrink by one to match — detail.ts sizes its own body and
  // frame does NOT recompute it for us.
  const bodyCap = Math.max(1, H - 3 - (pinned ? 1 : 0));
  const contentRows = Math.max(1, bodyCap - 1);
  const rows = body.map((r) => (r === SEP ? c.grey('─'.repeat(W)) : r));
  const total = rows.length;
  const maxScroll = Math.max(0, total - contentRows);
  let scroll = view.detailScroll ?? 0;
  if (!Number.isFinite(scroll) || scroll < 0) scroll = 0;
  if (scroll > maxScroll) scroll = maxScroll;
  view.detailScroll = scroll; // write back the clamped offset (sticky-window pattern)

  const windowRows = rows.slice(scroll, scroll + contentRows);
  while (windowRows.length < contentRows) windowRows.push('');
  windowRows.push(flagLegend(health.flags, W, health.state, health.score));

  const st = statusColor(n.status)(n.statusLabel.toUpperCase());
  const sc = dead(n) ? c.grey('—') : scoreColor(health.score)(`${health.score} (${health.grade})`);
  // Scroll position rides in the title-rule status token when the dossier
  // overflows — arrows show which directions have more content.
  const scrollInfo =
    total > contentRows
      ? c.grey(' · ') +
        c.cyan(`${scroll > 0 ? '▲' : ' '}${scroll < maxScroll ? '▼' : ' '} ${scroll + 1}–${Math.min(total, scroll + contentRows)}/${total}`)
      : '';
  // THE ONE-KEYSTROKE JUMPS, ADVERTISED (v0.80.0). Space/b page and G jumps
  // to the end — where EVIDENCE sits, below the fold at 80x24 for every device
  // shape — and the bar named only the one-row scroll. They are the first caps
  // shed, with `+2`, where the bar does not fit them.
  const keys: Keycap[] = [
    ['↑↓', 'SCROLL'],
    ['␣/b', 'PAGE', 3],
    ['G', 'END', 3],
    ['< >', 'NODE', 2],
    ['A', 'ACTIONS', 1],
    ['1-9', 'SCREENS'],
    ['Q', 'BACK'],
  ];
  return frame(view, data, {
    title: `NODE #${n.nodeId} · ${n.name}`,
    rightStatus: st + c.grey(' · ') + c.grey('SCORE ') + sc + scrollInfo,
    ...(pinned ? { telemetry: pinned } : {}),
    body: windowRows,
    keys,
  });
}

/** A live/down badge for one evidence feed (v0.35). */
function feedTag(name: string, live: boolean): string {
  return live ? c.green('\u25cf ' + name) : c.red('\u25cb ' + name);
}

/** Per-node flag legend, pinned at the bottom of the Detail body. */
function flagLegend(flags: string[], W: number, state?: string, score?: number): string {
  if (!flags.length) {
    // A node the controller has never contacted raises NO flags — it has no
    // measurements to raise them from — so "nominal" asserted health from an
    // absence, directly under a title rule reading UNKNOWN · SCORE —.
    if (state === 'unknown') return c.grey(' no measurements yet — nothing to assess');
    if (state === 'dead') return c.grey(' unreachable — the readings above are its last, not current');
    // NOMINAL ONLY WHERE THE SCORE SAYS SO (v0.80.0). No flag means no lane
    // crossed its own flag threshold, not that nothing is wrong: an unflagged
    // 66/D read "RF health nominal" directly under `SCORE 66 (D)`. Below 80 the
    // legend names where the points went instead — the route lane's hop count
    // and data rate included, which the LWR row shows.
    if (score != null && score < 80) {
      const forms = [
        ' no flag threshold crossed — the score is lost in sub-threshold lanes (see RTT/Margin/Timeouts/LWR)',
        ' no flag threshold crossed — the score is lost in sub-threshold lanes',
        ' no flag crossed — the score is lost in sub-threshold lanes',
        ' no flag crossed — score lost below the thresholds',
        ' no flag crossed — lost below thresholds',
      ];
      return c.grey(clipWords(forms.find((f) => f.length <= W) ?? forms[forms.length - 1], W));
    }
    return c.grey(' RF health nominal');
  }
  const meanings = flags.map((f) => flagColor([f])(f) + c.grey(' ' + (FLAG_MEANING[f] ?? '?'))).join(c.grey(' · '));
  return truncate(' ' + c.grey('FLAGS: ') + meanings, W);
}

/* ── LIVE ENTITIES (v0.22) ───────────────────────────────────────────────── */

/** Short, fixed-width domain tag; long HA domains are abbreviated so the entity
 *  name column stays aligned. */
const DOMAIN_ABBREV: Record<string, string> = {
  binary_sensor: 'binary',
  input_boolean: 'switch',
  input_number: 'number',
  input_select: 'select',
  device_tracker: 'tracker',
  media_player: 'media',
};

function domainTag(domain: string): string {
  return DOMAIN_ABBREV[domain] ?? domain;
}

/**
 * One entity as a two-column row: `  <domain> <name>            <live state>`.
 * The live-state value is protected — the name is truncated first so the state
 * (the thing the operator is checking) always survives a narrow terminal.
 */
function entityRow(e: EntityLiveState, inner: number): string {
  const value = formatEntityState(e);
  const left = '  ' + c.grey(padEnd(domainTag(e.domain), 7)) + ' ' + c.white(e.name);
  const leftBudget = Math.max(1, inner - visLen(value) - 1);
  return lr(truncate(left, leftBudget), value, inner);
}

/**
 * Format an entity's CURRENT state for display, per HA domain: on/off, dimmer
 * %, sensor value+unit, climate mode/setpoint, cover position, lock state, …
 * Pure + exported so the per-domain vocabulary is unit-testable without a mesh.
 */
export function formatEntityState(e: EntityLiveState): string {
  const s = e.state;
  if (s == null) return c.grey('—');
  if (s === 'unavailable') return c.grey('unavailable');
  if (s === 'unknown') return c.grey('unknown');
  const a = e.attrs;
  switch (e.domain) {
    case 'light': {
      if (s !== 'on') return c.grey(s);
      const br = numAttr(a.brightness);
      const pct = br != null ? c.grey(` · ${Math.round((br / 255) * 100)}%`) : '';
      return c.green('on') + pct;
    }
    case 'switch':
    case 'input_boolean':
    case 'automation':
      return s === 'on' ? c.green('on') : c.grey('off');
    case 'fan': {
      if (s !== 'on') return c.grey(s);
      const p = numAttr(a.percentage);
      return c.green('on') + (p != null ? c.grey(` · ${Math.round(p)}%`) : '');
    }
    case 'lock':
      return s === 'locked' ? c.green('locked') : c.yellow(s); // unlocked / jammed
    case 'cover': {
      const pos = numAttr(a.current_position);
      const posTxt = pos != null ? c.grey(` · ${Math.round(pos)}%`) : '';
      const col = s === 'closed' ? c.green : s === 'open' ? c.yellow : c.cyan;
      return col(s) + posTxt;
    }
    case 'binary_sensor':
      return formatBinary(s, strAttr(a.device_class));
    case 'sensor': {
      const unit = strAttr(a.unit_of_measurement);
      if (isNumericStr(s)) return c.white(s) + (unit ? c.grey(' ' + unit) : '');
      return c.white(s); // enum / text sensor
    }
    case 'climate': {
      if (s === 'off') return c.grey('off');
      const cur = numAttr(a.current_temperature);
      const set = numAttr(a.temperature);
      const bits: string[] = [];
      if (set != null) bits.push(`set ${set}°`);
      if (cur != null) bits.push(`now ${cur}°`);
      return c.cyan(s) + (bits.length ? c.grey(' · ' + bits.join(' · ')) : '');
    }
    case 'update':
      return s === 'on' ? c.blue('update available') : c.grey('up to date');
    case 'button':
    case 'event': {
      const age = ageOfTimestamp(s);
      return age ? c.grey('last ' + age + ' ago') : c.grey(s);
    }
    default:
      return c.white(s);
  }
}

/** binary_sensor state → a device-class-aware phrase (motion, door, leak, …). */
function formatBinary(state: string, deviceClass: string | undefined): string {
  const on = state === 'on';
  switch (deviceClass) {
    case 'motion':
    case 'occupancy':
    case 'presence':
      return on ? c.yellow('detected') : c.grey('clear');
    case 'door':
    case 'window':
    case 'garage_door':
    case 'opening':
      return on ? c.yellow('open') : c.green('closed');
    case 'connectivity':
      return on ? c.green('connected') : c.red('disconnected');
    case 'moisture':
      return on ? c.red('wet') : c.green('dry');
    case 'smoke':
    case 'gas':
    case 'carbon_monoxide':
      return on ? c.redB('DETECTED') : c.green('clear');
    case 'problem':
    case 'safety':
      return on ? c.red('problem') : c.green('ok');
    case 'tamper':
      return on ? c.red('tamper') : c.grey('ok');
    case 'battery':
      return on ? c.red('low') : c.green('ok');
    case 'lock':
      return on ? c.yellow('unlocked') : c.green('locked');
    default:
      return on ? c.yellow('on') : c.grey('off');
  }
}

/* ── CONFIG PARAMETERS (v0.22) ───────────────────────────────────────────── */

/** A small count/status tag appended to the CONFIG PARAMETERS section header. */
function configCountTag(cfg: ConfigParamsResult): string {
  switch (cfg.status) {
    case 'ready':
      return c.grey(`  ${cfg.params.length}`);
    case 'loading':
    case 'idle':
      return c.grey('  …');
    case 'error':
      return c.yellow('  !');
    default:
      return '';
  }
}

/** The CONFIG PARAMETERS body rows for the node — a status line, or one row per
 *  parameter once the (lazy) fetch has resolved. */
function configRows(cfg: ConfigParamsResult, inner: number): string[] {
  if (cfg.status === 'idle' || cfg.status === 'loading') {
    return [note('loading configuration…', inner)];
  }
  if (cfg.status === 'error') {
    return [note('configuration unavailable' + (cfg.error ? `: ${cfg.error}` : ''), inner, c.yellow)];
  }
  if (cfg.params.length === 0) {
    return [note('no configurable parameters', inner)];
  }
  return cfg.params.map((p) => configParamRow(p, inner));
}

/**
 * One config parameter as a two-column row: `  <label>   <value unit · meaning>`.
 * The value (with its enum meaning) is protected; the label truncates first.
 * Non-writeable parameters carry a dim `(ro)` marker.
 */
function configParamRow(p: ConfigParam, inner: number): string {
  const valTxt =
    p.value == null
      ? c.grey('—')
      : c.whiteB(String(p.value)) + (p.unit ? c.grey(' ' + p.unit) : '');
  const enumTxt = p.valueLabel ? c.grey(' · ') + c.cyan(p.valueLabel) : '';
  const value = valTxt + enumTxt;
  const ro = p.writeable ? '' : c.grey(' (ro)');
  const left = '  ' + c.white(p.label) + ro;
  const leftBudget = Math.max(1, inner - visLen(value) - 1);
  return lr(truncate(left, leftBudget), value, inner);
}

/** An indented, dim note line (empty-state / status inside a section). */
function note(text: string, inner: number, color: (s: string) => string = c.grey): string {
  return truncate('    ' + color(text), inner);
}

/* ── graphic builders (each returns an inner-width string, or null if it can't
      fit its columns and should be skipped) ───────────────────────────────── */

/** Wide health gauge echoing the header score/grade, coloured by score. */
function healthGauge(score: number, grade: string, inner: number): string | null {
  const plain = `${score} ${grade}`;
  const barW = Math.min(16, inner - 1 - 3 - plain.length); // 1 indent + '[' ']' + ' '
  if (barW < 6) return null;
  return ' ' + gauge(score / 100, barW, scoreColor(score)(plain), { color: scoreColor(score) });
}

/** Battery charge gauge (level% also shown in the Power text row). */
function batteryGauge(level: number, isLow: boolean, inner: number): string | null {
  const plain = `${level}%`;
  const barW = Math.min(16, inner - 11 - 3 - plain.length); // kv indent(11) + '[' ']' + ' '
  if (barW < 6) return null;
  const col = level <= 25 || isLow ? c.red : level <= 50 ? c.yellow : c.green;
  return kv('Battery', gauge(level / 100, barW, col(plain), { color: col }), inner);
}

/** SNR-margin zone meter — margin (dBm above noise) mapped onto a 0..25 dB scale. */
function snrRow(margin: number, realNoise: boolean, inner: number): string | null {
  const label = `${margin >= 0 ? '+' : ''}${margin} dB` + (realNoise ? '' : ' est');
  const barW = Math.min(16, inner - 11 - 1 - label.length);
  if (barW < 6) return null;
  const bar = meter(margin / 25, barW, { color: marginColor(margin) });
  return kv('SNR', bar + ' ' + c.grey(label), inner);
}

/**
 * Trend sparkline row: auto-scaled sparkline + a "min…max unit" range caption.
 * Drops the caption, then the whole row, as the columns shrink. Colour tracks
 * the latest sample's health (so a rising RTT never reads falsely green).
 */
function trendRow(
  label: string,
  values: number[],
  unit: string,
  color: ((s: string) => string) | undefined,
  inner: number,
): string | null {
  const va = inner - 11; // value columns after the kv label cell
  if (va < 10) return null;
  let ann = '';
  if (values.length) {
    const mn = Math.round(Math.min(...values));
    const mx = Math.round(Math.max(...values));
    ann = mn === mx ? `${mn} ${unit}` : `${mn}…${mx} ${unit}`;
  }
  let sparkW = Math.min(56, va - (ann ? ann.length + 1 : 0));
  if (sparkW < 8) {
    ann = '';
    sparkW = Math.min(56, va);
  }
  if (sparkW < 8) return null;
  // Downsample so the drawing spans the WHOLE series. sparkline() tail-slices
  // to `width`, so the 120-sample coarse ring behind this ≤56-cell row drew
  // only its newest ~56 minutes while the (then 'Sig 2h') label and the min…max
  // caption (computed over the full series, above) both claimed two hours —
  // an hour-long RF sag was invisible in the very graphic captioned with it.
  // interference.ts documents this exact trap and built downsampleMean for it.
  const val = sparkline(downsampleMean(values, sparkW), sparkW, { color }) + (ann ? ' ' + c.grey(ann) : '');
  return kv(label, val, inner);
}

/** Colour a graphic by the newest sample's health band (undefined if no data). */
function lastColor(
  values: number[],
  band: (v: number) => (s: string) => string,
): ((s: string) => string) | undefined {
  return values.length ? band(values[values.length - 1]) : undefined;
}

/** Map a hop RSSI (dBm) to a 0..1 signal strength for the route signal bars. */
function rssiStrength(dbm: number): number {
  return Math.max(0, Math.min(1, (dbm + 100) / 60)); // -100 dBm → 0, -40 dBm → 1
}

/* ── route rendering ─────────────────────────────────────────────────────── */

/**
 * Push one route as a single row: the repeater chain, then a route-failed
 * marker / data rate / route RSSI. The failed marker leads the tail and is
 * never shed while any tail token renders.
 *
 * Overflow drops WHOLE tokens with a dim `+N` disclosure (the commandBar /
 * fieldStrip idiom) — never a character clip. Dropping the signal bars used to
 * be the ONLY step before kv()'s blind truncate, which at the documented
 * 80-col default rendered a 4-repeater LWR's 100k rate as a bare '1' and a
 * route RSSI of -70 dBm as '-70 d' (or '-7') — clipped numbers that read as
 * plausible, wrong values on exactly the rows an operator studies for the
 * weakest multi-hop nodes.
 */
function pushRoute(body: string[], label: string, route: RouteStat, inner: number, stale = false): void {
  // The failed-route alert is not droppable; rate/RSSI are advisory and shed
  // from the right when the columns run out.
  const alert = route.routeFailedBetween
    ? c.red(`⚠ failed n${route.routeFailedBetween[0]}↮n${route.routeFailedBetween[1]}`)
    : null;
  const bits: string[] = [];
  const rate = route.protocolDataRate;
  if (rate != null) {
    const rl = DATA_RATE_LABEL[rate] ?? '?';
    bits.push((stale ? c.grey : rate >= 3 ? c.green : rate === 2 ? c.yellow : c.red)(rl));
  }
  const rssi = validRssi(route.rssi);
  if (rssi != null) bits.push((stale ? c.grey : rssiColor(rssi))(`${rssi} dBm`));

  const budget = inner - 11; // kv() spends 11 columns on indent + label cell
  const tailOf = (keep: number): string => {
    const tokens = [...(alert ? [alert] : []), ...bits.slice(0, keep)];
    const tail = tokens.length ? c.grey('  ·  ') + tokens.join(c.grey(' · ')) : '';
    // Disclose what fell off: a route row silently missing its rate/RSSI reads
    // as "this route HAS no rate/RSSI", which is a different claim.
    const dropped = bits.length - keep;
    return tail + (dropped > 0 ? c.grey(` +${dropped}`) : '');
  };
  // Chain forms, richest first: hop bars + RSSI → hop RSSI only → bare hop ids
  // → interior hops collapsed to a count (the Overview's `n3→+N` idiom). Every
  // form now carries `stale` — the old no-bars retry dropped it, so a dead
  // node's per-hop readings sprang back to health-green the moment the row got
  // narrow enough to shed its bars.
  const chains = [
    routeChain(route, true, stale),
    routeChain(route, false, stale),
    routeChain(route, false, stale, false),
    routeChainCollapsed(route),
  ];
  // Pass 1 — shed chain decoration, keep every tail token: rate and route RSSI
  // are measurements; the bars and per-hop annotations are redundant renderings
  // of readings the chain itself still names.
  for (const chain of chains) {
    const line = chain + tailOf(bits.length);
    if (visLen(line) <= budget) {
      body.push(kv(label, line, inner));
      return;
    }
  }
  // Pass 2 — barest chains, shedding tail tokens right-to-left with the `+N`.
  for (const chain of [chains[2], chains[3]]) {
    for (let keep = bits.length - 1; keep >= 0; keep--) {
      const line = chain + tailOf(keep);
      if (visLen(line) <= budget) {
        body.push(kv(label, line, inner));
        return;
      }
    }
  }
  // Nothing fits whole — a pathologically narrow frame. Keep the alert in a
  // short whole-word form ('⚠ failed n12' names half the failed pair, which is
  // worse than naming neither; a bare '⚠' explains nothing), disclose the rest
  // as a count, and let kv()'s truncate stand as the width backstop — the only
  // text it can still clip is chain scaffolding, not a measurement.
  const alertShort = alert ? c.grey('  ·  ') + c.red('⚠ failed') : '';
  const mark = bits.length ? c.grey(` +${bits.length}`) : '';
  body.push(kv(label, routeChainCollapsed(route) + alertShort + mark, inner));
}

/**
 * Build "controller ← n3 ← n8 ← node", each repeater annotated with its
 * repeaterRSSI[] hop reading and (when `bars`) a WiFi-style signal-strength
 * glyph derived from that reading. Empty repeaters ⇒ a direct link.
 */
function routeChain(route: RouteStat, bars: boolean, stale = false, hopAnn = true): string {
  const reps = Array.isArray(route.repeaters) ? route.repeaters : [];
  const arrow = c.grey(' ← ');
  const parts: string[] = [c.grey('controller')];
  reps.forEach((r, i) => {
    const hop = route.repeaterRSSI?.[i];
    const valid = rssiReading(hop) != null;
    // Same stale rule as the rate + route RSSI in the row above: pushRoute
    // threaded `stale` in but never passed it here, so a dead node's PER-HOP
    // readings stayed health-green inside a row already greyed around them.
    const hopColor = stale ? c.grey : rssiColor(hop!);
    const ann = hopAnn && valid ? c.grey('(') + hopColor(`${hop}`) + c.grey(')') : '';
    // Coloured by the SAME band function as the dBm printed immediately before
    // it — signalBars' default zoneColor is a coarser, unrelated ramp, so the
    // glyph and the number beside it could disagree about the same hop.
    const sig = bars && valid ? signalBars(rssiStrength(hop!), 3, hopColor) : '';
    parts.push(c.white('n' + r) + ann + sig);
  });
  parts.push(c.whiteB('node'));
  const chain = parts.join(arrow);
  return reps.length === 0 ? chain + c.grey('  · direct') : chain;
}

/**
 * Barest chain form: the first repeater named, the remaining interior hops
 * collapsed to a dim `+N` (the Overview's idiom). When columns are scarce the
 * load-bearing facts are "routed, via n3, N hops deep" — per-hop readings are
 * already gone by the time pushRoute reaches for this form, and a chain that
 * silently dropped WHICH repeater leads the path would send an operator to the
 * wrong device.
 */
function routeChainCollapsed(route: RouteStat): string {
  const reps = Array.isArray(route.repeaters) ? route.repeaters : [];
  const arrow = c.grey(' ← ');
  if (reps.length === 0) return c.grey('controller') + arrow + c.whiteB('node') + c.grey('  · direct');
  const parts = [c.grey('controller'), c.white('n' + reps[0])];
  if (reps.length > 1) parts.push(c.grey(`+${reps.length - 1}`));
  parts.push(c.whiteB('node'));
  return parts.join(arrow);
}

/* ── section / row builders (return the INNER content string) ────────────── */

const SEP = '\x00SEP'; // sentinel: this body entry is a full-width rule, not content

function section(title: string): string {
  return ' ' + c.cyanB(title);
}

/** Label + value row, label column fixed at 8 cols, indented 2. */
function kv(k: string, v: string, inner: number): string {
  const labelCell = k ? c.label(k.padEnd(8)) : ' '.repeat(8);
  const left = '  ' + labelCell + ' ';
  return truncate(left + v, inner);
}

/** Two label/value pairs on one row: left pair, right pair. */
function twoCol(k1: string, v1: string, k2: string, v2: string, inner: number): string {
  const left = c.label(k1.padEnd(8)) + ' ' + v1;
  const right = c.label(k2.padEnd(7)) + ' ' + v2;
  return truncate('  ' + lr(left, right, inner - 2), inner);
}

/** Firmware row: version + update/in-progress advisory (null → row omitted). */
function firmwareRow(fw: FirmwareInfo | null, inner: number): string | null {
  if (!fw) return null;
  const cur = fw.current ?? '?';
  if (fw.inProgress) {
    const pct = fw.progressPct != null ? ` ${Math.round(fw.progressPct)}%` : '';
    return kv('Firmware', c.blue(`updating${pct}…`) + c.grey(` (installed ${cur})`), inner);
  }
  if (fw.updateAvailable) {
    return kv('Firmware', c.white(cur) + c.blue(` → ${fw.latest ?? '?'} ⬆ update`), inner);
  }
  const tgt = fw.targets > 1 ? c.grey(` · ${fw.targets} targets`) : '';
  return kv('Firmware', c.white(cur) + c.grey(' · up to date') + tgt, inner);
}

/** Power lane: a battery entity (or a reported level) ⇒ battery, else mains. */
function powerLabel(n: NodeSnapshot): string {
  if (n.battery != null) {
    const lvl = n.battery.level;
    const col = lvl <= 25 || n.battery.isLow ? c.red : lvl <= 50 ? c.yellow : c.green;
    return col(`battery-powered · ${lvl}%`);
  }
  const isBattery = n.entities.some((e) => /_battery/i.test(e.entityId));
  return isBattery ? c.cyan('battery-powered') : c.grey('mains (AC)');
}

/* ── colour helpers (mirror the Overview health discipline) ──────────────── */

function statusGlyph(status: NodeStatus): { ch: string; color: (s: string) => string } {
  switch (status) {
    case NodeStatus.Alive:
      return { ch: '●', color: c.green };
    case NodeStatus.Awake:
      return { ch: '●', color: c.greenB };
    case NodeStatus.Asleep:
      return { ch: '◐', color: c.cyan };
    case NodeStatus.Dead:
      return { ch: '✕', color: c.redB };
    default:
      return { ch: '○', color: c.grey };
  }
}

function statusColor(status: NodeStatus): (s: string) => string {
  switch (status) {
    case NodeStatus.Alive:
    case NodeStatus.Awake:
      return c.green;
    case NodeStatus.Asleep:
      return c.cyan;
    case NodeStatus.Dead:
      return c.redB;
    default:
      return c.grey;
  }
}

function scoreColor(score: number): (s: string) => string {
  if (score >= 80) return c.green;
  if (score >= 40) return c.yellow;
  return c.red;
}

function flagColor(flags: string[]): (s: string) => string {
  const has = (f: string) => flags.includes(f);
  if (has('D') || has('F') || has('R')) return c.red;
  if (has('W') || has('B') || has('L')) return c.yellow;
  if (has('S')) return c.cyan;
  if (has('U')) return c.blue; // firmware update available — advisory, not a fault
  return c.grey;
}

/* ── small utilities ─────────────────────────────────────────────────────── */

function validRssi(v: number | null | undefined): number | null {
  return rssiReading(v);
}

function dead(n: NodeSnapshot): boolean {
  return n.status === NodeStatus.Dead || n.status === NodeStatus.Unknown;
}

/** A finite numeric attribute value, or null (attrs are `unknown`-typed). */
function numAttr(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/** A string attribute value, or undefined. */
function strAttr(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined;
}

/** Does a state string read as a finite number (a numeric sensor reading)? */
function isNumericStr(s: string): boolean {
  return s.trim() !== '' && Number.isFinite(Number(s));
}

/** Relative age of an ISO-timestamp state (button/event last-fired), or null. */
function ageOfTimestamp(s: string): string | null {
  const t = Date.parse(s);
  if (Number.isNaN(t)) return null;
  return fmtAge(Date.now() - t);
}

function fmtAge(ms: number): string {
  const s = Math.floor(Math.max(0, ms) / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  return `${Math.floor(h / 24)}d`;
}

/**
 * Lay a list of short rows into as many columns as the width honestly supports.
 *
 * Returns single-column output unchanged below the two-column threshold, so
 * narrow terminals are untouched. Reading order is COLUMN-MAJOR (fill the first
 * column top-to-bottom, then the next), which keeps the existing sort order
 * scannable down the left edge instead of zig-zagging across it.
 *
 * `render(item, w)` draws one item at the per-column width — passing the width
 * through matters, because the row builders truncate to it, and a row built for
 * the full frame would be cut mid-value by hstack instead of by its own
 * truncation rules.
 */
function columnize<T>(items: readonly T[], render: (item: T, w: number) => string, inner: number): string[] {
  const GAP = 3;
  // 56, not 34. At 34 the split fired from 73 columns up, so the DEFAULT 80-col
  // terminal got two ~37-column panes and entity/parameter names collapsed to
  // near-indistinguishable stubs — density bought with information, and a
  // regression at the one size every operator sees. 56 keeps 80 and 120 cols
  // single-column (where the full-width row is already the better read) and
  // splits only from ~115 up, where a pane still holds a real name and value.
  const MIN_COL = 56;
  const n = Math.max(1, Math.min(3, Math.floor((inner + GAP) / (MIN_COL + GAP))));
  if (n === 1 || items.length < 2) return items.map((it) => render(it, inner));

  const widths = splitCols(inner, Math.min(n, items.length), GAP, MIN_COL);
  if (widths.length === 0) return items.map((it) => render(it, inner));

  // Never open more columns than there are items to fill them — a trailing
  // blank column is just padding wearing a layout's clothes.
  const nCols = Math.min(n, items.length);
  const per = Math.ceil(items.length / nCols);
  const cols: StackCol[] = widths.slice(0, nCols).map((w, i) => ({
    w,
    lines: items.slice(i * per, (i + 1) * per).map((it) => render(it, w)),
  }));
  return hstack(cols, GAP);
}
