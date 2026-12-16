# Changelog

## 0.82.0

A device that hears every request but whose replies keep going missing is now
flagged, even when it is too quiet for the ten-minute window the return-path
detectors read. The new `missed-replies` symptom judges the last 24 hours
instead.

### Added — `missed-replies`

- A listening, non-Dead node whose requests are acknowledged while the replies
  it owes keep timing out. It reads the 30-minute coarse tier, so it judges
  nodes with under 20 sends in 10 minutes, which the return-path detectors
  skip.
- It raises on at least 4 reply timeouts and at least 25 % of acknowledged
  sends, in at least 3 half-hours, with the newest 2 judged half-hours missed,
  the half-hour of the newest miss begun within the longer of 3 hours and the
  sweep cadence plus 1 hour, and either at least 15 % of a judged half-hour's
  sends missed on average or, when every missed half-hour of the day is in the
  newest run of misses, the newest 2 closed judged half-hours each missing at
  least half their sends, with the hold rule true on the same window. A raise
  never rests on one lightly missed half-hour, and the hold does not clear it
  on the window it raised on. Once raised it is judged on any acknowledged
  send in the 24 hours, so a node read only a few times a day does not drop
  out between reads.
- It holds while, per half-hour that gave a verdict, at least 15 % of the
  half-hour's sends missed on average, or its newest judged half-hour missed
  at least 15 % of its own. An answered half-hour counts once however many
  sends it holds: Sets with no report give no verdict, and a half-hour of Sets
  reported back counts as one answered half-hour, so such traffic dilutes the
  hold only by the half-hours it fills; old misses leaving the day do not
  clear a node whose newest half-hour still misses at 15 % or more. It clears
  once both fall under 15 %, or once the newest 3 judged half-hours are
  answered and the newest of them began 6 hours or more after the half-hour of
  the newest miss began. Once raised, a device that loses its replies in
  pairs, with no answered traffic between its reads, stays raised at any read
  cadence. One whose replies come back clears by the evidence 6 to 6.5 hours
  after its last missed reply, plus a settle span (30 seconds, or twice
  route_poll_interval when that is longer) and up to one route_poll_interval
  for the engine's next tick (up to 6 minutes in all at 120 seconds), where
  something reads it every 30 minutes, 1, 1.5 or 2 hours, up to one read
  interval later at other cadences or when the last miss's timeout was booked
  in the half-hour after its send, and after three sweeps on a sweep slower
  than 2 hours; the share can clear it sooner, once the misses that carried
  the average leave the day.
- Limits: the counters cannot tell a reply from a report, so a device that
  reports its state after each Set, or supervises its reports, and is switched
  between reads around the clock can keep it from raising; heavy traffic that
  expects no reply dilutes the share a raise needs, and the hold only by the
  half-hours it fills or where it falls in the same half-hours as the reads;
  after a day of answered half-hours, a device that misses under half the
  sends of each half-hour, or one whose every read misses after an earlier
  miss that day, raises only once its misses average 15 % per judged
  half-hour, which can take most of a day (in simulation, up to 19 to 22 hours
  after the first miss with reads every 1 to 4 hours); and a node that only a
  sweep of 8 hours or slower reads is never raised.
- Severity warn. It opens no ledger episode of its own, so it queues no
  verification reads to a node whose replies to them go missing (another
  episode on the node can still owe some). It does not count toward a mesh
  event, though a mesh event or an edge cluster folds it under itself, as it
  does a return-path symptom, and it raises no summons.
- Its counts state the span they cover: "in the last 24 hours" and "(24h)"
  only when the node was sampled in every half-hour of the day; otherwise (a
  fresh install, a reset, add-on downtime) they read "in the N recorded
  half-hours of the last 24 hours" and "(N recorded half-hours)". The store
  keeps every half-hour it sampled in the last day across a restart, quiet
  ones included. A store written by 0.81.0 or earlier kept only the
  half-hours that held traffic, so for a day after the upgrade the span
  counts those.
- REMEDY shows three steps: a power-cycle, then the path, then a re-interview,
  blocked while replies go missing. The power-cycle step's first line is a
  value refresh from the Actions menu, which shows at once whether replies
  come back; on a read-only install it says the refresh needs write actions.
  There is no ping and no rebuild.
- Its dwell state is not carried across a restart: after one, it comes back
  when the raise rule holds again.

### Changed — what "unmeasured" counts

- `detectors_unmeasured` and REMEDY's `unmeasured N` count a node only when no
  timeout detector rates it: under 20 sends in 10 minutes and no 24-hour
  verdict from `missed-replies` either (too few sends or half-hours with a
  send, the node sleeping, FLiRS or Dead, its listening flag unknown, or the
  clock stepped back). On a quiet mesh it had counted almost every node. It
  reads the verdicts of the engine tick whose symptoms are shown, so a node
  shown with `missed-replies` is never also counted.
- REMEDY's unmeasured lines name the causes, "too quiet, asleep or Dead"
  ("not rated — too quiet, asleep or Dead" where the width allows; the
  all-clear's count reads "not rated on timeouts — too quiet, asleep or
  Dead"), where they read "too quiet in 10 min" or "too little traffic in 10
  min".

### Changed — edge-cluster

- When the shared repeater of an edge cluster shows a card of its own of a
  kind that does not mark a node degrading (`missed-replies` among them), the
  cluster's narrative names that card instead of saying the repeater is not
  flagged.
- Every edge-cluster plan says the repeater is not marked degrading rather
  than that it looks fine.
- A head repeater off the roster (a roster blink, the gap of a
  `replace_failed_node`) is not judged: its cluster's dwell is kept, so on its
  return the cluster goes on. Through 0.81.0 the Log read `edge-cluster
  cleared` and announced the cluster again five minutes later. A member off
  the roster is still not counted toward the quorum.

### Changed — REMEDY

- Before the engine's first tick after a start, REMEDY reads `◷ Not judged
  yet — the symptom engine has not run since start.` (title `not judged yet`)
  in place of the all-clear, partial-coverage and learning states. The
  symptom list is empty then only because nothing has been judged: those
  states said no symptom was firing while a `node-down` raised before the
  restart came back a tick later, and the unmeasured count held every quiet
  listening node, then fell at the tick with nothing changed. Home Assistant
  already waited for the tick.
- A card of a kind the ledger never scores (`node-down`, `missed-report`,
  `repeated-frames`, `missed-replies`) no longer says its node's owed
  verification probes leave a score pending. Those probes belong to another
  episode on the same node. Nor does a card of a kind whose recovery metric is
  `none` (`ghost-suspect`, `chatty-device`, `edge-cluster`): its own episode
  closes unverifiable, so the score never comes. The card without auto-ping
  already left these kinds out.
- The same cards, and those of the mesh-scoped kinds, no longer file their
  past episodes under "could not be scored — too few readings": no number of
  readings scores a kind whose recovery metric is `none`, so the row reads
  `closed unscored — the kind has no recovery metric; by design, not a gap`.

### Changed — DETAIL

- A node whose learning is paused only for a HELD symptom (a matured
  `missed-replies` while its window cannot be judged, or an `s2-desync`
  through a dark lane: live, but not shown) no longer reads "this node is
  arming a symptom". It reads `Learning is PAUSED — a held symptom (live, not
  shown) holds the baseline`, whole at 80 columns. The quarantine itself is
  unchanged.

### Changed — activity Log

- A held symptom whose hold runs out with no tick having judged it (a matured
  `missed-replies` a day without a verdict, an `s2-desync` a whole window
  through a dark lane) is logged `withdrawn unjudged — its hold ran out with
  no verdict`, not `cleared`: nothing saw it end.
- A node off the roster (excluded, removed, a roster blink, the gap of a
  `replace_failed_node`) is not judged, so its logged symptoms are kept, not
  logged `cleared`; its eviction drops them without a line, as a device swap
  does, beside `node N left the network`. Through 0.81.0 each was logged
  `<kind> cleared`.

### Changed — `/api/health`

- Before the first engine tick, `degradedReason` names only what is still
  awaited: `not judged yet — waiting for the engine's first tick` once the
  roster is in, where it read `waiting for the first roster and engine tick`
  until the first tick.

### Fixed — REMEDY overflow footer

- The footer under a list too long for the screen was cut off with no
  ellipsis, often mid-word, whenever it was wider than the screen: on almost
  any terminal under 78 columns, and on wider ones once its counts were long
  enough (at 80 columns, once its two counts together had three digits, it was
  cut to "…; ↑↓ to reach the" or shorter). It drops its guidance clause by
  clause, never mid-word, and leaves out a count of zero, which read "▾0 more"
  with nothing below. The fault dated from 0.25.0.

### Tests

- __TESTS__ tests. __MUTANTS__ mutation-harness entries (21 labelled equivalent).

## 0.81.0

The Supervisor's Unix socket is now the only way the add-on reaches Home
Assistant. 0.80.4 moved to the socket, 0.80.5 stopped asking for the token of the
TCP route, and this release removes that route's code and its option. Nothing
changes on screen, and the stored files keep their format.

### Removed — the TCP route to Home Assistant

- The `ha_ws_url` option is gone. Where the Supervisor gives a socket, 0.80.5
  connected only to an address on the host `supervisor`, and did so over the
  socket.
- The server no longer reads `SUPERVISOR_TOKEN`, and posts states nowhere but on
  the socket.
- A value saved for `ha_ws_url` is ignored, and the Supervisor notes in its own
  log that the option does not exist.

### Changed — Supervisor 2026.11.1 or later is needed

- 2026.11.1 is the first Supervisor release to give an add-on the socket. On an
  older one the add-on logs `the Supervisor gives this add-on no Unix socket` at
  warning level and does not connect to Home Assistant.

### Tests

- 2,095 tests. 2,375 mutation-harness entries (19 labelled equivalent).

## 0.80.5

The add-on no longer asks the Supervisor for a token, which closes the TCP route
that 0.80.4 stopped using. No option changes, nothing changes on screen, and the
stored files keep their format.

### Changed — no Supervisor token

- `config.yaml` sets `supervisor_api_tcp: false`. The Supervisor then gives the
  add-on no `SUPERVISOR_TOKEN` and drops the one it had issued; its Unix socket
  is the only way in.
- A Supervisor that does not know the setting ignores it and issues the token,
  which is used as in 0.80.4: only where there is no socket, or for an
  `ha_ws_url` on another host.

### Changed — an ha_ws_url on another host is warned of

- With no token, an `ha_ws_url` that names any host but `supervisor` has no
  login. The add-on logs `ha_ws_url must name the host supervisor` at warning
  level and does not connect. The default, `ws://supervisor/core/websocket`, is
  not affected, and the option's help text says so.

### Tests

- 2,098 tests, 2 new. 2,374 mutation-harness entries (19 labelled equivalent):
  9 new.

## 0.80.4

The add-on reaches Home Assistant over the Supervisor's Unix socket, and reads
its own options from the file the Supervisor writes at each start. Both used to
go over TCP with `SUPERVISOR_TOKEN`, a route the Supervisor has deprecated; with
no token the add-on could neither read its options nor connect. No option
changes, nothing changes on screen, and the stored files keep their format.

### Changed — Home Assistant is reached over the Supervisor's Unix socket

- Where the Supervisor sets `SUPERVISOR_SOCKET`, the WebSocket and the six
  published entities both go over that socket. The socket identifies the add-on,
  and no token is sent on it.
- Where there is no socket, the token is used as before. An `ha_ws_url` that
  names a host other than `supervisor` is also dialled as before.
- A socket that fails is retried as any lost connection is. The add-on never
  falls back from it to the token.
- The start line and the `connected to …` line in the add-on log name the
  address in use: `ws+unix:/run/supervisor/api/supervisor.sock:/core/websocket`
  on the reference install.

### Changed — options are read from /data/options.json

- The start script read each option with `bashio::config`, which asks the
  Supervisor's API over TCP. That request, not the WebSocket, is what the
  Supervisor's log reported as `called the Supervisor API over TCP` at each new
  version.
- If the options file is missing or unreadable, the add-on logs why and does not
  start: with no options to read, the login gate would be off.

### Tests

- 2,096 tests, 21 new: 15 in `supervisorSocket.test.ts`, which run both
  transports over a real socket file, and 6 in `runScript.test.ts`, which run
  the start script itself. 2,365 mutation-harness entries (19 labelled
  equivalent): 32 new.

## 0.80.3

A slow node's `rtt-degraded` hold no longer lapses because one of the add-on's
own probes was answered without the driver counting a transmission: the
deadline runs from that answer once, and one confirmation probe measures the
node. The noise floor counts a channel 2 that copies channel 1 once, so a rise
on one other channel is no longer half-hidden. Route changes are written to the
container log, at most one line per node every 10 minutes. DOCS states four
limits the 12-01→12-04 log review measured and leaves as they are. The stored
files keep their format.

### Fixed — an answered sweep that counted no transmission let a held slowdown lapse (0.79.1)

- A matured `rtt-degraded` breach is held through the silence between sweeps
  for the sweep cadence plus 30 minutes after its last slow round trip. A sweep
  or verification probe the node answers can count no transmission: the
  sample carries `dTx` 0 and `dRx` ≥ 1, the average does not move, and there is
  no round trip to read. Such an answer left the deadline running from the
  round trip before it, so the hold lapsed and the episode closed while the
  node was still answering; where its closing burst found the node still slow,
  the pair rule re-opened the slowdown as a new episode within minutes. In the
  12-01→12-04 archive 2.9 % of answered sweeps were such answers, 11.5 % at 40k
  and 8.1 % at 9.6k, and 4 of 24 closures were these lapses, 3 of them
  re-armed within minutes.
- When the window holds no round trip and the newest fresh sample is the
  add-on's own probe answered that way, the deadline now runs from that answer,
  once per kept reading, and one confirmation probe is asked for it, its
  cooldown counted from the answer. It is the add-on's answer only when the
  probe was sent after the kept round trip and the sample lands within the
  probe settle span after the send (30 s, or two evidence samples at a slower
  cadence), with a known transmission count of zero, something received, and
  no Dead crossing since the probe. The node's own receive-only report has the
  same shape: outside that span the probe stamp tells the two apart, and after
  a probe the node went Dead on, nothing is taken as the answer.
- A second such answer to the same kept reading changes nothing, so a hold
  lasts at most the sweep cadence plus the margin past the first answer: two
  sweep cadences plus twice the margin past its last round trip at the most,
  two cadences plus one margin when the sweep answers on time. A measured round
  trip replaces the kept reading as before. The average is still never used to
  hold.
- The episode settle guard and the detector now read one probe settle span
  (`probeSettleSpanMs`).

### Fixed — the noise floor counted channel 1 twice (0.13.0)

- The floor is the median of the channels' readings. The reference controller
  reports channel 2 identical to channel 1 on every sample, so that one reading
  held the median of four: channel 0 at −90, channels 1 and 2 at −102 and
  channel 3 at −94 read −98, `clean`, where the three channels read −94,
  `elevated`. 100 of 240 controller samples in the 12-04 window read `clean`
  only because of the copy.
- `medianNoiseFloor` now counts a channel 2 equal to channel 1 once. Only that
  pair is merged; two other channels reading the same dBm are two readings.
  Every floor takes the rule (the masthead, the health score, the detectors'
  margins, Interference and the trend). Where channel 1 is the quietest
  channel, as on the reference controller, the floor steps up at the upgrade,
  Interference reads `elevated` more often, and a direct node's `weak-signal`
  margin is judged against the higher floor; where channel 1 is the loudest the
  floor steps down.
- The Interference and Controller screens draw the copy as `ch2 =ch1`, so the
  readings shown are the ones the floor beside them is the median of.

### Added — a container-log line for route changes

- Except for a failover on the add-on's own read, a route change reached only
  the Log screen's in-memory ring, and the coarse tier keeps no route, so a
  spell read back from the archive could not be tied to the route it ran on.
  Changes are now logged, for example
  `route: node 13 via 7 at 9.6k (was direct at 100k)`.
- At most one line per node every 10 minutes. Changes inside that spacing are
  held back and counted, and the newest is logged once the spacing has passed
  (on the evidence sampler's tick or before the node's next change), or at
  shutdown if that comes first, with when the burst began, so a burst's last
  line is the route the node settled on. The first route seen after a Z-Wave JS
  or add-on restart is not a change and is not logged. A departed node's held
  change, and the old network's at a home ID change, are dropped.

### Documented

- A node that moves onto a slower route and answers under 300 ms raises
  nothing: the route change resets both `rate-fallback`'s 100k capability and
  the RTT normal. In the archive `rate-fallback` fired on none of the 12
  sub-100k spells that began with a route change. Left by design: those nodes
  had no timeouts or failed sends, and carrying the capability across a route
  change would have opened about 14 unactionable episodes in 74 hours.
- After a route change the breach test reads a driver average that still
  carries the old route's history: on the reference mesh a node at a steady
  ~372 ms would have crossed the 300 ms ceiling only four sweeps (about 8 h)
  after its first two readings on the new route.
- `route-churn` is burst-scoped: four changes in 10 minutes can occur on a
  sweep-only node only inside a verification burst, and it stayed silent
  through 73 route changes in the archive.
- The same uncounted answers reach burst probes: 8 of 24 after-windows counted
  only 4 transmissions, so their timeout rate scored `–` under the
  5-transmission floor.

### Tests

- 2,075 tests, 17 new: 11 in `symptoms.test.ts`, 3 in
  `zwaveDataChurn.test.ts`, and one each in `noiseFloorRule.test.ts`,
  `interferenceScreen.test.ts` and `controllerHeatmapScreen.test.ts`; 2 tests
  in `interference.test.ts` take new fixtures, because the old ones copied
  channel 1 into channel 2. 2,333 mutation-harness entries (19 labelled
  equivalent): 39 new, 8 re-anchored, and 1 whose replacement was rewritten to
  compile, `rtt-hold-rides-slow-round-trips`.

## 0.80.2

A node whose traffic falls under the 20 sends in 10 minutes a timeout rate
needs no longer stays held out of learning on a return-path dwell that no tick
can judge. A `return-path-degraded` dwell no tick has judged breaching for
longer than the 5-minute dwell is dropped, so it no longer matures on the first
measured breach after a gap, dated from before it. A `chronic-return-path`
dwell keeps its verdict across the gap, and holds the node out of learning only
while a tick has judged it breaching within the dwell. Nothing stored on disk
changes.

### Fixed — a return-path dwell on a window too thin to judge held the node out of learning with no symptom shown (0.14.0)

- Both return-path detectors advance or clear their dwell only on a window of
  at least 20 sends in 10 minutes; under that the rate is unmeasured, and the
  dwell was neither advanced nor cleared. `armingNodes()` counts every node
  with a dwell entry, and the engine holds those nodes out of every baseline
  (timeout rate, RSSI and RTT) while DETAIL reads `arming`. So a node whose
  last measured window breached, and whose traffic then fell to the liveness
  sweep, stayed held until its next window of 20 sends, with no symptom
  published. Any breaching window followed by quiet left a
  `chronic-return-path` dwell this way, since that detector has no recency
  conjunct; a `return-path-degraded` dwell was left when its burst's last 5
  minutes held under 20 sends.
- On a window under 20 sends a `return-path-degraded` dwell is now dropped
  once no tick has judged it breaching for longer than `DWELL_MS` (5 minutes).
  A node whose traffic dips under the floor for less than that keeps its
  dwell, so one hovering about the floor still matures, and a dwell carried
  across a longer gap no longer matures on the first measured breach after it,
  dated from before the gap.
- A `chronic-return-path` dwell is kept across such a window, its `since` and
  `hits` unchanged: its two-day verdict is built from measured bursts that can
  be hours apart. `armingNodes(state, now)` leaves it out of the quarantine
  once no tick has judged it breaching for longer than `DWELL_MS`. Held
  `rtt-degraded` and `s2-desync` entries, and every other kind, keep their
  hold as before.
- The cost: while the window is too thin to judge, the node's samples are
  folded into its baselines, so a return path that is still bad moves the
  timeout normal toward the fault by the few timeouts the sweep sees.

### Tests

- 2,058 tests, 5 new: 4 in `symptoms.test.ts` and one in
  `zwaveDataChurn.test.ts`; 2 tests in `symptoms.test.ts` pass the new `now`
  argument to `armingNodes`. 2,294 mutation-harness entries (19 labelled
  equivalent): 6 new.

## 0.80.1

A node that re-routes while the engine holds its baseline out is judged against
its new route once that route has carried two transmissions in a row, each on
its own sample, and a second failover on the same hop after a return to the
stored route is now recorded. The degraded alarm waits for auto-ping's first
revive attempt before it counts a node-down; the symptom count does not wait. A
publish recovery is logged, the Home Assistant socket wait names the failure it
timed out on, and an episode closure line gives its before-window's age. The
stored files keep their format; a refresh-trial record's frozen before-window
can carry one more field, `endMs`.

### Changed — a node-down waits for auto-ping's first revive attempt before it raises the degraded alarm

- `node-down` is raised after 5 minutes Dead and auto-ping's first ping goes
  out after its own dwell, 10 minutes by default, so a Dead flag the first ping
  cleared set `binary_sensor.zwave_tui_degraded` for the minutes between: on
  the reference mesh 5 to 6 minutes for one node flagged Dead by the morning
  commands, while auto-ping logged that no human was needed. The alarm and the
  critical count in its `reason` leave out a `node-down` not yet counted while
  auto-ping is running and tracks the node in a dead episode it has not given
  up on, no launch to the node has failed, the first attempt is not yet made or
  its ladder ping is still out (a manual ping holds nothing), and the
  `node-down`, timed from the first Dead reading, is no older than auto-ping's
  dwell plus the 90 s answer grace and two ticks. Once counted, a `node-down`
  is not withdrawn while it lasts. For a silent outage the alarm is raised once
  the first attempt is judged with the node still Dead or the `node-down`
  passes that age, `auto_ping_after_min` plus about 2 to 4 minutes after the
  death (about 12 to 14 at the default instead of 5, up to about 124 at the
  maximum), or earlier, at the first engine tick another condition fails, as
  when the node reads Unknown across a driver restart at an auto-ping tick or
  the add-on restarts. A death on the add-on's own sweep or verification probe
  skips auto-ping's dwell, so the alarm is raised with the `node-down`, at 5
  minutes. A node auto-ping does not track, any node while auto-ping is
  suppressed, paused or off, and a give-up raise it as before.
- The engine judges the hold once a tick; the new `node_down_held` attribute
  lists the nodes held. `sensor.zwave_tui_symptoms` still counts them in
  `critical`, REMEDY shows their cards, and `/api/health` reports the same
  `degraded` and `reason`.

### Fixed — a node that re-routed while its baseline was held out kept its old route's RTT normal (0.14.0)

- The route-change reset ran after the quarantine return, and quarantine holds
  every node whose RTT average is over the `rtt-degraded` line, so the first
  slow reading on a new route was quarantined on its own tick and the reset
  never ran. A node that left a direct route (25±8 ms, line 57) for one hop at
  about 61 ms was judged against the old line from then on, and
  `sensor.zwave_tui_recommendation` named it for a repeater. While a node is
  quarantined, a route change is now honoured once the new route has carried
  two transmissions in a row, each on its own sample: the six rssi and rtt
  bands are emptied and the route re-stamped. The first is held in memory as
  pending (a restart forgets it); a sample with no transmission on the new
  route, such as the node's own report, neither confirms nor drops it, a
  transmission on a third route replaces it, and a sample back on the stored
  route drops it, so a one-sample excursion, such as the add-on's own read
  failing over once, keeps the normal and the breach, unless, rarely, a sample
  catches the next transmission's count before the route it produced (the
  throttle can send the two up to 250 ms apart): that sample reads the pending
  route with a transmission and confirms it. A quarantined sample still folds
  nothing, and the timeout rate is left alone. After the reset a node a
  confirmation probe can reach is judged by the 300 ms ceiling, so a breach
  under it lets go; a FLiRS or sleeping node is not judged on RTT until the new
  band graduates. The cost: a failover that carries two transmissions in a row,
  each on its own sample, releases such a breach all the same, and the slow
  readings that follow may then be learned as the normal of whichever route the
  node is on, the stored route's included once the node returns to it (its
  first unquarantined sample there re-stamps it and empties its bands).

### Fixed — a second failover on the same hop after a return to the stored route was not recorded (0.12.0)

- The route-failure latch recorded a pair only when it differed from the
  previous event's `lwr ?? nlwr` pair, and the driver parks a failing route in
  `nlwr` when the node goes back to its stored route, so the next failover on
  that hop matched the parked pair. On the reference mesh 6 failovers on the
  add-on's own reads were logged in 66 h and 1 was recorded, while
  `sensor.zwave_tui_route_failures` said its count was complete (`lower_bound:
  false`). A failure is recorded once per TX report, with the exceptions below:
  the pair on the event's own `lwr`, when that route changed in the event, at a
  TX count with no failure recorded yet; or a failover the 250 ms statistics
  throttle folded into the return to the stored route, which only `nlwr`
  carries, unless it is the newest failover route the add-on saw. A repeated
  event, the next report's leading half and a route that blinks out and back
  record nothing, and the marks go with the node's statistics cache. A failover
  identical, reading for reading, to the previous one with no other failover
  between them still reads as one, and a parked failover through a node the
  add-on has not yet loaded from the registry is recorded again once a load
  names it (through 0.80.0 only when the failed pair named it).

### Fixed — a publish recovery was never logged (0.57.0)

- Only a failed publish was logged, so a one-minute Core restart and a
  publisher stuck for hours left the same single WARNING line. The first tick
  that publishes every entity after a failed one logs, at info, `ha-states:
  publish recovered after 87 s (3 tick(s) failed)`: the time since the first
  failed tick began, on a monotonic clock as the line is logged, and the ticks
  that failed, a partly failed one included.

### Fixed — the Home Assistant socket wait blamed auth whatever the cause (0.1.0)

- A wait for an authenticated socket that ran out said `HA WS not ready (auth
  timeout)`, and through each Core restart on the reference install, with the
  upgrade refused by HTTP 502, the roster refresh logged that line and pointed
  at the token. An open socket waiting for `auth_ok` now reads `auth timeout`
  (or `last error: auth_invalid: …` when a token rejection was the last
  failure); otherwise the last failure: `Core unreachable: HTTP 502` for a 5xx
  refusal, `upgrade refused: HTTP 401` for another status, `auth timeout` when
  the 15 s handshake timer fired on an open socket, `last error: upgrade
  handshake timeout` when it fired before the upgrade was answered (the abort
  that follows no longer replaces it), `last error: …` for any other, or `not
  connected`.

### Fixed — an episode closure line did not say how old its before-window was (0.38.2)

- The before-window keeps the readings with the most fresh samples, so a long
  episode can compare readings a day apart: the only `worse` verdict in 66 h
  on the reference mesh set an opening burst against a closing burst 19.5 h
  later. The before half of the line ends with `age=Nm`, the minutes from its
  newest fresh sample (its newest sample when none is fresh) to the close.

### Fixed — DOCS did not say `route_failures` lists at most 10 links, nor document `link_count` (0.68.0)

- §12.11 lists `link_count`, the number of links in the window, and says
  `links` holds at most 10, ranked by failures, then by the first node id and
  then the second, so the link cut among equal counts is the one with the
  higher first node id, then second, whatever its age.

### Tests

- 2,053 tests, 35 new: 9 in `zwaveDataChurn.test.ts`, 8 in the new
  `nodeDownHold.test.ts`, 6 each in `baselines.test.ts` and
  `haWsClient.test.ts`, 3 in `haStates.test.ts`, 2 in `outcomes.test.ts` and
  one in `autoPing.test.ts`; 8 auto-ping snapshot fixtures in
  `engineScreen.test.ts` and 1 in `remedyScreen.test.ts` carry the new
  `firstPingOut` field, and 3 in `zwaveDataChurn.test.ts` a `config`. 2,288
  mutation-harness entries (19 labelled equivalent): 94 new, 1 re-anchored to
  the moved text, `closure-shows-its-arithmetic`, and 2 whose replacement was
  rewritten to compile, `unseen-route-has-not-moved` and
  `real-route-change-still-wipes`.

## Older releases

Earlier releases are in the full changelog history on GitHub:
[docs/CHANGELOG-history.md](https://github.com/tesseractAZ/zwave/blob/main/docs/CHANGELOG-history.md)
