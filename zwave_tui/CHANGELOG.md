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
- The `missed-replies` share never rounds into a claim: `<1%` where a share
  with a miss rounds to 0, `>99%` where one with an answered send rounds to
  100 (it read `1 of 286 acknowledged sends (0%)` and `199 of 200 … (100%)`).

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
  `replace_failed_node`) keeps its cluster's dwell while at least two
  degrading members still route through it, under a mesh event too if the
  cluster was shown, so on its return the cluster goes on. Through 0.81.0 the
  Log read `edge-cluster cleared` and announced the cluster again five minutes
  later. Members that recover while the head is away end the cluster on that
  tick, and the Log says so then. A member off the roster is still not counted
  toward the quorum. A cluster still arming when a mesh event matures is
  dropped, so none matures across the event at the head's return.
- A cluster already shown when a mesh or controller event matures is held,
  not ended. It stays live but is not shown, it is judged on its members (its
  head degrading too does not end it), and its episode stays open. On the tick
  the event ends it is shown again from its first `since` while its members
  still make a quorum and its head is not marked degrading; otherwise it ends
  then. Through 0.81.0 the Log read `edge-cluster cleared` when the event
  matured and announced the cluster again five minutes after it ended.

### Changed — mesh-interference

- A `mesh-interference` already shown when `controller-degraded` matures is
  held, not reset. It stays live but is not shown, it is judged on its
  breadth, and its episode stays open. Breadth under the release line ends it.
  On the tick the controller event ends it is judged at the raise line: at or
  above it, it is shown again from its first `since`, one episode throughout;
  between the lines it is logged `withdrawn unjudged — its hold ran out with
  no verdict`; under the release line it has ended. Through 0.81.0 the Log
  read `mesh-interference cleared` while the breadth went on, and a fresh
  onset came five minutes after the controller event ended.

### Changed — quiet-node

- A shown `quiet-node` on a node the driver then marks Dead stays shown while
  `node-down` arms, its narrative saying the node is now marked Dead. It is
  handed to `node-down` on the tick that is raised. The Log reads `quiet-node
  handed to node-down — the problem did not end`, not `quiet-node cleared`,
  and `sensor.zwave_tui_symptoms` no longer drops by one for node-down's
  dwell. While `node-down` is raised no quiet-node is judged on the node, so
  an Unknown reading followed by Dead neither shows both nor hands over again.
  A quiet-node still arming at the Dead reading is dropped, as before.

### Changed — verification probes

- An episode of a kind whose recovery metric is `none` (`ghost-suspect`,
  `chatty-device`, `edge-cluster`) books no verification burst, at its open or
  its confirmation: no reading can score it. For an edge cluster the probes
  went to the head repeater its members degrade through, for a chatty device
  to a node already flooding the mesh, and a ghost-suspect's open burst,
  booked while its node was Dead, was handed out and never sent. Through
  0.81.0, with auto-ping running, each such episode on a listening node booked
  five probes at its open and five more once its symptom went absent, counted
  in ENGINE's `verify-owed` and DETAIL's `N verification probes owed`, and
  logged `auto-ping: node N verification probe (episode evidence, …)` when
  sent.
- Nor does its open change what the node already owes. Through 0.81.0 it
  topped a scored burst under way back up to five, so that burst's next probe
  was logged `burst start` again, and it turned an owed rtt-degraded
  confirmation into a five-probe burst.
- The episode still opens and closes, so a refused removal of a ghost-suspect
  is still recorded against it, and its closure still counts in REMEDY's
  unscored tally.
- A node's owed probes go when it is evicted or its device changes, as its
  open episodes already did. Through 0.81.0 they outlived the eviction, and
  the device that next used the id was sent the old one's burst.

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
  books none (see verification probes, above) and no reading can score it, so
  the score never comes. The card without auto-ping already left these kinds
  out.
- The same cards, and those of the mesh-scoped kinds, no longer file their
  past episodes under "could not be scored — too few readings": no number of
  readings scores a kind whose recovery metric is `none`, so the row reads
  `closed unscored — the kind has no recovery metric; by design, not a gap`.
- REMEDY's empty-roster state reads `No roster has loaded yet, or it holds
  only the controller, so nothing has been measured, diagnosed or cleared.`,
  followed by Home Assistant's last error when there is one. It said the
  engine was running and that the state was normal for the first seconds
  after a restart, though nothing has ticked before a roster and a failing
  roster poll holds the state for as long as it fails.

- The `quiet-node` card on a node that now reads Dead is node-down's: `Node is
  quiet and now marked Dead — the driver proved it, a ping often revives it`,
  a `safe` `Ping the node`, and node-down's power-cycle step. These replace
  the caution-priced reachability ping and the check that assumes silence is
  often not a fault.

### Changed — CONTROLLER, ENGINE and INTERFERENCE

- Before the engine's first tick, CONTROLLER's ACTIVE MESH EVENTS reads `◷ not
  judged yet — no engine tick since start`, INTERFERENCE's CORRELATED
  DEGRADATION `◷ Not judged yet — no engine tick since start.` and ENGINE's
  LEDGER — LIVE `○ no open episodes — the engine has not ticked since start.`,
  where each drew its all-clear (`✓ no mesh-scoped symptoms open`, `✓ No
  correlated mesh degradation.`, `the healthy steady state`) beside REMEDY's
  `Not judged yet`. After a restart with a raised `node-down`, INTERFERENCE
  read the green mark until the tick, then `1 node degraded`.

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
- A symptom handed to another kind is logged `<kind> handed to <to> — the
  problem did not end` (a shown `quiet-node` handed to `node-down`), and a
  `mesh-interference` held under `controller-degraded` and below the raise
  line when that event ends is logged `withdrawn unjudged — its hold ran out
  with no verdict`. Neither is logged `cleared`.

### Changed — `sensor.zwave_tui_recommendation`

- A `node-down` a shown `quiet-node` was handed to is dated from when the
  quiet-node began, so the hand-over neither drops the recommendation to
  `none` nor moves `since`. The date is held in memory only; after a restart
  the carried `node-down` is dated from its own start. Through 0.81.0 the
  quiet-node ended at the first Dead reading, and the recommendation read
  `none` until `node-down` had lasted an hour.
- A `quiet-node` on a node that now reads Dead names node-down's step:
  `physical` while auto-ping's ladder works the node, the safe ping otherwise.

### Changed — `/api/health`

- Before the first engine tick, `degradedReason` names only what is still
  awaited: `not judged yet — waiting for the engine's first tick` once the
  roster is in, where it read `waiting for the first roster and engine tick`
  until the first tick.

### Fixed — a roster blink restarted auto-ping's ladder

- A node missing from the roster for one auto-ping tick lost everything
  auto-ping held for it, while the rest of the engine waits five minutes before
  it calls a node gone. A Dead node auto-ping had given up on, back from such a
  blink still Dead, was a new outage to auto-ping: the summons went, the ladder
  pinged the node three more times, "giving up" was logged a second time for
  the same outage, and the summons came back only when that second ladder
  ended. Auto-ping now keeps a node off the roster for the same five minutes,
  timed from the first tick it is missing, and forgets it at its first tick
  after the data layer evicts it, or past the five minutes in any case.
- The data layer hands auto-ping each node it knows has gone, and auto-ping
  drops what it held for it (the episode, its attempts and give-up, the miss
  streak, the kill and revival history) at its next tick: an eviction, a
  device swap Home Assistant shows at a registry load, a home-id change (every
  node of the old network) and a `removeFailed` from the TUI that succeeded,
  once a roster poll no longer lists the node. Through 0.81.0 a swap reset
  auto-ping only through the gap of the replacement, when the gap spanned an
  auto-ping tick. A node excluded or removed outside the TUI keeps its summons
  until the tick after its eviction, 5 to 6 minutes after it left the roster,
  where 0.81.0 dropped it at the next tick.
- The degraded alarm's node-down hold forgot a counted `node-down` on any
  engine tick that did not list it, and the engine does not judge a node off
  the roster. A blink during the first attempt after a pause on automatic
  writes lifted had the `node-down` held again when the node came back:
  `node_down_held` listed the node and the alarm read off until the hold's age
  bound passed. A counted `node-down` now stays counted while the engine holds
  its dwell. While its node is off the roster it is still not among the
  symptoms, so the alarm reads off for those ticks unless something else
  raises it, and on again at the first tick the node is back.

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

## Older releases

Earlier releases are in the full changelog history on GitHub:
[docs/CHANGELOG-history.md](https://github.com/tesseractAZ/zwave/blob/main/docs/CHANGELOG-history.md)
