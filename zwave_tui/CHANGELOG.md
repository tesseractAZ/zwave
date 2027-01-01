# Changelog

## 0.82.4

The sidebar terminal opens over a VPN and through Nabu Casa, and a library is
updated for security. Nothing to configure.

### Fixed — away from home the sidebar page opened and its terminal did not

- The terminal accepted pages opened at a home-network address only. With Home
  Assistant opened over Tailscale, through Nabu Casa or under a domain of one's
  own, the page stayed at `disconnected — reconnecting…`. The address Home
  Assistant was reached at is now accepted as well, whatever it is. Pages of
  other sites are refused as before.
- The log said nothing about it. A refused page now leaves a line, at most one
  in 10 minutes.

### Security

- `ws` 8.23.4, for four denial-of-service advisories (GHSA-rx28-c24h-x234,
  GHSA-w7p6-25gg-jppr, GHSA-25qv-j4h4-x525, GHSA-8862-65x6-997w).

## 0.82.3

Small fixes: a warning that ended with nothing heard, advice that a battery
device cannot follow, an alarm that named no device, and radio jams on the
record. Nothing to configure, and the stored files keep their format.

### Fixed — the warning about a silent battery device was cleared with nothing heard

- `missed-report` ended, and the Log said `cleared`, as soon as the link to the
  driver dropped (a Z-Wave JS update is enough) or the driver marked the device
  Dead. A battery device that a restarted driver found Dead then had no card for
  90 minutes, which is how long `node-down` waits there. The warning now stays
  until the device is heard, its report interval is switched off, or `node-down`
  takes it over, which the Log calls `handed to node-down`. While it cannot be
  checked, the card says so.

### Fixed — the card of a dead battery device led with a ping it does not allow

- `node-down`, and Home Assistant's recommendation with it, now lead with the
  battery and a trigger that makes the device report. The add-on does not ping
  sleeping or FLiRS devices.
- Every `node-down` card also says what to do about a device that is no longer
  installed: remove it from the network.

### Fixed — the alarm did not say which device

- `reason` on `binary_sensor.zwave_tui_degraded` names the nodes behind a
  critical symptom or a device auto-ping gave up on: `1 critical symptom(s)
  (node 7)`. The first notification example took its nodes from the summons
  sensor, which never lists a battery device, so the message could end with an
  empty list. It now sends the reason alone.

### Added — a radio jam leaves a line

- When the driver reports the radio channel jammed, or the controller not
  responding, the add-on log and the Log screen say for how long: at the end, or
  after 10 seconds while it goes on. More of them within 10 minutes are counted
  and told in one line.

### Documentation

- The guide said that the first route a node reports after a restart of Z-Wave
  JS writes no route line. It writes one when it differs from the last route
  known before the restart.

## 0.82.2

Four fixes to what is warned about, and when: a shared-repeater warning that
paired unrelated faults and vouched for the rest of the mesh, a slow route that
a short detour hid, and a notification example that stayed silent. The saved
evidence gains two optional fields; older files load as before.

### Fixed — a shared-repeater warning over devices that did not fail together

- `edge-cluster` says that a few devices on one repeater are degrading together.
  It counted every device marked degrading, and a slow route stays marked until
  the device's next reading, which for a sleeping door sensor can be a day away.
  One such sensor was paired with a device that turned slow 16 hours after it,
  and then with another, 22 hours after it. To join, a device now needs a
  problem that began within the sweep interval plus 30 minutes (2.5 hours at the
  defaults) of another's on the repeater. Once it has been on the card, any
  problem it has there counts until a day after it last did, so a reading or two
  at full speed does not end the warning for good. The card says how far apart
  the problems were first seen, and how many other devices on the repeater are
  not degrading. A device left out keeps its own card, where its problem has
  one.

### Fixed — a card said the rest of the mesh is healthy

- The same card and its plan said so without looking at the rest of the mesh.
  Both now say only what is checked: the repeater itself is not degrading.

### Fixed — a short detour hid a slow route

- `rate-fallback` needs a route that has carried 100k and then two slow readings
  on it. One reading on any other route erased that history, so a device that
  left its route for a minute and came back slow was not flagged: one read 40k
  for ten hours. The route left last is now remembered for 2.5 hours.

### Fixed — the guide's notification example missed problems

- The example waited for `sensor.zwave_tui_recommendation` to leave `none`. The
  sensor names one problem at a time and passes from one to the next without
  reading `none`, so while anything was wrong the example sent nothing more: on
  the reference mesh it would have missed both warnings of five days. The new
  one sends each problem the sensor names at `warn` or `crit`. An automation
  copied from the old example needs the same change.

### Verification

- 2,479 tests, 39 of them new. 3,333 mutation-harness entries (21 labelled
  equivalent): 121 new.

## 0.82.1

Four fixes to what the add-on says about a fault: which devices share a
repeater, whether a problem has ended, when a warning was up, and whether a
device answered or was only heard from. The stored files keep their format.

### Fixed — a shared-repeater warning counted a device's previous route

- `edge-cluster` grouped degrading nodes by the route each uses now and by the
  one before it, so a node that had left a repeater still counted against it.
  In a 10-day log all three such warnings (17 hours) had reached two members
  that way, and their own cards were folded under the wrong repeater. Only the
  route in use counts now; a node on another route shows its own card. A warning
  already shown keeps a node for 5 minutes off the route, so that one failed
  send does not end it.

### Fixed — an episode closed as improved while the problem was already back

- An episode closes after its symptom has been gone for 10 minutes. A breach
  that had returned but not yet lasted its 5-minute dwell was not looked at, so
  the episode closed over it, and the warning minutes later opened a second one
  with up to ten more test reads. The close now waits until the breach is shown
  again (the same episode goes on) or ends (it closes then): 5 minutes at most,
  or 10 where the device sends too little to be judged.

### Added — symptoms in the add-on log

- A symptom raised, escalated or ended is one line in the add-on log, and so in
  the log archive: `symptom 3:edge-cluster raised (warn) since=… members=68,69`.
  They were kept only in memory, on the Log screen. A symptom dropped because
  its node left, its device changed or the network did says so. The lines carry
  node ids and no device names.

### Changed — reached, not answered

- A probe counts when the device is heard from, and an acknowledgement is
  enough. DETAIL's Probes and Frame rows, the sweep and ladder log lines and
  the manual ping's result now say `reached` or `heard from`; they said
  `answered` of a device whose every reply was missing. The counts are the same.

### Verification

- 2,440 tests, 15 of them new. 3,212 mutation-harness entries (21 labelled
  equivalent): 51 new.

## Older releases

Earlier releases are in the full changelog history on GitHub:
[docs/CHANGELOG-history.md](https://github.com/tesseractAZ/zwave/blob/main/docs/CHANGELOG-history.md)
