# Changelog history

Releases older than the ones in zwave_tui/CHANGELOG.md, newest first. The
shipped changelog keeps only the newest releases so Home Assistant can render it.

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
  on the window it raised on. Once raised it is judged on any day with an
  acknowledged send and a half-hour that gave a verdict, so a node read only a
  few times a day does not drop out between reads.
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
  something reads it every 30 minutes, 1, 1.5 or 2 hours; after three answered
  reads (three read intervals and up to half an hour) where they are more than
  2 hours apart; and up to one read interval later at other cadences or when
  the last miss's timeout was booked in the half-hour after its send; the
  share can clear it sooner, once the misses that carried the average leave
  the day.
- Limits: the counters cannot tell a reply from a report, so a device that
  reports its state after each Set, or supervises its reports, and is switched
  between reads around the clock can keep it from raising; the add-on's sweep
  pings a device with no switch or light value to read, and beside a report
  the device sends by itself such a ping reads as an answer, which can clear
  it or keep it from raising; heavy traffic that expects no reply dilutes the
  share a raise needs, and the hold only by the half-hours it fills or where
  it falls in the same half-hours as the reads; after a day of answered
  half-hours, a device that misses under half the sends of each half-hour, or
  one whose every read misses after an earlier miss that day, raises only once
  its misses average 15 % per judged half-hour, which can take most of a day
  (in simulation, up to 19 to 22 hours after the first miss with reads every 1
  to 4 hours); a node that only a sweep of 8 hours or slower reads is never
  raised; and a replacement the add-on cannot tell from the old device (the
  same product, or one swapped while the add-on was stopped) can show the old
  device's missed replies, usually for 6 hours or more after the last one and
  for a day at most.
- Severity warn. It opens no ledger episode of its own, so it queues no
  verification reads to a node whose replies to them go missing (another
  episode on the node can still owe some). It does not count toward a mesh
  event, though a mesh event or an edge cluster folds it under itself, as it
  does a return-path symptom, and it raises no summons.
- Its counts state the span they cover: "in the last 24 hours" and "(24h)"
  only when the node was sampled in every closed half-hour of the day;
  otherwise (a fresh install, a reset, add-on downtime) they read "in the N
  recorded half-hours of the last 24 hours" and "(N recorded half-hours)". The
  store keeps every half-hour it sampled in the last day across a restart,
  quiet ones included. A store written by 0.81.0 or earlier kept only the
  half-hours that held traffic, so for a day after the upgrade the span counts
  those.
- REMEDY shows three steps: a power-cycle, then the path, then a re-interview,
  blocked while the card is shown (on a `chatty-device` card of the same node
  too). The power-cycle step's first line is a value refresh from the Actions
  menu: its sends, and a miss for each reply that still goes missing, are in
  the card's count within two engine ticks of its last request. The card
  itself stays until the evidence clears it. On a read-only install the line
  says the refresh needs write actions. There is no ping and no rebuild.
- Its dwell state is not carried across a restart: after one, it comes back
  when the raise rule holds again.
- The `missed-replies` share never rounds into a claim: `<1%` where a share
  with a miss rounds to 0, `>99%` where one with an answered send rounds to
  100.

### Changed — what "unmeasured" counts

- `detectors_unmeasured` and REMEDY's `unmeasured N` count a node only when no
  timeout detector rates it: under 20 sends in 10 minutes and no 24-hour
  verdict from `missed-replies` either (too few sends or half-hours with a
  send, only sends that owe no reply, the node sleeping, FLiRS or Dead, its
  listening flag unknown, or the clock stepped back). With no statistics or no
  engine tick for over 10 minutes every node is counted but those shown with
  `missed-replies`, and REMEDY's lines read "no fresh data". On a quiet mesh
  it had counted almost every node. It reads the verdicts of the engine tick
  whose symptoms are shown, so a node shown with `missed-replies` is never
  also counted.
- REMEDY's unmeasured lines name the common causes, "too quiet, asleep or
  Dead" ("not rated — too quiet, asleep or Dead" where the width allows; the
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
- A cluster shown when its head repeater leaves the roster (a roster blink,
  the gap of a `replace_failed_node`) is held, as under a mesh event: judged
  on the members it claims, which no repeater it outranks can claim
  meanwhile, its episode kept open, and their own cards, shown in its place,
  opening no episode (a flooding member's `chatty-device` card excepted). On
  the head's return it goes on from its first since. A replacement Home
  Assistant files under another device (another product, a misread hardware
  id) drops it at the registry load that shows the swap, and the eviction of
  a head off the roster for 5 minutes drops it too, each with no
  `edge-cluster` line; a cluster the head leads afterwards starts a new
  dwell. Through 0.81.0 the Log read `edge-cluster cleared` and announced the
  cluster again five minutes later. Members that recover while the head is
  away end the cluster on that tick, and the Log says so then. A member off
  the roster is still not counted toward the quorum. A cluster still arming
  when its head leaves is dropped.
- A cluster already shown when a mesh or controller event matures is held,
  not ended. It stays live but is not shown, it is judged on its members (its
  head degrading too does not end it), and its episode stays open. On the tick
  the event ends it is shown again from its first `since` while its members
  still make a quorum and its head is not marked degrading; otherwise it ends
  then. Through 0.81.0 the Log read `edge-cluster cleared` when the event
  matured and announced the cluster again five minutes after it ended.

### Changed — mesh-interference

- A `mesh-interference` already shown when `controller-degraded` matures is
  held, not reset. It stays live but is not shown, its breadth is still
  checked, and its episode stays open. Breadth under the release line or a
  floor (8 active nodes, 3 degraded) ends it, as it ends an unheld event. On
  the tick the controller event ends it is judged at the raise line: at or
  above it, it is shown again from its first `since`, one episode throughout;
  between the lines it is logged `withdrawn unjudged — its hold ran out with
  no verdict`; under the release line or a floor it has ended. Through 0.81.0
  the Log read `mesh-interference cleared` while the breadth went on, and a
  fresh onset came five minutes after the controller event ended.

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
- Every owed probe goes at a home-id change too, and a `Start fresh` answer
  to the mesh-identity question withdraws every burst still owed and the
  confirmation timers of the episodes it discards; an owed rtt-degraded
  confirmation stays. Through 0.81.0 a home-id change dropped only the
  confirmations, so an owed burst was sent to any node on the same id on the
  new network, and an episode confirming its end at a `Start fresh` was still
  sent its confirmation burst.
- A node auto-ping does not probe (Dead, not ready, off the roster, or no
  auto-ping candidate) keeps its owed verification probes, `held, not sent`
  on REMEDY and DETAIL, until it can be probed, its last open episode closes
  or an ungated tick finds them held ten minutes (`auto-ping: node N burst
  withdrawn unsent — …`). Through 0.81.0 they were dropped unsent a tick at a
  time (a `dead-flap` on a node that stayed Dead lost both bursts while
  REMEDY counted down a pending score), and a `replace_failed_node`
  replacement was sent the rest of the old burst during its interview.

### Changed — REMEDY

- Before the engine's first tick after a start, REMEDY reads `◷ Not judged
  yet — the symptom engine has not run since start.` (title `not judged yet`)
  in place of the all-clear, partial-coverage and learning states. The
  symptom list is empty then only because nothing has been judged. Through
  0.81.0 the all-clear and partial-coverage states said no symptom was firing
  while a `node-down` raised before the restart came back a tick later. Home
  Assistant already waited for the tick.
- With no symptom card to show while the Log holds a symptom open, REMEDY
  reads `◷ No symptom is shown, but 1 has not been seen to end:` (title `not
  seen to end`) and lists each with its reason, such as its node off the
  roster or its interview not finished. ENGINE's empty ledger then points to
  REMEDY. Through 0.81.0 a faulty node that dropped off
  the roster for a moment read `✓ All clear`.
- A card of a kind the ledger never scores (`node-down`, `missed-report`,
  `repeated-frames`, `missed-replies`) no longer says its node's owed
  verification probes leave a score pending. Those probes belong to another
  episode on the same node. Nor does a card of a kind whose recovery metric is
  `none` (`ghost-suspect`, `chatty-device`, `edge-cluster`): its own episode
  books none (see verification probes, above) and no reading can score it, so
  the score never comes. The card without auto-ping already left these kinds
  out.
- The cards of `ghost-suspect`, `chatty-device`, `edge-cluster` and the
  mesh-scoped kinds no longer file their past episodes under "could not be
  scored — too few readings": no number of readings scores a kind whose
  recovery metric is `none`, so the row reads `closed unscored — the kind has
  no recovery metric; by design, not a gap`.
- Before a roster has loaded, REMEDY reads `No roster has loaded yet, so
  nothing has been measured, diagnosed or cleared.`, followed by Home
  Assistant's last error when there is one. It said the engine was running
  and that the state was normal for the first seconds after a restart, though
  nothing has ticked before a roster and a failing roster poll holds the state
  for as long as it fails. A roster that holds only the controller reads `○ No
  devices besides the controller.` (title `controller only`), then the
  ledger's open episodes: it read `No nodes yet` under `no roster`, as before
  a roster, though the engine judges the controller's serial link.
- The `quiet-node` card on a node that now reads Dead is node-down's: `Node is
  quiet and now marked Dead — the driver proved it, a ping often revives it`
  (`Quiet and now marked Dead — a ping often revives it` where that does not
  fit, as at 80 columns), a `safe` `Ping the node`, and node-down's
  power-cycle step. These replace the caution-priced reachability ping and the
  check that assumes silence is often not a fault. The card takes this form on
  the engine tick that reads the node Dead, with its narrative and evidence,
  not on the roster refresh before it.
- With an episode open of a kind whose recovery metric is `none`, REMEDY's
  open-episode line, drawn while no symptom is shown, reads `◷ The ledger has
  3 open episodes (3 in the confirmation window); none can be scored — see
  ENGINE.`, or counts the unscoreable ones beside scored episodes, where it
  read `The ledger is still scoring 3 episodes`. One whose ENGINE row reads
  `not judged` is counted by that word there too.

### Changed — CONTROLLER, ENGINE and INTERFERENCE

- Before the engine's first tick, CONTROLLER's ACTIVE MESH EVENTS reads `◷ not
  judged yet — no engine tick since start`, INTERFERENCE's CORRELATED
  DEGRADATION `◷ Not judged yet — no engine tick since start.` and ENGINE's
  LEDGER — LIVE `○ no open episodes — the engine has not ticked since start.`,
  where each drew its all-clear (`✓ no mesh-scoped symptoms open`, `✓ No
  correlated mesh degradation.`, `the healthy steady state`) through 0.81.0.
- INTERFERENCE rebuilds its view after every engine tick, not only every
  10 s. A view built just before a tick was shown for up to 10 s after it,
  so `✓ No correlated mesh degradation.` stood beside what the tick raised,
  a `node-down` carried over a restart included.
- A `mesh-interference` held under `controller-degraded` reads `◷ correlated
  mesh degradation held` on INTERFERENCE, its narrative naming the hold.
  Through 0.81.0 the panel read `✓ No correlated mesh degradation.` or `N
  nodes degraded, but not correlated into a mesh event.` while the breadth
  went on.
- INTERFERENCE's `meanwhile · N nodes symptomatic across ALL detectors — not
  necessarily this event` row is word-wrapped. Cut to the screen width, it
  lost the end of its hedge at 80 columns and most or all of it at 60.
- ENGINE's LEDGER — LIVE no longer says an episode of a kind whose recovery
  metric is `none` (`ghost-suspect`, `chatty-device`, `edge-cluster`,
  `mesh-interference`, `controller-degraded`) is being scored or is a control
  point: no reading scores it. Its arm reads `no action — no arm` or `action:
  X — no arm`; where the row has room, its lifecycle reads `confirming —
  symptom absent, unscoreable` (`removeFailed refused` once the driver has
  refused that removal); and it carries no `fresh=N`. Through 0.81.0 it read
  `confirming — symptom absent, scoring · no action — control arm`.
- An open episode whose node is off the roster, or back on it with its
  interview not finished, stays open while the Log keeps its symptom, its
  ENGINE row reading `not judged — node off the roster`, `interview
  unfinished`, `node just interviewed` (until the registry load after its ready
  has run) or `node back on the roster` (until the next engine tick), unless
  the symptom is still shown on the id, was held by its own detector at the
  last engine tick on a node that tick judged (until the next), or is an edge
  cluster the node heads, which is judged on its members. Through 0.81.0 it entered its confirmation
  window, so a roster blink read `confirming — symptom absent` with nothing
  having judged the symptom ended.
- That span counts neither as time the symptom was live nor for an action sent
  in it. An episode open when its node comes back from a roster gap not ready
  (a replacement), or opened later on a breach that began before the return or
  within 30 minutes of it, is `confounded`, credited to neither arm: it began,
  or may have, on one device and ends on another. So is one whose node was
  removed from the TUI, gap seen or not. Through 0.81.0 a ping of the healthy
  replacement could be credited with ending the failed device's symptom, and
  with no action its end counted as a self-heal.
- ENGINE's LEDGER — LIVE calls an empty ledger the healthy steady state only
  while no symptom is shown, none is open in the Log without a card, and
  auto-ping has given up on no node; otherwise it reads `○ no open episodes —
  no live symptom has one; see REMEDY.`, or `○ no open episodes — see REMEDY.`

### Changed — DETAIL

- A node whose learning is paused only for a HELD symptom (a matured
  `missed-replies` while its window cannot be judged, an `s2-desync` through a
  dark lane, or an `edge-cluster` the node heads, held under a larger event:
  live, but not shown) no longer reads "this node is arming a symptom". It
  reads `Learning is PAUSED — a held symptom (live, not shown) holds the
  baseline`, whole at 80 columns.
- The head of a held edge cluster does not learn while the larger event lasts
  (through 0.81.0 it did), nor does a node arming or showing
  `missed-replies`.

### Changed — activity Log

- A held symptom whose hold ends with no verdict, neither seen to end nor
  shown again (a matured `missed-replies` a day with no tick able to judge it,
  an `s2-desync` a whole window through a dark lane, a `mesh-interference`
  held under `controller-degraded` and between the release and raise lines
  when that event ends) is logged `withdrawn unjudged — its hold ran out with
  no verdict`, not `cleared`: nothing saw it end.
- A node off the roster (excluded, removed, a roster blink, the gap of a
  `replace_failed_node`) is not judged, so its logged symptoms are kept, not
  logged `cleared` (an edge cluster it heads excepted, see edge-cluster
  above); its eviction drops them without a line, as a device swap
  does, beside `node N left the network`. Through 0.81.0 each was logged
  `<kind> cleared`.
- A node back on the roster reading not ready after a roster poll missed it
  (a `replace_failed_node`'s replacement, or a node included on a freed id
  inside the five minutes) keeps the symptoms logged for the id before it
  left unjudged until a registry load sent while it reads ready has run, so
  a replacement Home Assistant files as another device is dropped as a
  device swap first. zwave-js marks a replacement alive before it adds it,
  and through 0.81.0 its Alive reading while it was interviewed logged the
  failed device's `node-down cleared`. A replacement by the same product is
  judged after that load; a symptom of a kind not logged before it left is
  judged as usual. A replacement whose gap falls between two roster polls
  (no security, or a quick S0 bootstrap) is still judged at once.
- A symptom handed to another kind is logged `<kind> handed to <to> — the
  problem did not end` (a shown `quiet-node` handed to `node-down`), not
  `cleared`.

### Changed — `sensor.zwave_tui_recommendation`

- A `node-down` a shown `quiet-node` was handed to is dated from the earlier
  of its own start and the quiet-node's, so the hand-over never drops the
  recommendation to `none`, and moves `since` only earlier, to node-down's own
  start, where a Dead reading armed it before an Unknown spell the quiet-node
  matured in. The date is held in memory only; after a restart the carried
  `node-down` is dated from its own start. Through 0.81.0 the quiet-node ended
  at the first Dead reading, and the recommendation read `none` until
  `node-down` had lasted an hour.
- A `quiet-node` on a node that now reads Dead names node-down's step:
  `physical` while auto-ping's ladder works the node or the ping is blocked
  (write actions off, for one), the safe ping otherwise. It takes node-down's
  step on the engine tick that changes REMEDY's card, not on the roster
  refresh before it.
- A node that has just left the roster keeps its `node_name`, where it read
  null until the engine's next tick, and its name in the Log, which read
  `node 7`.

### Changed — `/api/health`

- Before the first engine tick, `degradedReason` names only what is still
  awaited: `not judged yet — waiting for the engine's first tick` once the
  roster is in, where it read `waiting for the first roster and engine tick`
  until the first tick.

### Fixed — a roster blink restarted auto-ping's ladder

- A node missing from the roster for one auto-ping tick lost everything
  auto-ping held for it, while the rest of the engine waits five minutes
  before it calls a node gone. A Dead node auto-ping had given up on, back
  from such a blink still Dead, was a new outage to auto-ping: the summons
  went, the ladder pinged the node three more times, "giving up" was logged a
  second time for the same outage, and the summons came back only when that
  second ladder ended. Auto-ping now keeps what it holds for a node off the
  roster until the data layer hands the node over, however long the roster
  polls fail, and logs a kept outage or summons it forgets. While it keeps a
  summons the engine has no card for, REMEDY names the node and its spent
  ladder where it read "All clear", the ENGINE row says "off the roster", and
  the recommendation sensor keeps its `since`, and its `node_name` up to the
  eviction. A ladder ping or routed read maturing in a blink is judged when
  the node is back, and a launch failure reported after its outage ended gives
  nothing back to the id.
- The data layer hands auto-ping each node it knows has gone, and auto-ping
  drops what it held for it (the episode, its attempts and give-up, the miss
  streak, the kill and revival history, its sweep clock) at its next tick: an
  eviction, a device swap Home Assistant shows at a registry load, a
  replacement back on the id not ready after a roster poll missed it (one back
  Dead whose id was not ready before the gap either may be the same device,
  never interviewed, and keeps its outage and summons), a home-id change
  (every node of the old network) and a `removeFailed` from the TUI that
  succeeded, once a roster poll no longer lists the node or reads its id
  anything but Dead. Through 0.81.0 a swap reset auto-ping only through the
  gap of the replacement, when the gap spanned an auto-ping tick. An outage of
  the device now on the id is dated from no earlier than the hand-over, and it
  is due for a liveness sweep at once: after a home-id change each listening
  node is swept again, one a minute. A node excluded or removed outside the
  TUI keeps its summons until the tick after its eviction, 5 to 6 minutes
  after it left the roster while the roster polls succeed, where 0.81.0
  dropped it at the next tick.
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

- 2,425 tests. 3,161 mutation-harness entries (21 labelled equivalent).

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

## 0.80.0

What the engine already knows reaches the screen where an operator looks for
it, ordered by urgency and whole at 80 columns. The Overview strip counts
critical symptoms; ENGINE ranks its tracked nodes alarm-first, gives a down
driver link's cause and cost rows of their own, and lists confirming episodes
first with their arm kept at 80 columns. Detail labels its probe ratio as
lifetime, shows its page and end keys, and says "RF health nominal" only at a
score of 80 or more. REMEDY counts the nodes too quiet to rate timeouts, says a
learning arm made things worse even with no measured control arm, and renders
its tallies, evidence, titles, headlines and caveats as whole forms. LOG names
an unverifiable closure's subtype beside its verdict and says when a manual
ping was answered. The stored files keep their format.

### Changed — the Overview strip counts critical symptoms

- The roster's `!` mark is per row, so with the default health sort a crit on
  an A-scored node sat below the fold at 80x24 and 120x40 and nothing else on
  the home screen said one existed. The strip carries a red `CRIT N` right
  after `DEAD` while any symptom is critical — the count REMEDY's summary calls
  `N critical`, mesh-wide symptoms included. Inserted, not appended:
  `fieldStrip` sheds from the end, and an appended field was the one dropped
  at 80 columns. Absent at zero, so a healthy strip is unchanged.

### Changed — ENGINE ranks its tracked nodes alarm-first before the 8-row cap

- The auto-ping snapshot lists nodes in id order and ENGINE shows 8. Six
  low-id nodes holding a 24 h own-probe kill and two Dead ones filled the
  list, and a high-id `GAVE UP — needs a human` row fell into `○ 1 more
  tracked node(s)` at every terminal size. The rows are ranked first: a
  give-up (`GAVE UP` or `CANNOT SEND`), then a node Dead now, then a miss
  streak, then the rest, node id breaking ties.

### Changed — a driver link that is not live names its cause and cost on rows of their own

- The client's prose was the label row's second bit, so at 80 columns a link
  that went dormant mid-run read `DRIVER LINK  dormant · +1`. Outside `live`,
  `connecting` and `handshake` the prose has its own row, clipped to whole
  words, and a `dormant`, `backoff` or `stopped` link adds `background RSSI,
  S2-desync and duplicate-frame watches are off`, in shorter whole forms
  where the row is narrow.

### Changed — LEDGER — LIVE lists confirming episodes first and keeps their arm at 80 columns

- Episodes rendered oldest first, six rows: seven chronic episodes hid the one
  in its confirmation window — the one an action now would confound — behind
  a bare `○ 2 more open episode(s)`. Confirming episodes come first, in ledger
  order within each group, and the overflow line counts how many it hides are
  confirming: `○ 2 more open episodes (1 confirming)`.
- The 36-column `confirming — symptom absent, scoring` made the arm bit the one
  shed at 80 columns, so a confounded episode and a clean control point both
  read `· +3`. The long form is used only where the arm bit still fits after
  it; otherwise `confirming` or `degraded` carries the row: `#12
  return-path-degraded  degraded · confounded — neither arm · open 15m · +1`.
- At 60 to about 71 columns, behind a long node id and kind name, the one-word
  form still shed the arm. There the arm takes shorter words — `confounded`,
  `control arm`, and for an action `action: X`, then `X`, then `action` — so
  the rows read apart: `#12 return-path-degraded  degraded · confounded · +2`,
  `#14 chronic-return-path  confirming · control arm · +2` and `#41
  return-path-degraded  confirming · healNode · +2`.

### Changed — Detail labels its probe ratio as lifetime, shows its page and end keys, and says "nominal" only at 80 or more

- The Probes ratio is cumulative, and the only word that said so was the
  pre-0.40.2 caveat three rows below, which retires for a node first seen
  after the epoch. The window rides on the value: `84/98 answered (86%,
  lifetime) · 31 self-proven`, `84/98 (86%, lifetime) +1` at 40 columns.
- Space/b page and `G` jumps to the end, where EVIDENCE sits below the fold at
  80x24 for every device shape, and the bar named only the one-row scroll. It
  reads `[↑↓] SCROLL [␣/b] PAGE [G] END [< >] NODE [A] ACTIONS [1-9] SCREENS
  [Q] BACK` at 80; narrower, the two are the first caps shed, with `+2`.
- No flag means no lane crossed its own flag threshold, and an unflagged 66/D
  read `RF health nominal` under `SCORE 66 (D)`. Below 80 the legend reads
  `no flag threshold crossed — the score is lost in sub-threshold lanes (see
  RTT/Margin/Timeouts/LWR)`, or a shorter whole form: the route lane's hop
  count and data rate are on the LWR row.

### Changed — REMEDY counts the nodes too quiet to rate timeouts in the learning and partial states

- Both return-path detectors skip a node whose 10-minute window holds under
  20 sends, and the partial state's `timeouts 33/39` read as 33 nodes judged:
  the screen was byte-identical with 0 and with 39 such nodes. In the
  learning and partial states the counts carry `unmeasured N` after
  `timeouts`, and a line after the paragraph says `timeout: N too quiet in 10
  min to rate — the return-path detectors skip them.`, in shorter whole forms
  where the row is narrow.

### Fixed — a learning arm's harm warning was silent with no measured control arm (0.44.0)

- `efficacyNote` returned nothing whenever the kind's self-heal rate was
  unmeasured, before it looked at the attempts or the below-readiness harm
  warning, so an arm tried 2.9 times with every attempt worse read the same
  silence as one never tried. It renders `≈ still learning this action (n≈2.9
  of 4) — self-heal not yet measured — ⚠ every attempt so far made it WORSE
  (too few to be sure)`; nothing only with no attempts and no base rate.
- In both learning ladders the hedge is shed before the warning: at 80
  columns the note reads `≈ still learning this action (n≈2.9 of 4) — ⚠ every
  try made it WORSE` where it read the readiness fraction alone. Where that
  does not fit, a rung that keeps the warning comes ahead of the bare
  fraction: `≈ still learning — ⚠ every try made it WORSE` at 60 columns, and
  `≈ ⚠ every try made it WORSE` at 40. A partial harm sheds the same way, as
  `⚠ n≈1.5 made it worse`.

### Changed — REMEDY's tallies, evidence, titles, headlines and caveats are whole at 80 columns

- Each tally line was one sentence and a blind truncate, ending `weigh the
  evidence a`, `too few readings to ju` and `probe re-` at 80. Each takes the
  longest whole form that fits, clipWords as the floor, and none wraps: the
  screen does not scroll, and a taller card pushes the plan off the frame. The
  owed-probe and cannot-be-probed lines do the same.
- The evidence row was one join and a truncate: weak-signal's `failed
  deliveries 13 …` lost its window, and rtt-degraded's restart allowance
  stopped mid-word. Each measurement is a `shedLine` token, dropped whole with
  `+N`, and carried to continuation rows only where not even the first fits.
  The tokens keep the row's `  ·  `, wider than the ` · ` some values carry
  inside themselves (`baseline 38±6ms · capped at 300ms`): `shedLine` takes
  its separator as an argument, and every other caller keeps ` · `.
- Four candidate titles are 70–80 columns before an 8-column indent, so the
  head overflowed and the `+1` disclosing the shed tag went with it — the RF
  survey row ended `measurement needed to` with `[physical · inference]`
  silently gone. Those candidates carry a short title (`Survey the RF
  environment — measurement needed [physical · inference]` at 80), and the
  floor clips the short title to whole words with `+1`. The plan headline
  takes a short form where the planner gives one (edge-cluster's `… check the
  common relay`), with clipWords as the floor.
- The caveat below a candidate is chosen by sentence, not by wrapped line: the
  sentence naming priority routes first, its clause where the sentence is too
  wide, clipWords at `W − 8` as the floor. A wrap had split "priority" from
  "routes" (`…deletes any manually-set priority …` at 80) and the indent ate
  the ` …` at 120; every rebuild card names priority routes at 80 and 120.
- Every empty state's paragraph — disabled, no nodes, learning, partial, and
  the all-clear's `Every node has a graduated timeout and rtt baseline` pair —
  and the two-line ceiling note are kept line for line where they fit and
  re-flowed to whole words where they do not. At 40 columns the all-clear's
  first line read `Every node has a graduated timeout a`; at 60 the disabled
  and no-nodes paragraphs were cut, and the ceiling note ended `slowdown is
  …`. The rssi note takes the longest whole form that fits, and the ✓
  headline sheds to `✓ All clear — N learned, no symptoms.` and then `✓ All
  clear — no symptoms.`, with clipWords as the floor.

### Changed — LOG names an unverifiable closure's subtype beside its verdict

- The ring line carried no subtype — only the container's stdout line tagged a
  transient or undersampled closure — so a structural, by-design or
  cadence-limited closure all read `closed unverifiable (no action)`; and the
  confounded tag sat at the end of the line, where the 80-column list row cut
  it. The qualifier follows the verdict word: `rtt-degraded closed
  unverifiable: transient (no action)`, `: undersampled`, `: unprobeable`, and
  ` (confounded)` on a scored verdict credited to neither arm.

### Changed — LOG says when the operator's ping was answered

- A miss on a manual ping reached LOG and the ENGINE streak; an answer reached
  only the debug log, so `p` reported the ping sent and then nothing. The judge
  books `node N answered your ping (lastSeen advanced)` at info, for the
  manual lane only. With a runner the `p` notice reads `auto-ping judges
  whether it answered — see LOG (e)`, and without one `HA does not return the
  answer — watch its Status / Last-seen`. The Actions-menu CONFIRM note says
  `Where auto-ping runs it judges the answer in LOG; otherwise watch the
  node's Status / Last-seen.`, and the whole note wraps to 6 lines at 80
  columns and 7 at 60, so the box keeps its `type CONFIRM to arm` prompt and
  `Esc = cancel` at 80x16 and 60x18.

### Tests

- 2,018 tests, 23 new: 9 in `remedyScreen.test.ts`, 5 in
  `engineScreen.test.ts`, 3 in `detailScreen.test.ts`, and one each in
  `actionsCatalog.test.ts`, `chrome.test.ts`, `overviewScreen.test.ts`,
  `zwaveDataChurn.test.ts`, `autoPing.test.ts` and `sessionActions.test.ts`;
  2 Probes-row assertions in `detailScreen.test.ts` now expect the lifetime
  label, and the 0.71.0 Ping-note assertion in `actionsCatalog.test.ts`
  expects the shorter note. 2,194 mutation-harness entries (19 labelled
  equivalent): 80 new, and 15 re-anchored to the moved text:
  `engine-confirming-is-labelled`, `engine-confound-outranks-action`,
  `engine-shows-driver-link`, `detail-probes-honest`,
  `baseline-counts-not-clipped`, `caveat-grounded-off-index`,
  `caveat-not-every-candidate`, `remedy-tag-is-all-or-nothing`,
  `confounded-row-names-reroute`, `confounded-row-verdict-first`,
  `remedy-ceiling-note-partial`, `remedy-ceiling-note-learning`,
  `remedy-learning-names-learned-detectors`, `remedy-may-go-unflagged` and
  `remedy-gave-up-whole-forms`.

## 0.79.9

Screens no longer state what the engine never measured. With no auto-ping
runner no verification probe is booked, and REMEDY says none is sent instead
of calling a score pending; with one, REMEDY no longer says the engine only
recommends. A node-down card whose ladder gave up says so, and neither it nor
the summons says the node was not tested after a ping went unanswered; the
quiet-node card and narrative state only what the detector checked, and the
all-clear claims only that no symptom is firing. A driver refusal after a ping
still indicts the detector, and ENGINE shows ghost-suspect's refusals.
Interference names the driver link's state instead of saying to set
`driver_ws_url`, Controller names it beside `not reported by HA`, and the Log
names its in-memory ring wherever the ring does not reach back to the range
start. The stored files keep their format.

### Fixed — verification probes counted as owed, and the score called pending, with no auto-ping runner (0.47.0)

- Only the auto-ping runner drains the verification queue, and it is started
  only with auto-ping and write actions both on, both off by default. Every
  episode on a listening node still booked a five-probe burst, so REMEDY's
  card read `N verification probes still owed — the score is pending, not
  absent` and DETAIL `N verification probes owed — episode evidence is not yet
  confirmed for this node` (0.62.0) for probes nothing would send. No probe is
  booked with no runner now, and a card of a kind with a recovery metric reads
  `○ auto-ping is off — no verification probes are sent; any score must come
  from the node’s other traffic`, in whole shorter forms at 60 and 40 columns:
  each kind's evidence floor counts readings of its own signal from any
  traffic, not only probe replies, so an episode of a kind with a recovery
  metric can still be scored. A card of a kind whose metric is `none`
  (`ghost-suspect`, `chatty-device`, `edge-cluster`) gets no such line.

### Fixed — REMEDY said the engine only recommends while auto-ping could write on its own (0.30.0)

- The summary line ended `the engine only recommends; you run the actions`
  and the all-clear `advisory-first, nothing is acted on` whatever the add-on
  ran, while auto-ping's ladder, sweep and verification probes and the
  refresh trial write with no keypress. With an auto-ping runner they read
  `the engine can also write on its own; see ENGINE` (the pointer shed, then
  the clause, whole, where the row is narrow) and `New symptoms surface here;
  the engine can also write on its own (ENGINE).`: a capability, true while
  auto-ping is paused or suppressed. Without one the all-clear keeps its
  words, shortened whole to `New symptoms surface here; nothing is acted on.`
  and `Advisory-first: nothing is acted on.` where the row is narrow, and the
  summary's tail sheds the same way, to `the engine only recommends` and then
  whole: cut blind, the all-clear ended `surface here — adv` at 40 columns and
  one warning's row `you run the acti` at 60.

### Fixed — a node-down card kept "a ping often revives it" after the ladder gave up (0.37.0)

- The planner's headline is true before auto-ping's ladder runs and false once
  it has spent its attempts; the recommendation sensor has led a summons with
  what the ladder did since 0.72.1, and REMEDY did not. A node-down card whose
  ladder gave up now leads with the sensor's words: `Node is DOWN — auto-ping
  gave up after N unanswered attempts`, or that its pings could not be sent,
  and with shorter whole forms of them where they do not fit. At 40 columns
  those are `DOWN — auto-ping gave up (N tries)` (or without the count where
  it does not fit), `DOWN — N unanswered, then unsent` once a ping went
  unanswered, and `DOWN — auto-ping pings not sent` only where none left.

### Fixed — a summons said the node was not tested after its pings had gone unanswered (0.72.1)

- `sensor.zwave_tui_recommendation` led the summons of a ladder whose
  launches ran out with `auto-ping could not send its pings, so the node
  itself was not tested`, whatever had gone before. A failed launch gives its
  attempt back, and the launch-failure count is cleared only by a recovery or
  the node's departure, so the launches can run out after a ping left and went
  unanswered: that ping tested the node. With `attempts` above 0 the sensor's
  headline, and the REMEDY card's, reads `Node is DOWN — auto-ping could not
  send its pings after N unanswered attempts`; `not tested` stays for a ladder
  none of whose pings left.

### Fixed — the quiet-node card said no traffic was attempted, and its narrative cited a sweep that was not running (0.38.0)

- The ping card's grounding line read `but no traffic was attempted`, while
  with the sweep on every mains node is asked once a cadence and quiet-node
  fires only after three of them. It reads `yet it is not marked Dead`, the
  detector's own test. The narrative named the liveness sweep's cadence with
  no sweep running and said the driver `still reports it Alive` of a node the
  detector also admits when Unknown: the sweep is named only when one runs,
  and it says the driver has not marked the node Dead.

### Fixed — the all-clear said no node is anomalous where no detector could judge one (0.14.0)

- `and none is currently anomalous` followed a branch that checks only that no
  symptom is firing, on a fleet where a node whose 10-minute window holds
  fewer than 20 sends is skipped by both return-path detectors. It reads `and
  no symptom is firing`, and such nodes are counted beneath it with no verdict
  word beside the ✓: `(N of T: too little traffic in 10 min to rate
  timeouts.)`.

### Fixed — ENGINE never showed a refusal of ghost-suspect, the one kind a refusal indicts (0.41.0)

- LEARNED iterated only the scored kinds, which never held `ghost-suspect`, so
  its refusal tally reached REMEDY's card and no ENGINE row, while two code
  comments said two screens showed it. A kind outside the scored set that a
  refusal can indict, derived from the planner's own table, gets two rows of
  its own when its tally is above zero: `ghost-suspect` and `○ N refused as
  misdiagnosis`, whole at 40 columns. The `n≈` legend renders only where a
  LEARNED row shows a weight, so a block of refusal or unscoreable tallies
  alone no longer explains a notation it does not show, and at 40 columns it
  is a whole form, `n≈ decays, caps ~33; nodes cumulative`.

### Fixed — a driver refusal after a ping on the same episode was dropped (0.43.1)

- First action per episode wins the attribution, so a ping before `x` — the
  operator's, or the ladder's, which starts again with the add-on and pings a
  Dead mains ghost after its dwell — took the stamp, and the refused
  `removeFailed` that followed filed nothing. A refusal claims no credit: it
  now replaces an unrefused stamp on the episodes in its scope
  (`ghost-suspect`, whose metric is `none`, so the stamp it replaces scored
  nothing; a test holds every kind a refusal can indict to that metric). A
  later success still takes no earlier action's credit, and a second refusal
  keeps the first.

### Fixed — Interference said to set `driver_ws_url` in every driver-link state (0.17.0)

- With no fresh background-RSSI reading the screen printed `◷ unavailable —
  the read-only driver-WS client is not connected.` and `(HA strips
  backgroundRSSI; set driver_ws_url to enable this.)` whether the link was
  live, connecting, retrying, dormant, stopped or absent, though the option
  ships set. It names the state now: `not configured` and the hint only when
  the option is empty; `no background-RSSI reading from the driver in 90 s`
  for a live link; the link connecting, starting up, retrying, dormant or
  stopped `(see ENGINE)`, with `(check driver_ws_url.)` below a link that is
  retrying or stopped; and a homeId mismatch on a row of its own, its advice
  moved to the next row where the fault does not fit, and the fault wrapped at
  its ` — ` onto the rows below where it still does not, as at 40 columns.
  Every other line has whole forms for 60 and 40 columns.
- The Controller's empty per-channel row read `not reported by HA`, true and
  silent about the driver link that would carry the reading (0.13.0). The
  link's state rides beside it as one whole token, shed with `+1` where the
  row has no room; a live link is only named there (`see INTERFERENCE`),
  because that row is also empty when a reading lacks channel 0. The head
  has a whole short form, `per-channel floor: not from HA`, taken where only
  it carries the token or leaves room for the `+1`: cut blind at 40 columns,
  the long head lost its last word, `HA`.

### Fixed — the Log blamed the filters over an in-memory ring that did not reach back to the range (0.41.0)

- The disclosure that the ring is in memory only rendered for the yesterday,
  24-hour and seven-day ranges alone, so an empty ring — after a restart, or
  with Home Assistant unreachable at boot — left today, the last hour and an
  errors-only all-time list saying only that no event matched the filters. It
  renders wherever the ring does not reach back to the range start, and not
  where it covers the whole range.

### Tests

- 1,995 tests, 23 new: 8 in `remedyScreen.test.ts`, 3 in
  `zwaveDataChurn.test.ts` and 3 in `interferenceScreen.test.ts`, 2 each in
  `engineScreen.test.ts` and `outcomes.test.ts`, and one each in
  `planner.test.ts`, `symptoms.test.ts`, `recommendation.test.ts`,
  `controllerHeatmapScreen.test.ts` and `logScreen.test.ts`; 18 fixtures in
  `zwaveDataChurn.test.ts` and 1 in `remedyScreen.test.ts` that use the
  verification queue now model a running auto-ping, the 18 with one complete
  snapshot. 2,114 mutation-harness entries (19 labelled equivalent): 47 new,
  and 2 re-anchored to whole-form text: `remedy-advisory-claim` and
  `legend-only-with-a-weight`.

## 0.79.8

Each node's Dead and alive crossings are counted against one status that every
observation moves, whichever status feed or roster poll made it, so a change
made while the connection to Home Assistant was down, a replacement of a failed
node and a Dead node a restarted driver reads Alive are counted, and a crossing
a status feed counted is not counted again after a reconnect, a re-arm, a failed
status subscribe or a driver restart. A node evicted from the roster no longer leaves
deaths queued for the auto-ping runner, a re-interview or a failed-node removal
no longer leaves a subscription on the connection, and a state read no longer
waits on a connection that is down. Nothing stored on disk changes.

### Fixed — Dead crossings counted twice, or not at all, around reconnects, re-arms and replacements (0.12.0)

- Each status feed counted against a status of its own, seeded from the
  roster's last reading, and the roster counted only a node with no live
  status feed. A status change made while the connection was down, or before a
  new feed's listener was attached, reached no feed and was counted only by a
  roster poll that read it before the node's new status feed answered. A
  crossing a live feed counted after the last reading was counted again by the
  first poll that read it after a reconnect's teardown, a re-arm or a status
  subscribe that failed took the node out of the feeds' set, a revival as well
  as a death. A status event read together with its own feed's subscribe
  answer, or heard by a feed a re-arm was still releasing, counted nothing.
  A replacement of a failed node by one that reads Alive was not counted for a
  node whose status feed was live, so the failed node's death stayed queued
  for the auto-ping runner, and a Dead node a restarted driver read Unknown
  kept its death queued when it was read Alive, and had a second death queued
  when it was read Dead again. Every status event, on any of the node's feeds, and every
  roster reading not overtaken by a status event heard since the poll was sent,
  now moves one counted status per node, kept across reconnects, re-arms, a
  node's own re-subscribe and failed subscribes; a crossing from it is counted
  once, whichever source saw it. An Unknown reading never replaces a known
  status: a restarted driver reads a node it has not yet heard from Unknown,
  which says nothing about the Dead boundary, so the node's next known status
  counts against its last; a node first read Unknown and then Dead still counts
  its death. The status carried past a node's own
  re-subscribe (0.79.7) and the new feed's seed are gone with it.
- A roster poll that shows another network (a home id change) counts nothing
  against this network's statuses: through 0.79.7 it counted a crossing for a
  node without a live status feed, and a death read there reached the refresh
  trial's kill check, which the network reset does not undo.

### Fixed — deaths queued for an evicted node were never cleared or dropped (0.71.0)

- A node off the roster for five minutes is evicted; a death still queued for
  the auto-ping runner stayed queued, and the revival of a node later included
  on the id handed it over as that node's. The eviction now drops it; a death
  its revival had cleared stays for the runner's next drain.

### Fixed — a re-interview or a failed-node removal left a subscription on the connection (0.3.0)

- Home Assistant registers `zwave_js/refresh_node_info` and
  `zwave_js/remove_failed_node` as subscriptions on the connection before it
  awaits the driver, and keeps them after it answers (an error answer drops
  only their listeners), so each one sent left a subscription live for the
  life of the socket, a re-interview's forwarding every later interview of the
  node. Both now go through `sendSubscription()`, which releases the id on the
  same socket once any answer arrives, or at the reply timeout while the
  driver may still be working. The answer and a timeout read as before: a
  removal Home Assistant has not answered in 3 minutes is still an unknown
  outcome.

### Fixed — a state read started on a connection that was down (0.79.7)

- A rebuild, or an activity-feed retry that had made the state feed, whose
  next activity subscribe failed with the connection down still read the
  states, which waited 10 s for a socket and then logged `entity states fetch
  failed`, or ran on the reconnect's socket beside its rebuild's own read. It
  is no longer started then; the reconnect's rebuild reads the states.

### Tests

- 1,972 tests, 21 new: 13 in `nodeFeeds.test.ts`, 4 in
  `haWsClientSubscriptionCommands.test.ts`, a model of Home Assistant's
  subscription commands over a real socket, 2 in `zwaveActions.test.ts` and 2
  in `activityFeeds.test.ts`; 5 earlier tests assert the true counts where
  they had pinned the old ones. 2,067 mutation-harness entries (19 labelled
  equivalent): 25 new, 5 re-anchored, and 19 removed with the code they pinned.

## 0.79.7

A subscribe Home Assistant answers after the add-on's 10-second timeout is
released on its socket instead of staying live with no handle, an activity
feed the statistics rebuild could not make is subscribed again a minute on
instead of staying dark until the next rebuild, and a status event read
together with a roster poll's answer is no longer replaced by the poll's older
reading. Nothing stored on disk changes.

### Fixed — a subscribe Home Assistant answered after the client's timeout stayed live with no handle

- Home Assistant handles one connection's commands in order, with no cancel,
  and registers a subscription while it handles the subscribe. A subscribe the
  client gave up on at its 10 s reply timeout therefore still registered when
  Home Assistant reached it, under an id the client no longer routed, for the
  life of the socket: a node's statistics or status listener (in 0.79.6 beside
  the one the 60 s retry then made), a second controller feed beside the next
  rebuild's, a `state_changed` feed of the whole house, or a
  `zwave_js_notification` feed. The client now sends `unsubscribe_events` for
  it in the turn the timeout passes, on the same socket, where Home Assistant
  reaches it after the subscribe (`not_found` when the subscribe failed);
  events sent under the id before it lands reach no handler, and a socket that
  has closed, or is closing, takes the subscription with it. Other commands
  are unchanged: an action Home Assistant has not answered in time still reads
  as an unknown outcome.

### Fixed — an activity feed a rebuild could not make stayed dark until the next rebuild (0.8.0)

- A rebuild of the statistics feeds whose `state_changed` subscribe failed (no
  answer within the client's 10-second timeout, or a connection closed under
  it) kept its controller and node feeds and logged the failure, and nothing
  made the feed before a Home Assistant reconnect, the self-heal or a re-arm:
  no value or notification rows on the Log screen, Detail's LIVE ENTITIES and
  the device menu's `now:` from the 10-minute full state read, and the pause
  toggle turned on in Home Assistant read only there. The
  `zwave_js_notification` subscribe, in the same try, was not sent, and one
  that failed on its own was dropped without a line while the log named it
  subscribed. Each activity feed is now a try of its own, and one a rebuild
  could not make is subscribed after the first roster poll that succeeds a
  minute after the attempt (on the host's uptime): only the feeds not made,
  one attempt at a time, and again a minute after each that fails; the attempt
  that makes the state feed reads the states again. Each handle it makes is
  kept with the feed set's as it is made, so a re-arm releases it, one begun
  while its second subscribe is out included; one answered after another
  rebuild began, or while a re-arm releases the feed set, is released and not
  kept. It stands aside while a rebuild runs or the feed set is down, but not
  for a re-arm an entry reload latched, which leaves the activity feeds as
  they are. The Log screen reads `activity feed down — its state_changed
  subscribe failed; retried after a minute` until it is made, and the add-on
  log names each failed feed (`activity subscribe failed (state_changed): …`).
  A failure on a connection that is down adds no row, and the feeds after it
  are not tried: the reconnect's rebuild makes them and adds the row.
- A failed activity subscribe does not fail the rebuild: failed, the rebuild
  would run again at every roster poll, making the controller's feed and every
  node's two again each time.

### Fixed — a status event read together with a roster poll's answer was taken as older than the poll's reading (0.79.6)

- Over uncompressed frames the client can hand a status event Home Assistant
  sent right after a `network_status` answer to its handler before the poll
  that awaited the answer resumes, so the poll acted on its older reading
  after the event. A revival read that way, after a poll that reads the node
  Dead, re-subscribed its feeds for nothing; a death read with the first poll
  since the node's status feed answered gave way to that poll's reading, which
  left the death queued when the node revived before the next poll, or had
  the next poll re-subscribe the node for nothing when it stayed dead. Each
  alive, dead, sleep or wake up event now takes an order mark: a node whose
  live status feed heard one after both the poll and the feed were sent is
  neither judged by that poll nor given its reading as a baseline, and every
  other poll's reading is the live feed's baseline (0.79.6: only the first
  poll sent after the feed answered). With permessage-deflate, which the
  client offers, Home Assistant's and the Supervisor's sockets compress every
  frame (inferred from the aiohttp sources), and the poll acted first there.
- A status a node's old status feed hears while the node's own re-subscribe
  releases it (the statistics feed goes first, unless the 60 s retry made it
  after the status feed) is counted once and kept as the newer: through
  0.79.6 a poll that read such a death before the new status feed answered
  counted it again, and the new feed was seeded with the older reading, which
  left the death queued when it heard the revival.
- A status a feed a re-arm is still releasing sets on a node whose rebuild
  status subscribe fails no longer seeds the status feed the 60 s retry makes
  once a roster poll has read the node since: in 0.79.6 the retry's feed kept
  it, and a death it then heard first was not counted.

### Tests

- 1,951 tests, 57 new: 25 in `nodeFeeds.test.ts`, 10 of them pins that pass
  on 0.79.6 too; 16 in `activityFeeds.test.ts`, a model of Home Assistant's
  core event bus; 8 in `haWsClientLateSubscribe.test.ts`, a model of its
  per-connection command order; 3 in `realClient.lateSubscribe.test.ts`, the
  data layer over the real client and a mock Core with node objects
  (`_realHa.ts`, `_realRun.ts`); 2 in `statusOrderRealClient.test.ts` and 2
  in `statusReleaseRealClient.test.ts`, the real client with frames
  uncompressed and compressed; and 1 in `activityFeedsLate.test.ts`. 2,061
  mutation-harness entries (19 labelled equivalent): 56 new, 8 re-anchored,
  and 3 removed with the code they pinned, one of them labelled equivalent.

## 0.79.6

A node replaced with `replace_failed_node`, or included on a freed id, has its
statistics and status feeds made again on its new node object in Home
Assistant, and the 60-second retry of a failed node subscribe now subscribes.
A driver server on another network leaves the driver link stopped, not
reading live, and a stick swap no longer stops the driver link for the rest of
the run as a driver server on another network. Nothing stored on disk changes.

### Fixed — a replaced node's feeds stayed on the failed node until the next rebuild

- Home Assistant binds each node's statistics and status feed to the node
  object it resolves at subscribe time, and a node replaced (by the same
  product or another) or included on a freed id is a new object there, which
  no earlier feed hears. Through 0.79.5 the new device had no statistics feed
  and its Dead/Alive crossings were counted by neither the feed nor the roster
  fallback until a Home Assistant reconnect, the self-heal or a re-arm, while
  Detail's EVIDENCE badges read its feeds live. A node's two feeds are now
  released and made again on their own after the roster poll that reads it not
  ready after it read ready, shows a status change its status feed did not
  deliver (the replacement of a failed node that read not ready; a new status
  feed's baseline is the first poll sent after it answered), shows its device
  changed, or lists it again after a poll found it off the roster (an id back
  with no device as last loaded asks for a registry load). A re-interview of
  the same node is re-subscribed too, as Home Assistant's websocket does not
  tell the two apart: one release and subscribe more.
- A node included after the feed set was built, or an evicted id back on the
  roster, had no feeds until a rebuild either: it is subscribed after the poll
  that lists it. An evicted node's feeds are released at the eviction, and
  feeds a re-arm released are not released again.
- A driver restart costs no per-node re-subscribe: the nodes wait for the
  re-arm its entry reload latches, and a status feed made since the previous
  poll is not judged by a change it may have missed, so a replacement by the
  same product of a failed node that read not ready, landing between the
  node's two subscribes, leaves its statistics feed on the removed node until
  a later interview start, absence or swap re-subscribes it, or the feed set
  is rebuilt. A per-node subscribe that resolves after a re-arm began, or on
  another connection, is released and not kept. Neither a node's own
  re-subscribe nor the retry runs beside a reconnect's rebuild, and a rebuild
  it superseded that fails on the new connection no longer lets a roster poll
  start a second one beside it. Feeds a node's own re-subscribe or the retry
  makes never stamp the fleet's liveness clock, so the dead-feed watchdog and
  `binary_sensor.zwave_tui_degraded` still see the rest of the feed set, the
  controller's included, fall silent.

### Fixed — a failed node subscribe was never retried (0.26.0)

- The 60 s retry passed no list for the handles, and the optional-chained push
  skipped the subscribe with it: a node whose subscribe failed was marked
  subscribed with no feed made, its EVIDENCE badges reading live. The retry
  now subscribes, by the node's device as last loaded, keeps the handles where
  a re-arm releases them, stands aside while a rebuild runs, the feed set is
  down or a node's own re-subscribe is out, and drops from its queue a node
  the roster has shown gone (it is subscribed once it is back) or one with no
  device as last loaded, such as one queued by an old network's device the
  boot load admitted (it is subscribed once a load gives it one).

### Fixed — a driver server on another network could leave the driver link reading live after it was stopped

- When the homeId cross-check proved a mismatch inside the driver's state
  dump (Home Assistant's home id already known when the dump landed, as after
  a home-id change), it stopped the driver client, and the rest of the dump
  then declared the stopped client live: DRIVER LINK read `live` with no
  connection under it, the S2 lane read `refused` (`s2_lane` too), and
  nothing reconnected it until the next home-id change or restart. The
  client now stays `stopped`, beside the homeId mismatch row, and a dump cut
  short by a stop hands on no further node and is not logged as processed. A
  stop from the handshake's home-id callback ends the handshake the same way;
  nothing in the add-on stops the client there today.

### Fixed — a stick swap could stop the driver link for the rest of the run

- A home-id change cycles the driver client, and kept the previous server's
  home id until the new handshake: a read of the cross-check in between (the
  sleeper watch reads it on every call) compared it with the new id, purged
  the driver telemetry and stopped the client for the rest of the run, though
  the driver server had moved to the new network too. The cycle forgets it now.
  A driver link back on the new network before Home Assistant reports the new
  home id still reads as one on another network, telemetry purged and client
  stopped, until the roster poll that reads the new id runs the cycle.

### Tests

- 1,894 tests, 41 new: 34 in `nodeFeeds.test.ts`, a model of Home
  Assistant's node feeds bound to zwave-js-server-python node objects, 4 in
  `driverWsClient.test.ts`, 2 in `zwaveDataChurn.test.ts` and 1 in
  `deviceSwapSim.test.ts`; 2,008 mutation-harness entries (20 labelled
  equivalent, 2 of them new): 66 new, 2 re-anchored.

## 0.79.5

A forward clock step no longer makes a real outage a 90-minute start death, a
waiting node-down dwell that ended no longer comes back after a crash restart,
and a deploy during a Z-Wave JS outage keeps the driver start. A node whose own
device changes in Home Assistant (a replacement by another product, another
product included on its freed id, or a misread hardware id) drops the old
device's dwells, evidence and baselines while the add-on keeps running, and
`/api/health` reports no conclusions before they are judged. The update from
0.79.4 carries no `driverDrop`, which 0.79.4 never wrote: a Z-Wave JS restart
in progress at the update is not read as a driver start. The schema of
`evidence.json` is otherwise unchanged, and a rollback to 0.79.4 ignores
`driverDrop`.

### Fixed — a forward clock step could make a real outage a 90-minute start death (0.79.3)

- The host's boot (now minus uptime) was judged on every tick of a death's
  5-minute dwell, so a forward wall-clock step could put it within 10 minutes
  before the death and hold a `node-down` on a node not known to be listening
  back for 90 minutes. The boot is now judged at a death's first Dead reading
  only, where their distance is the host's uptime, and the verdict stays
  both ways; a carried dwell keeps the one taken at its first Dead reading,
  in whichever run first read it (for a dwell 0.79.3 or 0.79.4 wrote, the one
  that version last took). A driver restart seen over the link is still
  judged on every tick: its handshake can come after the first reading.

### Fixed — a waiting node-down dwell that ended could come back after a crash restart (0.79.3)

- Every save, the 15-minute flush included, wrote a node-down still on its
  5-minute dwell, so one that ended after a flush came back after a crash
  restart on the same boot with its old onset, and a node read Dead again
  could be raised at once. Once the engine has taken the restored carry, the
  saves made while the add-on runs write only raised node-downs and start
  deaths; the shutdown save writes the waiting dwells too. A deploy, update or
  restart of this add-on on the same boot keeps a waiting dwell's onset, and
  the next run's first tick takes it off the disk. After a crash restart it
  starts again at the next Dead reading. A raised node-down or a start death
  that ends still reaches disk with the next prompt save, as in 0.79.3.

### Fixed — a clock step back could hold off the prompt save (0.79.3)

- The minute between prompt saves was measured on the wall clock, so a step
  back of X right after a save held the next one off for X + 60 s. It is
  measured on the host's uptime, which a wall-clock step does not move
  (inferred: `os.uptime()` reads `/proc/uptime` on Linux). The first tick's
  write-out of a restored carry no longer starts the minute, so a node-down
  raised in the minute after a deploy is saved at once.

### Fixed — a deploy during a Z-Wave JS outage lost the driver start (0.79.3)

- A link the server ended was held by the driver client alone, and a stop
  cleared it: when the add-on stopped before Z-Wave JS was back, the next
  run's first handshake was no driver start, and a FLiRS node Dead after that
  restart was raised 5 minutes in, not 90. An open link end now survives a
  stop and is carried in `evidence.json` (`driverDrop`, written at every save
  while open); the next run takes it on the same boot within 10 minutes of
  the last save, and its first handshake closes it into a driver start. It
  does not trigger the prompt save, so a crash restart during an outage can
  lose one no save wrote. Before the engine's first tick a save writes the
  driver link's part as this run holds it: a driver restart it saw, else the
  restored one, and the drop as its driver client holds it, so a drop the
  first handshake closed is written as the span it closed, not as open.

### Fixed — a node's device changed in Home Assistant while its id stayed on the roster

- `replace_failed_node` keeps the id on the roster, so the departed-node
  eviction never ran for it, and the failed device's dwells (a raised
  node-down included), evidence, baselines, readings, open episodes and the
  refresh trial's open decision stayed on the id. While the add-on keeps
  running, a registry load that shows the node's own device changed now drops
  them, with a Log line (`node N's device changed in Home Assistant …`, or
  `K in-flight episodes + node N's baselines discarded …` when episodes were
  open): its device id differs from the one the last load that listed it
  recorded, or its hardware id (`<home>-<node>-<manufacturer>:<type>:<id>`)
  does. A hardware id change alone is another product included on a freed id
  inside the 5-minute eviction dwell: Home Assistant gives it back the device
  it deleted at the exclusion. No swap: an id with no record yet (a run's
  first load, a device first seen, an id evicted since the last load), a load
  that lists no own device on the id (the record is kept), a hardware id the
  node already carried since it last left the network (the same hardware
  filed again), and more than max(2, half the mapped nodes) changing at once
  (a registry re-created: one line, nothing dropped). A replace by the same
  product is the same Home Assistant device and keeps its state, and so does
  one by a product the node already carried since it last left the network.
  After an add-on restart before that load nothing is compared, and the old
  state stays.
- A node whose interview misreads its hardware ids in poor RF is filed by
  Home Assistant under a new device, as a replacement by another product is
  (it cannot tell the two apart): that costs the node its baselines and
  evidence once for each misread value while the add-on runs, none when the
  correct read comes before the next load. The correct read that files it
  back is no swap while the add-on runs; an add-on restart between the two
  costs a second reset.
- A node's cached configuration parameters now go with any change of its
  `ready` on the roster and with a swap, also when only the hardware id
  changed (the device id Home Assistant restores kept them before), and an
  answer or a failure for a configuration fetch the cache dropped meanwhile
  (a device change, a departure, a write) is no longer stored as the node's:
  Detail and the Actions menu do not offer a replacement, from the start of
  its interview, the failed product's parameter numbers, and parameters read
  mid-interview are asked again once the node reads ready.
- After a replacement, or another product included on the freed id, the
  node's statistics and status feeds stay bound to the old node (inferred,
  below) until the next rebuild of the feeds (a Home Assistant reconnect, the
  self-heal or a re-arm): until then the new device has no statistics feed
  and its Dead/Alive crossings are not counted. Home Assistant binds each
  feed to the node object it resolved at subscribe time, and a node replaced
  or included is another object there (inferred).
- Registry loads, where a swap shows: besides each Home Assistant
  reconnection, the self-heal and a home-id change, the roster asks for one
  when a node's `ready` goes false→true (Home Assistant files the interviewed
  hardware ids then) or the node is back on the roster ready, when a poll
  succeeds after failed ones with no load since them (an entry reload), at
  the first poll that succeeds after a reconnect, whose own load can run
  before Home Assistant has set zwave_js up again (at most one more load per
  reconnect), once for a roster node with no record of this network, and for
  an evicted id back on the roster; a re-arm for a dead statistics feed with
  no entry reload seen asks for one too. A load the roster asks for runs in
  that poll, before the roster the engine reads is published, so a
  replacement's first reading does not log the failed device's node-down as
  cleared; on a run's first successful poll and on a home-id change the next
  poll's load serves it. The ready, failed-poll and reconnect asks are spaced
  60 s apart: one asked sooner waits for the first poll past it, and the
  engine may read the node first, as it may a replacement that reads Alive
  while still being interviewed (inferred).
- The node's own device (a `zwave_js` identifier exactly `<home>-<node>`)
  stands for the node whatever the list order. An endpoint child, or the
  orphan Home Assistant leaves when an interview reports other hardware ids
  (`<home>-<node>-…`), still maps its entities to the node, and stands for it
  only while the node's own device is not listed. Before, the last device
  listed stood for the node: its name, area and entity list, and the
  `device_id` its subscriptions, configuration parameters and actions use.
- A node's entity list (Detail's LIVE ENTITIES) is its own device's entities
  and its endpoint children's (`parent_device_id`: from Home Assistant 2026.11
  a labelled endpoint's entities are on a child device of the node's own
  device); an orphan's entities, and a child of another device's, are left
  out. Before, it held the entities of the device standing for the node alone.
- Another `zwave_js` config entry is another network, whose `<home>-<node>`
  ids name its own nodes: its devices no longer join this network's nodes (a
  device that lists no entry is kept). And once the network's home id is
  known, only its devices hold a node's slot or join an entity to a node, as a
  controller changed under the same entry leaves the old network's devices
  listed on ids the new network may reuse; while none of that home id's own
  devices is listed, every device is.

### Fixed — `/api/health` before the engine's first tick

- Until the first roster and the engine's first tick after a restart, it
  reported conclusions not yet judged, so a carried node-down read
  `degraded: false` there while Home Assistant was sent nothing. It asks the
  publisher's gate now: until then `conclusionsReady: false` (a new key),
  `degraded: null` and an empty `engine`; after it, the published
  conclusions, Home Assistant's copy up to one 30-second publish behind while
  its posts succeed (longer while it answers slowly or refuses them). `ok` and
  the HTTP status code are unchanged.

### Clarified

- zwave-js-server (checked at source, 3.0.0 and master) ends a client's link
  only when it shuts down or rebuilds a failed driver, or on a message that is
  not JSON, which this client never sends (master also refuses a new
  connection before its handshake while the driver is not ready, which reads
  as nothing here); against it, a network fault is the one link end read as a
  driver start without being one.

### Corrected

- Source comments no longer call the coarse tier the baselines' substrate
  (baselines fold fine samples; it feeds the screens only), and the detection
  engine is no longer handed it: no detector read it.

### Tests

- 1,853 tests, 84 new; 1,942 mutation-harness entries (18 labelled
  equivalent, 1 of them new): 145 new, 1 retired with the check it covered (a
  stop cleared an open peer close), 20 re-anchored; the full harness kills
  every entry not labelled equivalent.

## 0.79.4

Documentation only: the option descriptions Home Assistant shows on the
Configuration tab, and every document in the repository, now say what the code
does. Nothing the add-on does has changed.

### Corrected — the option descriptions (English and Spanish)

- **Require login (direct access)** (`auth_enabled`): SSH needs it, and while
  it is off every SSH login is refused. A web-console connection that does not
  come through the HA sidebar (possible only from Home Assistant's internal
  add-on network; port 8788 is not published on the LAN) opens with no login
  while it is off.
- **Max login attempts** (`auth_max_attempts`): the count starts an escalating
  back-off per address (5 s, doubling, up to 5 min), kept across reconnects;
  the description said the connection was dropped, which only the web
  console's login screen does.
- **Idle re-lock** (`auth_idle_lock_min`): it re-locks web-console sessions
  only. A web-console connection idle for 5 minutes is also closed and
  reconnects, so an idle gated session meets the login screen after 5 minutes
  at most. SSH checks the password once, when the connection opens, and closes
  a connection after 30 minutes with no inbound traffic.
- **Evidence sample interval** (`route_poll_interval`, renamed from "route
  poll interval"; the option key is unchanged): it is the detection engine's
  tick and polls nothing; it also sets the span of the 240 controller samples
  behind the INTERFERENCE screen's serial-link rates.
- Auto-ping and the refresh trial are the only actions taken without a key
  press, both off by default; auto-ping also starts the liveness sweep, and
  its mesh-wide suppressor counts a quarter of the mains-powered nodes (at
  least 4). The liveness sweep asks at most one node a minute. The log
  archive is read from a shell add-on, not this add-on's SSH. The Core
  WebSocket URL must reach this Home Assistant, since the data layer
  authenticates with this add-on's own Supervisor token.

### Corrected — the documents

A scan of every `.md` file against the code, and four reviews of the corrected
text as a whole, made 289 corrections where the code or another document
contradicted the text, in `DOCS.md`, `README.md`, `DESIGN.md`,
`PERFORMANCE.md`, `SECURITY.md`, `RESEARCH.md` and the option descriptions.
`RESEARCH.md` now marks the parts of its design that are not built (among them
the 0–10 rating and the `backup_nvm` rule). 44 more passages, among them
passages in the older releases in `docs/CHANGELOG-history.md`, are reworded to
the impersonal register.

### Tests

- The pin on the frozen history (`changelogContract.test.ts`) is updated for
  the reworded older releases.

## 0.79.3

A deploy, update or restart of this add-on no longer withdraws a raised
`node-down` or reads as a driver start: raised node-downs and waiting start
deaths outlive the add-on, and only a driver start the add-on can show opens
node-down's start window, where a death waits 90 minutes. The update from
0.79.2 itself carries nothing, since 0.79.2 wrote no carry: a node-down raised
at the update is raised again 5 minutes after it, and so is a FLiRS start
death still waiting at the update.

### Fixed — a restart of this add-on held back a FLiRS node's node-down for 90 minutes (0.79.2)

- 0.79.2 took the driver's start from every driver-WS handshake, this add-on's
  own first one included, and kept its dwell state in memory. After a deploy,
  update or restart, a node auto-ping does not probe that was already Dead,
  its `node-down` raised, read as a new start death: the critical card and
  `binary_sensor.zwave_tui_degraded` cleared and came back 90 minutes later.
  Reproduced through the real data layer; it did not occur on the reference
  mesh, where nothing was Dead at the 0.79.2 deploy.
- Only a known driver start opens the window: the host's boot, as now minus
  uptime on each tick (a start verdict, once taken, stays; a forward clock
  step during a death's 5-minute dwell can still make it one); or a
  driver-WS link this add-on did not end itself followed by a new handshake,
  read as a driver start between the two, with the window running to 10
  minutes after the handshake
  (a network drop, or the server dropping this client, is not told apart from
  a restart); or such a restart carried from the previous run on the same
  boot. The add-on's own first handshake, and a link it ended itself (a
  liveness or handshake timeout, or a malformed frame its WebSocket library
  closes on), are not driver starts. A Z-Wave JS restart the add-on did not
  see keeps the 5-minute dwell.
- A death judged a start death stays one: a later driver restart, or a deploy
  that carries only the newest restart, no longer cuts its 90 minutes to 5.
- Node-down dwells are carried in `evidence.json` (optional `nodeDown` and
  `driverStart` fields; the schema is unchanged) and seeded at the next run's
  first engine tick, for nodes still on the roster. On the same boot every
  dwell is carried: a raised node-down is raised again on that tick, dated
  from the outage, and a start death still waiting keeps its own onset. After
  a host reboot only raised node-downs are carried, without a driver start; a
  dwell still waiting began before that boot's own start, and the next Dead
  reading starts it again, so a FLiRS node's real outage under 5 minutes old
  at a reboot is raised 90 minutes after the reboot's first Dead reading.
- A carried dwell is judged again on that tick: a node that reads Alive,
  Awake or Asleep drops it. A raised node-down is raised at once while the
  node reads Dead. A host without a clock battery that boots behind its last
  save keeps the carry only when the add-on starts within its 180-second boot
  grace (the outage is then dated from the restart); started later, a save
  dated ahead of the clock is discarded, the carry with it.
- Unknown is no reading: a driver restart reads its nodes Unknown for seconds,
  and that no longer ends a node-down dwell or withdraws a raised one. Its
  card counts Dead time only and says the status is Unknown.
- Home Assistant is sent nothing until the engine's first tick after a
  restart, so `binary_sensor.zwave_tui_degraded` is not sent off before a
  carried node-down is raised again.
- A raised node-down, a start death and a newly seen driver restart are saved
  within a minute rather than at the next 15-minute flush, so a power cut or
  crash restart does not lose them, at most one such save a minute. A change
  in the carry saves the store even when no sample was recorded; an unchanged
  carry writes nothing. A carry of another network is not written, also after
  a change of network while running, and a node that leaves the network
  takes its dwells with it.
- Auto-ping's driver-restart burst refusal (0.65.0) still reads every
  handshake: right after this add-on's start no probe has been sent, so it
  withholds nothing there.

### Corrected

- 0.79.2's "a node-down already raised stays raised" held only within one run
  of the add-on. From 0.79.3 it holds across restarts of the add-on and host
  reboots, and through an Unknown reading.

### Tests

- 32 new tests: the start window over a span and its bounds; a start death
  staying one through a later restart; Unknown as no reading; a raised
  node-down carried and raised on the next first tick, clamped or not; a
  start death still waiting across a deploy, with and without a known start;
  a carried dwell judged again; the carry in the evidence store (same boot,
  another boot, boot grace, another network, malformed entries, a carry change
  alone saving the store, the same carry in another order writing nothing);
  the driver link reporting only a link this add-on did not end; and, through
  the real data layer and a mock driver server, a deploy with a raised FLiRS
  node, a deploy with nothing carried, a host reboot with a start death and
  with a raised node-down saved at once, a Z-Wave JS restart seen over the
  link and carried, a wall clock jumping ahead of uptime before and after a
  death's first reading, the default uptime source, a carried node-down that
  ends on the first tick saved at once, the prompt save's spacing, a node that
  left the network, and nothing published before the engine's first tick.
- 70 new mutation-harness entries, none declared equivalent; 4 existing
  entries re-anchored to the rewritten lines, and 1 retired with the check it
  covered (a raised node-down is now raised at once whatever its flags ask
  for, pinned by its own entry).

## 0.79.2

A held `rtt-degraded` breach now ends on two normal round trips, as a breach
starts on two slow ones; an episode is not scored while a probe of its node is
still waiting for its slot; and a FLiRS node read Dead right after a driver
start waits 90 minutes before it is a critical outage.

### Fixed — an episode was scored while a probe of its node waited for its slot (0.79.1)

- Since 0.79.1 one tick's probes leave 10 s apart, the last up to 45 s after
  the tick, and the guard that keeps an episode open until its last probe has
  settled (0.75.3) saw a probe only once it had left. On the reference mesh 2
  of 5 episodes in 21 hours closed on four of their five closing readings, the
  fifth still waiting for its slot.
- A probe's slot now reaches the guard when the probe is pended, kept apart
  from the probe sent before it. A burst probe not yet planned when the window
  ends (a suppressed tick) is not waited for. Attribution still waits for the
  frame to leave.

### Changed — a hold ends on two normal round trips

- In 0.79.1 one round trip under the line ended a held breach. On the
  reference mesh two such reads ended holds on nodes still slow (one measured:
  178 ms against a closing median of 493), the closing burst found each node
  still slow, and a new episode opened minutes later: two slowdowns became
  five episodes and cost 23 and 31 probes.
- Where a hold can still matter (the sweep on, the kept reading inside its
  deadline), one normal round trip now owes one confirmation probe. A slow
  answer keeps the hold; a second normal one ends it. While it is owed the
  breach is not held, so one that never comes lets it go at the window's end,
  as before. Each doubt costs at most one probe per round trip asked about.
- A slow round trip read across a route change (one the driver reports, or
  the add-on's own routed read failing over) no longer refreshes a hold. It owes a
  confirmation, and the reading before it holds to its own deadline
  meanwhile. A 1194 ms read taken as a node re-routed to 100 kbps had carried
  a hold for two more hours; whether the node was still slow, the data cannot
  tell. A slow round trip refreshes the hold only once 15 s old, so a route
  change on the next sample is seen first.
- An average falling to the line still ends a breach at once; in those 21
  hours that split one slowdown.

### Changed — a FLiRS node read Dead right after a driver start

- A node auto-ping does not probe (FLiRS, sleeping, or capability not yet
  known) that reads Dead within 10 minutes of the driver's start must read
  Dead for `NODE_DOWN_START_DWELL_MS` (90 min) before `node-down`. Any other
  death keeps the 5-minute dwell, and a node-down already raised stays raised.
- On the reference mesh one FLiRS motion sensor read Dead after each of four
  driver restarts in eight days and was back 13, 38, 46 and 48 minutes later,
  another once for 9 minutes. Each time `node-down` raised a critical card and
  `binary_sensor.zwave_tui_degraded`.
- The cost: a real outage of such a node right at a driver start is raised
  after 90 minutes instead of 5. Home Assistant's own zwave_js status shows it
  Dead meanwhile.

### Corrected

- 0.79.1's "one episode per slowdown" and "10 probes plus confirmations" held
  only for a slowdown with no reading that ends the hold. Live, 0.79.1 still
  cut burst probes per breach-hour from 22.3 to 4.6, and probes the ceiling
  caused from about 109 to 66 a day.
- A held symptom's round-trip age is on the TUI's card; Home Assistant's
  symptom sensor carries the count and kinds only.

### Tests

- 13 new tests: the hold confirmed both ways (a lone normal round trip owes a
  confirmation, a slow answer keeps the hold, an unanswered doubt lets go, two
  normal round trips release it, two in one tick at once, nothing asked with
  the sweep off), re-route reads (a reported route change, the add-on's own failover,
  the span's bounds, a normal answer ending the doubt), node-down's
  start-scoped dwell and its latch, the settle guard waiting for a planned
  probe kept apart from the sent one, the planned stamp at each slot, and the
  confirmation staying owed through the real engine pass.
- 23 new mutation-harness entries, one declared equivalent; 19 existing
  entries re-anchored to the rewritten lines.

## 0.79.1

One slowdown on a node only the sweep talks to is held as one `rtt-degraded`
episode, not one every 27 minutes, until a reading ends the hold (see 0.79.2),
and one tick's probes no longer go out in the same millisecond.

### Fixed — one slowdown re-opened an episode about every 27 minutes

- RTT is read only when something talks to the node, and a breach was judged
  on its newest reading in a 10-minute window. On a node only the 2-hourly
  liveness sweep talks to, that reading left the window long before the next
  one came, and the symptom cleared as if the node had recovered. The
  episode's confirmation burst then found the node still slow, and a new
  breach started: one slowdown became an episode about every 27 minutes,
  10 probes each.
- In the first 47 hours of 0.79.0 on the reference mesh, 15 of the 22
  `rtt-degraded` episodes were re-opened this way. One 4.75-hour slowdown on
  one node became 10 episodes and 113 probes, and Home Assistant's symptom
  count read 0 for 43 % of it.
- A matured breach with no fresh reading left in the window is now held on
  its last slow round trip, judged against the line of now, for at most the
  configured sweep cadence plus `RTT_HOLD_MARGIN_MS` (30 min) after it. A newer
  slow round trip continues the same breach and episode. A newer normal one
  ends the hold, so the breach clears on the next silence as before and its
  closing burst measures the node.
- Only a slow round trip carries the hold. The driver's average falls by a
  quarter per transmission, so a recovered sweep-only node still reads over
  the line for several sweeps on its average alone, and holding on the
  average would show it degraded for hours.
- Nothing is held with the sweep off, on a node no confirmation probe can
  reach, or on a Dead node, and a breach still arming clears on silence as
  before. A read that comes after the deadline finds the breach let go, and
  the pair rule starts it again.
- While held, the symptom stays shown: on the TUI's card with its round
  trip's age (`RTT 378ms · 40m ago`) and a sentence saying it is held, and in
  Home Assistant's symptom count. It keeps its episode open and can open none,
  and the refresh trial does not decide on it. A slowdown the sweep reads
  within the hold, with no reading that ends it, spends its opening and
  closing bursts, 10 probes, plus any confirmations (corrected in 0.79.2).

### Fixed — a probe sent right behind another node's read measured that node

- A tick sent every probe it owed in the same millisecond. Measured on the
  reference mesh with read-only routed reads: a node that reads about 25 ms
  alone or first read 589–1,214 ms (median about 660; 9 clean trials of 11)
  when its read went out right behind a 9.6 kbps node's, and 24.7–25.6 ms
  when it went 10 s after (5 of 5). At 2 s only 2 of 5 trials gave a clean
  reading, both about 25 ms: too few to judge.
- On 2026-11-17 a direct 100 kbps node was booked `rtt-degraded` twice that
  way: first on a slow frame of its own traffic paired with a confirmation
  sent right behind a 9.6 kbps node's read, then on burst readings taken the
  same way.
- One tick's sends now leave `PROBE_SPACING_MS` (10 s) apart, the step
  shrinking so they all leave within three quarters of the tick. Each probe
  is pended at its slot and noted when it leaves, so its answer is judged
  from then, and the line of one that waits says so (`— waits 10 s for its
  slot`).
- A slot re-checks the gates the decision applied: the autonomy pause, the
  controller's receiver off, an operator action, Home Assistant not ready, a
  route rebuild, a dead-node storm and, for a measurement probe, its node
  gone, Dead or in a post-kill hold. If one is shut the slot sends nothing.
  It is withdrawn with an info line and is not a failed launch: a ladder ping
  gives back its attempt and its backoff, a dead-lane routed read is owed
  again, and no read falls back to the NoOp ping. A verification probe
  withdrawn this way counts as taken, like one dropped at its tick.

### Corrected

- 0.79.0's cost figure was wrong. Its replay charged each ceiling breach one
  5-probe burst, but every episode sends two, and the re-opening above
  multiplied them. Live, the ceiling spent 211 probes in the first 47 hours,
  206 on 5 breaches and 5 confirmations that started none: about 109 a day,
  a quarter of the sweep's probes, not 17 a day and 3.5 %.
- DOCS: the controller's 30-minute background-noise tier has gone above
  −98 dBm (to −95.4) since a rise that began on 2026-11-12; the sentence
  that said it never had is corrected.

### Tests

- 26 new tests: the hold in the detector (13), the hold through the real
  engine pass (one slowdown is one episode: held for 100 minutes, a slow
  sweep read continues it, one normal sweep read ends it within the hour),
  the refresh trial skipping a held breach, probe spacing (10: slots, each
  gate at the slot, a node gone or Dead, a storm, stop, a transport failure
  at a later slot, the step, the ladder's attempt and backoff given back, a
  re-owed dead-lane read, the burst gap between slots, production's default
  timer), and a contract pin that production keeps the default spacing.
- 48 new mutation-harness entries, three of them declared equivalent; 31
  existing entries re-anchored to the rewritten lines.

## 0.79.0

`rtt-degraded` judges a node with no learned RTT normal against a fixed
300 ms ceiling.

### Fixed — re-routing nodes were never judged on round-trip time

- The RTT normal is learned per route. A route change empties the node's six
  time-of-day bands, and a band graduates after about 23 fresh readings:
  about 12 days for a node that only the 2-hourly liveness sweep talks to. A
  node that re-routes even once a week never graduates, and the routed nodes
  re-route the most.
- On the reference mesh (2026-11-13) 23 of 38 nodes had no graduated RTT band,
  17 of the 20 routed ones among them. One node's round trips ran at
  378–525 ms on six consecutive sweeps; it had re-routed 19 times in 14 days
  and was never judged. Between 2026-11-13 and 2026-11-15 more mains nodes
  with no graduated band ran 370–880 ms round trips, one of them 880 and then
  837 ms on consecutive readings, with no verdict.
- Where a confirmation probe can reach the node (a mains ping candidate, with
  the auto-ping runner on), `rtt-degraded` now judges a node whose current
  time-of-day band has not graduated against `RTT_CEILING_MS = 300`. The v0.78.0 start rule is unchanged:
  the average must be over the line and the two newest raw round trips too,
  and a lone slow one owes one confirmation probe. From a 30 ms average that
  takes two round trips at 880 and 837 ms, three at 525 ms or five at 400 ms.
  One frame over about 1.1 s lifts the average over on its own, but a breach
  still needs the confirmation's answer to be slow too.
- For the same nodes a graduated line above 300 ms is capped at it. No learned
  line on the reference mesh is above 124 ms.
- Per-route stratification and the route-change reset are unchanged, and so
  is every verdict against a learned line under the ceiling. A node whose
  average is over the ceiling is held out of its baselines, as a node over a
  learned line already was (v0.78.0).
- After a driver restart, a node whose band has not graduated is judged net
  of its restart seed measured against what the driver averaged after the
  seed, even when the band holds a few readings: their median is not a
  yardstick. A slow node's own slow seed therefore does not hide it for hours,
  and a seed decaying over a healthy link does not put a node over the
  ceiling. For a graduated band the allowance is the v0.77.1 one, unchanged.
- Replayed over 14 days of the reference mesh's coarse tier, the ceiling starts
  37 breaches on 10 mains nodes, and none on the nine nodes that held one
  direct route and a graduated normal throughout. The replay put their cost
  at about 17 probes a day; live it was about 109 a day (corrected in 0.79.1).
- Not covered: a slowdown under 300 ms on a node with no normal, and FLiRS or
  sleeping nodes, which keep the learned-only rule.
- `rtt-degraded` episodes feed the refresh trial, so ceiling breaches on mains
  nodes join its randomized arms from this release.

### Changed — the screens and HA say which line a node is judged against

- The symptom card's yardstick row reads `ceiling 300ms · no normal for this
  band yet` for a ceiling breach, and a capped baseline ends `· capped at
  300ms`. The narrative names the line that was crossed.
- DETAIL's `Norm RTT` row reads `still learning · Nd so far — held to the
  300 ms ceiling meanwhile` where the ceiling applies (`no normal yet — held
  to the 300 ms ceiling meanwhile` for a node the store has never folded), and
  a capped line ends `· line capped at 300 ms`. Under an ungraduated band, a note gives the
  coarse tier's route-change count: `The RTT normal restarts on every route
  change: 12 in the last 7d`.
- REMEDY's coverage counts gain `ceiling-only N`. With any such node, the
  partial-coverage text says a degradation *may go unflagged* (it said
  *would not be flagged*) and names how many the ceiling holds; the learning
  headline reads *no detector has a learned yardstick yet*, and its text says
  the *learned* detectors wait while the ceiling judges anyone.
- `sensor.zwave_tui_engine` gains `rtt_ceiling_only`. `rtt_ready` is
  unchanged; `detectors_total − rtt_ready − rtt_ceiling_only` nodes are not
  judged on RTT.
- `baselines.ts` said a route change resets nothing. It empties the node's
  rssi and rtt bands and keeps its timeout rate; the comment now says so.

### Tests

- symptoms: `rttYardstick` for every basis, the ceiling's start, its
  confirmation, its cap, a FLiRS node outside it, a node the store never
  folded, the learned card's own wording, and the restart seed both ways,
  for an empty band and for one with a few readings.
- zwaveDataChurn: the coverage count and DETAIL's accessor use the
  detector's own reachability rule, for a never-folded node too.
- driverWsClient: both data-provider bridges forward `rttYardstick`.
- detailScreen, remedyScreen and haStates for the rows, counts and attribute,
  and the re-route span either side of 48 h.

## 0.78.3

The app is published as stable.

### Changed — no "Experimental" badge on the app info page

- `config.yaml` declared `stage: experimental`, so Home Assistant showed a
  yellow "Experimental" chip on the app's info page. It now declares
  `stage: stable`, the Supervisor's default, and the chip is gone.
- The Supervisor reads an installed app's stage from the copy it saved at
  install or update, not from the store.

### Tests

- The config contract test pins `stage: stable`.

## 0.78.2

The add-on's config folder is mapped under the map type's current name.

### Fixed — a Supervisor warning at every store reload

- Supervisor 2026.07.1 renamed the `addon_config` map type to
  `app_config`. The old name still works, but the current Supervisor
  logs `App 'Z-Wave TUI' uses legacy map type 'addon_config'; use
  'app_config' instead.` each time it reloads the add-on store: 16 times
  in three days on the reference host.
- `config.yaml` now maps `app_config:rw`. The Supervisor mounts the same
  folder at the same `/config` for both names, so the log archive keeps
  its files, its backups and its path.
- A Supervisor older than 2026.07.1 does not know the new name. From
  2023.12.1 it drops the entry (from 2025.08.3 with a warning), and the
  archive is then written inside the container, which backups miss and
  every stop removes. 2023.12.0 and earlier reject the add-on. The stable
  channel is on 2026.10.5.

### Tests

- The config contract test pins `app_config:rw` and fails on any legacy
  map type (`addon_config`, `all_addon_configs`, `addons`).

## 0.78.1

A new SSH host key is checked to parse back before it is saved.

### Fixed — a first start could fail on the host key it had just made

- ssh2 1.17.0's ed25519 generator strips every leading zero byte from the
  public key, where only the BIT STRING's unused-bits byte should go. The
  1 key in 256 whose public half starts with 0x00 comes out 31 bytes long,
  and ssh2's own parser rejects it (`Malformed OpenSSH private key`):
  10 and 12 of 3,000 generated keys in two measured runs.
- The key was written to `/data/ssh_host_ed25519_key` before its
  fingerprint was taken. On such a start the add-on exited with a `FATAL`
  line before its HTTP console came up, with the malformed key already
  saved; s6 restarted it, and that start replaced the key with a warning
  that clients would see a changed host key, though none had connected.
  Replacing a host key that does not parse took the same 1-in-256 risk.
- `generateHostKey()` parses each generated key back and draws another
  when one does not parse, up to 8 keys. Only a key that parses is
  written (0600, through a rename). Eight unparsable keys in a row stop
  the start with `ssh: none of 8 generated host keys parsed back (…)` and
  write nothing.
- An existing host key that parses is read and kept as before, so an
  installed add-on keeps its fingerprint.

### Tests

- The SSH test files took their host key straight from ssh2's generator,
  so 1 run in 256 failed every test in the file that starts a server, and
  once made the mutation harness report a spurious mapping miss. They now
  take it through `generateHostKey()`.
- New: a generator that returns a malformed key and then a good one
  leaves only the good key on disk and one `generated` line in the log;
  eight malformed keys throw the message above and leave no file; 1,000
  keys from the real generator all parse back.
- 3 new mutation-harness entries (1,617 in all): the retry, the write
  after the parse-back, and the give-up message.

## 0.78.0

`rtt-degraded` no longer fires on one slow round trip, and checks one with a
single probe instead of a 10-probe episode.

### Fixed — one slow round trip is not a slowdown

- The driver's RTT average keeps 0.75 of itself per acknowledged
  transmission, so one frame above the median plus 16 scales lifts it over
  the detector's line (median plus 4 scales) on its own, and a larger one
  keeps it there: a 700 ms frame on 25±8 ms holds it over for six readings.
  In the 13-day reference archive 14 of the 30 `rtt-degraded` episodes were
  one such frame; their verification bursts spent 140 probes measuring a
  normal node.
- A breach now starts only when the average is over the line and the two
  newest raw round trips in the 10-minute lookback are both over the same
  line. Once started, the average alone holds it, as before. Raw round trips
  are recovered per sample from the average and the transmit count, the
  recovery the ledger has scored since 0.74.3; a sample with several
  transmissions is one reading.
- A driver restart's seed is never a round trip: the recovery starts over at
  a sample whose counters reset. Neither is a sample whose transmit count
  moved before its average did, nor a receive-only statistics event keeping
  an old average fresh.
- An average over the line stays out of the baselines whether or not its
  breach has started, as in 0.77.3, when the average alone armed the dwell.
  DETAIL says `the RTT average is over its line with no breach started`.

### Added — one confirmation probe

- When the average breaches on one slow round trip with nothing behind it,
  the node is owed one verification-lane probe, logged as
  `verification probe (rtt-degraded confirm, N nodes owed)`. A slow answer
  starts the breach; a normal one ends the question. One slow round trip buys
  at most one probe: no other goes to the node until that round trip has left
  the 10-minute lookback, counted from the round trip, so a probe sent late
  does not hold back the next slow round trip. One the runner never takes
  (refused, withdrawn, absorbed by a burst or dropped by the pause) leaves no
  cooldown; one it takes and then drops (a node Dead at its tick) does. The
  cooldown is not saved, so a round trip restored with the evidence after an
  add-on restart gets no probe (it may already have had one); a newer one is
  asked about as usual. It passes every gate a burst probe does,
  opens no episode, is withdrawn unsent when the node's own traffic answers
  first, never shortens an owed burst, drains after any burst owed on the
  same tick, and is not counted as episode evidence on DETAIL or REMEDY.
- Where no probe can reach the node (a FLiRS or battery node, or an install
  without auto-ping running), the newest round trip alone starts the breach,
  as in 0.77.3, but never after a normal one. That includes the start-up
  window before the driver reports which nodes listen.
- An episode of a route-sensitive kind opens confounded when the add-on's own
  routed read re-routed its node during its dwell or in the detector's
  lookback before it (10 minutes; 30 for `weak-signal`, which reads that far
  on a node too quiet for a rate). The dwell counts from no earlier than five
  minutes before its nominal maturity (its start plus its own dwell; two
  days for `chronic-return-path`). An open held or emitted past that (a mesh
  event, a thin window, a missed pass, a chronic dwell short of its hits)
  keeps everything since, erring toward confounding. An episode re-opened on
  a dwell that already had one counts from the re-open, even when a mesh
  event holds the re-open; a mesh-identity answer forgets those dwells. A
  confirmation's failed-over answer can be the round trip that starts the
  breach, and the guard saw only episodes already open, which also
  let a sweep read failing over during a dwell through. REMEDY's confounded
  row now leads with `credited to neither arm` and says `during or just
  before the episode`.
- The symptom card shows the newest round trips, after the baseline.
- Known cost: slow frames that never land in consecutive pairs are never
  corroborated, strict alternation being the extreme (0.77.3 fired at
  5 minutes). While no probe can go out to a node that could take one (the
  pause, a post-kill hold, a runner suppression, bursts filling every
  verification slot for 10 minutes), a node addressed less than twice in
  10 minutes does not report a slowdown. An answer within 0.2 ms of the
  rounded average does not move it, counts as unanswered, and the node's
  next transmission decides. After a normal answer the average can stay over
  the line until transmissions to the node (its automations, polls or a
  liveness sweep) bring it under, and the node's
  learning stays held until then: one to several 2-hour sweeps on a node
  nothing else addresses, where 0.77.3's false episode cleared it in minutes
  with 10 probes.

### Replay

- A tick-level port of the rule over the 13.1-day archive, the
  confirmation's answer proxied by the frames the node produced next:
  restart-seed episodes 0 of 9 fire, with no probe; one-frame episodes 0 of
  14 fire, with 11–12 confirmations; real slowdowns 5–6 of 7 fire (by the
  normal assumed), 30–40 s later than 0.77.3, with 8 confirmations. The two
  that may not sat at 50–58 ms against a 57–58 ms line, and one of them was
  caught 33 minutes later at 9.6k. Inside the 30 episodes, 11–12
  confirmations replace the 140 burst probes 0.77.3 spent on one-frame
  episodes, and real slowdowns add 8; elsewhere, 0.3–5.3 confirmations a day.
- 31 new tests; 99 new mutation entries, 7 re-anchored.

## 0.77.3

The RTT restart allowance now survives a deploy, and the RTT baseline's
restart hold judges a re-routed node against its own readings.

### Fixed — the restart seed across an add-on restart

- v0.77.1 kept each node's first fresh RTT reading of a driver lifetime, the
  seed the restart allowance is measured from, in memory only. After every
  add-on restart the next fresh reading became the seed, so its excess over
  the node's median counted as restart. The 2 s ceiling caps that once the
  driver has made about 20 transmissions to the node, but on a quiet mesh
  that takes hours, and until then a slowdown first measured on that reading
  was masked and fired from a later one, about one liveness sweep (~2 h)
  later on a sweep-only node. The v0.77.1 comments and DOCS said the ceiling
  always capped it; the morning after a host restart on the reference mesh
  the re-taken seed was the smaller bound on 37 of 38 nodes.
- The evidence store now saves each node's seed with the counters of its
  newest sample, and carries the seeds over an add-on restart while the
  driver can still be the one that measured them: the host is on the same
  boot (told by when the boot began, which a clock restored behind the save
  cannot fake), the save is under an hour old, and no node's first sample
  after the restart has a counter below its saved one. One driver keeps every
  node's counters, so a single node showing a new driver drops every carried
  seed. A seed that cannot be carried is re-taken from the next fresh
  reading, as before.

### Fixed — the RTT baseline's restart hold

- A route change empties a node's RTT bands, and an empty band's median reads
  0, so the hold counted a re-routed node's whole round trip as restart and
  kept normal readings out of the new band (four of 38 nodes on 10-28). With
  no learned median the seed is now measured against what the driver
  averaged after it, `(rtt − 0.75^(k − k0) × a0) / (1 − 0.75^(k − k0))`: a
  normal seed holds nothing past its own reading, and a large one is held
  while it washes out. An empty band is never ready, so no alarm changes.
- DETAIL's *RTT learning is PAUSED* showed on every node within ~21
  transmissions of a driver restart after each add-on restart (38 of 38 on
  10-28), though nothing was held until the next fresh reading. It now
  reports the verdict on the node's newest RTT reading, for as long as the
  driver lifetime it was judged in lasts.
- The hold judges a reading at the transmission count it was recorded with.
  The roster's copy, polled apart from the statistics feed, could trail it,
  and at the trailing count the 2 s ceiling held a reading the seed allowed.
- A tick on which the settle rule deferred a node folded that node's previous
  sample into its baselines a second time. Each sample is now folded once.

Tests pin these — the seed carried over a restart and not over a host
restart (also with a clock restored behind the save), an hour-old save or
the boot grace, any node's lower counter
dropping every carried seed (taken up or not, and after a live restart), a
carried seed kept through a save before its node samples, a reset, reload
or eviction forgetting it, the fold's yardstick for a band with a median and
for an empty one (a steady node, a washing-out seed, the seed reading
itself), the banner's set, standing, cleared and lapsed verdicts, one fold
per sample, and the recorded count — and 28 new mutants (eight existing ones
re-anchored) show each guard is load-bearing.

## 0.77.2

### Security — dependency updates

- `fastify` 5.12.5 → 5.12.7: a route's headers schema could be bypassed
  through a case-sensitive `propertyNames` keyword.
- `fast-uri` 3.1.8 → 3.1.9 and 4.2.1 → 4.2.3, both reached through the HTTP
  server's schema compilers: scheme spoofing through a percent-encoded scheme,
  host confusion through unchecked WHATWG host canonicalisation, scheme
  injection through an unescaped colon in a reference's first segment, and
  path equivalence in relative-reference normalisation.

No route in the add-on declares a validation or response schema, so none of
these paths is reached. No code change. `npm audit` reports no
vulnerabilities in production dependencies.

## 0.77.1

`rtt-degraded` no longer fires on the round-trip average a Z-Wave JS restart
leaves behind.

### Fixed — `rtt-degraded` after a driver restart

- zwave-js keeps each node's round-trip time as a running average, in memory
  only. A restart seeds it with one measurement from the restart's own burst,
  and every later acknowledged transmission keeps 0.75 of it. On the reference
  mesh most nodes' first reading after a restart was normal, but a few read up
  to about 1.4 s against a 20–60 ms normal, and on quiet nodes that took
  6–12 h to wash out. Every fresh statistics event from such a node re-tripped
  `rtt-degraded`: nine 5–8 min symptoms in the 5 h after the 10-24 restart,
  against 1–7 symptom onsets a day before.
- The detector now subtracts what the restart can still be adding before its
  usual test: the smaller of a fixed ceiling,
  `0.75^(commandsTX − 1) × (2 s − median)`, and the exact share of the first
  fresh reading the add-on saw after the restart,
  `0.75^(commandsTX − k0) × (a0 − median)`. A node whose first reading was
  normal is back at full sensitivity within a few transmissions; a slowdown
  measured after a large seed still fires, with a `restart allowance`
  evidence row. A node with no transmission yet in the new lifetime gets no
  allowance.
- The RTT baseline no longer learns a reading the restart can still move by
  more than 8 ms, by the same bound. Until now those readings were kept out
  only while they tripped `rtt-degraded`. DETAIL says when this pauses RTT
  learning: *RTT learning is PAUSED — the driver restarted N tx ago*.

Tests pin these — the seed's exact weight, no allowance before the first
transmission, the first reading's bound and its cap, a seed-sized reading that
neither fires nor arms, a normal first reading that restores full sensitivity,
new excess under a large seed that still fires, the allowance subtracted to
the millisecond, the store keeping each lifetime's first fresh reading, and
the baseline holding out the RTT reading on a copy, against the band's own
median, and nothing else — and 33 new mutants (one existing mutant
re-anchored) show each guard is load-bearing.

Two older checks a mutant slipped past are tightened: the auto-ping wiring
check reads only auto-ping's own options (the refresh trial's copy has its
own check and mutant), and zero samples must show the fresh share as a bare
dash.

### Documented

- The README's verification figures are corrected: 1,632 tests, and 1,487
  mutants in the harness, 13 of them labelled equivalent.

## 0.77.0

The LAN terminal is SSH: telnet is removed.

### Changed — SSH replaces telnet on port 2324

- The full-screen TUI is served over SSH on the same port, 2324, so nothing
  changes on the LAN side: `ssh -p 2324 <user>@<host>`. Telnet sent the login
  and everything on screen in clear text.
- Logins are password only, using the login gate's existing users
  (`auth_enabled`, `users`) and its per-address backoff after
  `auth_max_attempts`. With the gate off, or no user configured, every login is
  refused, and the add-on log says why. Usernames and passwords are never
  logged.
- The host key (ed25519) is generated on first start in `/data` and kept; its
  fingerprint is on the startup log line, to compare with what `ssh` shows on
  the first connection.
- Each connection gets one terminal. The window size comes from the SSH client
  and follows resizes; exec and subsystems (sftp) are refused. The connection
  caps (16, 4 per address), keep-alive and the 30-minute idle reclaim carry
  over.
- The option `telnet_enabled` is now `ssh_enabled` (on by default).
- The sidebar console is unchanged.

## 0.76.1

Follow-ups from a 6.35 h trial of the Z-Wave JS driver at `verbose`: the driver
log lane is visible to automations, the long-term evidence says when S2 was
blind, and the engine sensor no longer reads 0 of 0 at boot.

### Added — the driver log lane on the engine sensor

- `sensor.zwave_tui_engine` gains `driver_log_level`, `s2_lane` (`live`,
  `pending`, `storm-paused`, `silent`, `refused`, `level`, `down`, `disabled`)
  and `silence_watchdog` (`armed`, `disarmed`). `/api/health` carries them
  too. Until now the lane's state was shown only on the login-gated ENGINE
  screen.
- The silence watchdog writes one add-on log line when it arms or disarms. It
  arms only while `verbose` lines arrive, and arming wrote nothing, so whether
  it had armed could not be shown.

### Added — long-term evidence counts the S2 samples it could see

- Each 30-min evidence bucket now counts its known S2 samples (`s2N`) beside
  the resync sum, so 0 resyncs over 0 known samples reads blind rather than
  clean once the 40-min fine ring has rolled over. A bucket saved before
  0.76.1 reads unknown.

### Fixed — the engine sensor at boot

- Nothing is published to Home Assistant before the first roster load. With
  no node loaded every count was 0, and the engine sensor read "0 unmeasured
  of 0" for about 30 s at each start.

### Documented — what `verbose` costs here

- The cost is the host journal, not the archive. The Z-Wave JS app writes
  every driver entry to the journal, which is capped at 500 MB. The trial
  measured about 5,600 more journal data objects an hour at `verbose`, which
  would leave permanent `verbose` about 4 h above a 36 h journal floor on a
  typical day. `info` stays the permanent level; `verbose` is set at runtime
  for bounded investigations.
- The archive at `verbose` is about 3.3 MB a day raw and 181–195 KB gzipped.
- The storm guard counts driver entries, not printed lines: the nightly NVM
  backup was 1,335 entries (5,271 lines) in its busiest 60 s, 44.5 % of the
  limit. Restart, re-interview, heal, inclusion and reconnect bursts are
  still unmeasured at `verbose`.

## 0.76.0

Ready for the Z-Wave JS driver logging at `verbose`: the driver log stream
pauses and resumes on its own, the S2 count no longer depends on the log level,
the archive keeps what `verbose` adds and cuts raw frames, and finished log days
go into backups.

### Changed — the driver log stream pauses and resumes on its own

- The storm guard used to stop the log subscription until the next reconnect,
  which could be days away. The archive's driver stream and the S2,
  duplicate-frame and RF-off watches then stayed dark, silently. Above 3,000
  lines in a 60 s window it now pauses for 5 min, doubling per consecutive pause
  to an hour, and resumes on its own. A stream that runs an hour without
  tripping starts the ladder again.
- A burst carrying `debug` or `silly` lines takes the full hour at once. A pause
  is judged on the levels the lines carry, and on the reported level only when
  they carry none. A reported change to a quieter level resumes early; a louder
  one never does.
- Lines that arrive while paused are counted, never matched or archived. S2
  samples read unknown, and ENGINE shows `S2 lane storm-paused` with the time it
  resumes. A resume that meets a socket already closing leaves the pause in
  place instead of reading as a refused subscription.
- A radio-off reading taken before a pause keeps its own 2-minute deadline
  instead of being dropped, and a pause never creates one by itself. At
  `verbose` the busiest minute is likeliest inside the nightly NVM backup, the
  very blackout that gate exists for.

### Added — the driver's log level is recorded; a detached feed is noticed

- The level is read from the state dump and from the server's `log config
  updated` event and recorded on the startup line, in the archive and on each
  change. The level actually received is tracked too: the server's log
  forwarder keeps the level it started at, and Z-Wave JS UI changes the
  driver's level without an event.
- A Z-Wave JS UI debug capture detaches the server's log forwarder with no
  event. While lines at `verbose` or finer are arriving, ten minutes without
  any line re-subscribes once, and the lane reads `silent` until a line
  arrives; its watch starts again at that line. The first `info` line more
  than a minute after the last verbose one disarms it. A drop to `info` with no
  event, followed by no line at all, looks the same as a detach and costs one
  re-subscribe.
- An unresolved silence, or an armed watchdog, carries over a reconnect to the
  same network. Home Assistant keeps its log subscription after its debug
  logging is turned off, so a detached forwarder stays detached across the
  reconnect.
- A node the driver log's node filter leaves out records unknown S2, not 0, and
  an empty filter logs no node. The filter follows `log config updated`, and a
  change starts a new S2 window.
- Below `info` the outgoing S2 retry is never written: ENGINE shows
  `S2 lane level` and S2 samples read unknown, and so does the window that
  spans a return to `info`.

### Changed — the S2 count does not move when the driver logs at verbose

- `s2-desync` counted two families. The incoming one ("cannot decode command")
  streams only at `verbose` and finer, after each driver restart and for every
  out-of-step inbound frame, so raising the level would have raised the count
  against the same absolute threshold and read as a new S2 fault. The detector
  now counts the outgoing retry alone, at `info` and finer. History and the
  evidence file keep their meaning; the incoming lines stay in the archive.
- An S2 sample counts only when the lane was watched since before its window
  began, so a window that spans a pause, a re-subscribe or a reconnect reads
  unknown instead of a partial count.
- A lane that goes dark holds a matured `s2-desync` instead of clearing it,
  from the first 5-min slice it partly cannot see, for up to a whole window
  after it last breached; its episode stays open and the activity log does not
  call it cleared. An armed one is dropped. After the hold, while the window is
  still partly unseen, the symptom is judged on recency alone, so a storm still
  under way is not read as cured by a partial count.

### Fixed — log matching at verbose and finer

- Matching no longer depends on where zwave-js's 80-column cut falls; a
  production duplicate-frame line had been split mid-phrase.
- The radio watch reads only the controller's own lines, starting with the
  phrase. At `verbose` and finer a DRIVER dump or a value line could carry a
  node name into it. No miscount was possible at the stock `info` level.
- ENGINE no longer suggests raising the log level when the subscription is
  refused; the server never refuses it for its level.

### Changed — the log archive at verbose and debug

- At `verbose` the archive blanked two public S2 values as if they were keys:
  a Nonce Report's receiver entropy and a SPAN extension's sender EI. Both go
  over the air in clear, and the SPAN is derived from them together with the
  network key, so they are kept, only in place and in the form zwave-js
  writes. Every other 128-bit hex string is still replaced, and so is a
  32-byte S2 public key, which carries the DSK.
- At `debug` zwave-js logs every byte exchanged with the controller; a
  non-secure frame's payload is plaintext, a lock's user code included, and
  during an S0 inclusion the network key travels under a published temporary
  key. A SERIAL entry now keeps only its direction, its length and its first
  four bytes. The frame dump zwave-js writes at `warn` (so at `info` too) when
  it cannot parse a frame, and a raw `payload:`, `event parameters:` or
  `parameters:` value, get the same cut, wraps under the tree's gutter
  included. The controller's `[Notification]` line writes raw parameters at
  `info` for an event with no definition. The live archive held none of these.
- With the Z-Wave JS server in a development or test build, zwave-js also
  prints decrypted S0/S2 plaintext, ciphertext, IVs and auth tags; each is cut
  to its length. The official images run in production mode.
- Control characters other than tab and newline are written as U+FFFD: a
  node's name is decoded as raw bytes and could carry terminal escapes.
- Every gap in the driver stream is marked with an `[archive]` line: the
  subscription and the level, each pause and resume, a silence re-subscribe, a
  level or node-filter change, a refusal, the end.

### Changed — finished log days are backed up

- The archive's finished days (`logs/*.log.gz`) now go into the add-on's
  backups; today's file, still being written, and every temp file stay out
  (`backup_exclude: ["logs/*.log", "*.tmp"]`, was `logs/*`).
- The Supervisor copies a folder file by file, and a file renamed or deleted
  mid-copy leaves the whole add-on, `/data` included, out of that backup;
  Home Assistant 2026.10's backup screen does not report it. New
  `backup_pre`/`backup_post` hooks set and clear a hold in `/tmp`, and while it
  is fresh the archive's housekeeping compresses and deletes nothing. A hold
  60 min or more away from now is ignored and reported once.
- The hooks exit 0 on every path, record `backup started` / `backup finished`
  in the day's archive file while the archive is on, and the image build runs
  both once.
- With `log_archive_days: 0` the files the archive wrote earlier are deleted at
  start and hourly until none is left; otherwise an archive turned off would
  ride along in every later backup.
- A restore brings back the finished days up to the backup and loses
  everything logged after it.
- Expected size: an estimated 2 MB a backup with the driver at `verbose`, from
  earlier Z-Wave JS UI logs, and a few hundred KB at `info`.

### Changed — CI judges a pull request on the whole codebase

- codeql-action v4 makes a pull request's analysis "diff-informed" by default,
  keeping a result only when its source or sink sits on a changed line, so a
  PR could pass while `main`'s full scan found the same flaw. `codeql.yml`
  turns that off, and `check-sarif.mjs` refuses a SARIF marked diff-informed.
- `rotate-changelog.mjs`: a release moved under a history holding only its
  title is set off by a blank line.
- The mutation harness's `--only` takes a comma-separated list, and fails on
  any token that matches nothing.

## 0.75.5

### Fixed — the Changelog dialog in Home Assistant opens quickly

Home Assistant renders an add-on's whole `CHANGELOG.md` whenever the add-on is
up to date: one blocking markdown pass, with nothing on screen until it
finishes. At 384 KB and 140 releases that meant about 4,300 elements, and a long
wait on slower devices. The shipped changelog now keeps only the newest
releases, under 32 KiB. Everything older is in `docs/CHANGELOG-history.md` on
GitHub, linked at the end of the file, and is never shipped with the add-on.

- `.github/scripts/rotate-changelog.mjs` moves the oldest sections into the
  history until the shipped file fits. The release workflow runs it after
  adding a section, and a contract test fails CI when the files are not
  rotated or a release section goes missing from both.
- Release headings are plain `## X.Y.Z`. Home Assistant's update dialog shows
  the notes from the new release down to the installed one when the heading is
  exactly that, and falls back to the whole file otherwise. The documented
  `## X.Y.Z — DATE` form, which `release.yml` also wrote, triggered that
  fallback. Both now use the plain form, the contract test enforces it, and
  `release.yml` demotes a `## ` heading inside its notes to `###`.

## 0.75.4

### Added — a durable log archive, past the host journal

HAOS fixes the host journal at 500 MB (`SystemMaxUse=500M` in a read-only
`/etc/systemd/journald.conf`, with no persisted drop-in), and the busiest writer
on the host decides how far back it reaches: about 41 h on the reference host,
so a review more than a day and a half after the last one loses the gap. The
add-on now keeps its own:

- Every line it logs, and the Z-Wave JS driver's log stream at the driver's own
  level, in daily files in its config folder (`/addon_configs/<slug>/logs` on
  the host, readable over SSH without docker), each line stamped with its UTC
  time. The boot sequence is included, shutdown flushes, and the fatal path
  writes synchronously.
- `log_archive_days` (default 14, `0` = off), `log_archive_max_mb` (default
  200; the oldest whole files go first, today's never) and `log_archive_driver`
  (default on). Finished days are gzipped; the folder is excluded from backups.
- Redacted before anything is written. zwave-js already masks lock user
  codes, admin codes, credentials and PINs in its own lines and skips value
  changes it marks secret; the archive redacts again, for whatever a driver
  version or a line shape lets through. Everything after a user code, admin
  code, credential or admin PIN property is cut. An Entry Control
  notification loses its event data: zwave-js masks it only for Enter and
  cached keys, and a keypad can send the typed PIN with arm and disarm.
  SmartStart DSKs, key-shaped hex strings, JWTs and bearer tokens are
  replaced. zwave-js cuts its text at 80 columns mid-token, so each pattern is
  also matched across those wraps.
- A write that fails part-way resumes at the byte where it stopped, so nothing
  is written twice. Unwritten lines are held one by one (oldest dropped first
  past 1 MiB a stream), the failure is reported once per 10 minutes, and the
  first write that succeeds records exactly how many lines were dropped. A
  removed folder is recreated.
- An uncaught throw or rejection files its stack and writes what is buffered
  before Node exits as before; the shutdown and fatal paths write synchronously
  what a flush had taken but not yet written.
- A line held through a failing write past midnight joins the day already
  compressed as one more gzip member, and a compression a crash interrupted is
  cleared. A file dated after today (a clock that ran ahead) cannot age out, so
  the size cap reaches it last instead of never.
- A restore of the add-on from a backup replaces its config folder, so the
  archive starts empty again.

### Changed — a failed TUI login names the account only when it is one

`auth: login FAILED for "<user>"` logged whatever was typed into the username
field, including a password typed there by mistake, and the archive now keeps
that line for days. A username that is not configured is logged as
`an unknown username`; a configured one is still named.

The driver stream had never been stored; SECURITY and DOCS now say where it is
kept and how it is redacted.

### Changed — CodeQL on Ubuntu 26.04 too

CodeQL's published system requirements still list Ubuntu 22.04 and 24.04 only,
but its analysis runs on 26.04 — this release's own run passed there — so it
moves with every other job. The required check fails closed if a later release
stops working.

### Housekeeping

Four Dependabot updates merged after a fresh run on 26.04: the fastify
plugin/type patch group, `actions/setup-node` 7.1.0, `actions/upload-artifact`
7.0.2 and the CodeQL action group.

## 0.75.3

### Changed — every build and check on a pinned Ubuntu 26.04 image

`ubuntu-latest` moves to Ubuntu 26.04 in a rollout from 2026-10-19 to
2026-11-19. That would change python3, Docker, the docs job's pandoc and
LibreOffice and the AppArmor job's `apparmor_parser` under every job at once,
and could mix images within one run. The move is made deliberately instead:

- Every job in CI, Release, Tag release and Publish release runs on
  `ubuntu-26.04`; both image builds (the CI smoke build and the release images)
  run natively, aarch64 on `ubuntu-26.04-arm`.
- CodeQL stays on `ubuntu-24.04`: its system requirements list Ubuntu 22.04
  and 24.04 only.
- `test/workflowRunners.test.ts` holds the rule: every runner a pinned
  `ubuntu-YY.MM[-arm]` label, CodeQL on a listed image, everything else on
  26.04, the ARM builds native.
- A trial run passed every check on image 20260927.149.1, including the
  AppArmor profile under `apparmor_parser` 5.0.2 and the manual under pandoc
  3.7.0.2.

### Fixed — from the log review of 10-11 07:46Z to 10-13 02:04Z

- **One entry discovery and one registry join per connect.** The boot tick and
  the on-ready callback both asked the moment the socket authenticated, and
  each check set its flag only after its own reply, so every connect fetched
  the config entries and both registries twice. They now share the request in
  flight. Redundant only; present since v0.25.0.
- **An episode is not scored before its last probe settles.** A confirmation
  burst's fifth read can go out a second before the window ends; its missing
  reply reaches the evidence seconds later, so a timed-out read was scored as
  0 of 5 (node 57: `tmo=0.0%`, the read timing out 0.58 s after the verdict).
  An episode now closes only once its node's latest probe has had 30 s to land,
  waiting at most two minutes past the window, and a close that waited keeps the
  after-window's start where it was, so the burst's first read is not aged out
  at slow evidence cadences. On a timeout-scored kind the old cut could turn a
  failed recovery into `improved`.

The review found no regression from v0.75.0–v0.75.2: four clean restarts, no
add-on warning or error in 42 h, 819 probes answered but one, and the only
AppArmor denials the four deliberate probes of the v0.74.4 check.

## 0.75.2

### Fixed — every noise floor uses one rule for what a reading is

Five places decided whether a background-RSSI value counts toward the noise
floor, and they disagreed. The screens' floor and its "measured" tag, the
Interference floor and the persisted trend kept any negative value; the
weak-signal detector dropped values at or below −120 dBm per channel; the health
score took the screens' floor and fell back to −95 only when that floor itself
was at or below −120; and the detector's "measured" flag only asked whether a
driver sample existed at all. zwave-js stands −128 dBm in for "no signal
detected", so with every channel at that value the screens read
`-128 dBm (measured)`, the health score used −95, and weak-signal labelled its
−95 fallback `measured`. With channels `[-128, -104, -101, -93]` the screens
used −102.5 and the detectors −101.

- `health.ts` now holds the rule: `noiseReading` — finite, negative (0 is the
  driver's "no value yet" seed and its stand-in for saturation) and above
  `NOISE_FLOOR_MIN_DBM = -120` — and `medianNoiseFloor`, the median of the
  readings in the leading run of channels. The screens, the health score, the
  detectors, Interference and the persisted trend all take their floor from it.
- "Measured" now means the floor came from a reading, everywhere: the screens'
  tag, and weak-signal's `basis` and its `(vs assumed −95 floor)` evidence. The
  detectors no longer take a separate `hasRealNoise` from the data layer.
- Interference distinguishes a connected driver with no reading
  (`median — no reading`, naming the stand-ins, whole at 80 columns) from no
  connection at all; it had said the client was not connected.
- Coarse noise-trend buckets folded under the old rule with a stand-in in them
  are dropped on load — a folded sum cannot be un-folded — rather than shown as
  `quietest -128 dBm` beside a live floor that excludes it.
- No change on the reference controller: its four channels read −105 to −94
  dBm, all readings by both the old rules and the new one.

## 0.75.1

### Changed — the live-span count names its nodes

ENGINE's `live ≥10m: a/b scored` bit — the revisit condition of DESIGN §3.5 —
counts episodes, not nodes, and one chronic node whose episode re-arms every
half hour can supply most of it: on the reference mesh one node made 8 of 12
new closures, and the count read past its threshold on the strength of it.

- The ledger's live-span ring now keeps the scored closures live ≥ 10 minutes
  per node, per day, persisted with the ring and aged out with it.
- The count moves to its own row (before the first attributed closure too) and
  names them in the same breath:
  `live ≥10m: 37/45 scored since 09-12 from 4 nodes (node 23: 22)` — how many
  nodes, and the one with the most when it has more than one. Of four forms,
  the longest that fits the width is shown, and every one keeps `from k nodes`,
  so neither the count nor its nodes is ever dropped, down to the narrowest
  session width of 60 columns.
- Per-node counts begin with this release. Until they cover every closure in
  the 30-day window, the bit says how many they cover and since when, to the
  minute of the first closure it attributed
  (`… · 5 since 10-12 14:03 from 2 nodes (node 23: 4)`); with no recorded
  start none is guessed. A day from an older ledger file loads without them; a
  malformed list is ignored, never fatal.

### Fixed — background RSSI outside what a radio can report

- `cleanDbm` had no lower bound. RSSI is a signed byte on the wire (zwave-js
  `parseRSSI`), so a background-RSSI value below -128 dBm now reads as nothing
  rather than as a noise floor.
- An `average` of exactly 0 beside a `current` of NotAvailable is zwave-js's
  "no value yet" seed (`averageRSSI`), not a 0 dBm floor. A trailing run of such
  channels — a long-range channel the controller does not report — is now
  absent and shows `—`, where Controller had drawn a red full-noise gauge. An
  interior one keeps its 0, so the real channels after it survive, and every
  floor already ignores it. A saturated receiver also averages as 0 dBm, but
  its `current` says so (126), and that 0 still shows as a reading.
- Known limitation, documented in DOCS: after a "not available" first poll the
  driver's average decays from that 0 seed over about twenty polls, and those
  negative readings still reach the floor.
- Preventive: the reference controller's four channels read -105 to -94 dBm
  throughout a 13.7-day history, with no value at or above -98 dBm in its
  30-minute tier.

### Docs — an ENGINE screenshot

The Engine screen had no screenshot. The generator now renders one from the
synthetic demo mesh — auto-ping, the refresh trial mid-run with its eligible
nodes, the live ledger, and LEARNED with the live-span count naming its nodes —
and the README gallery shows it. The other ten frames regenerate unchanged.

## 0.75.0

### Added — the pre-registered refresh trial (off by default)

No verb passes the admission rule, and DESIGN §3.5 pre-registered the only
path by which one ever could: a randomized trial with one verdict. This release
builds it for the one candidate kind whose live span supports it,
`refreshValues` on `rtt-degraded` episodes, behind a new option,
`refresh_trial_enabled` (default off). It also needs write actions and auto-ping
running unsuppressed, and the owner's pause stops it at once. Running it admits
nothing: `AutoVerb` stays `never` and refresh keeps all three failure rows.

- **Only nodes whose refresh adds something.** The revisit condition's second
  half — the verb must differ from what the verification lane already sends —
  is checked per node. zwave-js's refresh queries every actuator and sensor CC
  instance; the verification probe sends one Get on the node's switch/light
  value. A node is eligible only when its refresh sends at least two Gets (one,
  if the probe can only ping it), counted from the driver's state dump. On a
  mesh of plain switches and dimmers no node qualifies, ENGINE says
  `eligible nodes: 0 of N mains`, and the trial sends nothing; after 120 days it
  retires as not measurable here.
- **One decision per eligible episode, every limit before the coin.** A live
  `rtt-degraded` episode on a mains node that is Alive, unconfounded, with
  nothing yet acted on it, live 10 minutes from its dwell start and with a
  before-window that can be scored, is eligible — at most one decision per node
  per 24 h, 2 per hour, 6 per day, 09:00–20:00 local, one in flight until filed,
  never while an operator action runs or within 10 minutes of one. A fair coin
  then decides between one `zwave_js/refresh_node_values` and nothing. The
  assignment is written to `/data/refresh_trial.json` before anything is sent.
- **Scored at a fixed horizon, the same in both arms.** The before-window is
  the episode's, frozen at the decision; both arms get a verification burst at
  +20 minutes; the round trips of +20–30 minutes are scored against it by the
  ledger's own rule and the decision is filed at +30. The detector's closure is
  not used, because when an episode closes depends on traffic and the treatment
  supplies traffic. A pause, a route rebuild or an operator action on the node
  (or the whole mesh) inside the window makes a decision unscoreable, as does a
  stall of more than 2 minutes in the engine's tick inside it; one in flight
  across a restart, or whose node leaves, files as lost.
- **Apart from the ledger.** The send carries a new origin, `trial`, through a
  handle holding that one call, refused at send time when paused, when the
  node is not Alive, or while the Home Assistant socket is not authenticated. Trial episodes file into no ledger arm, the send confounds
  every other episode open on the node, and the trial keeps its own undecayed
  counts.
- **Harm, kills and the latch.** A death within 30 minutes of the decision is
  harm in either arm. A death within 5 minutes of a send that may have left
  excludes the node for 7 days, even if a restart in between filed the decision
  as lost; a second within 7 days latches the trial off and raises
  `binary_sensor.zwave_tui_degraded` until the add-on starts with the option
  off. An unreadable trial file latches too, and is never overwritten; a kill
  that cannot be saved latches the run until it is.
- **One verdict**, when both arms reach 30 scoreable decisions, on the first 30
  of each: pass only if the treated success rate's Wilson lower bound is at
  least the held rate + 5 points and treated deaths are at most held deaths + 1.
  Nothing more is sent after it.
- **Where it shows:** a REFRESH TRIAL block on ENGINE (state, why it is waiting,
  the eligible-node count, counts per arm), `refresh_trial` and six counts on
  `sensor.zwave_tui_engine`, and every decision, filing, death, kill, latch and
  verdict in the Log screen and the container log. DOCS §11.14 describes it in
  full; DESIGN §3.5 records where the build sharpens the protocol.

35 tests and 64 mutants pin the protocol, its isolation from the ledger and its
wiring.

## 0.74.4

### Changed — a narrower AppArmor profile, and the server says which one runs

The add-on's AppArmor profile was a blanket grant with a per-path allow list
under it, and a blanket `file,` rule made that list grant nothing. It now
narrows access the way that works under `file,`: with deny rules.

- **Capabilities** are an exact allow list: chown, dac_override, fowner,
  fsetid, kill, setgid, setuid. `dac_read_search`, `sys_chroot` and
  `net_bind_service` are gone (both listeners use unprivileged ports), and
  `net_raw`, `setfcap` and the rest of the dangerous set are refused with an
  audit record.
- **Shipped code is write-locked** for the container's lifetime with `audit
  deny … wl` on `/init`, `/bin`, `/sbin`, `/lib`, `/usr` and `/app`: no
  writes, creates, renames, chmod, chown or hardlinks, even for root. Reading
  and executing are unchanged; the stores in `/data`, tsx's cache in `/tmp`
  and s6's `/run` stay writable, and the PID1 trees are left alone.
- **ptrace** denies only `trace`; the old bare `deny ptrace` also took away
  the read that docker-exec diagnostics use, silently. The redundant per-path
  allow list is gone.
- The header now documents how the Supervisor loads the profile (it renames
  the profile to the add-on's slug; the old "must be `addon_<slug>`" warning
  was wrong), how to validate it with a fresh compile, and how to boot-test it
  against the host's parser before a release.

At startup the server reads the AppArmor label it runs under and logs it
(`security: AppArmor local_zwave_tui (enforce)`), or logs a WARNING when the
profile is not in force: a profile the host parser rejects is otherwise not
reported anywhere.

A CI job compiles the profile on every change. Nine tests pin the label reader
and the profile's invariants: the three blanket grants, the capability list,
the `wl` write-locks, no `wal` mask, no deny on the PID1 trees, `/run`, `/tmp`
or `/data`, and the ptrace rule.

## 0.74.3

### Fixed — rtt verdicts no longer reward traffic

zwave-js keeps a node's `rtt` as a running average (`0.75 × rtt + 0.25 × new`,
once per acknowledged transmission). The ledger scored rtt-degraded episodes on
medians of that average, which forgets a slow command faster the more commands
follow it. Episodes "improved" partly because of how often the node was probed,
and an action that sends many reads, such as a value refresh, would have looked
effective for its traffic alone, the effect a trial of that action would have
measured.

- Each sample now gives the mean raw round trip of the transmissions since the
  previous sample, recovered from the average and the transmit count: `(rtt −
  0.75^k × rtt_prev) / (1 − 0.75^k)` with `k = dTx`.
- A sample with no new transmission adds nothing; before, it counted the same
  average again. An estimate the counters contradict is dropped.
- rtt-degraded tallies learned before this release, in the control arm and in
  each action's arm, were scored on the average and decay out with use.

Two tests and five mutants pin the estimator, its seed and the carry-forward.

## 0.74.2

### Fixed — a lowercase z did not pause

ENGINE's pause key matched only an uppercase `Z`, so a plain `z` did nothing,
although the key exists to be reached for in a hurry and other keys (`a`, `q`)
take either case. It now takes both. Pausing still asks nothing and sends
nothing; resuming stays behind Controller 3 → A and the typed CONFIRM.

One new test and one new mutant pin it; three mutants anchored on the handler
are re-pointed.

## 0.74.1

### Fixed — no share rounds into a claim

DETAIL rounded every share with plain rounding. One unanswered probe in 475
read "474/475 answered (100%)", and 748 fresh samples of 638,906 read "0%".
A shared rule now prints "100%" only when every one counted and "0%" only when
none did; a share that rounds to either end reads ">99%" or "<1%". It applies
to the Probes, Samples and Frame rows, and the same screen's Windows row
already used "<1%". A test that had pinned "999/1000 (100%)" now expects ">99%".

### Fixed — the console's connection label covered the command bar

The web console's "connected" label is fixed over the terminal's last row,
which is the command bar. On ENGINE it covered `[Z] PAUSE`, the key that stops
every autonomous write. It now leaves two seconds after the link is up, and
comes back while the link is down.

### Fixed — ENGINE names every kind it does not score

`missed-report` and `repeated-frames` open no ledger episode, but only
`node-down` had a "not scored by design" row on ENGINE, so the other two were
absent without a word. Each now has a row with its own reason, and the ledger's
reason sentence (shared with REMEDY) covers both.

### Changed — dependency updates

The server dependency updates merged after 0.74.0 (`@fastify/websocket`
11.3.1, `tsx` and two others) ship in this release.

5 new tests and 8 new mutants pin these.

## 0.74.0

### Added — `repeated-frames`: a link that works one way is no longer invisible

A node that does not hear the controller's acknowledgement sends the same frame
again, and the driver drops each S2 copy as a duplicate. On the reference mesh
one dimmer, switched by an automation, repeated one reply 20 times in a minute.
The only trace was a driver log line no surface read.

- The driver-WS client now matches that log line in the stream it already
  receives, and keeps only the node id and the time.
- A burst is 5 or more drops from one node within a minute. The new symptom kind
  `repeated-frames` (watch) fires after the dwell while the node has had two
  bursts in 24 hours, or one of 15 or more, and never on a Dead node.
- Over two measured days that flagged one node. Four other nodes, each with one
  burst of 5–13, were not flagged.
- The plan leads with the physical path, with a direct-link card for a
  Long-Range node. A route rebuild is offered only blocked, because it helps
  only after the path changed, and it deletes priority routes (RESEARCH §4.1).
- It opens no ledger episode: a 24-hour count cannot be scored per sample, and
  an episode would queue verification reads to the node whose link is failing.
- When the driver's log lane is dark, ENGINE says that s2-desync and
  repeated-frames detection are both off.

Drop times are kept in memory only, so a restart starts the count again. The
symptom holds while its bursts stay inside the 24-hour lookback.

5 new tests and 12 new mutants pin these. They cover the hop from the driver's
log line to the bursts accessor, the detector reading that record inside
zwaveData, the episode skip, and the Long-Range card.

## 0.73.4

### Fixed — a FLiRS device read as "unknown"

At the schema this add-on negotiates, zwave-js-server sends a node's FLiRS
flag as its wake-up period (`false`, `"250ms"` or `"1000ms"`), not as a
boolean. The client mapped the string forms to "unknown", so no FLiRS device
was ever recognised as one. The string forms now read as FLiRS.

### Fixed — the missed-report watch no longer clears a symptom with no report

- The one-interval radio-off allowance widened a threshold even when the
  radio-off, a log-stream storm stop or a driver-WS reconnect came after that
  threshold had been crossed. A missed slot on a dead device could then be
  logged `missed-report cleared`, or fall from `warn` to `watch`, with no report
  from the device. A raised severity now holds until the node reports again or
  its declared interval changes.
- A node whose sleep flags are not known yet (before the first driver dump) is
  no longer counted as a sleeper or listed on the SLEEPERS row.
- The narrative names both reasons an extra interval may be allowed. The plan
  card no longer says a sleeping device cannot be asked to report: a FLiRS
  device can be reached at any time.

### Corrected

DOCS §1.2 lists the events the driver-WS client now reads. §7.2.3 counts 16
kinds and lists `missed-report`. The SLEEPERS row is described as naming the
unwatched sleepers that fit the width.

2 new tests and 4 new mutants pin these, with one assertion inverted (unknown
flags are not a sleeper), one test that passed for the wrong reason tightened,
and the production-hop test now carrying the radio-off evidence and a dropped
link.

## 0.73.3

### Security — dependency updates

- `fastify` 5.12.3 → 5.12.5: a Denial of Service through an unhandled
  exception on HTTP/2 trailer responses (the add-on serves HTTP/1).
- `fast-uri` 3.1.7 → 3.1.8 and 4.1.4 → 4.2.1, both reached through the HTTP
  server's schema compilers: inconsistent host case normalisation, and mailto
  header injection, through percent-encoded input.

No code change. `npm audit` reports no vulnerabilities in production
dependencies.

## 0.73.2

### Fixed — a SmartStart provisioning entry was read as a node

Home Assistant lists a device that is provisioned for SmartStart but not yet
included as a `zwave_js` device identified `provision_<DSK>`. The registry join
split every identifier on `-` and took the second block as the node id, so a
provisioned thermostat became "node 23456": the join counted 40 nodes, and the
node-status and statistics subscriptions for it failed as `not_found`. Only an
identifier of the form `<home_id>-<node_id>` (optionally followed by `-…`),
with a node id from 1 to 4000, now names a node.

One new test pins it and two new mutants show both halves are load-bearing.

## 0.73.1

### Fixed — a sleeper still interviewing at connect time is watched once it is ready

The driver-WS state dump carries no values for a node whose interview has not
finished, so such a sleeper had no declared interval and stayed unwatched until
the next reconnect re-sent the dump. The node's `ready` event carries its full
state. It is now read the same way as the dump, so the declaration arrives as
soon as the node is ready, and the value events for it are followed from then
on.

One new test pins it and one new mutant shows it is load-bearing.

## 0.73.0

### Added — `missed-report`: a sleeping device that stops reporting is no longer invisible

A battery device that stopped reporting was covered by no layer. The driver
rarely transmits to a sleeping node, so it seldom marks one Dead. The liveness
sweep covers mains nodes only, and `quiet-node` is gated on
`isListening === true`. The new symptom kind `missed-report` watches sleeping
nodes against the report interval each device DECLARES:

- The declaration is the node's Wake Up interval (Command Class 132), or else a
  Configuration parameter whose label contains "heartbeat", in seconds, minutes
  or hours. It is read from the driver's value DB through the driver-WS state
  dump, then kept current from the value events for that one value.
- Silence past 1.5 declared intervals raises a `watch`, and past 2.5 a `warn`.
  A silence spanning a controller radio-off gets one more interval, because a
  heartbeat sent during the nightly NVM backup is lost and not retried. So does
  a silence the driver's log stream did not watch throughout.
- A node is watched only while it sleeps, is not Dead (`node-down` owns that),
  declares a readable interval above 0, has been heard, and the driver-WS link
  is live. `sensor.zwave_tui_engine` gains `sleepers_watched` and
  `sleepers_total`, and ENGINE's `SLEEPERS` row names each sleeper that is not
  watched and why.
- The first step offered is physical: a fresh battery, then a trigger that makes
  the device transmit.

Nothing is learned from traffic. A learned cadence could not tell a device's
timer from a household routine, and two adversarial design rounds each found
new false alarms in the rules added to separate them. A device that declares no
interval is therefore not watched, and ENGINE says so. The driver-WS client
sends nothing new; it reads one more value from what it already receives.

### Corrected

- DOCS: the driver does transmit to FLiRS devices (a NoOp at each driver start,
  and Supervision replies) and can mark them Dead. Only Wake Up devices are
  never marked Dead.

13 new tests pin these. They cover each way a sleeper is not watched, both
thresholds and their boundaries, the radio-off allowance and its limits, the
declaration's source and units, a value event read only for the declaring
value, the production hop from the dump to the watch, and the published counts.
20 new mutants show each rule is load-bearing.

## 0.72.1

### Fixed — a summons no longer says a ping often revives the node

`sensor.zwave_tui_recommendation` in state `summons` carried the planner's
node-down headline, "a ping often revives it", after auto-ping had already
spent its attempts on the node without an answer. The headline now states what
the ladder did: "auto-ping gave up after N unanswered attempts". When the
ladder gave up because its pings never left the add-on, it says the node itself
was not tested. Before the ladder gives up, the planner's headline still leads.

### Fixed — two auto-ping log lines said something other than what happened

- After a node went Dead with the add-on's own sweep or verification probe to
  it unanswered, every later ladder attempt was logged as "is still Dead after
  the immediate retry". Only the second attempt follows that retry. The third
  now reads "is still Dead after attempt 2".
- Each verification probe line ended "N owed", where N is the number of NODES
  the whole fleet's verification queue is serving. Printed beside one node, it
  read as that node's own count of remaining probes, and it rose and fell as
  other nodes' bursts overlapped. The line now reads "N nodes owed" ("1 node
  owed").

One new test pins the summons wording in all three cases and two tests are
extended for the log lines. Five new mutants show each change is load-bearing,
and the three existing mutants anchored on the verification line are
re-pointed.

## 0.72.0

### Changed — automatic remediation is decided: no verb is admitted

The executor tier of DESIGN.md §3.5 is decided rather than deferred. A verb may
run with no operator present only if it passes five properties as the add-on is
wired: no effect on a device or on Home Assistant state that automations trigger
on; an in-band result; a fixed frame count at no more than Normal priority with
no queue-blocking controller command; nothing persistent to undo; and an effect
the outcome ledger can measure apart from what the control arm already receives.
`src/zwave/admission.ts` records each verb's failed properties beside the source
line that fails it, and the ENGINE header and the start-up log say
`automatic remediation: none admitted`. The admissible set is empty and pinned by
the type checker (`AutoVerb = never`). Rebuild, rebuild-all, stop-rebuild,
re-interview, remove-failed, device control and configuration writes form a fixed
never-automatic set that no option, ledger reading or efficacy claim reaches. The
two verbs that already run on their own — the ladder's ping and the sweep's
routed read — predate the rule, fail it, and are recorded as such. The read-class
verbs fail on measurement: since 0.71.0 every probeable episode in both arms
receives five routed reads when it opens and five when it confirms, and a value
refresh on a switch or dimmer is that same Get. In 18.2 days of symptom history
on the reference mesh, `rtt-degraded` ran 152 times with a median of 5 minutes,
and none reached an hour. No new autonomous frame ships. The randomized-holdout
protocol any future admission must pass, and the condition for revisiting, are
recorded in §3.5. DOCS §11 states the safety model completely: the checks that
run on their own command no device, but an answer can correct a stale Home
Assistant state that automations react to, a read that fails over moves the
route, and a missed frame marks a device Dead and drops what was queued to it.

### Added — one pause for every autonomous write

`Z` on the ENGINE screen pauses auto-ping's liveness sweep, verification bursts
and dead-node ladder at once; it needs no CONFIRM and no write-actions gate,
because it sends nothing, and it is taken even over a running action's card. Controller 3 → `A` offers exactly one of *Pause* /
*Resume automatic writes*, both behind the typed CONFIRM and both answerable on a
read-only install. An optional `input_boolean.zwave_tui_pause_autonomy` in Home
Assistant pauses it too; the add-on reads that toggle, from the state feed and
the full state read, and never creates or writes it. Either source pauses, and
resuming one never lifts the other — except that a TUI resume forgets a toggle that has gone missing. The pause persists in `/data/autonomy.json`
(`AUTONOMY_PATH`) and fails closed: an unreadable file (rewritten valid, so the
pause keeps its age), a toggle that was seen and then became unavailable, a
toggle last seen pausing that this run has not yet re-read, and one missing from
a full state read all read as paused; only a deletion event — or a TUI resume,
for a toggle that has gone missing — forgets the toggle, and a state list older
than an event already applied on the connection is ignored (events are always
applied). The HA pause is aged
from when the add-on first saw it, not from `last_changed`, which Home Assistant
restamps on every restart. The suppression `paused` stops every lane, the
ladder included, and ranks below `storm` and `no-capability-data`, so a pause
never hides the two conditions that raise `binary_sensor.zwave_tui_degraded`; it
is decided after the dead-node pass, so a node that had already spent its
budget still summons a person. Probes already sent are still judged; nothing is
owed while paused; a check burst the pause refused goes out if its window is
still open when the pause lifts; and an episode open while the pause stops
auto-ping is credited to neither arm. ENGINE and the engine sensor read the
pause from its own state, so it shows at once, before auto-ping's first pass,
beneath any other suppression and with auto-ping off; the masthead chip shows it
with its age, on every screen, while auto-ping is running and nothing outranks it. ENGINE names who paused, since when
and how to resume — including when the HA toggle has gone missing, which a TUI
resume then forgets — and `sensor.zwave_tui_engine` gains `paused_by`,
`paused_since` and `auto_remediation: none-admitted`. A pause older than 24
hours raises `binary_sensor.zwave_tui_degraded` while auto-ping is running for
it to stop. `Z` pressed during a running action or a CONFIRM box is
acknowledged on the WORKING card and carried onto the next result.
Auto-ping also stands down, as `operator-action` (below `storm` and
`no-capability-data`), while any one-node route rebuild or failed-node removal
the operator started is running — each tracked on its own, and one whose
outcome is unknown until its reply bound has passed.

### Fixed — manual results say what happened

`rebuild_node_routes`, `begin_rebuilding_routes` and `stop_rebuilding_routes`
return a boolean, and `set_config_parameter` returns `accepted` or `queued`. The
runner discarded all four and logged `ok`, and a rebuild that returned false was
learned as a successful action. False now reads as did-not-complete,
already-running or nothing-to-stop, and it is never learned; a successful node
rebuild notes that a failed return-route assignment is not reported. A queued
configuration write on a sleeping device says it waits for the next wake-up; on
a listening or FLiRS device it reads *not confirmed*, because there it means the
device was, or went, offline while Home Assistant waited. A node rebuild waits up to 20
minutes for its reply and a failed-node removal up to 3 minutes, instead of the
10-second default that reported a still-running rebuild as `failed: HA WS
timeout`, while the wait for the socket stays 10 seconds; a reply timeout or a
dropped connection on either reads `outcome unknown`, is not learned, and never
forgets a node. The RESULT card shows the reply's note under the verdict, and an
unknown outcome as a yellow `◷` rather than a red failure. Esc leaves a long
action running, and its result lands in the Log without replacing a newer
card.

### Changed — the ledger records who acted, when an arm last learned, and what died after

A learned action carries its origin, and success and refusal alike are dated
from the launch rather than from Home Assistant's reply; an episode whose breach
began after the action was sent is credited to neither arm. Arms are kept per origin
beside the unchanged pooled arm. Efficacy claims read the operator's arm only;
the dead-node ladder's arm is shown on ENGINE and never claimed, because it acts
only after a dwell, on nodes it selected, and what the pooled arm learned before
this release is shown as its own unclaimed row, a decayed snapshot of the
pre-actor share. Every tally now records when it last scored (tallies learned
earlier read "before v0.72.0"). The runner reports each learned action's launch
before the reply and its settle after it, and the ledger's harm windows run
from the launch to 15 minutes after the settle, against the action running on
the node at the time or else its latest-launched one: a node that goes Dead in that window, having been Alive at launch, is
counted against that action at once — never for `dead-flap`, a ladder ping to a
Dead node, or a death on one of this add-on's own measurement probes — and a
route-kind symptom whose breach began in it is counted as possible harm. While
an action runs on a node, that node's episodes are held open, so a long heal
cannot let its episode close into the self-healing arm — its confirmation
restarts at the settle, so it is scored on a settled after-window — and a
symptom counts as already recovering only if it cleared before the action was
sent. An action that reached the driver without reporting success (a heal that
returned false, an outcome unknown) and two actions that overlapped on one node
credit neither arm (an unknown one also confounds episodes opening before its
reply bound), a launch that never left the add-on opens no harm window, a death
during a running heal is the heal's even if a quick verb ran inside it, and a
mesh-wide route rebuild holds and confounds every open episode. Each kind
keeps a 30-day tally of how long its closed episodes stayed live, scored apart
from unscored, which is the number that decides whether any future trial could
finish on a given mesh. An attributed closure that was confounded now says so,
and the add-on log's closure line names who acted and how long the symptom was
live. The ledger file stays at `v: 1`, and a malformed optional entry drops only
itself.

### Added — `sensor.zwave_tui_recommendation`

A published state that names the one problem worth a person's attention and the
first thing to try: `summons` when auto-ping gave up on a device; otherwise, for
the most severe and oldest symptom that has lasted 60 minutes, `action` when its
plan's first unblocked, non-destructive step is a verb the Actions Menu runs and
`physical` when only a person can do it — always `physical` for a device the
dead-node ladder is actively working; `none` otherwise. It always carries
`automatic: false`, its attributes are an exact allowlist with nothing that
changes by the minute, so an unchanged recommendation republishes identically,
and the persistence clock restarts with the add-on (`watching_since`). It names
node names and planner text, which SECURITY.md now lists among what the add-on
publishes. On the reference mesh's
18.2-day history it would have raised in three distinct windows. DOCS §12.11
includes a sample notification automation.

### Corrected

- RESEARCH.md §2.4: the second rebuild step, AssignSUCReturnRoute, is one
  unretried and non-fatal call; only steps 1, 3 and 4 retry.
- DESIGN.md: the action arm was never operator-only, and the time-of-day banding
  of the action arm is superseded.
- DOCS §11: the checks that run on their own were described as changing no
  device state; the three side effects above are now stated.
- Option help for `write_actions_enabled` and `auto_ping_enabled` (en, es-419):
  the ping shortcut is the only mesh command without CONFIRM, recommendations
  never run on their own, whether auto-ping ends an outage is not scored, and
  what its pings learn is shown on ENGINE in their own row and never claimed.

112 new tests pin these — no verb is admitted and the admission table covers every verb, every autonomous write stops while either pause source is on and fails closed on an unreadable file or a missing toggle, an old full read never undoes a newer event, the 24-hour notice waits for a pause that is actually stopping something, a reply is read for what it says, an unsent launch holds and confounds nothing, overlapping actions credit neither, a death is charged to the action running at the time, the recommendation names one problem with its exact attribute set and never a destructive first step — and 150 more mutants show each guard is load-bearing. Full run: 1017 killed, 0 survived, 12 equivalent.

## 0.71.0

### Fixed — the add-on's own probes were marking working devices Dead

A ping from Home Assistant is an ACK-only NoOp — transmit options `0x01`, one
attempt — that can use only the controller's stored routes, and when one goes
unanswered the driver marks the node Dead. The liveness sweep asks every mains
node that question every two hours, and verification bursts ask it again of
nodes under investigation. Over 67 days of recorder history on the reference
mesh, 100 of the 106 times a mains node went from Alive to Dead began 0.11–3.49 s
after one of this add-on's own ping presses: 63 on a sweep probe, 35 on a
verification probe and 2 not attributable to one lane. About 0.4 % of those
pings went unanswered (0.18 % since 0.64.4), so a working device read "dead"
roughly once a day — for about a minute after a sweep probe, and for as long as
101 minutes after a verification probe. The 0.70.0 notes counted 81 of 85 such
episodes as ending on the add-on's pings; the same episodes began on them, and
that count missed two nodes whose entities carry a `_2` suffix.

The liveness sweep and the verification bursts now send one **routed read**
instead: `zwave_js.refresh_value` on the node's own switch or light value, with
`refresh_all_values` off — at source a single Get with the driver's default
options (`0x25`: ACK, AutoRoute, Explore), one attempt, at NodeQuery priority,
changing nothing on the device. It adds a route the controller computes to the
attempts a ping makes; in 39 hours of driver log none of 170 such frames went
unanswered (95 % upper bound about 1.8 %). It is judged as before, by the node's
`lastSeen` moving past the moment it went out. A node with no switch or light
value keeps the NoOp, as does a node whose read could not be sent in the last
30 minutes, so a refused call cannot stall the sweep; every probe line names the
frame it sent. The dead-node ladder and the manual `p` still ping.

A read can still go unanswered and mark a node Dead. A verification probe's kill
is now retried at once, as a sweep kill has been since 0.64.4, and is no longer
filed as "talking" on the burst's own earlier answers. Once a node revives from a
death on the add-on's own probe it gets no sweep or verification probe for
15 minutes — its verification burst is left owed, not spent — so the add-on's
probing cannot produce the three Alive↔Dead crossings a `dead-flap` needs inside
one window. A death that clears between two ticks — a node's own traffic can
revive it, and so can a Get's Report when only its acknowledgement was lost — is
seen from the status feed and handled the same way, but only when the probe
before it had gone unanswered; that probe is then booked a miss unless it was a
read whose node came back within five seconds, which is its own Report. Two such deaths of one node inside 24 hours raise one
warning that names it, and ENGINE shows the count and the hold. A routed-read
revival after such a death no longer spends the ladder's two-a-day read cap.

What the sweep measures changes with the frame: an answered read means the
controller reached the node by some route in one send, where an answered ping
meant a stored route. The persisted reply rate keeps its lifetime counts, now
also counts the routed-read subset, and NODE DETAIL shows the split on a new
**Frame** row. A sweep read whose stored route failed on the way and was
delivered by another is counted on a new **Rerouted** row — the stored-route
failure a NoOp sweep used to turn into a Dead episode. Such a failover is logged
as caused by that read, left out of `route-churn`'s count, and confounds the
node's open rate-fallback, rtt-degraded, weak-signal and return-path episodes,
since a new route can clear those by itself, and its open route-churn episode,
whose after-window those reads fill. Only the read's own transmit report — the
first one for the node after the read was queued, whose route zwave-js's
statistics throttle usually delivers about 250 ms after its counters — can be
attributed to it, so a route change merely first seen on a probe (after a route
rebuild, for example), or made by a later frame, is not; a read whose launch was
refused attributes nothing. A frame to the node that reports before the read can
still be taken for it, and a read to a node that first needs a nonce exchange
(S0, or S2 re-establishing its SPAN) attributes nothing. The cost is about 500
Get-and-Report exchanges a day in place of the same number of NoOps: roughly
30 s more controller transmit time a day, S2 encapsulation on secure nodes, and
about 7 % more Z-Wave JS driver log.

### Fixed — a refused verification probe restored its own time stamp

The refund for a verification probe that could not be sent put back the stamp of
the probe being refunded rather than the one before it, so the next burst gap
was measured from a probe that never left.

### Changed — the ping's own description no longer calls it harmless

The action catalog's Ping note and the quiet-node card now say that a ping is one
ACK-only attempt on the stored routes that can mark a working node Dead; the card
no longer claims pings never run automatically. The startup banner, the
`auto_ping_stale_min` and `auto_ping_after_min` descriptions (English and
Spanish) and the `staleMs` documentation now describe a fixed per-node cadence
and the frame each lane sends.

65 new tests pin these — each lane sends the read or the NoOp only where it must and names its frame, a probe kill is retried at once and followed by the hold, the hold leaves bursts owed, a between-tick death is blamed only on an unanswered probe and never credited, the warning fires once, the fallback lifts, a refused read attributes nothing, a route change is attributed only on the read's own report across the statistics throttle, and the new counters survive a restart — and 141 more mutants (one retired, fourteen re-pointed) show each guard is load-bearing. Full run: 867 killed, 0 survived, 12 equivalent.

## 0.70.0

### Fixed — the ladder pinged a working device and asked a human to fix it

A ping from Home Assistant reaches the driver as an ACK-only NoOp: transmit
options `0x01`, one attempt. It can use only the controller's stored routes — the
last working route, the next-to-last, then direct. Every ordinary command goes
out with the driver's default options, `0x25`, which let the controller also
compute a route from its routing table. When every stored route to a node goes
marginal at once, no number of pings reaches a device that any real command
reaches immediately.

That is what happened on the reference mesh on 2026-09-22. A plug-in outlet
missed one verification ping and was marked Dead. The remediation ladder spent
its three pings on it over fifty minutes, gave up, and raised the summons and
`binary_sensor.zwave_tui_degraded`. The outlet had been working normally for its
owner the whole time: a switch command then reached it in 340 ms through a
repeater the stored routes did not use, and its next ping succeeded over that
new route.

Each ladder ping judged unanswered is now followed by **one routed read** on the
next tick: `zwave_js.refresh_value` on the node's own switch or light value, with
`refresh_all_values` off. At source that is a single Get — one attempt, default
routing, no change to the device — and it is sent even to a node marked Dead. It
is judged the same way as a ping, by the node's `lastSeen` moving past the moment
it went out, because Home Assistant returns before the Get is sent. It spends none
of the attempt budget, obeys every gate the ladder obeys, is owed again if the
nightly radio blackout swallows it, and is never sent to battery or FLiRS nodes
or to a node with no switch or light value. The give-up now waits for the last
read, about four minutes later than before, and names what was ignored.

A device that answers Gets but not pings would otherwise loop — revived by the
read, killed by the next NoOp, with the ladder reset on every recovery and no one
ever told. After two read revivals of one node inside 24 hours the read is
withheld for the rest of that window, a warning names the pattern, and the next
death ends in a summons that says why.

Pings are not the failure here: across 67 days, 81 of 85 Dead episodes on mains
nodes ended on one of this add-on's own pings. The read covers the narrower case
where every stored route has gone bad together. The sweep and verification
probes are unchanged; the sweep's reply rate is only comparable across nodes
because every node gets the same frame.

### Fixed — "Refresh values" on a Dead node reported success and sent nothing

`zwave_js/refresh_node_values` runs the driver's refresh task, which returns
before querying anything when the node is Dead — and Home Assistant reports
success either way. The planner card is now blocked on a Dead node with that
reason, and the menu action says so instead of claiming a refresh that never
went out.

21 new tests pin these — the read waits for the ping's judgment, goes out once per rung, never for a sweep or verification miss, battery or FLiRS node or node with nothing to read, is owed again after a blackout, is not re-sent when it never left, holds the give-up until it is judged, and is capped at two revivals a day; the refresh guard refuses a Dead node in the plan and in the menu — and 23 new mutants show each guard is load-bearing. Full run: 729 killed, 0 survived, 9 equivalent.

## 0.69.0

### Fixed — `weak-signal` could never fire on a quiet mesh

`weak-signal` flags a direct node whose signal sits too close to the noise
floor, but only when deliveries are actually suffering — a thin margin that
costs nothing is not yet a problem, and RSSI alone swings several decibels on
its own. That corroboration was a timeout RATE, and a rate needs twenty sends
to one node inside ten minutes. The reference mesh sends about six per ten
minutes in total, so every node's window was unmeasured, always: v0.67.0
published it as `detectors_unmeasured` reading 38 of 38. The detector could not
even start its dwell. It was an all-clear by construction.

Unmeasured is not "not suffering". On an unmeasured window a failed delivery in
the last thirty minutes now corroborates: a send that exhausted its retries and
marked the node Dead, or an acknowledged reply-expecting send that went
unanswered. The signal and route inputs read the same lookback, so the breach
does not clear ten minutes after the single fresh sample a quiet node produces.
A measured window still decides on its rate. A node that is Dead right now is
left to `node-down`, so one fault does not raise two cards. The margin bar is
unchanged.

Measured against the live noise floor (−102.5 dBm, not the −95 fallback), no
direct node on the reference mesh is currently thin enough to trip it — the
change makes the detector able to fire, not fire today. The weakest direct link,
node 18, dropped to Dead after four attempts on 2026-09-21 and returned 57 s
later; that is exactly the event this detector could not count.

### Changed — a refused publish says why

When Home Assistant refuses a publish, the warning now carries the reason the
refusal gave. Three `HTTP 400`s were logged bare and took a full investigation
to identify: each was the Supervisor itself answering "System is not ready with
state: shutdown" while the host rebooted, with Home Assistant never involved.
The reason was in the response body all along. It is bounded, a JSON `message`
is preferred, and an odd or unreadable body never makes a failing publish fail
harder.

### Documented — the nightly RF blackout guard is seen working

The v0.65.0 guard against probing through the controller's nightly NVM backup
was observed firing on 2026-09-21 at 07:00:08 UTC, inside the ten-second window,
against zwave-js 15.29.0 — which still emits both log lines it matches. The
manual now says so, and why a night without a suppression line is not a failure:
the gate is read on the sixty-second tick, so it only shows when a tick lands in
the window.

9 new tests pin these — weak-signal fires on an unmeasured window only with a real failed delivery, never on a thin margin alone, never for a node Dead now or a routed one, and a measured window still decides on its rate; a refusal's reason reaches the warning and an odd body never makes a publish fail harder — and 7 new mutants show each guard is load-bearing. Full run: 706 killed, 0 survived, 9 equivalent.

## 0.68.1

### Fixed — route failures read zero for the first half-minute after every restart

The first publish after a restart runs before the first roster poll, so
v0.68.0 had no nodes to count failures for and published `0`. Thirty seconds
later the real count arrived. Every restart therefore wrote a false all-clear
into Home Assistant's history and then corrected it — the live deploy of 0.68.0
read `0` at 00:42:26 and `23` at 00:42:56.

`sensor.zwave_tui_route_failures` now reads `unknown` until a node other than
the controller is on the roster, exactly as it already did while the
statistics feed was blind. Zero is published only when there is something it
could have been a count of.

The mutation harness caught the fix hiding an older test: the blind-feed test
used a roster holding only the controller, so once this guard existed it passed
whether or not the feed was blind. Its fixture now carries a real node, so
blindness is the only reason left for `unknown`.

One new test pins it and 2 new mutants show both halves of the guard are load-bearing. Full run: 699 killed, 0 survived, 9 equivalent.

## 0.68.0

### Added — route failures reach Home Assistant

The engine has recorded every failed route per node since the evidence store
was built, and the topology screen ranks them by link. None of it was
published, so the most specific link-level evidence this add-on holds was
invisible to every automation and dashboard. The reference mesh logs about 3.3
route failures a day — 128 in 66 days, reported by 25 of 39 nodes — and in the
last day of the review, five of them landed while every published entity read
healthy.

`sensor.zwave_tui_route_failures` counts them over a week and ranks the links
(`links`, top ten), with the reporting `node_ids`, the `last_failure_at` event
time, and `lower_bound` when a full per-node ring may have evicted older
failures inside the window. A week rather than a day, because a 24-hour count
is non-zero 95 % of the time there and never lifts the chronic link above the
noise; ranking the link to go and look at is the point. Every attribute is a
pure function of the events inside the window — no ages, no tick time — so an
unchanged week republishes byte-identically and costs the recorder about seven
rows a day. It reads `unknown` while the statistics feed is blind, because a
dead feed records nothing and its zero would be a false all-clear.

It does NOT feed `binary_sensor.zwave_tui_degraded`. Any threshold low enough to
catch one bad link would be on most of the time, and a failure followed by a
working reroute is the mesh healing itself; the outcomes worth a page already
raise `degraded` through their own symptoms. Route failures say where to look,
not how bad things are.

### Fixed — one rejected entity silently muted the others

A publish failure `return`ed out of the loop, so an entity Home Assistant
rejected — a 400 on one payload — stopped every entity behind it from
publishing for as long as it kept failing. Each entity is now attempted every
tick. The warning is latched per tick on the failure message, never on the
count beside it, so a steady outage still logs once; each request is bounded at
seven seconds so a hung Core cannot hold a tick open past the next; and a
publish requested while one is in flight joins it instead of doubling it.

### Not changed — the sweep's burst cadence

The review found the liveness sweep running as rigid bursts: 35 probes a minute
apart, then 86 minutes idle. That is exactly what it is, and it stays. Every
node is still probed every 120 minutes to within a second, so per-node
detection time is unchanged, total airtime is identical, and even spacing would
cost roughly 800 extra log lines a day. The one real cost — first sweep evidence
for a multi-node failure arrives about 18 minutes later in expectation — is
covered by the mesh-wide gates that exist for exactly that case.

7 new tests pin these — the tally counts only the week and ranks ties by the link itself, an unchanged week republishes byte-identically, a blind feed reads unknown rather than zero, one rejected entity no longer mutes the rest, and a steady outage logs once — and 8 new mutants show each guard is load-bearing. Full run: 697 killed, 0 survived, 9 equivalent.

## 0.67.0

### Fixed — a replayed snapshot counted as proof the statistics feed was alive

`lastStatsAt` is the single stamp both the dead-feed watchdog and
`binary_sensor.zwave_tui_degraded` measure silence against, and every incoming
statistics event wrote it unconditionally. Subscribing REPLAYS each node's
current snapshot, so the first act of the v0.65.0 cure was to zero the very
clock that proves the cure worked. A re-arm that did not revive the feed still
reset it: sustained blindness became a ten-minute sawtooth — re-arm, clock
zeroed, wait ten minutes, re-arm again — and the alarm could never latch. That
is the 2026-09-15 failure this sensor exists to catch, failing open again at a
slower cadence.

Events arriving inside a short window after a (re)subscribe no longer stamp the
fleet clock. The window is bounded, so a wedged rebuild cannot suppress the
stamp indefinitely, and ordinary traffic a moment later still proves the feed
alive — a guard that swallowed real events would false-alarm on a healthy mesh,
so both directions are pinned. The controller feed carries the same guard,
because its snapshot is replayed too.

The per-node display stamp has had this replay discipline since v0.26. The
fleet stamp sat one line above it and never got it.

### Fixed — a node too quiet to measure read as a node that was fine

`windowTimeoutRate` returns nothing when a node's ten-minute window holds fewer
than twenty transmissions, and all three of its consumers — `return-path-degraded`,
`chronic-return-path` and the timeout corroboration inside `weak-signal` — skip
silently. So `detectors_ready` could read 38/38 while quiet nodes were being
measured by nothing at all, and absence of a symptom read as an all-clear.

The floor stays where it is. It is a confidence threshold, not a bug: at five
transmissions a single lost probe is a twenty-percent rate, which clears the
alerting threshold, and on a mesh whose only per-node traffic is a two-hourly
sweep ping that turns ordinary transient loss into recurring pages. Unmeasured
is simply a third state, and it is now counted and published as
`detectors_unmeasured` beside `detectors_ready`.

3 new tests pin both fixes — a replayed snapshot leaves the blindness clock alone while a real event still marks the feed alive, for the node and the controller feeds alike, and a quiet node is counted as unmeasured — and 6 new mutants show each guard is load-bearing. Full run: 689 killed, 0 survived, 9 equivalent.

## 0.66.1

### Fixed — the one line that had to survive `log_level: warning` did not

When a publish fails, the add-on logs that the engine's conclusions are not
reaching Home Assistant. That line went out at `info`, and `log_level: warning`
is exactly what an operator sets to quiet a chatty add-on — so the notice that
the whole product had stopped reporting was the one thing filtered out.

It is not hypothetical. In the 24 hours after v0.66.0 shipped, three publishes
failed — two HTTP 502s and an HTTP 400 around a Core restart — and at the
configured level nothing said so. The v0.66.0 heartbeat makes the silence
visible from Home Assistant; this makes the CAUSE visible in the log.

The add-on's logger is already a callable with `.warn` hung off it, and it was
already being passed in. This module typed its sink as a bare function, which
discarded the severity. The sink stays optional: a plain function, as the tests
and bare dev pass, is still called exactly as before.

Two tests pin it — the failure reaches `warn`, and a bare function sink still receives it — and two mutants show both halves are load-bearing. Full run: 683 killed, 0 survived, 9 equivalent.

## 0.66.0

### Fixed — the degraded sensor could not fail, and a dead add-on looked healthy

`binary_sensor.zwave_tui_degraded` is the one boolean this add-on offers an
automation, and it failed OPEN. Home Assistant fast-paths a write whose state
and attributes both match what it already holds: `last_reported` moves in
place, `last_changed` and `last_updated` do not, the event is excluded from
match-all and from `subscribe_entities`, the recorder never sees it, and the
REST payload is served from a cached dict the fast path never invalidates. A
healthy mesh publishes the same two bytes every 30 s forever — and so does an
add-on that died three days ago.

The 2026-09-17 log review measured it: `off`, `reason: none`, `last_updated`
frozen for two days, across a full add-on restart the entity never registered.
Nothing an operator could write — template, trigger, history, or the
`/api/health` monitor — could tell the two apart.

The sensor now carries `published_at`, a heartbeat that describes the
PUBLISHER rather than the mesh. A value that moves each cycle makes HA build a
fresh state, so `last_updated` advances on every surface, while `last_changed`
survives by construction and still answers "how long has it been off". It is
quantized to the minute: the recorder writes a row per change, and a per-tick
stamp would book 2 880 rows a day on a Raspberry Pi for a freshness signal
nothing reads faster than the ten-minute dead-feed watchdog. A staleness check
is now a one-line template, and it fires whether the add-on is wedged, stopped,
unable to publish, or gone.

### Fixed — a boot called 24 nodes silent, and every one of them answered

`unheard` is not a shrug. The node dossier states it as the OPPOSITE reading of
echo-only — "this node is genuinely silent" against "it never speaks except to
answer us" — and books it into a ledger that is persisted and never decays.
Deciding it requires `attributed`, the record of the add-on's own answered
probes, which is per-PROCESS. At a boot there is none, so the four-way ladder
fell through to its last arm and wrote the most negative verdict it has by
default.

v0.65.0 fixed exactly this in the positive direction, after an audit found 28
fabricated `self-proven` credits: an advance nobody can attribute credits
nothing. The negative arm was left standing. The 2026-09-17 log review found
what it cost — at the 07:11 boot 24 nodes were booked `unheard`, and all 24
were classified `echo-only` at their very next sweep. Each had answered the
very probe its mark was written against.

Missing attribution is now missing attribution whichever way it would have
pointed. The honest negative stays reachable, and is still written: a node with
nothing at all on record has no attribution question to be unsure about, and a
node that spoke on its own and then went quiet past the threshold is silent on
the evidence. The log line keeps the measured silence and the threshold in both
cases, so a genuinely quiet node is not hidden behind the fix for the
fabricated ones.

4 new tests pin both fixes — including that `unheard` stays reachable in the two cases where it is true — and 7 new mutants show each guard is load-bearing. Full run: 681 killed, 0 survived, 9 equivalent.

## 0.65.0

### Fixed — the engine went blind after a Z-Wave JS reload, and said nothing

Home Assistant binds each node-statistics subscription to the `Node` objects of
the driver loaded at the time. When the `zwave_js` config entry reloads — a
driver restart, an add-on update, a manual integration reload — those objects are
replaced and every subscription is orphaned, silently: no error, no close, and
the WebSocket stays up. The add-on rebuilt its feeds only on a socket
reconnect, so nothing rebuilt them, and `statsSubscribed` stayed true with all
38 node feeds still on the books.

A 23-hour audit of the live mesh caught it: the driver restarted 9 minutes into
the window and the evidence engine was blind for the remaining 22 h 48 m. Every
detector starved, the one episode that opened closed `unverifiable` after
spending ten verification probes the mesh answered and the store never saw, and
the baselines and ledger took in nothing. Auto-ping kept working — it judges
probes from the driver's own WebSocket — so the add-on logged healthy-looking
verdicts throughout, and `binary_sensor.zwave_tui_degraded` read `off`.

Three changes. A config-entry reload is now latched and the feeds are rebuilt on
the first roster poll that succeeds afterwards, releasing the orphaned
subscriptions first and keeping the cached counters. A watchdog rebuilds them
regardless if no statistics event arrives from the mesh — any node or the
controller — for ten minutes while the socket is live, so a cause nobody has seen
yet ends the same way. And a silent feed now raises the degraded sensor, with the
measured silence in its reason: absence had been reading as success in the one
place an operator looks.

The rebuild itself needed two guards it did not ship with. It now stands aside
while a rebuild is already in flight, instead of clearing the flag that says who
owns the connection and starting a second run beside the first — two runs at one
connection each read the other as current, so neither stands down, and every
feed doubles on a socket that never closed. And the reload it is repairing is
consumed by the re-arm that actually runs: a second reload arriving inside the
throttle window used to spend the latch on a call that did nothing, leaving
those feeds orphaned with no repair scheduled at all. The rebuild also retains
the two whole-house activity subscriptions it creates, which a config-entry
reload does NOT orphan — without that, every re-arm left a live `state_changed`
fanout behind and logged each lock, switch and sensor transition one more time.

One more fabrication the rebuild would otherwise have caused: zwave-js keeps node
statistics in memory only, so the driver that comes back starts every counter at
zero, and the cached counters the re-arm deliberately keeps are the previous
driver's. Read as movement, that replay stamped "heard just now" on the whole
roster at once — including the nodes the new driver could not reach. A counter
that went backwards is now read as what it is, a new driver, and the node keeps
its real `lastSeen`.

### Fixed — the driver's own restart pings were credited to the mesh

zwave-js pings every node as it comes up, which advances each node's `lastSeen`
within seconds. The liveness sweep read that as the node speaking on its own and
recorded a `self-proven` credit — 28 of them across two driver restarts in the
audit window, into a counter that is persisted, never decays, and is shown on the
node dossier beside the answered/asked ratio. It is the same fabrication v0.40.2
removed for the add-on's own boot, from a source that release did not cover.

A `lastSeen` that lands inside the driver-restart burst is now classed
`attribution-unknown`, which credits nothing and says so. The window is bounded
(two minutes), so a restart cannot suppress self-proof indefinitely.

It is anchored on two signals rather than one, because the obvious anchor is
missing exactly when it is needed. Keying only on the add-on's own driver-WebSocket
handshake would have caught 3 of those 28 credits: the second restart took the
driver-WebSocket down with it and the reconnect never completed, so the stamp was
22 hours stale while the other 25 were booked. The config-entry reload is the
teardown half of the same restart, is seen on the Home Assistant socket, and
lands seconds before the driver's ping burst — so the later of the two anchors
the window.

### Fixed — the sweep probed straight through the controller's nightly blackout

The nightly NVM backup turns the controller's receiver off for about ten seconds
and soft-resets it. A frame sent across that window cannot be acknowledged, and
one unacknowledged sweep frame is enough for the driver to mark a node Dead —
which this engine would then report, remediate and count as a miss. On both
nights of the audit the backup happened to fall inside an idle stretch of the
sweep cycle, so it was exposure rather than an observed failure.

The add-on now reads the controller's `Turning RF off` and `Turning RF on` from
the driver log stream it already subscribes to, suppresses every probe lane while
the radio is down, and drops probes that were already in flight without booking
them as misses. The reading expires after two minutes, on a dark log lane, and on
any reconnect: a hold that cannot be refreshed must not become a stuck switch.

### Also in this release

- The manual records that three battery nodes have no liveness coverage from
  either the driver or this add-on, with the cadence data that makes a watch for
  them cheap to build. Their measured jitter is percent-scale, not the tenth of a
  percent first recorded, so the manual now says which kind of watch that data
  supports — one keyed on a missed slot, not on the period's jitter.
- The manual is corrected on three points where it claimed more than the code
  does: the feed watchdog measures node *or* controller silence; the RF-off
  reading expires two minutes after the controller last reported the radio down,
  each report refreshing it; and the in-flight probe drop covers the ticks that
  land inside a blackout, not a probe launched just before one.

26 new tests pin these fixes — including the double-subscribe races the review of this release reproduced — and 38 new mutants show each guard is load-bearing. Full run: 674 killed, 0 survived, 9 equivalent.

## 0.64.7

### Fixed — documentation that no longer matched the add-on

A read of every tracked document against the code and the published v0.64.6
release found text, figures and screenshots that no longer described the add-on.
No runtime behaviour changes in this release.

- **Engine status sensor.** `sensor.zwave_tui_engine` can also read
  `awaiting-identity-decision` and `no-auto-ping`; the README and the manual
  listed three of its five states. `no-auto-ping` is what a default install
  shows.
- **Auto-ping give-up.** At the default 3 attempts only the 10- and 30-minute
  waits run, so the ladder gives up about 50 minutes after death; the README
  implied all three waits.
- **Response timeouts (corrects 0.64.6).** `timeoutResponse` counts any
  acknowledged command that expects a reply: a Get, a Set sent with
  Supervision, or the nonce Get an S0 or S2 send issues first when it holds no
  usable nonce, in which case the command itself is never sent. That is traced
  in the zwave-js 15.27.1 source; the nonce case is not reproduced. The manual,
  RESEARCH and four code comments described it as Get-only, and DESIGN left the
  question open. zwave-js increments it once the report timeout plus the
  command's round-trip time has passed since the acknowledgement, not one report
  timeout after it; the 0.64.6 entry below is corrected in place.
- **Rate fallback.** The manual now measures the 30-second rule from the
  previous counted reading, and describes the statistics settle delay as one
  tick at most rather than a guarantee; the 0.64.6 entry below, which said the
  delay guaranteed it, is corrected in place.
- **Premature responses (corrects 0.64.6).** Only a send cut short by the
  node's S0 nonce report or S2 SOS nonce report reaches `commandsDroppedTX` and
  rewrites the route rate. Any other premature response, such as a Get's report
  or a Supervision Report arriving before the acknowledgement, ends the
  transaction before either happens; every premature response in the reference
  mesh's saved logs was of that kind. The 0.64.6 notes, the manual, three code
  comments and the rate-fallback tests' comments said any premature response
  did both; the 0.64.6 entry below is corrected in place. The detector's rule,
  that a reading needs an acknowledged transmission, was already right. On the
  same source reading, RESEARCH now notes that a jammed channel never reaches
  `commandsDroppedTX`.
- **Driver refusals.** The manual still said a failed action never reaches the
  outcome ledger and that `refused-misdiagnosis` is never detected. Since 0.43.1
  a driver refusal of `removeFailed` is recorded against `ghost-suspect` only,
  and yields that verdict.
- **Release and CI.** The manual's release chapter described a source build and
  manual tagging. It now describes the five workflows, the prebuilt GHCR images
  and the automatic tag-and-publish relay, and says the CI and CodeQL checks run
  on pushes to and pull requests into `main`.
- **Reference tables.** The manual cites code by function name instead of line
  numbers, which had drifted by hundreds of lines, and its `Episode` shape,
  ledger key list and threshold table list the fields and constants the code
  has. The `s2-desync` recency window is 5 minutes (`DWELL_MS`), not 10.
- **Statistics event key.** The manual, RESEARCH, a code comment and a test
  comment said Home Assistant's first statistics event after subscribing carries
  `nodeId`. That held through Home Assistant 2026.8.3; from 2026.9.0 every
  event carries `node_id`. The add-on accepts both.
- **Screenshots.** The screenshot generator crashed on a mock that no longer
  matched the interference screen's data, hidden by a type cast that is now
  gone. Every screenshot is regenerated from the current screens. The Overview
  shot now lists worst health first, as its caption says; the Controller and
  Interference shots are tall enough to show the network-health roll-up and the
  noise-peak chart; and the Interference shot's correlated-degradation line
  comes from the detector itself instead of a hand-written all-clear.
- **Performance.** Each measured section of `PERFORMANCE.md` states when it was
  measured, as a version, a date or both, where one "measured at" line had
  covered figures taken as late as v0.64.6. The mutation harness's cost is no
  longer attributed to `tsx` re-transpiling TypeScript on every run, as that
  document, the README and the 0.64.0 notes said: the harness times each
  targeted test run whole, so how its time splits between transpiling, module
  loading and running the tests is not measured. The 0.64.0 entry below is
  corrected in place. The `rtt-degraded` efficacy bar is about 89 % (an 84 %
  control arm plus the 0.05 minimum effect), not 87 %, and of the 9 full-suite
  fallbacks, 8 are the equivalent mutants and the ninth names a test file that
  does not exist.
- **README.** The detector list includes node down and the quiet node. It no
  longer says every detector clears once its burst ends: that holds for the
  detectors that count events, while a rate fallback holds until a 100 kbit/s
  reading or a reading on a different route, which can be hours. "Read-only by
  default" now says the add-on still publishes its conclusions as Home Assistant
  states, and the test and mutant headline names the release run it was
  measured on.
- **Spanish translation.** Three auto-ping option descriptions carry the
  v0.64.4 wording the English already had.

### Also in this release

- `package-lock.json` did not follow the version: no release after 0.43.0
  shipped a lock whose version matched `package.json`, and 0.64.6 shipped with
  one that read 0.63.5. `release.yml` now bumps the lock's two version fields
  with the others; contract tests keep both equal to `package.json` and check
  that `release.yml` bumps and stages the lock.
- Published images carry `org.opencontainers.image.version`.
- `apparmor.txt` and `.gitignore` comments no longer describe SQLite storage the
  add-on does not use.
- The README, DESIGN and the mutation harness's failure message count
  `AMBIGUOUS` and `RELABEL` as failures. DESIGN documents what `fresh` means
  since 0.64.6 and the statistics settle delay. The `config.yaml` comment on
  `image:` says the contract test pins the package name, not the whole
  reference. Two workflow and repository comments date the end of on-device
  builds to v0.29.4.

One new test keeps `package-lock.json` at the `package.json` version, for 1 160 tests in all. The mutation harness holds the same 645 mutants; full run: 637 killed, 0 survived, 8 equivalent.

## 0.64.6

### Fixed — a brief symptom was blamed on the node's reporting rate

An unverifiable episode whose degraded window never reached its evidence floor
closes as one of two things: `transient` (the state ended before it could be
measured) or `undersampled` (it lasted long enough, and the node still reported
too rarely). The split measured the episode from open to resolve. Resolution
waits out a 10-minute confirmation window, so every episode measured at least ten
minutes, `transient` could never be assigned, and every brief blink closed as
"this node reports too rarely to reach the floor, whatever the duration". In about
50 hours of live log, 6 of 6 such closures were tagged `undersampled`, all on
listening nodes; in each, the symptom first went absent within about two minutes
of the verification burst starting.

The split now measures how long the symptom was live: from its dwell start (the
first breaching reading) to the first tick it was seen absent, against the dwell
plus `UNDERSAMPLED_AFTER_MS` (10 minutes in all). Anchoring at the dwell start rather
than at the episode's open tick keeps the case `undersampled` exists for — one
reading that ages out of the 10-minute lookback on a node that answers only its
two-hourly sweep — on the right side of the boundary whatever the tick timing.
A starved `quiet-node` closure is always `undersampled`: its breach is silence, so
its before-window cannot reach the floor at any duration, and a live-span label
would only record how quickly the verification probe was answered.

The transient and undersampled tallies persisted before this release were split
under the old rule, and closed episodes are not kept, so they cannot be re-split.
A ledger written before 0.64.6 restores everything else, resets both tallies to 0,
logs the discarded totals, and puts a notice in the TUI's Log — at start-up, and
after an identity keep or resume that reloads the ledger. Both tallies are
display-only; no arm, planner or alarm reads them.

### Fixed — a response timeout was recorded as hearing from the node

Home Assistant's node statistics carry no `lastSeen`, so the add-on stamps the
arrival of a statistics event in which a counter moved, and auto-ping reads that
stamp as a probe's answer. `timeoutResponse` moves when the node was not heard: it
counts a command that expects a reply (a Get, a supervised Set, or a secure send's
nonce Get) that the node acknowledged but never answered, and zwave-js increments
it once the report timeout plus the command's round-trip time has passed since
the acknowledgement (about 1.1 s on the reference mesh), in its own statistics
event. The stamp therefore landed at the moment the node went silent, so a failed
probe could have been credited as answered and a sweep kill could have lost its
dwell exemption.

The stamp now moves only on `commandsTX`, `commandsRX` and `commandsDroppedRX` —
the zwave-js increments that sit beside the driver's own `lastSeen` update (a send
the node acknowledged, or a frame received from it). The counters are still
recorded and displayed; an interval whose only movement is a timeout or a dropped
send no longer counts as a fresh observation for RTT/RSSI or toward an
after-window's liveness floor. `commandsDroppedTX` is removed defensively: on the
running driver (zwave-js 15.27.1) a plain NoAck throws before that counter's only
increment, which runs only after a send was cut short because the node's S0 nonce
report or S2 SOS nonce report arrived before the acknowledgement — when the node
was just heard.

### Fixed — one retried frame raised a rate fallback for 30 minutes

`rate-fallback` is meant to fire when the route that sustained 100 kbit/s is
persistently below it; a single-exchange retry is a named confound. zwave-js
rewrites a node's cached route rate only when a transmit report arrives, and the
evidence store copies that value onto every sample. The detector scanned 30
minutes of samples for any sub-100k value, so one retried frame matured the
symptom by itself and held it about 30 minutes after the next frame was back at
100 kbit/s. All three onsets in 15.7 hours of live log were the node's own
liveness-sweep ping going out at 40 kbit/s with 3 routing attempts; each cost 10
verification probes and booked an `improved (no action)` recovery.

The evidence store now keeps a per-route rate run folded from every sample, and
only ticks where an acknowledged transmission landed move it: a copied rate is not
a reading, and neither is a send cut short by the node's S0 nonce report or S2 SOS
nonce report, which reports NoAck yet still rewrites the rate. A reading
at 100 kbit/s proves the route and clears the run; a reading below counts once,
and only if it lands at least 30 seconds after the previous counted one, because
one exchange can produce several transmit reports seconds apart. The detector
fires on at least 2 counted readings below 100 kbit/s since the route's newest
100 kbit/s reading and clears on the next one at 100 kbit/s. A route change starts
over with no remembered capability, where the old scan remembered it for 30
minutes.

The trade: a real, sustained fallback on a node that only transmits for the
two-hourly liveness sweep now surfaces at its second slow transmission plus the
5-minute dwell — up to about two hours later — and then stays until the link
recovers, where the old scan cleared it after about 25 minutes and never raised it
again. The rate run is saved with the evidence and restored at start-up even when
the fine samples are too old to keep, so a restart does not forget a sustained
fallback. And because zwave-js publishes a transmission's counter up to 250 ms
before the rate it produced, a node whose statistics just changed is sampled on the
next 10-second tick instead, but only one tick in a row, so the run reads the
previous frame's rate only if the node's statistics change again just before that
tick, as on a node that talks continuously.

### Also in this release

0.64.5 (a manual ping dated from its launch) was released but not deployed; it
ships with this release.

Twenty-eight new tests pin the three fixes and the review corrections, and 45 new mutants in the mutation harness show each guard is load-bearing; three existing mutants were repointed to the lines they now guard. Full run: 637 killed, 0 survived, 8 equivalent.

## 0.64.5

### Fixed — a race could log an answered manual ping as unanswered

Since v0.47.0 an operator's `p` is judged like an engine probe: after a 90-second
grace the add-on checks whether the node's `lastSeen` moved past the moment the
probe went out. The moment it recorded was when Home Assistant's `button.press`
call returned, not when the ping was sent. Home Assistant's Z-Wave JS ping button
starts the ping in the background and returns without waiting, so that is
usually early enough: in five dead-ladder probes on the reference mesh, the
driver logged the revived node alive 54–197 ms after the add-on logged the probe.
But the answer and Home Assistant's reply race. When
the reply loses — a busy Home Assistant, or a node that answers in a few tens of
milliseconds — the recorded send time came after the answer. The log then said
*did NOT answer its probe* for a node that had answered, and its consecutive-miss
streak went up by one. If the node went Dead for some other reason inside the
grace, the same comparison could book that ping as the probe it died on.

No instance has been observed, because no manual ping has been: over the
50.5 hours of log reviewed for this release, Home Assistant recorded 1,081
ping-button presses, and every one was the engine's.

The action runner now reads the clock before it sends, and that launch time
travels with the outcome to the probe's pending entry — the same wall clock
`lastSeen` is compared against. The engine's own probes were never affected: each
is registered before it is sent. Like theirs, the manual send time now precedes
the transmission — by the Home Assistant round trip and the driver's queue, and
by up to 10 seconds more while the Home Assistant connection re-authenticates —
so a frame the node happens to send in that interval counts as its answer.

Nothing else moves. The persisted reply rate never counted manual pings and still
does not, and the outcome ledger records the ping exactly as before.

### Unchanged, on purpose — a manual kill still waits out the dwell

v0.64.4 lets a node knocked Dead by the add-on's own liveness sweep skip the
dwell, and kept manual pings out because their send time was too loose to pin a
death on. That reason is gone. The exclusion stays, for two others:

- No manual kill has been observed (the same 1,081 presses). The sweep exemption
  rests on five measured sweep kills.
- The exemption also stops traffic heard *before* the death from counting as
  "heard within the dwell". The give-up notice tells an operator to operate the
  device and then ping it. If that command clears the Dead flag and the add-on
  sees the node Alive before the ping, the ping makes a fresh death, and for a
  device that ignores pings but obeys commands (v0.42.0) the exemption would
  replace the Dead-but-talking notice with an immediate retry of the one frame
  it ignores.

The operator who pressed `p` is at the keyboard, and pressing it again is the
retry.

### Corrected — Home Assistant does not wait for the ping

Since v0.36 the auto-ping source and DOCS §11.12 have said Home Assistant's ping
button awaits the driver's ping. It schedules the ping and returns. The conclusion
drawn from it — a resolved service call says nothing about whether the node
answered — was right and is unchanged.

Six new tests pin the behaviour — one runs the real action runner and auto-ping
on a single clock, with the answer recorded before Home Assistant's reply
arrives — and one existing test now checks the stamp is handed on. Seven new
mutants in the mutation harness show that every hop is load-bearing, and one
existing mutant was repointed to the changed signature. Full run: 592 killed,
0 survived, 8 equivalent.

## 0.64.4

### Fixed — a node the add-on's own sweep knocked Dead was held for the full dwell

v0.64.3 stopped backdating a death the runner watched, so the ladder waited the
full dwell before its first probe. A log review two days later showed what those
deaths were. Of the six Dead flags the add-on saw outside a host reboot in 49
hours, five landed 0.26–1.74 s after its own liveness-sweep probe. The ping verb
is a single-attempt NoOp with no route exploration: on a marginal hop it fails,
the driver marks the node Dead on that frame, and the next ping reached the node
in 30–50 ms. The sixth came 26 minutes after its sweep, from a node heard inside
the dwell, and healed itself within two minutes — exactly the case the dwell
exists for.

A quiet mains node that nothing else addresses cannot heal itself, so for a sweep
kill the dwell only held the node down:

| | v0.64.2 | v0.64.3 |
|---|---|---|
| Node reads Dead | ~60 s | 11 min |
| Critical `node-down` symptom | no | yes |
| `binary_sensor.zwave_tui_degraded` | never on | on for 6 min |

About 2.5 of these a day. A node that goes Dead while a sweep probe to it is
still unanswered is now its own case:

- The probe is booked as a miss on the tick the death is seen: logged, counted in
  the miss streak and in the persisted reply rate.
- The dwell does not apply, so the ladder probes on that same tick. Traffic heard
  *before* the death no longer counts as "heard within the dwell" either — the
  failed probe is the newer evidence. Attempts, backoff and the give-up are
  unchanged.
- `deadSince` still records the observed death, so every age on screen stays
  true.
- The log states what was measured — *went Dead with our sweep probe to it
  unanswered* — rather than naming a cause.

Only the sweep earns the exemption. A verification burst keeps probing its node
every tick, so an immediate retry would hand the burst a live node to kill again,
and kill–revive–kill is enough Dead crossings for a critical `dead-flap`, whose
episode requests another burst. A manual ping's pending entry is stamped after
the Home Assistant call returns, which is too loose to pin a death on. Both still
have the unanswered probe booked as a miss when the death is seen, and both keep
the dwell. The probe nearest the death decides, so an older sweep still pending
after an ordinary lost reply lends no exemption to a verification kill. A watched
death with no unanswered probe behind it keeps the dwell too (the v0.64.3 rule),
and a node first seen Dead is still dated from `lastSeen` (v0.50.0).

"Unanswered" is the answer judgment's own test, applied early: the node has not
been heard since the probe went out. A probe it answered before dying did not
kill it, and stays pending for the ordinary judgment.

### Fixed — the probe that killed a node was counted as answered

Booking the miss at the death, rather than at the 90-second answer grace, also
closes a counting error present from v0.50.0 to v0.64.2. The ladder's retry
revived the node inside the grace, `lastSeen` advanced past the sweep probe's
send time, and the probe that had knocked the node Dead was booked **answered**.
Those credits land on exactly the weakest nodes: in one 49-hour window the mesh's
weakest outlet was credited 25 of 25 sweeps where it had answered about 22.
v0.64.3 booked these honestly only by accident, because its dwell outlasted the
grace. One residual remains: a death that heals within a single 60-second tick is
never seen, so its probe can still be credited.

The persisted counters are not rewritten. NODE DETAIL instead carries a second
caveat under **Probes** — *before v0.64.4 a sweep that knocked the node Dead could
count as answered* — gated on a new store stamp, `creditEpoch`, which follows the
`laneEpoch` rules: stamped on the first save after the upgrade, read back rather
than re-taken on reload, and absent keeps the caveat. The two caveats retire
independently, and both fit the 60-column console floor.

### Changed — a node already Dead at start-up no longer waits out the boot window

Auto-ping stayed silent for five minutes of wall clock after start. The window's
stated hazard — every node reads Dead until the first roster poll lands — is what
`ready()` already measures. After a host reboot, a mains outlet that missed the
driver's single start-up NoOp kept its light and switch unavailable in Home
Assistant until the ladder's first probe at start + 5 min exactly, about three
minutes after the roster was in. That probe revived it in 104 ms.

The dead-node ladder now acts as soon as the roster is ready. Rebuild, capability
data, storm and the dwell still gate it, and inside the window those gates still
report `boot-window`, so no start-up `degraded` and no storm warning is released
with it. The driver link is still required, because `isListening` comes only from
its flag dump. The liveness sweep and the verification probes still wait out the
whole window. While the ladder acts inside it, the decision trace reads
`suppressed: boot-window (dead ladder open, probing N)`. The trade: a restart loop
no longer rate-limits the ladder, which can probe each quiet Dead node once per
start, no sooner than the first tick 60 s in.

### Corrected — the 0.64.3 notes overstated the harm they fixed

The 0.64.3 entry says each early ladder ping "still spent one of the node's three
attempts". It did not: `trackEpisodes` clears `attempts` on the tick a node reads
anything but Dead, so a node that answered the first attempt had its whole budget
back. The measurable effect of the old behaviour was the false answered credits
described above.

Nineteen tests pin the behaviour. 28 new mutants in the mutation harness show that each guard is load-bearing, and four existing mutants were repointed to the lines they now guard. Full run: 585 killed, 0 survived, 8 equivalent.

## 0.64.3

### Fixed — a node the runner watched die got no dwell at all

Auto-ping waits a configured dwell (`auto_ping_after_min`, default 10) before it
spends a remediation attempt on a Dead node, so a node that recovers by itself
is left alone. That dwell did not run for a node the add-on **watched** die. On
the live mesh, that was every death.

v0.50.0 dates a newly-seen Dead from the driver's `lastSeen`, so a node already
down at start-up is not credited with a fresh outage on every deploy. That is
right only when the add-on did not see the node alive. For a node it did,
`lastSeen` is just the last time the node spoke. The liveness sweep runs every
two hours, so for a healthy node that was about two hours earlier. When a sweep
ping missed and the driver marked the node Dead, the death was dated two hours in
the past. The 10-minute dwell read as long expired, and the ladder pinged 60
seconds later.

Measured over 50 hours of add-on log: all six "Dead past the dwell" ladder pings
fired one 60-second tick after the sweep ping that caused the death (nodes 30, 50
and 57). All six nodes answered the first attempt and no Home Assistant entity
went unavailable, so the harm was small. Each ping still spent one of the node's
three attempts, inside the window the dwell exists to keep clear.

The runner now remembers which nodes it has seen `Alive` during this run:

- A death it watched is dated from when it happened.
- A node first seen Dead is still dated from `lastSeen`, exactly as before.
- Only `Alive` counts. `trackEpisodes` runs whether or not the roster is ready,
  and `Unknown` is not evidence a node was up.
- The mark is dropped when a node leaves the roster, so a re-included device
  reusing the node id starts as a first sighting.

Four tests pin the behaviour, and three new mutants in the mutation harness show
that each guard is load-bearing.

## 0.64.2

### Fixed — the CONFIRM modal was cutting descriptions mid-sentence

`centeredNotice` → `center()` falls to a **blind `truncate`** at `len >= width`
(`ansi.ts:194`). `impactNote` has always been word-wrapped; `desc` went in as a
single line. At the 60-column floor that silently cut **six of the ten catalog
descriptions** — on the CONFIRM screen, the one place the operator is deciding
whether to run something destructive. At 80 columns two sat at 73 against a
74-column ceiling, one character from the same fate.

Three of the six were pre-existing (`refreshValues`, `reInterview`, `healNode`);
three arrived with v0.64.0's identity actions. `desc` is now wrapped exactly as
`impactNote` is, and a test sweeps every catalog entry across the whole clamped
width envelope (60 … 200) asserting the final word survives — with the note
checked alongside it as a positive control.

### Fixed — the identity-kind list was in four places and one was stale

v0.64.0 added `identityResume` and updated three of them. The menu footer kept
its two-kind test, so hovering RESUME in a read-only install read
`⏎ locked · enable write_actions_enabled to unlock` **over a row Enter actually
activates** — the exact defect the footer fix existed to remove, reintroduced by
a third kind that fix could not see.

There is now one `isIdentityKind` **type predicate**, used by the menu gate, the
session dispatch, the read-only exemption and the footer. Being a type predicate
rather than a boolean is load-bearing: `!isIdentityKind(k)` narrows to
`ActionKind`, so the compiler keeps checking the union instead of a cast
silencing it. The footer test now asserts **all three** rows rather than the
first, and a mutant drops RESUME from the predicate to prove it.

### Changed — the menu row description sheds words instead of clipping letters

`menuRow` ended in `truncate(note, textW)`. That column is prose, and the repo's
own rule since v0.51.0 is whole-token shedding for fields and `clipWords` for
sentences. It now uses `clipWords`.

### Note on how these were found

All three are the same defect class — **a budget enforced by a blind `truncate`
with no marker** — and none was found by looking at the screen. The label came
from a string survey, the predicate hole from the mutation harness finding a
gap in the guard written for the previous fix, and the modal from an adversarial
review of a *Spanish translation proposal*, which measured the English render
path and found six live truncations.

## 0.64.1

### Fixed — v0.64.0 shipped a menu label that renders cut mid-word

`screens/actionsMenu.ts` lays action rows out against a 28-column label cell and
pads with `padEnd`, which falls through to a **blind `truncate`** — no ellipsis,
no whole-token shed. Two of the three identity labels overran it, and one badly:

    'Mesh identity: RESUME this controller's learning'  (48)
      -> rendered as  'Mesh identity: RESUME this c'

It survived the v0.64.0 live check because **that row only renders while a
decision is pending**: the deployed instance is healthy, so the one mangled row
was structurally unreachable at the moment it was verified. Verifying a
conditional surface only exercises the branch that happens to be live.

Labels are now `Identity: KEEP learning` / `Identity: RESUME archived` /
`Identity: START FRESH`, all inside the budget.

The fix that matters is the guard: `MENU_LABEL_W` is exported and
`actionsCatalog.test.ts` checks every catalog label against it, plus the
entity-control rows the budget was originally sized for. It also **pins the
width itself** — without that the check is relative to the constant, so
"fixing" an over-long label by widening the column passes vacuously, and that is
the worse fix since the column is the grid every impact badge aligns to. The
mutation harness found that hole in the first version of the guard, which is
also why the mutant now names `sessionActions` as a catcher.

### Changed — every table in the docs sorts for lookup

Rows sort naturally by their first column, or newest-first where a date column
exists. Eight tables keep their order, each for a stated reason: the harness
phase table (execution order plus a total row), the cold-start milestones
(chronological), the numbered screen/boot-stage tables (the number IS the key),
the `NodeStatus` enum, and the loop table (ordered by cadence).

Three pre-existing rows were silently dropping content to an unescaped `|` —
including `Source | … · Tests | 18 614 lines` in PERFORMANCE.md §3, where the
test line-count was not rendering at all.

### Added — PERFORMANCE.md now describes the mesh, not only the add-on

New §4a and §4b, read live at 200×70 so nothing sheds, as distributions rather
than a roster (a public document should not carry a floor plan):

- **§4a**: 39 nodes, 38 alive; grades A 32 / B 6, mean 96; 24 direct / 14
  routed; hops 24/11/2/1; SNR margin min 10 · p50 29 · max 61 dB; 32 nodes at
  100 kbit, 5 at 40 k, 1 at 9.6 k. A first parse that disagreed with the
  screen's own `24 DIRECT` header was discarded, and the document says so.
- **§4b**: controller frames 7 008 TX / 10 180 RX at **0.10 %** lifetime error,
  all per-hour fault rates flat zero; noise floor −98/−99/−99 dBm on ch0–ch2 but
  **−87 dBm on ch3** — ~11 dB hotter, persistently. Not a fault and it arms no
  detector, but it is a standing asymmetry, so a node that later degrades on ch3
  has a candidate explanation waiting.

§8 gained the three release rows it had been missing (v0.63.6 → v0.64.0).

## 0.64.0

### Added — learned state is bound to the controller that taught it, and a change is ASKED

Three stores persist what the engine has learned — the outcome ledger, the
per-node baselines and the history rings — and all three were keyed by numeric
node id and nothing else. Swap the stick and node 23 is a different device in a
different room while the file still says "node 23". Only `evidenceStore` carried
an identity.

There *was* a mesh-identity guard in `zwaveData`, but it is gated on
`lastHomeId != null && homeId !== lastHomeId`, and `lastHomeId` is in-memory
only — null at every boot. So a swap while the add-on was RUNNING wiped all
three, and a swap while it was STOPPED (or any restart afterwards) adopted them
unvalidated. The second is the likelier one: power down, swap, power up.

**Nothing is deleted, and nothing is decided for you.** On a mismatch each store
parks: memory wiped so the engine cannot serve advice learned on other hardware,
saves latched off so no flush overwrites the file, and the operator asked. Three
answers, offered as mesh-wide rows on the Controller screen's menu (`3` then
`A`), gated to the pending decision and each behind the typed CONFIRM:

- **Keep existing learning** — adopt it under the new id. Correct for an NVM
  backup restored onto replacement hardware: physically the same mesh, new home
  id, so the learning is not stale but exactly right.
- **Resume this controller's learning** — offered when this controller has an
  archive from a previous stint. Parks what is live, restores its own.
- **Start fresh** — parks the live file and begins again.

"Parks" means a rename: `/data/outcomes.json` → `.home-<id>.json`, then `.2`,
`.3`. `archivePathFor` walks a counter to a free name, so an archive is never a
rename target and parking can only ADD a file — the tempting
one-sidecar-per-home design looks identical until the second swap back, which
renames over the older, richer archive. If an archive cannot be written the
decision returns false and stays pending: memory stays wiped (engine safe) and
the file stays put (nothing lost). Wiping anyway would be a purge with a
warning label.

### Fixed — five defects an adversarial review of the first design found

- **The tag was read after gates that reject the payload.** Every one of these
  `load()`s has early returns older than this feature — history on a 1 h age
  gate, baselines on a 30-day one, outcomes on a silent `v !== 1`. On the exact
  scenario the tag exists for (powered down, swapped, powered up an hour later)
  the file is age-rejected, the tag reads null, no conflict is found, and the
  next flush overwrites the previous network's file. The tag is now read from
  the raw parsed object before any gate: loading data and identifying data are
  separate questions.
- **A returning stick with nothing live was invisible.** Swap A→B, never save on
  B, swap back to A: `loadedHomeId` is null, so a conflict-only test finds
  nothing and A's own archive is never offered. The trigger is now "the live
  state is not already this controller's", which covers both cases.
- **Binding ran after the legacy wipe branch**, which calls `outcomes.reset();
  outcomes.save()` — writing the empty ledger through to disk. Archiving
  afterwards would have preserved an already-emptied file. Hoisting it then
  broke v0.44.0's "in-flight episodes are COUNTED, not dropped silently", since
  binding resets the ledger before the count is taken; the count moved with the
  wipe.
- **`identityPending` as an optional field hid a dead feature.** The compiler
  accepted a `buildMenu` call site that never passed it — rows unreachable,
  every test green. The v0.33 dead-`M`-key shape exactly. Required now, which
  also surfaced both production bridges in `dataProvider.ts`.
- **The menu footer read "⏎ locked · enable write_actions_enabled to unlock"
  over rows that are pressable.** `write_actions_enabled` gates MESH mutations;
  this decision touches only the add-on's own `/data`, so it is answerable in
  read-only — otherwise a read-only monitor that swapped a stick is held
  forever with `degraded` latched on and no way out. The footer now tracks the
  row under the cursor.

### Added — Latin American Spanish, and a guard that makes it stay correct

`translations/es-419.yaml` (`es-419` is HA's code for Latin American Spanish;
plain `es` is Peninsular). All 18 option keys, order matching `en.yaml`.

A wrong key here fails **silently**: HA renders the raw key as the field label,
with no warning, in one language only. So `test/translations.test.ts` enforces
parity against `config.yaml` for every translation file present, checks each
option has a non-empty name and description, pins the literals an operator must
type or match (CONFIRM, `margin`, `dbm`, the WS URLs), and enforces the
no-nesting rule `en.yaml` previously only described in prose. The guard was
verified by injecting the realistic mistake — `auth_idle_lock_min` →
`auth_idle_lock_mins` — and confirming it fails.

### Measured — the two open performance questions are closed

`PERFORMANCE.md` §3 and the new §5a. Both had been flagged as unmeasured rather
than guessed at; measuring overturned one standing assumption.

- **Harness phase profile** (`--profile`, under `/usr/bin/time -l`): targeted
  test runs are **70 %** of the 821 s, at 1.02 s each across 558 invocations.
  **"Startup-bound" is refuted**: sys is 78 s (9.5 %) and the directly measured
  spawn floor is 83.3 s (10.2 %), while user is 689 s (84 %); two consecutive
  runs agreed to within half a point. The harness times each targeted run
  whole, so how that time splits between transpiling, module loading and
  running the tests is not measured; the lever is the test runs themselves, not
  spawning less.
- **Per-session bandwidth**: 4.96 KB/s at 80×24, 17.22 KB/s at 200×60. The
  200×60 figure confirms what the document already carried; the withdrawn
  "0 KB/s at 80×24" is refuted. Its cause is now understood and recorded — a
  quiet-detection heuristic that never fires against a 1 Hz whole-frame redraw,
  reported as a measured absence. Max is exactly 2× median at both sizes, and a
  clock-aligned run reads 4994 B/s with zero variance: this is not a rate, it is
  `frame_bytes × 1 Hz` (`telnet/server.ts:419`). `scripts/bw-probe.mjs` is
  committed so it can be re-run.

### Housekeeping

Seven kill-fast mapping misses harvested from the harness's own report (each one
costs a ~12 s full-suite fallback), and a copy-pasted path-splitting helper
deduplicated into `splitStem` — the harness found that as an `AMBIGUOUS(2)`
anchor, which is duplication showing up as a testing problem.

## 0.63.7

### Fixed — the security policy claimed a guarantee the code does not make

`SECURITY.md` is the one document a reader consults *instead of* auditing the
code, so a claim there that is stronger than the mechanism behind it is worse
than no claim at all. Six such claims had accumulated across `SECURITY.md` and
`DOCS.md`, each true when written and left standing while a later release added
an exception. No code changed in this release — the code was already correct;
the documents describing it were not.

- **"There is no automatic-remediation path in the shipped build" — false since
  v0.30.** Auto-ping is exactly that path. It is double-gated
  (`auto_ping_enabled` defaults off *and* it independently obeys
  `write_actions_enabled`, `index.ts:121`), and `config.yaml` has said so at the
  option itself the whole time — "the ONLY thing the engine does without a human
  pressing a key". A ping transmits, and `SECURITY.md` lists ping among the
  mutating mesh actions, so the policy contradicted its own list. It now names
  auto-ping as a genuine autonomous write and states its bounds — the double
  gate, mains-only, the attempt cap and backoff, and the storm / rebuild /
  restart suppressors — rather than denying the path exists. A reviewer who
  believed "it never executes" would have skipped auditing the one path most
  worth auditing.
- **The driver-WebSocket allowlist is four commands, not two.** The v0.26 log
  pair (`start_listening_logs` / `stop_listening_logs`) joined
  `set_api_schema` / `start_listening`. `DOCS.md` carried the worse form of this
  error — a *quoted code literal* showing the two-entry array. Both are
  corrected, and both now record that none of the four transmits over RF. Also
  now stated where a security reader will find it: zwave-js-server's log
  forwarder is a single global transport whose first subscriber's filter applies
  to every other client, which is why this client subscribes with **no filter**
  rather than narrowing a stream the operator's own log viewer shares.
- **Home-id binding covers the evidence envelope, not "learned state".**
  `bindHomeId` reaches `evidenceStore` alone; the outcome ledger, the per-node
  baselines and the history series persist as separate `/data` files with no
  home-id tag. After a controller swap they are stale rather than purged. The
  policy said both were bound.
- **The outcome ledger's action arm is no longer operator-only.** `DOCS.md` §M5
  described an arm populated solely by type-CONFIRM actions. Since v0.30 the
  auto-ping *remediation* lane runs through the same runner with `learn: true`
  and `origin: 'engine'` (`zwaveActions.ts:240`). The distinction that is still
  exact is per-lane rather than per-actor: the remediation ping teaches the
  ledger, while the sweep and verification *measurement* lanes pass
  `learn: false` (v0.38.1) so instrumentation never scores itself.

`README.md` needed no change — it already carved out auto-ping as "the one
autonomous write" in three places, which is how the contradiction was visible at
all.

## 0.63.6 — 2026-09-06

**The README's own summary contradicted the document it links to.**

The performance blurb added in v0.63.2 quoted *"the slowest screen redraw is
249 µs"* and *"93 MB resident"*. Both figures were corrected in v0.63.4 — the
render number was understated 3.5× by a benchmark that reused one mutable
fixture, and the memory figure is the whole container rather than the server's
own RSS — but the README was not updated with them. So the summary asserted
numbers the detail three clicks away already retracted.

That is precisely the fleet-verdict defect this project spent v0.52.0 and
v0.60.0 removing from the screens, reproduced in the documentation. Fixed, and
each headline is now stated as narrowly as it was actually measured.

Also: `fastify` 5.12.1 → 5.12.3 and `tsx` 4.23.12 → 4.23.13, both patch. Full
harness re-run after the bump because Fastify carries the HTTP surface —
533 killed, 0 survived. `@types/node` stays pinned at `^22` on purpose: the
container installs Node 22, and typing against 26 would let code compile against
APIs absent at runtime.

1061 tests, 541 mutants (0 survived, 0 missing, 0 ambiguous, 0 invalid).

## 0.63.5 — 2026-09-06

**Two of the open performance questions answered; the rest triaged rather than
carried.**

v0.63.4 left ten items under *Not measured*. A list that long reads as pending
work, so each was put to one test: **would the number change a decision?**

Two could have, and were measured:

- **The interference fold's miss path** — the one render cost with a plausible
  operator-visible effect, since `data.interference()` is a 10-second TTL memo
  whose own comment says the fold "must NOT run per render frame". Measured
  against a realistic set (38 nodes × 672 half-hour buckets + the controller
  ring, 26 208 total): **0.87 ms per miss**, i.e. one frame in ten paying
  **0.09 %** of the budget. The memo is justified caution, not a live hazard.
- **Time to a genuinely useful frame** — the number an operator experiences
  after a restart. It arrives at the **same moment** telnet starts accepting:
  the persisted stores restore before the listener opens, so the add-on never
  serves a half-ready screen.

The remaining eight are now split three ways: **two worth measuring if the cost
is ever felt** (where the harness's 836 s goes — the one item with a real
recurring cost; and per-session bandwidth, to correct a withdrawn claim), **five
deliberately not measured** because 412 µs against a 1 000 ms budget, 93 MB
against 7 952 MB, and a sub-5 KB store do not change anything, and **one that was
never a gap at all** — the 22/38 rtt baseline ceiling is measured and understood,
and listing it implied open work that does not exist.

1061 tests, 541 mutants (0 survived, 0 missing, 0 ambiguous, 0 invalid).

## 0.63.4 — 2026-09-06

**PERFORMANCE.md, substantially corrected after an adversarial audit of its own
numbers.**

The document shipped in v0.63.3 claimed every figure was measured. A six-lens
audit against the source found that several measured something other than what
they claimed, and it was right. Corrections, all verified:

- **Render figures were understated up to 3.5×.** The benchmark reused one
  `ViewState` across all 500 iterations — but the draw path is *not* pure
  (`renderOverview` writes `view.scroll`, `renderLog` writes `view.logCursor`),
  so iterations 2–500 took the already-converged path. Re-measured with a fresh
  state per iteration: Overview at 80×24 is **385 µs**, not 109 µs. Worst case
  is now 412 µs (Overview at 80×60) — still 0.04 % of the frame budget, but the
  earlier number was not what it said it was.
- **Interference and Controller are withdrawn from the table.** Both are
  dominated by `data.interference()`, a 10-second TTL memo whose own comment says
  the fold "must NOT run per render frame". The benchmark's provider is a stub,
  so those figures measured neither the memo nor the fold.
- **Two cold-start figures retracted.** The first polled `last_changed` (advances
  only on a value change); the correction polled `last_updated` — but Home
  Assistant drops a byte-identical republish, so that does not advance either.
  Both described the polling method, not the add-on.
- **The 0 KB/s bandwidth row retracted, along with its explanation.** It was
  attributed to the masthead shedding its clock at 80 columns. The repo's own
  test asserts the opposite (`chrome.test.ts:172`, *"80 cols keeps the clock"*).
  The reading is unexplained, so it is withdrawn rather than published with a
  story attached.
- **§1 and §3 scoped to what the samples support.** 93.2 MB is the whole
  container (`npm` + `tsx` + node), not the server's RSS; 0.02 % CPU is one
  instantaneous sample. The "startup-bound, not CPU-bound" inference is dropped —
  it needed `sys` time that was never captured.
- **§7 grew from 4 open items to 10**, each naming the measurement that would
  settle it.

The engine section's interpretation was corrected too: the ≥2-node rule gates
the *harm* finding, not the benefit claim, and `rssi` coverage arms no detector.

1061 tests, 541 mutants (0 survived, 0 missing, 0 ambiguous, 0 invalid).

## 0.63.3 — 2026-09-06

**A performance record, measured rather than recalled.**

New `PERFORMANCE.md` — a living document of what the add-on costs to run, what
it costs to verify, and what the engine has actually learned on a live mesh.
Every figure was measured for this pass; nothing was carried over from memory or
estimated.

- **Runtime footprint:** 0.02 % CPU, 93.2 MB resident, steady state with both
  transports live.
- **Render cost:** per-screen, 500 iterations each, at 80×24 and 200×60. The
  worst case is Overview at 200×60 — **249 µs against a 1 000 ms frame budget**.
  Three screens are *faster* at the larger size, because the narrow frame does
  extra shedding work the wide one skips.
- **Verification cost:** 1 061 tests in 11.4 s; 541 mutants in 836 s wall
  against 621 s CPU — the gap is why the harness is startup-bound rather than
  CPU-bound, and why kill-fast selection earns its bookkeeping.
- **What the engine learned:** the live efficacy arms with their `n`, the
  detector-coverage ceiling, and the evidence-quality split. Both action arms
  currently read *not distinguishable* — the ledger declining to credit a ping
  that has not beaten spontaneous recovery is the system working, not a gap.
- **§6 lists what is NOT measured** — cold-start time, on-disk store size,
  render cost under symptom load, throughput limits — rather than filling those
  rows with plausible numbers. Same rule the screens keep.

The printable manual now carries it between SECURITY and DOCS, so each release's
`.docx`/`.pdf` snapshots the figures measured at that version.

1061 tests, 541 mutants (0 survived, 0 missing, 0 ambiguous, 0 invalid).

## 0.63.2 — 2026-09-05

**Documentation caught up with sixteen releases.**

No behaviour change. The docs had drifted from the code in ways that mattered
to a reader:

- **README claimed eight screens.** There are nine — ENGINE shipped in v0.41.0
  and was never added to the table, and the key hint still said `1`–`8`.
- **README described two front doors.** There are three: telnet, the sidebar
  console, and — since v0.57.0 — the Home Assistant entities and enriched
  `/api/health` that let something other than a person act on what the engine
  concludes. That surface had no README section at all; it now has one, with the
  entity table and a worked automation.
- **DESIGN.md said no container image is published.** It is: `config.yaml`
  declares `image: ghcr.io/<owner>/{arch}-zwave-tui` and `publish-release.yml`
  pushes multi-arch on every tag, which is why installs pull rather than build.
  The milestone table also stopped at M7 (v0.18); everything since is grouped by
  what each run *proved* rather than listed release by release.
- **SECURITY.md** now records the refused-socket reclaim (a descriptor leak on
  the branch whose job is to shed load) and states plainly what the add-on
  writes to Home Assistant — four diagnostic states, no credentials, no device
  state, and no notification, because alerting policy belongs to the operator.
- **RESEARCH.md's honest-gaps list** carried two questions the project has since
  answered. They are marked answered with what was found, not deleted: a
  research register that quietly drops its own open questions is worth less than
  one that records how they closed.

The printable `.docx`/`.pdf` manual is assembled in CI from README + SECURITY +
DOCS, so it inherits all of the above and is reattached to this release.

1061 tests, 541 mutants (0 survived, 0 missing, 0 ambiguous, 0 invalid).

## 0.63.1 — 2026-09-05

**A disclosure that could never retire, and two fixtures the compiler was not
allowed to check.**

**The probe caveat was permanent.** DETAIL's *"lifetime tally; pre-v0.40.2
counts blend probe lanes and boot credits"* was gated on `probesAsked > 0` —
inside a branch that already requires exactly that — so it was unconditional. A
node first seen long after the upgrade carried a permanent disclosure about data
it does not contain. The store now stamps when single-lane counting began, and a
node whose counting started at or after it sheds the caveat.

Deliberately NOT a schema bump: `load` discards the entire store on a version
mismatch, and wiping weeks of live evidence to retire a caveat would be a bad
trade. The field is optional, and absent means the caveat stays — over-disclosing
is the right direction to be wrong in. `firstSeenAt` is roster-first-sight
rather than probe-counting start, so a node that existed before the upgrade but
was first probed after it also keeps it.

**Two test fixtures were typed to fictions.** `withEvidence` declared its coarse
buckets as `{ t0; samples }` — naming a `samples` field the runtime
`CoarseBucket` does not have — and `CB()` returned `Record<string, number |
null>`, which let it carry `rttMin`/`rttMax`/`dFlaps`/`dS2Resync`/`dRouteChanges`
(not in the type) while omitting `dDropTx`/`dRx`/`flaps`/`routeChanges`/`s2`
(which are). The bridge fixture in `driverWsClient.test.ts` did the same behind
an `as never`. Every test using them fed the screen an object the store never
produces, and the compiler was not allowed to say so — the v0.33 lesson, one
layer down: a cast on a fixture disables the check the fixture exists to
perform. Typing them caught two call sites immediately.

One mutant was REMOVED rather than pinned: save-time versus load-time stamping
of the epoch are both defensible, and an entry asserting one over the other
would be pinning taste as truth.

1061 tests, 541 mutants (0 survived, 0 missing, 0 ambiguous, 0 invalid).

## 0.63.0 — 2026-09-05

**Three constants that stopped matching the thing they were chosen against.**

**A truncation marker that named nothing.** At the modal 80x24 the CONTROLLER
roll-up overflows, and the marker read `…more (taller terminal shows the full
roll-up)` — it told the operator that something was missing and nothing about
what. The casualty at that size is the GRADE DISTRIBUTION, which has no other
home on this screen. The marker now names the content and points at the screen
that does carry it, degrading through whole forms rather than clipping.

**`quiet-node`'s dwell was blind to its own configuration.** `QUIET_MS` was a
hardcoded 6 h, chosen as "several times the liveness sweep's DEFAULT cadence
(120 min)". But the cadence is configurable — and on an install that lengthened
it, this detector fired before even one sweep had asked, which is precisely the
false alarm the constant exists to prevent. The dwell is now three sweeps of
the CONFIGURED cadence, floored at the old value so no existing install becomes
more trigger-happy.

**The evidence ring is capped in SAMPLES; its consumers think in TIME.** 240
samples is ~40 min at the 10 s default, comfortably more than the 30-minute S2
lookback that reads it. But the cadence follows `route_poll_interval`, and below
about 7.5 s the ring spans LESS than that window — so `windowS2` counted over a
shorter period than it believed, under-reporting resyncs with nothing saying the
horizon had shrunk. The default cap is now floored at whatever the widest
detector window needs. An explicitly configured cap is still honoured exactly:
overriding it silently would make the option a lie.

1059 tests, 539 mutants (0 survived, 0 missing, 0 ambiguous, 0 invalid).

## 0.62.0 — 2026-09-05

**Three things the engine knew and no screen could say.**

**The S2 log lane can be dark while the socket is `live`.** The driver-WS
subscription that feeds S2-desync detection can be refused by the driver, or
stopped by the storm backstop — and `s2LaneLive` collapsed all four causes into
one boolean whose callers record `null`. So "nothing to report" and "cannot
report" were the same value, and the detector sat permanently blind on a screen
still rendering `DRIVER LINK live`. ENGINE now names the cause and what it
means, and a *pending* subscription is deliberately silent: a normal reconnect
is not a fault, and a row on every reconnect is the always-on chip this
codebase keeps refusing to add.

**The verification debt was a fleet number only.** ENGINE carries one total,
which cannot answer the question an operator asks while looking at a dossier:
is THIS node's evidence going to be confirmed, or is it queued behind something?
A debt that never drains is exactly the starvation the verify lane exists to
prevent, and it was legible nowhere per-node.

**The quietest noise-floor reading was folded, persisted and then read by
nobody** — the one member of the v0.49.0 "nothing is folded and then averaged
away" sweep that was missed. `floorMax` reached the screen as the peak;
`floorMin` had no consumer at all. The peak answers *"was there a burst?"*; the
floor of the floor answers whether the background itself has risen, so even the
quiet moments are noisier than they were. That is a persistent degradation
rather than an event — the one an operator cannot see coming.

`s2Fault` was extracted as a pure predicate so it could be tested without a
socket, the same move `refuseSocket` took in v0.50.0.

1056 tests, 535 mutants (0 survived, 0 missing, 0 ambiguous, 0 invalid).

## 0.61.0 — 2026-09-05

**How much of that grade is assumption, and whether anything is still feeding
it.**

**Up to 45% of a health grade could stand on defaults, silently.** Signal (25%)
and Route (20%) both fall back to a neutral `0.7` when there is nothing to
measure — a routed node has no usable RSSI of its own, a node with no `lwr` has
no route information — and the weighted composite discarded every lane
contribution on its way out. So a `C` built half out of defaults and a `C` built
out of measurements rendered identically, and only one of them is worth acting
on. `HealthResult` now carries `assumedPct` and `assumedLanes`, and DETAIL says
so directly under the gauge it qualifies.

**A live roster is not a live feed.** `linkState` reads `lastUpdated()` — the
roster POLL — so the masthead read `● ONLINE` while the statistics SUBSCRIPTION
was dead and no evidence was arriving at all. Every detector, every baseline
and every symptom is fed from that stream, so a node the engine had stopped
observing scored as fully healthy on a screen that said the link was fine. A
separate `⚠ NO STATS <n>m` chip now names it, because the remedy is different:
the roster is fine, the evidence is not. Threshold is a generous 10 minutes — a
healthy all-battery mesh legitimately produces little traffic.

### Five items closed by verification, not by code

Re-checking the remaining worklist against HEAD rather than trusting its labels
found five already done: the probe-count zero states (v0.47.0 renders all four),
probeability on DETAIL, the action-arm attempt count below readiness, the manual
probe lane, and auto-ping's standing masthead indicator. One of them had
been partly re-implemented before the check, which would have duplicated a
v0.47.0 branch.

1051 tests, 530 mutants (0 survived, 0 missing, 0 ambiguous, 0 invalid).

## 0.60.0 — 2026-09-05

**A list that named the wrong order, a panel nobody knew existed, and two gates
nothing was holding.**

**TOPOLOGY's re-route overflow line claimed an order the list was not in.** The
sort is `perDayOf(b) - perDayOf(a)` — a RATE — and the disclosure said *"by
count, most first"*. The two disagree whenever nodes have different measured
spans, which is the normal case, so an operator hunting the busiest node by
count was reading a list ordered by something else. (The route-FAILURE panel's
identical-looking claim is correct: that one really does sort by count.)

**The route-stability panel was invisible, not merely absent.** It is
LEFTOVER-funded on purpose — a scrolling tree must never lose a row to it, and
a test pins that — but it needs ~51 rows at 80 columns, so at the modal size the
frame was byte-identical with and without a measured re-route history. Absent
reads as "nothing to say". The disclosure now rides in the title rule, which
already occupies a row, so the row budget is untouched and the pinned decision
stands. The old test asserted byte-identity of the whole frame while its stated
reason was about rows; it now asserts exactly that — not one BODY row spent —
and separately pins the disclosure.

**Two CONTROLLER surplus gates had no boundary pin.** `surplus >= 4` and
`surplus >= 9` decide whether RECENT RATES and ACTIVE MESH EVENTS render at
all, and three gate-drift mutants survived the entire suite. A gate nobody
tests is a gate that moves. Both boundaries are now pinned on each side, with a
non-vacuity check that the frame one row below is not already overflowing —
otherwise a loosened gate would add the block, have it sliced by the bodyCap
clamp, and still pass.

1048 tests, 525 mutants (0 survived, 0 missing, 0 ambiguous, 0 invalid).

## 0.59.0 — 2026-09-05

**Three rows that described something other than what they measured.**

**The Long RF envelope did not say whose signal it was.** Every other RSSI row
in the dossier qualifies itself for a routed node — the live row, and since
v0.56.0 the learned yardstick — but the multi-day worst…best envelope rendered
BYTE-IDENTICALLY for a routed and a direct node, in the same bright white the
screen uses for the device's own measurements. A multi-day envelope reads as
the device's radio history, and for a routed node it is a repeater's.

**An ALIVE node with no evidence rendered a fabricated grade.** The "no
fabricated level" suppression keyed on `NodeStatus`, so it caught Dead and
Unknown but not the case it was actually written for: a node that is up, is
answering, and simply has not been measured yet. Its placeholder score rendered
in the same colour band as a node with weeks of evidence behind it. The scorer
already has a word for this — `state === 'unknown'` — and that is what the
suppression now reads.

**ENGINE could not say which gate was shut.** `off — auto-ping is disabled, or
write actions are off` made the operator go and check which, when
`ctx.actionsEnabled` was already on the screen's own context. The two have
opposite remedies: one is a feature toggle, the other is the add-on's master
safety gate, which also silences every manual action on every screen.

1045 tests, 521 mutants (0 survived, 0 missing, 0 ambiguous, 0 invalid).

## 0.58.0 — 2026-09-05

**The home roster now shows what the engine found.**

The FLAGS column is the SCORER's opinion. The symptom engine is a separate
judgment — it opens episodes, runs the remediation ladder and files a card on
REMEDY — and none of it reached the roster. A node the engine held an open CRIT
against rendered an **empty FLAGS cell** on the same frame REMEDY showed its
card, with no column, no glyph and no sort key to surface it. The operator's
first screen disagreed with the engine's own conclusion, silently.

One mark, not a column: `!` for an open critical finding, `·` for anything
lesser. The roster is already nine columns at 80, and the measured cost of a
tenth was a width where the row silently overflowed — see below. A crit outranks
every flag colour, because it is the engine saying it has an open finding rather
than the scorer saying a lane looks thin.

**A new `symptom` sort key** puts the engine's findings first — crit, then
anything lesser, then the rest by worst score. It legitimately disagrees with
`health`: a node can score a clean A and still carry an open crit episode.

**The one width that ate the mark.** Widening FLAGS from 9 to 10 cells is not
free. At exactly **W=74** the narrow tier is off, the fixed columns plus
separators come to 61, and the NODE flex floor of 14 overflows the row by one
column — so `truncate` ate the tenth cell, which is the mark. One width, wrong,
and only a step-1 sweep finds it. `NARROW_COLS` moves 74 → 75 to pay for the
cell, and the test sweeps every width from 60 to 240 rather than the comfortable
handful.

1042 tests, 518 mutants (0 survived, 0 missing, 0 ambiguous, 0 invalid).

## 0.57.0 — 2026-09-05

**The machine-readable boundary: what the engine concludes, where something
other than a human can read it.**

Everything this engine works out — a node the ladder gave up on, a critical
symptom, an auto-ping pass suppressed because it cannot see the mesh at all —
was reachable only from a telnet screen behind a login gate. Nothing can poll
that, and nobody watches it at 3am. `/api/health` answered exactly one
question, *"can this add-on see Home Assistant?"*, so a mesh with every node
Dead and the ladder exhausted still returned `200 OK`.

**`/api/health` now carries the conclusions.** `ok` stays a pure TRANSPORT
verdict and the HTTP code still tracks it alone — deliberately, because a
degraded mesh is not a broken add-on, and conflating them would make an
existing uptime check flap on one critical symptom. Alongside it: `degraded`,
`degradedReason`, and an `engine` object.

**And they are published as Home Assistant states**, re-asserted every 30 s:
`binary_sensor.zwave_tui_degraded` (with `reason`), `sensor.zwave_tui_summons`
(with `node_ids`), `sensor.zwave_tui_symptoms`, `sensor.zwave_tui_engine`. Both
surfaces are built from the same function, so a monitor polling HTTP and an
automation triggering on state can never disagree about the mesh.

**`degraded` is deliberately not "any symptom exists".** A warn-level symptom
on one node is the resting state of a real 39-node mesh, and an alert that is
always on is not an alert. It fires on a summons, a critical symptom, or the
engine being structurally unable to do its job.

**No built-in notifier, on purpose.** The add-on holds `homeassistant_api:
true` and already makes `call_service` calls, so it could push to
`notify.mobile_app_*` itself. It does not, because that hardcodes a POLICY —
who is told, when, how loudly, whether it bypasses Do Not Disturb — into a
diagnostic console. As state, the operator's existing notification setup,
automations, dashboards and history all work on it unchanged. DOCS §12.11
carries a five-line example automation.

The states are unmanaged (REST-created, no device, no `unique_id`) and do not
survive an HA Core restart; re-publishing on the interval self-heals that within
30 s rather than adding an MQTT dependency. The entity ids are published API.

1039 tests, 513 mutants (0 survived, 0 missing, 0 ambiguous, 0 invalid).

## 0.56.1 — 2026-09-05

**The v0.56.0 peak callout was itself cut mid-sentence. Caught on the live mesh
an hour after shipping.**

The new callout rendered at the modal 80x24 — which was the point — but as
`peak -94 dBm (4 dB above the mean —` and then stopped. The explanation had
been put inside `shedLine`'s protected HEAD, and the head has no whole-token
path: `visLen(headRow) > cols` falls straight through to `truncate`. That is
the exact defect v0.51.0 closed in REMEDY's `[cost · basis]` tag, reintroduced
one screen over by the release that was cleaning up clipping.

The claim (`peak -94 dBm`) stays in the head where it cannot be shed; the
explanation is now a TAIL token, shed whole with `+N`.

The tail is deliberately NOT wrapped to a continuation row. Wrapping it cost
the CORRELATED DEGRADATION narrative its third line at 80x24 — and that third
line is the hedge, *"treat as a lead, not a verdict"*, which v0.51.0 pinned
precisely because losing it turns a guess into a verdict. Two disclosure rules
in tension; the one that changes a reading wins, and a test now holds both at
once.

1034 tests, 508 mutants (0 survived, 0 missing, 0 ambiguous, 0 invalid).

## 0.56.0 — 2026-09-05

**A colour that never closed, a qualifier that was cut first, and a burst the
modal terminal could not see.**

**`clipWords` could leave a colour span OPEN past the end of a row.** Splitting
on whitespace can drop the token carrying a span's closing `RESET`, so the
attribute stayed live and the colour bled into the frame border and every row
below it until something else happened to reset. Introduced by v0.51.0 and
latent — both callers pass plain text and colour the result afterwards — but a
trap for the next caller that does not, and this release adds exactly such a
caller. `truncate` has always appended a RESET at its own cut; `clipWords` does
now too.

**A routed node's learned RSSI yardstick lost the two words that say whose
signal it is.** v0.48.0 added `· last-hop, not the device`, but appended it
LAST — and `kv()` ends in a bare truncate, so the qualifier was the FIRST thing
cut. At the modal 80x24 the row printed `· last-hop, not the devi`, cut
mid-word and unmarked; at ≤55 columns the routed row was BYTE-IDENTICAL to a
direct node's, the screen silently presenting a repeater's signal as the
device's own radio. The claim is now welded to the number — the same two words
the live RSSI row eleven lines above already uses — and only the longer
explanation sheds.

**A measured noise burst was invisible at the modal terminal.** Each 30-minute
bucket's noisiest sample is folded and persisted precisely so a five-minute
burst diluted across 30 quiet minutes is not averaged into a flat line. v0.49.0
reported it — but only inside the chart branch, which needs `surplus >= 6`. At
80x24 there is no chart, so a 40 dB burst rendered byte-identical to a flat
trend: the exact symptom the fold exists to prevent. The callout is now hoisted
out of the chart gate, and the row sheds by whole tokens rather than through a
blind truncate that cut `(23 dB above the mean…` to `(2`.

1032 tests, 507 mutants (0 survived, 0 missing, 0 ambiguous, 0 invalid).

## 0.55.0 — 2026-09-04

**Disclosure at the narrow end — and a kind the ledger will never score.**

**ENGINE never mentioned `node-down`.** `SCORED_KINDS` omitted it, and omission
is a FOURTH way of saying nothing beside the three empty states the screen
already distinguishes. So the mesh's most alarming kind was simply absent from
the screen whose stated job is *"what has it learned?"*, and its absence read
as "no episode has closed yet" rather than "this arm was never fed and never
will be". `node-down` opens no episode at all, so no counter can ever bring the
row into existence — it is UNGATED. Membership comes from `unscoreableReason`,
the same oracle behind REMEDY's per-card disclosure, bound in both directions by
a test so a future unscoreable kind cannot be silently dropped here.

**The Activity Log told operators to press a key that narrows.** "press D/O to
widen" — but `D` steps *modulo* the range order, and three of the six steps do
not widen: `all → hour` goes from unbounded to one hour, `24h → today` goes 24h
to 12h, and `today → yesterday` is disjoint. `O` is a toggle. The hint sent
someone looking for missing evidence to a key that can remove more of it.

**And the disclosure beneath it was itself cut.** The sentence saying the ring
is volatile is 84 columns; `center()` falls through to a blind truncate at the
modal 80, so it rendered "…and is empty after a rest".

**REMEDY's open-episode line came back as `— se`.** Built at 120 columns and
never rendered at 80, it lost both load-bearing tokens: the confirming count
and the pointer to the screen that actually holds the episodes.

**A blocked efficacy measurement lost its qualifier at the width floor.** The
no-harm ladder fell through to a bare head, so at 60–66 columns — the supported
floor, where a narrow HA ingress sidebar sits — the row read `⚠ ledger measured
100% here` alone: a measurement under a SAFETY-gated action with nothing saying
the action is blocked, which is the endorsement-shaped reading that note exists
to prevent. Refusing to shed the long qualifier alone only moved the defect one
layer down (the row then overflowed and the caller clipped it to "— the block
above still"), so the ladder gained shorter rungs that are whole sentences and
still say *blocked*.

1030 tests, 502 mutants (0 survived, 0 missing, 0 ambiguous, 0 invalid).

## 0.54.0 — 2026-09-04

**Four numbers that were not measurements.**

**The evidence store admitted RSSI readings its own screens reject.**
`cleanRssi` enumerated the driver's sentinel markers (`>= 125`) and let
everything below through — so `0 dBm`, and any positive value short of the
sentinel band, was folded into the baselines and the persisted envelopes as a
real sample. Received-signal strength is negative by physics, and
`health.rssiReading` has said so since v0.10. A store that admits values its own
renderer would refuse writes a lie that outlives the sample; it now applies the
canonical rule instead of a local copy of it.

**`weak-signal` asserted a route it never observed.** A null `routeKey` means
the statistics event carried no `lwr`, not that the node is direct — and this
detector coerced it to `'direct'`, then reported "(direct route)" with basis
`measured`, about a margin that may be a REPEATER's last hop rather than the
device's. `rate-fallback` already fails closed on the identical value. The route
is now resolved through `latestFresh`, not the raw newest sample: `dwell()`
clears on any non-breaching tick, so gating on the raw sample let one `lwr`
blink — the v0.47.0 shape, at a ~10 s cadence — reset the dwell forever and stop
the detector maturing at all.

**One timeout out of two sends read 50%.** The response-reliability lane had no
minimum denominator, and the driver's counters RESET on restart, so a 1–6 tx
denominator is routine rather than exotic. A node with one timeout raised the
`F` flag, was branded `flaky`, and OUTRANKED a node failing 4% of 30,000 sends
on a worst-first roster — one packet of evidence beating twelve hundred.
Flooring the DENOMINATOR (`MIN_TX_FOR_RATE = 20`) rather than discarding thin
samples keeps the rate monotone in evidence: 1-of-2 now reads 5%, and 19-of-19
still reads 95%, because that is decisive. The displayed rate uses the same
floor as the graded one — they must not be two numbers about one node.

**One noise floor, spelt two ways.** The driver's floor is an EMA and arrives
fractional (`-95.062` on the live mesh). OVERVIEW and INTERFERENCE rounded it;
HEATMAP and CONTROLLER printed it raw — so the same instant read `-95 dBm` on
one screen and `-95.062dBm` on another, with nothing to tell an operator it was
one reading. The rule lived in four private copies and drifted; it is now
`bands.shownDbm`, and callers keep the raw value for margin arithmetic.

1024 tests, 496 mutants (0 survived, 0 missing, 0 ambiguous, 0 invalid).

## 0.53.0 — 2026-09-04

**What the log could not tell you, part two: the crash, the stores, and both
transports.**

**The one line that explains a crash loop went out through the `info` sink.**
`main().catch()` is the last-resort diagnostic — the only thing that ever says
*why* the add-on died — and it was invisible at four of the seven levels the
option offers, including the `warning` its own help text recommends "to quiet
routine output". The evidence in that state was the s6 restart banner
repeating, and nothing else. `Logger` gains `fatal`, the top of the ladder, so
this line survives every configurable threshold. The rendered bytes are
unchanged.

**A store that stopped persisting said so at `info`.** `history`, `evidence`,
`baselines` and `outcomes` each report a failed save exactly once, to a logger
that could not claim a level — no screen shows it, `/api/health` does not carry
it, and at `log_level: warning` it vanished with the routine chatter. The new
`LogSink` type widens the six genuinely-silent subsystems so those failures can
be `error`, and `grep ERROR` finds them.

**The driver-WS link could wedge in `handshake` forever.** The liveness probe
measures `lastMsgAt`, which `sock.on('pong')` refreshes — so a peer that
completed the WebSocket upgrade and answered every ping but never resolved
`start_listening` looked perfectly healthy, with no evidence stream and no
reconnect, for the life of the process. The handshake now has its own clock,
measured from OPEN (which nothing refreshes) and tested first, so the operator
gets `handshake timeout` rather than a misattributed liveness failure.

**The ingress console had no session accounting.** v0.50.0 put telnet's session
open and close on the record and left this half silent — the transport most
people actually use. Both ends are logged now, with the duration and the
remaining count, and the cause is attributed to whoever *initiated* the close:
`socket.close()` is asynchronous, so a naive handler records every
server-initiated eviction — idle, quit, lockout — as "peer closed".

**A departed node discarded weeks of learning invisibly.** Eviction throws away
the learned baselines, the persisted evidence ring and any in-flight ledger
episode. The sibling home-id purge pushes a Log event; this path wrote only to
stdout, so from inside the TUI the loss never happened. The event is
network-scoped on purpose — this is the one path built for node-id reuse, and a
node-scoped row would resolve against whichever device next occupies the id.

1019 tests, 490 mutants (0 survived, 0 missing, 0 ambiguous, 0 invalid).

## 0.52.0 — 2026-09-04

**A fleet verdict that cannot contradict its own screen.**

Every fix here is a summary line disagreeing with the detail directly beneath
it. The summary is what an operator reads first, so when the two disagree the
summary is the one that gets believed.

**REMEDY said `all clear` in all five no-symptom states.** Including
`● Engine disabled.`, and including the PERMANENT partial-coverage state whose
own body says, in as many words, that it is *"a statement about COVERAGE, not
health"*. Confirmed on the live mesh at v0.51.0: the rule read `all clear`
directly above `◑ No symptoms — partial detector coverage for the 16:00–20:00
band`. The rule now names the state the body actually rendered, through a total
`Record` — so a sixth empty state is a **type error** rather than a silent
inheritance of the previous branch's claim.

**OVERVIEW's MESH meter read a full-green 100% beside its own `F 5`.** The
meter subtracted dead, flaky and unknown nodes — but not the ones its own
scorer simply *failed*. Five alive, non-flaky nodes scoring 49/F (weak margin,
failed route, 9.6 kbps) left the bar full while the roll-up three rows below
said `F 5` and `WORST F 49`. The failing count is now subtracted and, so the
percentage reconciles against something visible, `FAILING n` is on the strip.
Dead and Unknown already grade F and are still counted once.

**Auto-ping reported an all-clear over a population it could not assemble.**
`isListening` comes only from the driver-WS flag dump, and that map is cleared
on a homeId mismatch — so with the link dark every node reads `null`, the
candidate set is empty *by construction*, and ENGINE rendered `running ·
candidates 0 · dead 0 · no node is in a dead episode` over a roster holding six
Dead nodes. The ladder cannot arm in that state. It now suppresses as
`no-capability-data` and says so: a monitoring gap, not a healthy mesh. The gate
keys on the count of UNKNOWN capability, not on emptiness, so an all-battery
mesh — which genuinely has nothing to sweep — is unaffected.

**INTERFERENCE ticked a line reporting degraded nodes.** `active` means
"correlated into a mesh event"; `degradedNodes` counts any per-node symptom. A
single weak-signal gives `active: false` with `degradedNodes: 1`, and the screen
printed a green ✓ against *"1 node degraded, but not correlated into a mesh
event."* Not correlated is not the same as nothing wrong.

**And one more clipped sentence.** ENGINE's ledger empty-state came back at 80
columns as `(this is the healthy steady stat` — the defect v0.51.0 closed
everywhere else, on a path that release did not touch. It now picks the longest
form that fits.

1012 tests, 483 mutants (0 survived, 0 missing, 0 ambiguous, 0 invalid).

## 0.51.0 — 2026-09-04

**Nothing clips into a lie — the sequel, and this time it was a number.**

A 98-agent sweep of v0.50.0 raised 52 findings; 29 survived adversarial
refutation. These seven are the ones where the screen was not merely short but
*wrong*, or where it silently threw away the part the operator needed.

**An Activity Log value change of `812 → 1240` rendered as `812 → 12`.** Not a
visible truncation — a different, entirely plausible number, and the same
frame's Detail row showed the true one, so the screen contradicted itself.
`truncate` cuts mid-character and says nothing; the row now sheds WHOLE WORDS
and marks the loss, which is `shedLine`'s rule (the one that stopped `#23`
clipping to the innocent node `#2`) applied to a string with no tokens to shed.
The marker is separated by a space on purpose: `140…` cannot be read as "140,
and more" rather than "1400".

**The Detail pane clipped at W−10 while three to five of its nine rows sat
blank.** It is the last field, so those rows were already its own. The tail of
an action failure — *"…did not acknowledge the command"* — existed nowhere on
screen, because the list row above clips harder and no key scrolls either. It
now wraps into its own slack and discloses any true remainder with `+N`.

**Three opposite driver verdicts rendered as the same sentence.** The action
RESULT modal handed one long line to a blind truncate at ~71 columns, so
`ZW0360 — the node was removed`, `— was NOT removed`, and `— may or may not have
been removed` all came back cut at the same word, with the error code still
attached to make it look complete. The modal wraps now, and the one failure path
that never sanitized (a thrown exception) goes through the same cap and scrub as
every other.

**ENGINE dropped `refused as misdiagnosis` at 80 columns** — the ledger's own
count of the times it decided a detector was WRONG — along with two other
tallies, from a row that used a raw join where the row eight lines above it
already used `fitBits`.

**REMEDY's `[cost · basis]` tag came back as `[physical`.** An unbalanced
bracket that silently dropped the candidate's provenance: the difference between
"we measured this" and "this is folklore". `shedLine`'s head has no whole-token
path, so the tag is now all-or-nothing with `+1`. Measured over a 750-scenario
sweep: 474 clipped rows to zero, with no card lost at 80x24 or at 40.

**INTERFERENCE cut the hedge off an inferred symptom.** A hard `.slice(0, 2)`
dropped, at 80 columns, exactly the clause that says this is a guess — *"treat
as a lead, not a verdict"* — on a symptom whose basis is `inferred` and whose
basis this screen never renders. The body was using 19 of 21 rows; the third
line was free.

**The event count had no window.** The ring drops its tail at `LOG_MAX = 2000`
with no counter and no marker, so `247 EVENTS · LAST 7 DAYS` read as one claim
when it is two — the label is what was asked for, the count is over whatever the
ring still holds. The count now carries the span it was actually observed over.

1005 tests, 475 mutants (0 survived, 0 missing, 0 ambiguous, 0 invalid).

## 0.50.0 — 2026-09-03

**A log audit of 50 hours of production output, and what it could not tell.**

**Every leveled line was byte-identical to an ordinary one.** `logger.ts` gated
the write on severity and then discarded it, so the one `error` in 50 hours sat
in the container log at exactly the weight of 941 routine sweep lines. `grep
ERROR` returned nothing on a log that contained errors. Warnings and errors now
carry their level; `info` stays bare, so existing greps are unaffected.

**Auto-ping had no way to claim a level.** Its `log2` sink was a bare function,
so even after the sink learned severities every auto-ping message stayed at
`info` — including the storm suppression, which is the engine standing down
because a quarter of the mesh went down at once. That message had no `log2`
companion at all: the one line the module calls worth saying out loud was the
one line an operator grepping the container log could not find.

**Refusing a connection leaked the descriptor.** The connection-cap branch said
goodbye with `end()`, which is a HALF-close: the socket stays the add-on's until
the peer closes its own side, and a refused socket joins no `conns` set, so
neither the active counter nor the idle sweep could ever see it. A peer that
never closes — yanked cable, expired NAT entry — pinned one descriptor per
refusal, without limit, on the exact branch whose job is to shed load. Measured
live at v0.49.1: **30 open sockets against 4 accepted sessions.** The refusal
now reclaims on the add-on's schedule.

**A session's end was never written down.** 165 `client connected` lines and
zero teardown lines, so a session that ended looked exactly like one still open
and `(N active)` could only be read as a high-water mark. Teardown now logs the
peer, the duration and the remaining count.

**Every restart re-dated every outage.** `deadSince` lives only in memory and
was seeded from `now`, so each deploy re-started the dead-node ladder's clock:
six deploys in one evening each pushed one node's "needs a human" summons a
fresh dwell into the future, and `DEAD 19.2h` on screen was 19.2 hours of
*uptime*, not of silence. A node already Dead at first sight is now dated from
the driver's own `lastSeen`, clamped so a future or absent value cannot invent
an outage longer than the add-on's uptime.

**ENGINE published a rate its own store refuses to publish.** The control-arm
line was gated on `n > 0` while `outcomes.baseRate()` returns null below
`minEpisodes`, so one tally read `self-heal 100% (n≈1.0)` on this screen and
nothing at all for REMEDY and the planner. Below readiness it now reads
`self-heal still learning (n≈1.0 of 4)`.

### The harness checked its own anchors and found two of its own

The mutation harness located each mutant with `includes()` and applied it with
`replace()` — "does this text appear anywhere" guarding "act on the first place
it appears". An anchor matching several sites therefore mutated a site nobody
chose and reported a confident verdict about it: a verifier failing open, which
is the failure this harness exists to catch.

Two committed mutants had been doing exactly that. `login-exact-rows` matched
both of `login.ts`'s padding paths and only ever tested the first — the untested
one being the framed box whose own comment records the defect (bytes from the
previous frame lingering on the one screen that takes a password). `autoping-stdout`
matched three call sites; retargeting it to the one it was written to protect —
the ladder's own remediation probe, the engine's only autonomous write — showed
that site **was not covered at all**, and the suite stayed green with the write
removed from the log.

Ambiguity is now its own verdict, and a pre-flight checks every anchor before
any test runs, so anchor rot costs a second instead of a full run.

995 tests, 465 mutants (0 survived, 0 missing, 0 ambiguous, 0 invalid).

## 0.49.1 — 2026-09-02

**A share that was not true, caught by live verification of v0.49.0.**

The new evidence-quality row rendered `37 of 32053 invalid (0%)` on the live
mesh — a zero share sitting beside a non-zero count, which is the row
contradicting itself. A share that rounds to zero now reads `<1%`. Real whole
percentages are unchanged.

Also cosmetic: `Long RF` and `Probe cls` carried one space too many before their
values, so they sat a column right of every other EVIDENCE row.

983 tests, 444 mutants (0 survived, 0 missing, 0 invalid).

## 0.49.0 — 2026-09-02

**Nothing is folded, persisted and then averaged away.**

**14 of the 18 persisted `CoarseBucket` fields had zero consumers.** The coarse
tier folds per-bucket RSSI, RTT and rate extremes across a multi-day horizon and
every one of them was averaged out of existence before reaching a screen — and
the mean is the least useful of them, because a node whose signal collapsed for
an hour has the same mean as one that never moved. DETAIL now carries the
ENVELOPE: worst…best dBm, the mean beside it, and the worst negotiated rate.

**Windows whose counter arithmetic was void are counted and were never shown.**
`invalidW` marks a window spanning a driver restart or a gap long enough that
the deltas mean nothing. A node whose evidence is largely garbage looked
identical to one whose evidence is clean. Reported only above zero — a permanent
"0 invalid" is noise that trains an operator to stop reading the row.

**The sweep's probe judgment is FOUR-way and only one arm was recorded.**
`self-proven` was persisted; `echo-only`, `attribution-unknown` and `unheard`
were computed, described in a log line, and discarded on every tick. So the
difference between "this node never speaks except to answer us" and "this node
is genuinely silent" — opposite readings of the same answered/asked ratio — was
recoverable only by grepping prose out of a container log the TUI cannot read.
All four are now derived as ONE value that also drives the log string, so the
counter and the prose cannot disagree; all four persist, and a pre-v0.49.0 store
loads the new counters at zero rather than being rejected.

**A five-minute interference burst drew a flat line.** Each 30-minute bucket's
noisiest sample is folded and persisted, and the screen averaged it away — so
the burst, which is the event worth seeing, was diluted into 25 minutes of
quiet. The peak now rides alongside the mean and is called out when it exceeds
it by 3 dB. Where a bucket has no recorded max it falls back to that bucket's
MEAN, never to 0 dBm, which would paint the top of a −110…−80 scale as a
permanent alarm.

**The diurnal heatmap's denominator decided its own headline and was never
shown.** "Worst hour" was picked on rate alone, and at the `MIN_HOUR_TX` floor
of 20 a SINGLE timeout is a 5% rate — exactly the screen's `HEAT_MAX`. One
dropped frame in a dead hour therefore beat a genuinely bad hour with thousands
of transmissions behind it. The winner is now chosen from hours with at least
median traffic, prints its `tx` count, and says so when it is thin. `MIN_HOUR_TX`
is exported so the screen can see the floor it renders against.

**The coarse RTT trend was accumulated, persisted, restored and bridged — and
read by no screen.** Its RSSI twin has rendered since v0.41. It uses
`trendColor`, not the raw band: shipping the raw one once already drew
health-green sparklines under a greyed `RSSI —` for a dead node.

**Also:** the two `evidenceCoarse` test fixtures asserted a `samples` field the
runtime object never had — the fiction v0.43.0 corrected in the type but not in
the tests, and the reason they never caught it was that `t0` alone passes for
either shape.

982 tests, 443 mutants (0 survived, 0 missing, 0 invalid).

## 0.48.1 — 2026-09-02

**Two defects live verification caught in v0.48.0, minutes after it shipped.**

**A decayed weight printed with fifteen decimals.** The new timeout-yardstick
row rendered `4.4% of 184.865275555814 tx` on the live mesh. `trials` is decayed
(`r.trials * (1 - DECAY) + trials`), so it is a weight and not a tally — the
same class v0.43.1 ruled on for the ledger's `n`, recurring in a row shipped
hours earlier. It is now rounded and marked `≈`.

**A label that did not fit its cell.** `kv()` pads labels to 8 columns, and
`Normal RTT` / `Normal TMO` are 10 — so their values were pushed out of the
column every other EVIDENCE row aligns on. Shortened to `Norm RTT` / `Norm TMO`.

Both are pinned by mutants, and the alignment one by an invariant that checks
every EVIDENCE value starts in a single column rather than by asserting the
labels' spelling.

971 tests, 429 mutants (0 survived, 0 missing, 0 invalid).

## 0.48.0 — 2026-09-02

**The dossier states what the engine actually knows about this node.**

**Two of the three learned yardsticks had no bridge at all** — and they were the
two that matter. `grep -n 'baselines\.' src/zwave/symptoms.ts` returns exactly
`timeoutNormal` and `rttNormal`; `rssiNormal` arms no detector. So the number
the screen could show decides nothing, and the two numbers every "above its own
normal" verdict is measured against were the two it could not show. Every such
verdict was unfalsifiable on screen: the accusation was visible and the baseline
behind it was not. DETAIL now carries all three, each with the band qualifier
the store's own semantics require — the same call at 03:00 and 15:00
legitimately differs.

**A node whose learning is FROZEN said "still learning · 3d so far".** The
baseline is deliberately not folded while a symptom is live or arming, because
it must not chase the pathology — so that day count is not advancing, and the
row implied it was. The engine computed the quarantine set on every detector
pass and stored it nowhere. It is retained now and named: which hold applies,
answered as of the last tick rather than as of now, because the tick is the only
currency the data has.

**A routed node's RSSI normal is the LAST HOP's, not the device's.**
`stats.rssi` is the signal from whatever repeater relayed the frame, so for a
routed node that row describes a link the device is not on either end of. It is
labelled, and rendered without health colouring — a "good" number there says
nothing about the device's own radio.

**The EVIDENCE verdict is pinned outside the scroll window.** That block is LAST
in a dossier that does not fit 80×24 for any device shape, so "both feeds are
down — silence from this node is a monitoring hole, not health" was unreachable
without scrolling, and an operator who never scrolls never learns the node is
unmonitored. It now renders in frame's telemetry slot, which scrolling cannot
move. `frame()` spends an extra row for that slot while `detail.ts` sizes its
own body, so the body budget shrinks to match — without it the screen would
disclose a hidden line that is not hidden.

**A subscription is not a feed.** The feed badges prove the add-on is
subscribed; they say nothing about whether statistics are arriving.
`lastStatsUpdated` was the only number that could tell those apart and it
reached `/api/health` and no screen. Fleet-wide silence past a window with
headroom over the poll cadence is now reported, and pinned — it is exactly the
condition under which every quiet verdict on the dossier is worthless.

969 tests, 427 mutants (0 survived, 0 missing, 0 invalid).

## 0.47.0 — 2026-09-02

**The starvation had a cause, and it was a missing null-guard the codebase had
already written, tested, and applied everywhere else.**

**An unseen route is not a moved route.** `baselines.observe()` compared route
keys with a bare `!==` over a NULLABLE value. The driver reports statistics with
no `lwr` at all, and `routeKeyOfLwr` returns null for those — so a node routed
via `r4` whose next sample simply omitted the route saw `null !== 'r4'` and had
**all six rssi and rtt bands wiped**, obs and days rings included; the sample
after that flipped it back and wiped them again. **Two full resets for zero
re-routing.**

This is the identical hazard `isRouteChange()` was written and tested to
prevent — *"a route we cannot see has not moved; we have merely stopped watching
it"* — and it was applied to the route-churn DETECTOR and not to this, the far
more destructive consumer. A miscounted churn needs four to fire a symptom; one
spurious wipe here costs a node every band it had learned.

Measured attribution: in the busy band the wipe explains **13 of 13** blocked
nodes; in the quiet band **13 of 21**, the remaining 8 being genuine
fresh-sample starvation. The discriminator is a cross-band fingerprint — a wipe
victim is blocked in EVERY band at once (a shared per-node day-clock), while a
starved node has 6–10 distinct days and fails only where traffic is thin.

**The all-clear was gated on a series that arms no detector.** `grep -n
'baselines\.' src/zwave/symptoms.ts` returns exactly two lines: `timeoutNormal`
and `rttNormal`. `rssiNormal` has **zero** detector consumers — `weak-signal`
compares against an absolute 7 dB margin over the measured noise floor, never
the learned baseline. v0.46.0 got this wrong twice: it made a DETECTION claim
depend on rssi readiness, and it told the operator that on every blind column
"a degradation would not be flagged", which is false for a series nothing reads.
The gate now tracks the two series that arm detectors; the rssi shortfall is
still reported, in both the partial and the all-clear states, described for what
it is — a dossier yardstick.

**Five redesigns were evaluated and all five rejected**, each with a concrete
false-symptom scenario constructed on a live node. Lowering `MIN_OBS` does not
even close the gate (the wipe zeroes `days[]` too, so `MIN_DAYS` counts from the
last wipe; even `MIN_DAYS=1` closes it ~6% of the time — a flickering all-clear
is worse than a stable honest amber). An unbanded fallback is governed by the
same `routeKey` scalar and is wiped at the same instant. Per-route
stratification lets `rttNormal` return one route's cell while `latestFresh`
reads a sample with no route filter at all. Not wiping at all converts a
coverage gap into a false-symptom generator on exactly the nodes it targets:
direct nodes read 26–36 ms and routed ones 47–566 ms, and `rtt-degraded` fires
on the baseline alone with no corroborating conjunct. And there is no sound
unused RTT source — `NodeStatistics.rtt` is an EMA over a MIX of exchange
shapes, 119 ms for a NoOperation ping and 712 ms for real S2 traffic on the same
healthy node.

**Also — the probe subsystem can be interrogated (batch 4 of the worklist).**
`probeable`, `verifyOwedFor`, `verifyOwedCount` and `driverLinkFault` are
published as REQUIRED bridge members, so the compiler enforces that they are
forwarded. A node with no probes now says WHICH of four zero-states it is in —
sweep not running, sweep disabled, device can never be probed, or due but not
yet reached — where all four previously rendered as a blank row, and the first
two are permanent while the last two are transient. REMEDY says whether a
missing score is impossible or merely pending. A manual `p` ping is finally
JUDGED by the machinery the engine already owned: `p` reported "sent" and then
said nothing, which is the weakest claim on the screen, since HA returns before
the node answers. A driver-link fault names its cause on its own row — as a
`fitBits` bit it was shed at exactly the width where the line is busiest. And a
suppressed sweep now shows a standing chip on EVERY screen, never sheddable;
the masthead's hardcoded `cols >= 100` gate on HOME is gone, since it duplicated
the shedding ladder while making its middle rung unreachable.

958 tests, 417 mutants (0 survived, 0 missing, 0 invalid).

## 0.46.0 — 2026-09-01

**Coverage is not health, and the all-clear stops waiting for a gate that never
closes.**

v0.44.0 gated REMEDY's green all-clear on all three baseline series having
graduated in the current time-of-day band. That was the right correction — the
screen had been counting ONE series in ONE band and rendering it as a universal
— but it left the fleet in "Learning" permanently, and it is now measured that
this is not a transient.

**The gate cannot close on this mesh.** Of 38 non-controller nodes, 23 are
direct-routed and 15 route through a repeater. `baselines.observe()` resets the
rssi and rtt histograms across **all six bands** on any route change — by
design, since a new route legitimately shifts both — and those series fold only
on FRESH samples, of which this fleet produces roughly 410–922 out of 363,586
lifetime readings (~1.5–3.3 per band per day) against a `MIN_OBS` of 20. So a
repeater-routed node must hold one route for about two weeks to graduate a
single band, and the green gate needs all fifteen to do it simultaneously — in a
mesh whose own `route-churn` detector is firing. The natural experiment, two
nodes with identical 46-day watch windows: node 61 (`LWR direct`, 922 fresh)
reads `-39 dBm ±3 dB · 10d`, ring-capped and graduated; node 55 (`LWR r4`, route
failed, 410 fresh) reads `still learning · 0d so far`. The ceiling is 23 of 38 —
the direct-routed subset — and readings of 18 → 21 → 22 were converging on that,
not on 38.

**So the learning branch splits rather than the gate loosening.** There are now
five empty states: engine disabled, no nodes yet, **zero coverage** (nothing
graduated — deliberately silent about symptoms, because with no detector able to
fire "no symptoms" would describe the instrument), **partial coverage** (new),
and the green all-clear. The partial state names the blind detectors and the
node count each cannot judge, and says in as many words that this is a statement
about COVERAGE, not health — it does not claim those nodes are fine.

**The open-episode disclosure was structurally unreachable.** Added in v0.43.1,
it sat only in the green branch — behind the gate above — so in production it
could never render. It now belongs to every no-symptom state. Without that move
the fourth state would merely have relocated the trap. This is the same shape as
the v0.36 inert learning loop: a feature wired, tested, mutation-proven, and
dead.

**Two existing tests changed COPY, not invariant.** Both used partial-coverage
fixtures and asserted the word "Learning"; they now assert the partial-coverage
headline. Every load-bearing assertion in them — no green all-clear, the three
per-series counts, the band qualifier surviving every width — is unchanged. The
band-qualifier test now matches the headline by its GLYPH rather than its
wording, since the headline sheds words at narrow widths and pinning the wording
would fail a shorter-but-honest headline while missing a dropped band.

**Not fixed here, and worth naming:** `fresh 410 of 363,586 (0% lifetime)` on a
46-day-old node means rssi/rtt learning is starved regardless of routing. This
release makes the screen honest about the consequence; it does not change the
evidence cadence that causes it.

940 tests, 398 mutants (0 survived, 0 missing, 0 invalid).

## 0.45.0 — 2026-08-31

**Nothing is clipped into a plausible lie, and a symptom's whole life reaches
the Log.**

**Cluster member ids were clipping into an INNOCENT node.** The edge-cluster
detector populates `Symptom.members`, and no screen read it — the ids survived
only inside an evidence string that `truncate` cuts mid-list, so `#4, #17, #23`
rendered as `#4, #17, #2`, naming a node that is not degraded. The identities
now have their own row, shed as **whole tokens** with a disclosed `+N`, and the
evidence line carries the count alone. Two copies of the same data, one of them
lying, is the shape of the defect; deleting the lying copy is the fix, not
shedding it more carefully.

**A shared composer, `shedLine`.** The rule already existed in one place
(`detail.ts`'s `pushRoute`: *overflow drops WHOLE tokens with a dim `+N`, never
a character clip*) and was stated in another (`chrome.ts`: *an undisclosed drop
is a smaller lie than a clipped `NOISE -9`*). Three worklist items collapse into
applying it. `fieldStrip` could not serve: it measures against `view.cols` with
no indent budget, no protected head, and returns one row.

**A blocked reason stopped making sense at 80 columns.** The candidate row ended
in `truncate` with the ⊘ chip last, so the longest blocked candidate came back
as `⊘ RF-link symptom — re-interviewing will not r` — a sentence that stops
mid-claim, on the one row whose entire job is to say why NOT to act. It now
moves to a continuation row whole. The longest reason was also shortened at
source, with an upstream test bounding every blocked string to the chip budget:
a renderer cannot fix a reason that is too long to carry.

**A route rebuild deletes manually-set priority routes, and nothing said so.**
`grep -rni "priority route"` hit three lines in the repo, none of them on a
surface an operator reads before acting — so the loss was discoverable only by
losing it. Both `healNode` and `rebuildAll` now name it in the confirm box.

**A destructive caveat only rendered if its candidate ranked first.** The
grounding line was gated on `i === 0`, so a caveat on a second-ranked candidate
appeared at NO terminal size and widening never helped. It is now gated on the
caveat itself — deliberately not on `blocked != null`, because the planner
blocks every executable when write actions are off, which would ground all three
candidates on every card of a read-only install.

**The Log recorded a symptom's onset and nothing else.** A symptom that
appeared, escalated `watch → crit` and cleared produced exactly ONE line — the
least severe thing that ever happened — and an operator reading the log had no
way to know it had ended. Onset, escalation and clearance are now all recorded,
extracted as a pure `diffSymptomLog` because the tick that owned the loop is
unreachable from tests. A de-escalation stays silent (it is not news, and on a
flapping node it would double the volume), and a clearance is logged at `info`
however severe the symptom was — a red line saying a problem ENDED reads as a
fault.

**Two defects on one log string.** It called every subsumption "(under mesh
event)" while REMEDY distinguished an edge cluster, so a node folded into a
cluster was logged as belonging to an event that did not exist. And
`narrative.split('.')[0]` cut a one-decimal number in half: a node silent 7.2 h
logged "…has not been heard from in 7". Both fixed by shared helpers, and the
sentence splitter is now a sentence splitter — a period followed by whitespace,
which a decimal point never is.

**Also:** the probe lifetime-tally caveat is gated on the ratio it qualifies
rather than on the self-proven counter, so the worst case — a fully blended
history with zero self-proven credits — stops being the one case with no
caveat; it has a short form so it cannot clip; and node-down's narrative no
longer asserts auto-ping behaviour it cannot check, which the planner already
states conditionally on the surface that reads the config.

936 tests, 395 mutants (0 survived, 0 missing, 0 invalid).

## 0.44.0 — 2026-08-31

**The ledger's voice: every number it acts on, said out loud — and harm made as
hard to claim as help.**

**A driver refusal is classified on the ERROR CODE, not on prose — and the
guessed prose was wrong.** v0.43.1 shipped a family of phrasings invented
rather than observed. Read against the actual zwave-js source (15.28.0,
`Controller.removeFailedNode`), it was wrong three ways: it matched strings the
driver never emits, it missed the single most likely refusal — zwave-js pings
the node **three times** before asking the controller, then reports "responded
to a ping" — and it read the driver's own explicitly ambiguous reason ("the
controller is busy **or** the node has responded") as a definite refusal.
`ZWaveErrorCodes` exists, in the library's own words, *"to identify errors
without relying on the specific wording of the error message"*, and the code
reaches the add-on twice over: `ZWaveError` appends ` (ZW0361)`,
`FailedZWaveCommand` prefixes `Z-Wave error 361 - `, and Home Assistant forwards
both unchanged.

One further correction, from reading the driver's control flow rather than its
strings: `· Node N is not in the list of failed nodes` reads like a refusal and
is not one. That branch is reached only after all three pings have **failed**,
so the device is already proven silent — it is the controller disagreeing with
the driver, and scoring it as a misdiagnosis would indict the ghost-suspect
detector for being **right**.

**`worse` is no longer folded into `no-change`.** `scoreRecovery` distinguishes
a regression at eight separate sites and the tally then discarded all of it, so
an action that harmed 40% of the time and one that was merely useless rendered
with identical words. Both arms now carry a decayed regression count, and it is
disclosed on both screens.

**Harm is gated exactly as hard as help.** The first cut of that warning fired
on a bare point ratio over 0.2 with no sampling gate and no control comparison,
while the benefit claim requires a Wilson lower bound to clear the base rate by
the effect size. One regression on one node at n≈4.7 printed a yellow warning
against the planner's own recommendation — and moving that same regression
earlier in the sequence made it vanish, because the decayed `n` differs by
position alone. It now needs the bound to clear the **control arm's own
regression rate** (if the symptom self-worsens 35% of the time, an action that
worsens 21% is better than doing nothing) across at least two distinct nodes.
It is also **appended** to a granted claim rather than replacing it: returning
early on harm hid a claim ENGINE was simultaneously rendering in green from the
same ledger row.

**A confounded episode now feeds neither arm.** The v0.40 rule — a node that
died or was remediated mid-episode is not a clean observation — was applied to
the control arm only, while the action arm was still being fed. That matters
more now `worse` is tracked: a death generates re-routes and S2 resyncs by
construction, and `worse` for those metrics is literally `after > before`, so a
death could manufacture a harm verdict against whatever action was in flight.

**A dead learning loop rendered as a clean bill of health.** ENGINE has always
had two branches — "no outcome ledger, the learning loop is off" and "no open
episodes, the healthy steady state" — and `openEpisodes()` returned `[]` for
both, so an install with no baselines store showed the second. The distinction
survived only in a test mock that omitted the member; making the three ledger
accessors **required** on `DataProvider` is what exposed it.

**`reset()` never marked the store dirty**, so the mesh-identity write-through
was a silent no-op and the old network's ledger stayed on disk. The new
"identity changed" event announced a wipe that had not been persisted.

**Also:** episode closures reach the log ring (`worse` at warn, never error);
in-flight episodes discarded by an identity change are counted; `node-down`
discloses why it is structurally unscoreable, wrapped rather than cut mid-word;
the Wilson bound rides a granted claim as `≥46% at 95%`; arms below readiness
say "still learning (n≈2.0 of 4)" instead of borrowing a measured verdict's
words; an arm with no control arm says so rather than "not distinguishable";
REMEDY's efficacy notes drop whole clauses to fit instead of clipping `· 12
nodes` to `· 1`; ENGINE emits each fact as its own bit so a regression count
survives 80 columns; the dead `Episode.band` field is gone; and the
`as unknown as ZwaveDataSource` cast at the index seam is deleted — it was
hiding a real divergence.

914 tests, 378 mutants (0 survived, 0 missing, 0 invalid). An adversarial
review raised 44 findings against the first draft of this release; 35 survived
refutation and are fixed here.

## 0.43.1 — 2026-08-30

**Four numbers the engine acted on and never showed, and one accusation it
could not make honestly.**

**A driver refusal now reaches the ledger — scoped to the detector that asked
for the action.** `refused-misdiagnosis` and the `falsePositives` counter two
screens gate a warning on were structurally unreachable: the action runner's
catch discarded the driver's words and reported a bare `false`. DESIGN.md gave
two reasons for deferring this, and both are addressed. Classification happens
in `zwaveActions.run()` where the message is still in hand (`refused` only if
the driver says the node is not failed or is responding; `transport` otherwise,
which indicts nothing). And attribution is scoped by `REFUSAL_INDICTS` in
planner.ts to the symptom kinds whose own plan offers that action — a refused
`removeFailed` reaches `ghost-suspect` and nothing else. Without that scope, a
node that was both `ghost-suspect` and `rtt-degraded` would have had its RTT
detector marked a false positive because the controller said the node is not
failed, an argument against acting on evidence that does not exist. The table
is asserted against `planFor` itself so it cannot drift. **Success** attribution
stays node-wide: an action that worked may well have fixed every symptom on the
node.

The exact production wording of a refusal is **unverified** — this add-on
reaches the driver through Home Assistant's WS API and no genuine refusal has
been captured on this fleet. The family of phrasings is a best reading, and a
miss degrades to `transport` and indicts nothing. Because that silence is
exactly what kept the verdict unreachable for four releases, every unmatched
`removeFailed` failure now logs its verbatim text with the instruction for
correcting the family, so the first real refusal captures itself.

**The Wilson lower bound crosses the boundary.** It decides every efficacy
claim the engine makes — `expectedEfficacy` is withheld until it clears the base
rate plus the effect size — and it was computed inside the gate and discarded at
the return. REMEDY could say "not distinguishable from self-healing" about an
arm that visibly succeeded 8 of 9 times with no way to say why. It now reports
the bound *and the bar it fell short of*: "even pessimistically 52%, short of
the 65% bar (60% self-heal + margin)". Reporting the bound against the bare base
rate would have been worse than silence — any arm in `[base, base+0.05)` would
have printed two numbers saying it won, beneath a verdict saying it did not.

**"Every node has a graduated baseline" measured one series in one time band.**
`engineStatus()` counted nodes whose *timeout* baseline had graduated in the
band containing now, and REMEDY rendered that as a claim over all three series
and all six bands. A fleet with an empty RSSI baseline read fully learned; the
same fleet could read learned at 03:00 and unlearned at 15:00 with nothing
having changed. The status is now per-series and carries its band; the green
all-clear waits for all three; an empty roster gets its own state instead of
passing every `0 < 0` comparison and asserting three graduated series from zero
observations. At 40 columns the counts are dropped whole rather than clipped to
`rssi 1` where the truth was `12/39`, and the band survives in a compact form
rather than being truncated off the end of the headline.

**A decayed weight was printed as a count.** `n` saturates near 33 and is not a
tally; the node count beside it is. Seven closures on seven nodes give 6.4005,
which rounded to `n=6 · 7 nodes` — a self-contradiction in identical styling on
an ordinary run. Both screens now write `n≈6.4`, share their wording through a
new `ledgerText.ts`, and agree that `nodes === 0` means *unknown* and says so;
REMEDY used to fall silent where ENGINE disclosed it. ENGINE's LEARNED block
gains a one-line glossary, rendered only when a weight is actually on screen.

**Also:** REMEDY's all-clear discloses episodes the ledger is still scoring — an
episode in its confirmation window has no live symptom by construction, so the
screen could print an unqualified all-clear while the ledger was mid-experiment
on three nodes.

877 tests, 350 mutants (0 survived, 0 missing, 0 invalid).

## 0.43.0 — 2026-08-30

**Three things the TUI could not show, and one contract that lied.**

First batch against the re-triaged gap list (47 items with implementable specs,
deduplicated against v0.42.0 HEAD).

**The coarse-tier contract named a field the runtime object does not have.**
`DataProvider.evidenceCoarse` declared `{ t0, samples, routeChanges? }` while
the value is a `CoarseBucket` whose count is `n`. Any consumer reading
`.samples` would have got `undefined` with the compiler asserting it exists,
and the entire RF content of the persisted multi-day tier — per-bucket RSSI
min/mean/max, RTT, timeouts, drops, flaps, S2 resyncs, worst negotiated rate —
was unreachable BY CONTRACT from every screen. Declared as the real type, which
immediately caught a screenshot fixture built on the invented shape.

**`driverWsStatus()` was a dead accessor** — defined the day the driver-WS
client shipped, read by nothing, not even declared on the interface. That
socket is the source of bgRSSI, S2-resync detection and the real `lastSeen`, so
a dormant or schema-mismatched link degraded three signals with nothing saying
so. ENGINE now carries a DRIVER LINK line.

Classified on the **state, not the prose**: the first cut of this fix
pattern-matched the human status sentence and rendered three unhealthy states
as benign — the initial `not started`, and every backoff line, whose text is
`${reason} — retry in Ns (attempt N)` and need contain none of the words a
regex looks for. The client has exposed a proper `DriverWsState` enum since it
shipped. This is the third time this cycle that classifying on rendered text
has been wrong (after the burst label and the echo label).

**The route-failure panel had never rendered on this mesh.** It was
leftover-funded, and on 39 nodes the tree fills the body at every ordinary
size, so the pad is zero — and worse, it was appended ONLY in the
non-scrolling branch, which a 39-node mesh never takes. The one panel in the
TUI that names a suspect LINK rather than a suspect node was, in practice,
dead. It now has a small guaranteed allocation, which is cheap precisely
because it is rare: the panel returns empty on a healthy mesh, so a healthy
mesh renders byte-identically. This replaces a deliberate v0.35 invariant; the
obsolete mutation entry was DELETED with its reasoning recorded rather than
left to rot into a MISSING anchor.

That guarantee made the disclosure path reachable far more often, and the
existing mutant proved its arithmetic unpinned — a "+N more" that
double-subtracts its own row silently drops a link. Now pinned on the property
that distinguishes the two: the panel must FILL its allocation.

850 tests. 323 mutation entries: 319 killed, 0 survived, 0 missing, 4 equivalent.

## 0.42.0 — 2026-08-30

**Traffic outranks the driver's Dead flag.**

Written from a live incident. Node 49 ("Garage Workroom") ignored SIX
consecutive pings over ~12 hours — the ladder's three, a manual one, and two
more after a restart re-armed the ladder — and was declared `node-down`. The
operator then turned it on and off, and it answered immediately, coming back
grade A with +25 dB of margin and a direct 100 kbps route.

HA's ping button issues a NOP. That device does not answer NOPs. Every
conclusion the engine drew — Dead status, the remediation ladder, the give-up,
the `node-down` symptom — was drawn from the one frame it will not reply to.
`status === Dead` is the driver's REACTIVE opinion (set on a failed
transmission, cleared on a successful one), and the engine had been treating it
as a measurement of reachability.

It no longer does. A node **heard from inside the dwell** is demonstrably
reachable at that instant, so the dead lane skips it: no remediation budget
spent, no human summoned. A genuinely silent Dead node is still remediated
exactly as before — the guard must not swallow the case the ladder exists for,
and a test pins that.

The stale flag is announced once per outage rather than silently skipped:

    auto-ping: node 49 reads Dead but was heard from within the dwell —
    trusting the traffic over the flag; no probe spent, no human needed

Silently skipping would have been worse than the old behaviour — a Dead node
the engine never touches and never explains.

**The give-up now says only what it measured.** It used to assert the node
"needs a human". It now reports unanswered NOPs and explicitly denies the
stronger claim, leading with the step that actually worked:

    did not answer 3 pings — giving up. That means it ignored 3 NOP frames,
    NOT that it is unreachable: try OPERATING the device (a real command often
    lands when pings do not), then a manual ping, then check its power.

ENGINE renders the condition on the node row as `reads Dead but TALKING —
stale flag`.

847 tests. 316 mutation entries: 312 killed, 0 survived, 0 missing, 4 equivalent.

## 0.41.2 — 2026-08-30

**"We could not sample it" is not "it was brief" — and three more the audit found.**

A 44-agent audit spanning four version windows produced 39 verified findings.
The one that mattered was about this project's own v0.39 work.

**The transient taxonomy was over-claiming.** For an ECHO-ONLY node — one whose
only fresh readings are its 120-minute sweep replies — the before-side evidence
floor is unreachable *whatever the symptom's duration*. So `transient` was
arithmetically guaranteed rather than measured, and every such closure asserted
"degraded state ended before its evidence floor" on evidence that could not
distinguish that from "we only ever got one look". That is the v0.36
before-window starvation surviving, relabeled as a physical phenomenon — the
exact dishonesty the taxonomy was built to end. Caught on the first transient
closure to reach production.

Duration is the signal that separates them. An episode open past five minutes —
the span of a full verification burst, so every opportunity the engine can
create to fill the window has passed — that STILL has not reached its floor was
limited by the device's reporting rate, not the symptom's brevity. Those now
close as `undersampled`, with their own counter, closure tag and screen rows.
Genuinely brief episodes keep `transient`, which now means what it says.

**A give-up no longer precedes its own evidence.** The answer grace (90 s)
exceeds the tick (60 s), so the decision pass that exhausted the budget
announced "STILL DEAD — needs a human" up to one tick BEFORE the final
attempt's probe could be judged. The announcement now waits for no probe to be
outstanding. The audit recommended hoisting the judgment loop above the
decision instead — implemented, and a test immediately failed: judging first
stamps probe attribution before the sweep reads it, so a node's own traffic
gets credited to the add-on's probe. That trades a broad, permanent accuracy
loss on every echo-only node for a narrow, rare ordering nicety. Reverted.

**The persisted reply-rate counters now say what they are.** They are lifetime
tallies, never migrated, and on a long-lived install they blend definitions
that changed under them: before v0.40.2 every probe lane fed the denominator,
and every restart credited one fabricated "self-proven" per node from the
previous process's echoes. The audit found 13 of 35 nodes whose ONLY
self-proven credit is one such boot wave. DETAIL now carries that caveat
instead of presenting a lifetime tally as a clean measurement.

**The advertised backoff ladder was wrong on four operator-facing surfaces** —
startup banner, code comment, add-on config help, and the DOCS option table.
At the shipped `max_attempts = 3` the waits are dwell 10 m + 10 m + 30 m, so a
node reaches "needs a human" in about 50 minutes, not the ~110 that
"backoff 10/30/60m" implies. The 60 m rung governs the third wait onward, which
an operator reaches only by raising `max_attempts`.

842 tests. 310 mutation entries: 306 killed, 0 survived, 0 missing, 4 equivalent.

## 0.41.1 — 2026-08-29

**The ENGINE screen found a fabrication in its own first render.**

Within minutes of v0.41.0 reaching the Pi, the new LEARNED block printed:

    route-churn
      self-heal 100% (n=1.0, 0 nodes)

`Efficacy.nodes` is **0 when UNKNOWN** — a ledger file written before node
provenance was tracked — not "zero nodes agreed". Beside a positive n that
reads as a measured zero, and this is precisely the number that separates "six
nodes agreed" from "one node repeated six times", which the arms being marginal
by design makes load-bearing. An arm with no recorded provenance now says
`sources not recorded`.

A pre-release review had flagged this shape as a warn; seeing it on the live
fleet settled it.

838 tests. 305 mutation entries.

## 0.41.0 — 2026-08-29

**The ENGINE screen — the engine's own runtime, finally visible.**

A 90-agent gap analysis asked what the TUI shows against what the engine knows
and generates. 83 gaps survived adversarial verification, and the dominant
theme was one sentence: the engine had outgrown its screens. Auto-ping — the
one thing this add-on does WITHOUT a human pressing a key — had **no accessor
anywhere in the codebase**, so its suppression state, ladder position, miss
streaks and probe debt were reachable only by tailing the container log. The
M5 ledger was write-only from the operator's chair: episodes opened, ran and
closed with their verdicts going to stdout, so REMEDY could read "All clear"
while an experiment was mid-flight, and `baseRate` reached a screen only as
a parenthetical inside an efficacy claim on REMEDY (`vs 40% self-heal`) — never
on its own, and never with the `n` or the node count that make it mean
anything. `controlNodes` had been tracked, persisted and restored with no
getter at all.

**New: ENGINE (key `9`).** Three blocks, ordered so a small terminal drops the
least operational content last, and pinned by tests at the modal 80x24:

  AUTO-PING    live suppression and why, fleet counts, and one row per node the
               ladder is tracking — dead-since, attempt n/max, next retry,
               miss streak, unsent launches, and both give-up states.
  LEDGER LIVE  the open episodes, with the confirmation window called out: a
               node being scored has already recovered, and reading it as
               "degraded" is the opposite of the truth.
  LEARNED      per kind, the control arm WITH its n and node count, the action
               arms with their efficacy, and the unscoreable tallies apart.

Behind it: `AutoPingSnapshot`, `openEpisodeDetails()` and `controlArm()`, each
pinned across the production bridge — a screen reading an optional provider
member the bridge forgot to wire renders a silent blank, which is exactly the
v0.33 defect this release exists to stop repeating.

**Render honesty.** The sharpest instance was one the analysis itself
under-weighted: auto-ping logged through the OPERATOR's sink, so the Log screen
attributed every autonomous probe and every give-up notice to you. Events now
carry `source: 'engine'`, rendered apart — and the kind word, which hardcoded
"operator action" one layer up, follows. Also fixed: the quiet-node narrative
no longer asserts "the sweep has asked and nothing has come back" on installs
where auto-ping is off by default or the sweep is disabled; the planner no
longer claims auto-ping "may already have" pinged when it cannot check; Detail's
`Sig 2h` no longer labels a span that is three minutes on a chatty node and five
days on a quiet one; and the Log's empty state stops blaming your filters for a
ring that is in memory only and empty after a restart. Every screen's `1-8`
keycap became `1-9` — a ninth screen made the old hint false.

Known limitation, recorded rather than papered over: the `index.ts` wiring that
points auto-ping at the engine log sink is not reachable from any test. The
sink itself is pinned; the wiring is guarded by review only.

**A pre-release review caught the first cut of the provenance fix wired one
layer too high.** It relabelled auto-ping's *narration* while the lines that
describe the write itself — `ping node 5 → failed: …`, emitted by the shared
ActionRunner and RED-latched — still said `operator`: an error line demanding
acknowledgement from a human who touched nothing. Provenance is now a property
of the CALL (`ActionOrigin` threaded through `run()`), not of the runner. The
review also caught the screen clipping a measured 41% to `4`, dropping a
node's "GAVE UP — needs a human" entirely at 80x24 because it sorted last, and
printing `sweep-due 0` on suppressed passes that never read the queue. Bits are
now emitted whole in alarm-first order with the remainder disclosed as `+N`,
and an uncomputed queue reads `—`.

837 tests. 304 mutation entries: 300 killed, 0 survived, 0 missing, 4 equivalent.

## 0.40.2 — 2026-08-29

**A probe that never left is never judged — and four more the audit found.**

A 36-agent audit of the v0.40.1 run refuted the regression this release was
opened to investigate, and found something considerably worse underneath it.

**CRITICAL — transport failures were silently blamed on the node.**
`zwaveActions.run()` catches its own errors and RETURNS `{ok:false}`; it never
re-throws. Every probe lane guarded its launch with `.catch(unpendProbe)` — a
promise that could not reject. `unpendProbe` had never executed in production:
zero "could not be probed" lines across the 1206 probes in the retained log — and the defect predates these three releases; the retained window is simply where it was measured. So an
HA WebSocket outage, a Core restart, or a missing ping button was judged a
moment later as THE NODE failing to answer. The audit caught it red-handed in
the corpus: during a Core restart a node logged `did NOT answer` while never
going Dead — because the button press never reached HA, so the driver never
attempted a transmission. Costs: the log blamed the device; `probesAsked`
incremented without `probesAnswered`, permanently poisoning a persisted counter
the Detail screen colour-codes; and worst, the dead lane books its attempt
BEFORE the call, spending a node's 3-attempt budget on packets never sent.
Fixed: a resolved `ok:false` is treated exactly like a rejection, and the dead
lane refunds the attempt it booked. (This release's own test caught the first
version of that refund reading the counters after the increment — handing back
the value the attempt had just spent.)

**Only the fixed-cadence sweep feeds the persisted reply rate.** Verification
bursts and dead-remediation probes are symptom-correlated — a node under
investigation took 22 probes against every peer's 13 — so folding them into one
denominator destroyed the cross-node comparability the v0.37 sweep was rebuilt
to provide. Probes now carry their lane; only the sweep is counted. Misses in
every lane still log and still move the streak.

**Unknown attribution is no longer credited.** The first sweep after a restart
cannot tell a node's own traffic from the previous process's probe echoes; the
old code called it "on its own" and credited it — 35 fabricated labels and 35
false persisted credits per boot, fleet-wide. It now says exactly that, and credits
nothing while attribution is unknown — a node that speaks on its own before
any probe of this run has been judged is also left uncredited, which
under-credits rather than fabricates.

**A closure line carries the deciding quantity.** The counts proved the floors
were met but not why the verdict landed; a counts-only line is equally
consistent with `improved`, `no-change` and `worse`, and the resolved episode
is never persisted. Medians, event counts and the timeout rate now ride along.

**The confound guard sees a sub-tick death.** It level-sampled status and
missed excursions between samples, while the event-driven flap counter that
saw them was discarded. It now consults both.

Also: departed nodes no longer leave a miss streak, pending probe, verify
timestamp or give-up flag for a re-included id to inherit; the echo label
carries its measured silence; and the ledger's structural dead zone (a control
base above ~0.847 makes its action arm uncreditable at any n, because decay
caps n at 33.3) is now documented in DOCS rather than silently absorbed.

Refuted by the audit and left alone: the "escalating unheard signal" v0.40.1
was accused of destroying. 187 of v0.40.0's 187 unheard labels read exactly
"120m" — staleMs is both the probe cadence and the recency threshold, so the
sweep pinned the number it was thresholding, on nodes answering every probe.

**A pre-release review caught a critical regression in the first cut of this
release.** Refunding the dead lane's attempt ALSO handed back its backoff
clock, and with `tries` back to 0 the ladder's `BACKOFF_MS[tries - 1]` indexed
at −1 → `undefined`, so the throttle silently vanished: 190 pings in 200
simulated minutes against the ladder's 3, "attempt 1/3" logged every minute,
and the give-up notice unreachable — on a node the engine had never actually
managed to probe. Worse, this release's own test was complicit, asserting the
loop's existence as the desired outcome. Launch failures now carry their OWN
bounded budget and announce themselves separately ("could not be probed 3× in
a row — the probe never left this add-on"), the backoff index is defined at
zero recorded attempts, and the test pins both the bound and the spacing. The
same capture-order trap was found and fixed in the sweep lane's cadence clock.

822 tests. 283 mutation entries.

## 0.40.1 — 2026-08-28

**The echo label follows attribution, never the threshold boundary.**

The first production audit of v0.40.0 (48 agents; 42 findings confirmed, zero
critical, and a run with zero errors, 100% probe answering, nodes 49/57 clean
for 40+ hours, both episodes at the 2-burst norm, every shipped feature
verified live) surfaced one residual defect worth fixing now: the echo-vs-
unheard label split still jittered at the staleness boundary. A probe-echo-
only node whose answer was 119 minutes old read "nothing heard past our last
probe's answer"; at 121 minutes it read "unheard for 120m" — the same
physical situation split by sub-minute scheduling, sticky per node
(production node 7: "unheard" on 8 of 10 sweeps while answering every single
probe). "Unheard" was false in exactly the way this release cycle set out to
eliminate.

The echo label is now routed by attribution alone: a node whose lastSeen sits
at or behind the add-on's own last answered probe reads echo at any age.
"Unheard" is reserved for nodes with nothing on record past what the add-on's
probes produced and no probe answer of the add-on's to point to either — which
keeps it honest for the one case that earns it (a node that last spoke on its
own, long ago).

The audit also observed the documented once-per-boot attribution reset at
scale (~35 fabricated "confirming" labels per restart) — left as documented:
bounded, diluted, and worth revisiting only if boots become frequent.

817 tests. 268 mutation entries: 264 killed, 0 survived, 0 missing, 4 equivalent.

## 0.40.0 — 2026-08-27

**The audit queue, all four items — measurement integrity for the instruments
the engine trusts most.**

**Self-proven means the node's own voice, not the add-on's echo.** A probe
answer advances `lastSeen` too, so "already heard 120m ago on its own —
confirming" was routinely the node answering the PREVIOUS sweep's probe — a full
staleness threshold of silence described as confirming — and for
quiet-but-answering nodes the confirming/unheard split was a sticky sub-minute
scheduling bias, persisted as if it were device behavior. Self-proven now
requires lastSeen to have advanced strictly PAST what the add-on's own last
answered probe put on the record, and the echo case gained its own honest sweep
label ("silent since answering our probe Xm ago — probing for its own voice").

**Every probe gets its own judgment.** awaitingAnswer was a single per-node
slot, and 60s burst spacing under the 90s answer grace meant each new probe
overwrote the pending judgment: only the LAST probe of every 5-probe burst was
ever judged, and a node dying mid-burst logged five misses as one "1st
consecutive miss". Pending probes are now a per-node list, judged oldest-first
— and each entry carries its own self-proven flag, because the flag slot had
the same overwrite disease (found by this release's own new test).

**Confounded closures are credited to neither arm.** An episode whose node
went Dead mid-episode, or on which a successful remediation ran unattributed
(the confirmation-window skip), can no longer book a control-arm "improved" —
the audited exemplar was a revival the add-on's own dead-remediation ping
caused, recorded as spontaneous. Counted apart (counter, closure tag, REMEDY
row), non-improvements excluded from the control n as well.

**Boot-grace trusts only a clock that PROVABLY carried through the outage.**
The "no battery RTC" premise is falsified on this host: the Pi 5's RTC held
time to 0.2s through a 59-minute power cut while the uptime-only guard
discarded the fine ring ~20s AFTER NTP had confirmed the clock. The proof of
carrying is an age reading strictly greater than this boot's uptime plus
slack — only a clock that kept running while the host was down can show it.
Both RTC-less signatures (near-epoch and file-restored) start fresh exactly
as before.

**A 25-agent pre-release adversarial review earned its keep twice.** It caught
one CRITICAL before ship: the Dead-transition confound guard marked dead-flap
episodes — but Dead status is that symptom's own definition, so the guard
built to protect the arms would have structurally starved the dead-flap
control arm forever (the v0.36 inert-loop disease). It also caught the first
draft of the clock rule failing open on RTC-less hosts (file-restored clocks
read at-or-past the save), same-tick twin probes sharing one timestamp (a
transport failure could withdraw the OTHER lane's pending judgment; one
silent instant counted as two misses — the sweep now stands down for a node
owed a verification probe that tick), an unpinned unpendProbe property, an
attribution swallow window now documented as a conservative tiebreak, and a
stale package-lock version. All fixed and mutation-pinned.

The full harness caught eight anchor drifts across the refactors; all
repointed and killed.

816 tests. 267 mutation entries: 263 killed, 0 survived, 0 missing, 4 equivalent.

## 0.39.0 — 2026-08-27

**The instrument fired, the diagnosis landed, and a transient is no longer an
evidence gap.**

v0.38.2's closure arithmetic paid for itself on its first unverifiable closure:

    episode 55:rtt-degraded unverifiable (no action)
      [before fresh=1 rtt=1 rssi=1 rate=y | after fresh=5 rtt=5 rssi=5 rate=y]

Ten probes asked, ten answered — and the counts settle the three-mechanism
question the release was shipped to answer. The driver delivers `rtt` on every
fresh sample (eight windows observed, rtt == fresh in all of them); probes do
not collapse (five probes → five readings in the after-window). The starving
side is the BEFORE-window, and correctly so: `refineBefore` stops the moment
the symptom clears, because folding recovered readings into the degraded
window would compare the node against itself healthy. A degradation that lasts
one sample freezes its before-window below MIN_OBS forever.

That is structural, not fixable — the same distinction the v0.38 unprobeable
split drew, and conflating it with fixable starvation drains the same signal.
So `resolve()` now classifies: an `unverifiable` whose before-window failed its
kind's floor while the after-window met its own counts as a TRANSIENT — its
own persisted counter, a cause tag on the closure line, its own REMEDY row.
The per-side floors are factored into one exported `sideFloorMet` (verdict and
classification share it; `scoreRecovery` keeps only its comparisons), which
also names the original asymmetry in one line: rate's floor is one fresh
reading, rtt's is three, so the same one-sample blink scores the first and
starves the second.

Considered and rejected: skipping the confirm burst once the before-window is
frozen. Those five probes fill the after-window on quiet nodes — without them
the transient would misclassify as an after-side starvation and land back in
the fixable counter.

A pre-release adversarial review (10 agents; the verdict-preservation lens
fuzzed old-vs-new scoreRecovery over ~1M boundary-heavy windows, 0 diffs)
caught one real defect before it shipped: the route metric's before-floor
conjoins symptom presence with lane VISIBILITY, so hours of real churn under
a dark LWR lane would have booked as a "blink" and left the fixable counter.
The classification now also requires the metric's lane to have been watching
(and a null before-window never classifies — zero evidence is no basis to
claim the state was brief). The review also found the REMEDY row and its
provider hop were wire-only — the v0.33 dead-M-key class — now pinned by
screen and bridge tests plus mirrored mutants.

The full harness caught four broken entries across the refactor: two true
anchor drifts from the floor factoring (route/s2 gates), one from the closure
line gaining its tag, and one `&& false` mutant that stopped compiling for
exactly the v0.35 reason (dead code strips the resolve-head narrowing) —
rewritten reachable.

799 tests. 247 mutation entries: 243 killed, 0 survived, 0 missing, 4 equivalent.

## 0.38.2 — 2026-08-25

**Instrumentation for the one residual defect, and a label that lied twice.**

A 25-hour review of v0.38.1 confirmed both its fixes working — five control-arm
closures against zero in the project's prior history, `baseRate` computable for
the first time, zero sleeping-node episodes — and isolated one residual defect
with a perfectly clean signature: every `rate-fallback` closure scored (6/6),
every `rtt-degraded` closure on the same nodes went `unverifiable` (3/3), under
identical ten-probe treatment. Same node, same probes, same windows; only the
metric differs. `rate` needs one fresh reading per window; `rtt` needs three
non-null RTT readings, and something starves them even when every probe answers.

Three candidate mechanisms — the driver omitting `rtt` from statistics events,
the sampling cadence collapsing probes, the before-window refinement stopping
early — and the log could not tell them apart. So, per this cycle's hard-won
rule, the fix is measurement first:

**Every closure now shows its arithmetic.**

    episode 3:rtt-degraded unverifiable (no action)
      [before fresh=5 rtt=1 rssi=5 rate=y | after fresh=5 rtt=0 rssi=5 rate=y]

The next rtt-degraded closure names the failing floor and its shortfall.

**The burst-start label is now queue ground truth.** The review also caught the
diagnostic itself lying: the "+180s slow gaps" reported by the previous audit
were burst BOUNDARIES, mislabeled because a symptom clearing mid-burst makes the
open→confirm pause shorter than the 4-minute heuristic threshold. Second
generation of time heuristic to lie in an audit. `drainVerifyRequests` now
returns `{ id, first }` from the queue's own budget bookkeeping, and the label
rides the flag — no pause of any length can forge or hide a boundary.

The type change rippled through nine call sites; the compiler found every one.
The full harness caught two MISSING anchors from the change (sixth and seventh
of the cycle) and one direction of the flag initially untested — all closed.

786 tests. 239 mutation entries: 235 killed, 0 survived, 0 missing, 4 equivalent.

## 0.38.1 — 2026-08-24

**The measurement instrument was the treatment.** A 26-hour audit of v0.38.0
found the system healthy — 15 scoreable closures, zero unverifiable on listening
nodes, learned arms persisting across restarts — and one confirmed design
defect, adversarially verified two-for-two:

Every probe the engine fired — liveness sweeps and verification bursts alike —
was recorded as a `ping` remediation action against any open episode on that
node. All three auto-ping lanes shared the learning `ping` verb; the open-burst
fires within a minute of every episode opening; first action wins. Consequence:
**not one scoreable "(no action)" closure exists in the entire retained log.**
The control arm was structurally starved, `baseRate` stayed null, and
`expectedEfficacy` could never be computed — the "cannot learn" defect
re-created one level up, in the very machinery built to fix it. The stamp even
fired for unanswered probes, since the service call resolves regardless.

`ActionRunner.probe` is the same NoOp ping with `learn=false` (the existing
convention for `controlEntity`/`setConfigParam`). The sweep and verification
lanes ride it; the dead-node remediation ladder deliberately keeps the learning
verb, because there the ping genuinely is the treatment — and a mutant pins each
lane in each direction.

**Unprobeable nodes open no episodes.** The v0.38.0 split counter made the
structural churn visible; one audit window later a single sleeping sensor had
closed 16 unverifiable episodes, each unscoreable by construction. Episode
opening is now gated on `isPingCandidate`, as `node-down` already was. The
symptom still renders; only the pretence of an experiment is dropped. The
counter and resolve-time flag remain for history and for the isListening
mid-episode flip.

Also from the audit, cleared: the second v0.38.0 boot was a clean supervisor
stop/start; the old ws-churn was an HA Core restart; zero probe misses in ~614
is benign (the judge was proven live by the same binary's earlier miss streaks,
and the old 2% baseline came from a quiet-only population plus one sick node).

785 tests. 237 mutation entries.

## 0.38.0 — 2026-08-23

**The last declared-but-unreachable kind, and a counter that conflated two facts.**

### `quiet-node` is emitted at last

Declared in the `SymptomKind` union since the DESIGN table and unemitted for
eleven minor versions — the final instance of the class this cycle has spent
twelve releases clearing. All fifteen kinds now have live detectors.

It fires **earlier** than `node-down`, and from the opposite direction. The
liveness sweep asks every listening node every `staleMs`, and an answered probe
refreshes `lastSeen` — so a mains node whose `lastSeen` has aged past several
sweep cadences means the probes are not landing, while the driver still reports
it Alive because it marks a node Dead only when a transmission it actually
attempted fails. That gap is the window in which a device is already unreachable
and nothing has said so.

Gated on `isListening === true`: a battery or FLiRS device is silent between
wakeups by design, and calling that a symptom would make every sleeping sensor a
standing alert. A node with no `lastSeen` at all is **not** accused — absence of
a reading is not evidence of silence, and a freshly rebuilt roster would
otherwise indict the whole mesh at once. A node already Dead gets `node-down`
instead; two cards for one fault is worse than one.

### Unscoreable-by-design, counted apart

`unverifiable` was one number covering two different facts. Thin evidence is
fixable — more probes, a wider window, which is exactly what v0.36–v0.37 spent
five releases improving. A sleeping device cannot be probed **at all**, so its
windows can never be filled and no effort changes the outcome. Reported
together, the permanent kind silently drained the meaning from a signal built to
flag the fixable one.

`unverifiableUnprobeable(kind)` now tracks the structural kind separately, and
REMEDY renders it as its own line. Probeability is passed in at `resolve()`,
because it is a property of the device that only the data layer knows — the
ledger cannot compute it.

**That plumbing is where a mutant survived**: the ledger half was tested and the
caller half was not, so hardcoding the flag to `false` passed a green suite.
The store can separate the two kinds perfectly and it means nothing if the one
fact it cannot derive never arrives. Same seam shape as five earlier defects
this cycle.

777 tests. 232 mutation entries.

## 0.37.3 — 2026-08-23

**The same error twice: the count was checked, never the span.**

v0.37.2 raised `VERIFY_BURST` from 3 to 5 for margin over the verifier's floor.
Production showed that made it worse. Node 26 took **seven probes at a steady
+120 s** and still closed `unverifiable`:

| | |
|---|---|
| effective spacing | 120 s (70 s requested, rounding up to the next 60 s tick) |
| a 5-probe burst spans | **480 s** |
| the window it must fill | **300 s** |

A burst longer than its own window can never fill it: probes 1–2 age out before
4–5 arrive, so the window holds two or three readings no matter how many are
fired. Raising the count stretched the stream. Both times the count was checked
against `MIN_OBS`, never the span against `WINDOW_MS`.

`VERIFY_SPACING_MS` drops to 30 s — below the tick, so the tick is the limiter
and the real spacing is 60 s. A 5-probe burst then spans 240 s inside the 300 s
window, with two readings spare.

**And a second constraint the span check cannot see.** Releasing one node per
tick is FIFO, so each burst stays contiguous — but node B's burst does not
*begin* until node A's five probes finish, five minutes later. A confirmation
burst is timed to land in one specific window; starting it late puts every probe
past the edge. Tight but late is exactly as useless as spread out. Up to four
nodes are now released per tick.

That second one was found by a **surviving mutant**: the contention change
initially had no test that could fail without it, because span alone doesn't
distinguish FIFO from parallel. The mutant surviving is what showed the real
invariant was burst *start* time, not burst span.

Both facts are now stated as arithmetic in the tests, so they survive any later
change to the tick, the window, or the floor.

769 tests. 227 mutation entries.

## 0.37.2 — 2026-08-23

**The diagnostic refuted the hypothesis, and the real cause was simpler.**

v0.37.1 shipped a measurement rather than a fix, on the theory that verification
bursts were being stretched by contention for the one-per-tick queue. The
numbers came back:

    burst start, 3 owed
    +120s, 2 owed
    +120s, 1 owed
    +120s, 2 owed

Intra-burst spacing held at a steady **+120 s** at every contention level
observed, and a node scored `improved` at the *highest* contention seen. The
contention hypothesis is **refuted**. Shipping the FIFO rewrite it implied would
have been effort spent on a story.

**The actual cause is that the burst had no margin.** `VERIFY_BURST` was 3 —
"exactly the verifier's floor, and no more traffic than that requires", its own
source comment. But `MIN_OBS = 3` means three readings must all land, all be
sampled, and all carry a non-null RTT inside one 300 s window, from a burst
whose tick-rounded spacing already makes it span 240 s. Lose one probe to
ordinary transient RF — measured at ~2 % on this mesh today — or slip a single
tick, and the window holds 2 of 3 and the verdict fails closed. Choosing exactly
the floor left no room for the ordinary. It is now **5**: margin for one lost
probe plus jitter, at one extra ping per episode boundary.

**The diagnostic was also lying slightly, and is fixed.** It reported time since
the node's previous verification probe regardless of which burst it belonged to,
so the minutes-long pause between an episode's open-burst and its confirm-burst
read as a single stretched burst — indistinguishable from the contention it
existed to test for. A gap longer than a burst's own span is now reported as
`burst start`.

**Also documented: battery/FLiRS nodes can never be verified.** `isPingCandidate`
requires `isListening`, so a sleeping device is never probed by any lane — waking
one every cadence would flatten it. Their episodes therefore close `unverifiable`
by construction, which is neither a fault nor fixable, and which dilutes the
"could not be scored" counter that was built to flag the fixable kind. Confirmed
in production: nodes 60 and 61 have never appeared in a single auto-ping line in
the entire retained buffer, while node 32 — listening — scored `improved`.

767 tests. 225 mutation entries.

## 0.37.1 — 2026-08-23

**A diagnostic, shipped deliberately ahead of a fix.**

Two episodes closed `unverifiable` on quiet-but-alive nodes that had received
**8 and 5 verification probes** — the exact case v0.36.3's burst timing was
meant to solve. RTT readings are not the problem: `rtt-degraded` is the symptom
that fired, and its detector needs a fresh RTT reading to arm.

The leading hypothesis is that burst spacing does not survive contention.
`drainVerifyRequests` hands out **one node per tick globally**, while each
node's burst wants 70-second spacing. With a single node owed a burst the three
probes land ~2 ticks apart and fit inside the 5-minute after-window — which is
what happened when node 6 scored `improved`. With several nodes competing, each
one's probes stretch further apart until the burst can no longer fit the window
it exists to fill. Two individually-correct mechanisms — per-node spacing and a
global rate limit — composing badly, which is the same shape as four earlier
defects this cycle.

**It is not shipped as a fix, because the cause is not confirmed.** The add-on
log carries no timestamps and the decision trace prints only on change, so the
actual inter-probe spacing is unmeasurable from outside. A fix aimed at a
plausible story rather than a demonstrated cause is a guess, and this cycle has
already produced two of those (a retracted DNS root cause, and a power-cycle
recommendation for a node a single ping revived).

The probe line now reads:

    auto-ping: node 11 verification probe (episode evidence, +140s, 2 owed)

— the real gap since that node's previous verification probe, and how many nodes
were dividing the one-per-tick queue. If the gaps stay under ~140s with several
owed, the hypothesis is wrong and the cause is elsewhere; if they stretch with
contention, the fix is FIFO-by-node instead of round-robin, which costs no extra
traffic.

765 tests. 223 mutation entries.

## 0.37.0 — 2026-08-23

**A dead node was invisible, and the sweep was measuring the wrong thing.**

### `node-down` — the ordinary outage now surfaces

`dead-flap` requires three Alive↔Dead transitions, so it only ever fires on a
node that is oscillating. The ordinary outage — node dies, stays dead, gets
probed, comes back — produces one or two, and was therefore invisible to the
symptom engine **entirely**: `grep NodeStatus.Dead src/zwave/symptoms.ts`
returned nothing. A node that was dead for hours never appeared on REMEDY.

`node-down` fires for a mains/listening node the driver has marked Dead past a
dwell. Deadness is a driver *verdict* — `Dead` is set reactively, only when a
transmission fails — which is why it is distinct from `quiet-node`, whose whole
premise is that silence is *not* proof of failure.

**It deliberately opens no outcome episode**, and an adversarial review is why.
The first design gave it an `alive` recovery metric so auto-ping's efficacy
could finally accrue. Two independent reviewers, one of them by executing the
real store, showed that metric was structurally incapable of ever crediting the
action: an episode closes only when the symptom goes absent, `node-down` is
absent exactly when the node stops being Dead, so every closure is a recovery,
both arms saturate at `ok === n`, `baseRate` pins at 1.0, and the Wilson gate
needs 1.05 — which `wilsonLower(n, n)` approaches from below and never reaches
at any n. Shipping it would have been the declared-but-unreachable defect class
this project has spent six releases removing, committed inside the fix for it.

A second problem survives fixing the first: auto-ping is applied non-randomly,
only to outages that already survived its dwell, so a control arm would fill
with fast self-heals and the action arm with hard cases. Any difference would
be selection, not efficacy. DOCS §9.7a records both, and `metricOf` returns
`none` rather than manufacturing a statistic that reads like evidence.

### The liveness sweep now asks EVERY node

Through v0.36 it probed only nodes silent past `staleMs`, on the reasoning that
a talkative device proves itself and costs nothing to skip. True for operations,
fatal for measurement: a reply rate sampled only when a node happens to be
silent describes how talkative it is, not how reachable.

Every listening non-Dead node is now asked on the same cadence, and outcomes are
**persisted per node** — `probesAsked` / `probesAnswered` / `probesSelfProven`
on `NodeCoverage`, surfaced on NODE DETAIL as `81/84 answered (96%) · 22
self-proven`. The cost was measured before the trade was made: on the reference
mesh all 35 candidates were already crossing the threshold, so asking everyone
is barely more traffic than asking the quiet ones.

`probesSelfProven` counts probes where the node had already communicated within
the cadence — a bare ratio cannot tell a device whose own traffic keeps proving
it alive from one whose only evidence is the probe. This measures what the
driver cannot: `Dead` being reactive, a node nobody addresses reads Alive
indefinitely.

### Three bugs the implementation surfaced

- Reading `lastStaleAt` **after** `noteStale` overwrote it compared each node's
  last contact against *now* — nothing is ever newer, so every node reported as
  unheard.
- Treating a never-probed node as self-proven declared a device silent for
  eleven hours to be "confirming itself". The honest test needs no probe history
  at all: did it speak within one sweep interval.
- The trace dedup keyed on the whole line including `stale-due`, which now
  churns every tick as the queue advances — a change-plus-heartbeat trace would
  have become a per-minute drumbeat. It now dedups on the decision's shape.

756 tests. 223 mutation entries.

## 0.36.5 — 2026-08-20

Two refinements to signals this release cycle created, both driven by what the
live mesh actually did rather than by what the design assumed.

**A single lost packet is not a warning.** Measured across ~98 probes: excluding
one genuinely broken node, 2 went unanswered — about 2 %, one each on two
different healthy nodes. Each produced a line textually identical to the
fifteenth consecutive failure of a device that was actually down. Consecutive
misses are now counted (`3rd consecutive miss`), any answer resets the streak so
the ordinal always means "in a row", and severity follows: first miss `info`,
streak `warn`. Nothing is hidden — a first miss is still logged — it is simply
no longer called a warning, because a steady drip of false alarm beside the
genuine article teaches an operator to skim past both.

**One node repeating is not six nodes agreeing.** The outcome arms are marginal
by design, so a single pathological device can saturate one. Within hours of the
ledger first working, one flapping node produced six `no-change` episodes and
pushed the fleet-wide `(rtt-degraded, ping)` arm past `minEpisodes` entirely on
its own. The statistics were honest; the provenance was invisible. `Efficacy`
now carries `nodes`, the count of distinct nodes that fed the arm, and REMEDY
renders it inline: `≈ n=6 · 1 node: not distinguishable from self-healing`. It
is cumulative and deliberately not decayed — it answers how *broad* the evidence
is, which does not narrow with age the way a rate does. A ledger predating the
tracking reports `0`, which renders as nothing rather than a fabricated
"0 nodes".

**Harness hygiene.** The full mutation run surfaced **5 MISSING mutants** whose
anchors this cycle's own releases had edited out from under them — the attempt
cap that became a block in v0.36.4, two remedy notes that gained provenance
here, `verifyDue` becoming a thunk in v0.36.2, and the probe-answer line that
gained the streak. A MISSING mutant is silent rot: it sits in the list looking
like coverage while protecting nothing, and a green suite says nothing about it.
All five repointed and individually verified killing.

747 tests. 214 mutation entries: 210 killed, 0 survived, 0 missing, 4 equivalent.

## 0.36.4 — 2026-08-20

**The engine gave up on a node and never mentioned it.** `maxAttempts` is
documented as "attempts per dead episode, after which we stop and leave it to a
human". It did the stopping. It never did the leaving-it-to-a-human.

The gate was a bare `continue` — no log line, no event — and `attempts` resets
only when a node *leaves* Dead. So a node that stays down is abandoned
permanently and in silence. The last thing an operator sees is a failed probe,
and then the log simply moves on, which reads exactly like recovery.

Observed live: node 23 exhausted 3/3 attempts and auto-ping said nothing for the
**next 80 minutes**. The node was very likely revivable that entire time — it
was eventually recovered by a single manual ping. The operator had no way to
know the engine had quit, and the same silence was read as needing a physical
power-cycle, which was wrong.

`decideAutoPings` now returns a `gaveUp` lane. The runner announces it at
**error** severity on both destinations — the one auto-ping message that asks
for action rather than reporting activity — once per outage, re-arming on
recovery so a device that dies again is reported again.

This is the fifth defect of the same class found today, and the most consequential:
the engine going quiet at exactly the moment a human is needed. The others hid
data from a screen; this one hid a request for help.

## 0.36.3 — 2026-08-20

**The after-window probes were landing outside the after-window.** v0.36.0
requested the confirmation burst the instant a symptom went absent. `resolve()`
runs `CONFIRM_MS` (10 min) later and cuts a trailing `WINDOW_MS` (5 min)
after-window — so all three readings were roughly eight minutes old by then, and
every one had aged out of the very window it existed to fill.

Caught in production, not by the suite: node 55, a quiet-but-alive node of
exactly the class this release targets, took **four answered verification
probes** and still closed `unverifiable`. The probes worked; they were simply
measured after they had expired.

`confirmBurstDue` now holds the burst until the pending age reaches
`CONFIRM_MS - WINDOW_MS` — the moment the after-window opens — so the whole
burst lands inside the slice that will actually be measured.

**Widening the after-window would have been the wrong repair.** The confirm
dwell exists precisely so that window settles past the recovery transition;
stretching it back across the confirmation period would re-admit the unsettled
readings the dwell is there to exclude. The burst moves, not the window.

Tests state the fix as arithmetic rather than as a constant — every probe of a
due burst must fall within `[resolve - windowMs, resolve]` — so the property
survives any later change to the dwell or the window. Two mutants pin it.

## 0.36.2 — 2026-08-20

**A gated tick was spending the budget it never used.** The runner drained the
outcome ledger's verification queue while *building* the decision input, and
`decideAutoPings` then returned early at any suppressor — so a tick that sent
nothing still consumed a probe from the node's burst. At one tick a minute, a
five-minute boot window could exhaust an entire three-probe burst without a
single packet reaching the mesh, and the episode closed `unverifiable` exactly
as it had before v0.36.0 fixed anything.

That window is the worst possible one to lose: a restart re-detects many
symptoms at once, so episodes cluster precisely there. The same held for a route
rebuild and for a storm.

`verifyDue` is now a **thunk**, resolved past every gate, so the queue is
touched only on a tick that will actually probe.

Both halves of this were individually correct and individually tested — the pure
decision function given a list, and the queue drained in isolation. Only their
join was wrong, which is why nothing caught it until the deployed release was
watched in production. A runner test now pins the invariant across all four
suppressors, and was verified to fail against a hand-applied regression.

## 0.36.1 — 2026-08-20

**A new autonomous write must be greppable.** v0.36.0's verification probes
reached the event ring at info but the server log only at debug, on the
reasoning that three probes per episode boundary would swamp the add-on log.
The arithmetic does not survive contact with the mesh: roughly 60 verification
probes per 39 hours against ~635 existing liveness probes is about a tenth
more, not a flood.

The cost showed up within minutes of deploying v0.36.0 — the release could not
be verified from the container log at all, which is the same shape of failure
`autoPing.ts` already documents one screen above the offending line: auto-ping
was once diagnosed as a no-op purely because its evidence sat somewhere the
diagnosis never looked. That file's own rule is "An autonomous action must be
visible in BOTH", and v0.36.0 broke it in brand-new autonomous-write code.

Verification probes now log to both destinations. The per-probe **answered**
confirmation stays at debug deliberately — several hundred lines a day saying
"as designed" is the noise that trains an operator to stop reading — while the
**unanswered** case, the actual signal, is warn on both. A mutant pins the rule.

## 0.36.0 — 2026-08-20

**The learning loop can finally learn.** A post-deploy audit of v0.35 running on
the live 39-node mesh found the outcome ledger structurally inert: **16 of 16
episodes closed in a 39-hour window scored `unverifiable`**, feeding neither
arm, with the persisted ledger holding one control kind and zero action arms
after months of operation. Nothing was broken in the sense of a bug — every
floor was doing exactly what it was written to do. The gap was between them.

### The asymmetry

| | evidence required |
|---|---|
| Detector (`latestFresh`) | **one** fresh reading |
| Verifier (`MIN_OBS`) | **three** fresh readings in *each* of two 5-minute windows |

A detector allowed to fire on evidence the verifier is forbidden to accept —
on nodes whose sample rate the add-on itself schedules. A quiet node's only
traffic is the liveness probe at 120-minute intervals, roughly 72× short of
three-per-five-minutes, so the verdict was settled before the episode opened.

**No floor was lowered to fix this.** Lowering them would manufacture confident
verdicts out of medians-of-one, which is the fabrication this codebase exists
to refuse. Three changes close the gap by supplying evidence instead:

- **The before-window now spans the breach.** A symptom surfaces at dwell
  maturity, and the dwell equals the lookback — so a trailing window opened at
  emission began exactly where the firing observation ended, and the reading
  that proved the node degraded was excluded from the evidence for its own
  episode. `degradedSpan` runs from one lookback before the breach through to
  emission; every sample in it belongs to the same live symptom.
- **Verification probes** at the two moments a verdict depends on — episode
  open (filling the degraded window while the symptom is live) and symptom
  absence (filling the confirmation window). Three probes, exactly the
  verifier's floor and no more traffic than that requires, spaced 70 s so each
  is a separate observation rather than three packets carrying one reading's
  worth of information. Requests top up, never stack: a symptom that flaps ten
  times still owes one burst. They are cleared by `decideAutoPings` alongside
  the existing lanes, so they pass the **same** gate ladder as every other
  autonomous write — master switch, boot window, rebuild, storm — and a Dead
  node is never verification-probed, because the remediation path owns it with
  its own dwell, backoff and attempt budget.
- **`refineBefore`** folds probe evidence into an open episode's before-window
  each tick *while the symptom is still live*. Strictly-better only, never on a
  scored episode. The live-ness gate is load-bearing: an episode inside its
  confirmation window has already recovered, and folding those readings into
  `before` would quietly compare the node against itself healthy.

### The silence is now legible

`OutcomeStore.unverifiable(kind)` counts every episode the ledger could not
score, and REMEDY renders it per card: `○ 16 past episodes of this kind could
not be scored — too few readings to judge recovery`. An empty efficacy table
reads exactly like a patient one; this is the number that tells an inert ledger
from a patient one. Suppressed at zero, persisted, and absent from pre-v0.36
files without complaint.

### Auto-ping could not tell whether a probe was answered

The ping verb is `call_service button.press`, and HA's zwave_js ping button
awaits `node.async_ping()` — which returns a boolean and raises nothing when
the node stays silent. The service call fulfils either way, so the `.catch`
around it could only ever fire on "no ping button" or a WS transport fault,
never on the outcome auto-ping exists to detect. Both `did not answer` log
lines were unreachable for their stated purpose.

`judgeProbeAnswers` now asks the only question that has an answer: 90 seconds
after a probe, did the node's `lastSeen` advance past the moment it was sent? A
node missing from the roster is judged **neither** way — a roster gap is not
evidence of a failed probe, and calling it one would manufacture exactly the
false alarm this signal exists to avoid.

### Documentation

DOCS §9.7 is new (evidence starvation and the probes); §11.12 documents the
probe-answer truth and the verification lane. The as-built limitations section
had claimed timeout-rate-only scoring with per-kind metrics as "a future
refinement" long after they shipped — corrected in both DOCS and the source
comment an auditor would read to understand the mechanism.

### Guards

729 tests. 203 mutants, 14 new this release covering: the unscoreable counter
(and that counting never promotes an episode into an arm), refineBefore's
strictly-better and never-after-scoring rules, the breach-spanning window, the
verify lane's gate obedience and dead-node exclusion, probe-answer judging in
all three states (answered / silent / roster gap), burst non-stacking and
spacing, the zero-suppressed REMEDY row, and the production bridge forwarding.

## 0.35.0 — 2026-08-17

**Everything the engine already knew, and never said.** An audit of declared-but-
unreachable capability found thirteen items: data the add-on had been computing,
persisting, and in several cases *learning from* for many releases, that no
screen or caller could reach. This release closes all thirteen — each one either
wired to a surface or deleted, with a mutant per behaviour so none of them can
quietly go dead again.

### Wired — four things the engine knew and could not tell you

- **Which LINK broke.** `routeFailedBetween` is transient on the live stats
  object, which is why the evidence store has latched every occurrence to disk
  since v0.13 — and nothing had ever read it back. TOPOLOGY gains a **Route
  failures** panel that tallies by the *pair*, not the reporter: one marginal
  hop that six nodes all witnessed is one row saying six, not six rows saying
  one. `n12 ⇢ n44  6 failures · last 4m ago`. A node-level symptom says "n44 is
  unreliable"; this names the hop to go look at.
- **Whether anyone was listening.** NODE DETAIL gains an **EVIDENCE** section:
  cumulative sample count, the *fresh* share, how long the node has been
  watched, the persisted history span, and a live/down badge per feed. A node
  whose status and stats feeds are both down now says **MONITORING HOLE** —
  because silence from an unwatched node is not health, and every quiet verdict
  elsewhere on that screen silently depends on someone having been listening.
- **The yardstick behind the verdicts.** The same section shows the engine's
  learned RSSI normal (`-62 dBm ±3 dB · 9d`). "Below its own normal" had been an
  unfalsifiable claim on screen — the accusation was visible, the baseline was
  not. An un-graduated band says *still learning* rather than quoting a median
  nobody should act on.
- **When the detector cried wolf.** REMEDY cards now carry the outcome ledger's
  own tally of episodes closed as `refused-misdiagnosis`. It had been counted
  since M5 and shown nowhere, which is a strange omission for an advisory
  engine: the one number that argues *against* the card was the one the card
  would not show. Silent at zero — a clean detector does not boast.

### Fixed — the learning loop could not overturn its own priors

The M5 efficacy note was rendered only on *runnable* candidates, on the sound-
looking grounds that a green "✓ helped" must never sit under advice saying NOT
recommended. That guard is right about the risk and wrong about the remedy:
`route-churn`'s only executable candidate is hardcoded `blocked`, so the
ledger's measurement of that action could never reach the screen at all. The
block reason is `lore`; the ledger is `measured`. Suppressing measurement
because it contradicts a prior is backwards — overturning priors is what the
loop is *for*.

Blocked candidates now report what was measured in a voice that endorses
nothing and judges nothing: `⚠ ledger measured 80% here (n=10) vs 20% self-heal
— the block above still applies`, or, on a null result, `≈ n=12: measured — not
distinguishable from self-healing`. The note deliberately does NOT characterize
the block: `blocked` carries planner advisories, the write-actions master gate,
and hard safety gates alike, and a first draft that appended "the block above
is lore" told the operator a battery/FLiRS safety gate was unfounded folklore —
the pre-merge review caught it, and a mutant now pins the neutral voice.

### Fixed — a removed node's baselines outlived it

`BaselineStore.resetNode()` had no caller; the triggers DOCS listed for it were
aspirational. It is now wired to a successful `removeFailed` via a new
`onNodeRemoved` hook. Once a node leaves the mesh, a later re-include on the
same node id is *different hardware*, and measuring it against the departed
device's normals is how the engine manufactures symptoms out of a device swap.
A **failed** removal fires nothing — the node is still there, and discarding a
live node's learned baselines is the larger harm.

### Also surfaced

- INTERFERENCE adds a companion count to a live correlated event: `meanwhile ·
  N nodes symptomatic across ALL detectors — not necessarily this event`. It
  was computed for every view since M6 and only ever reached the screen through
  the *inactive* narrative, i.e. it went dark at exactly the moment it
  mattered. Deliberately NOT labelled as the event's scope — the count includes
  faults unrelated to the event — and labelled apart from the detector's own
  "degraded X of Y active" ratio so the two numbers cannot read as one
  measurement disagreeing with itself.
- The LOG detail pane leads with the entity's **friendly name**, with the id as
  the secondary — width-gated so the id always survives whole: at 80 columns a
  leading name would push the id past the pane's right-truncate, clipping it
  into a different, plausible id, so when both cannot fit the name yields. The
  name was captured on every value event and discarded at the render, so a pane
  whose whole job is "which thing did this?" answered with a slug.
- NODE DETAIL shows the **HA device id** — the exact string a `device_id:`
  automation target needs, and one HA's own UI makes awkward to copy.
- `/api/health` reports `haError`: the HA socket's *own* last failure. An auth
  rejection or a refused connect leaves the data layer with nothing to say but
  "not ready", so the only line naming the actual cause was the one the endpoint
  did not print.

### Removed — fields that could never be wrong

Four declarations were pure duplicates of something already live, and a
duplicate cannot disagree with its source until someone edits one side:

- `Efficacy.beatsSelfHealing` — was `expectedEfficacy != null` by construction.
- `HealthResult.rating` — was `round(score / 10)`, computed in five places and
  read in none.
- `OutcomeStore.openKeys()` — `openEpisodes()` already carries the keys.
- `NodeEntity.state` — never assigned; live state is `EntityLiveState`.

And three were simply dead: `HaWsClient.registerEventHandler` /
`unregisterEventHandler` (`subscribe()` touches the handler map directly),
`HaWsClient.isConfigured()`, and `ViewState.followTail` (written once at session
construction, read never).

### Pre-merge review round (this release, before it shipped)

A 6-lens adversarial review of the unmerged diff (115 agents; every finding
attacked by three independent refutation lenses) confirmed 9 findings and 6
gaps — all fixed in this same release:

- **The Route-failures panel named zero links at the default terminal.** The
  disclosure arithmetic subtracted the "+N more" row twice, and the pad split
  pins the panel's budget to 3 rows for every leftover-pad size from 3 to 7 —
  i.e. 80×24 — so with two or more failing links it rendered a header and
  "+7 more" above nothing, while evicting stability rows that had been naming
  real nodes. The same off-by-one existed in the stability panel since v0.34.
  Both fixed; a step-1 size sweep now pins the invariant that a disclosure
  line never renders above zero shown items.
- **EVIDENCE feed badges glowed green through an HA-socket outage.** The
  subscription idempotency sets survive a disconnect, so on their own the
  badges meant "a subscribe once succeeded". Now ANDed with the live socket:
  both go dark in an outage — exactly when MONITORING HOLE must be able to
  fire.
- **The departed-node eviction sweep now forgets baselines too** — the
  onNodeRemoved hook only covered removals issued from this TUI; a node
  excluded from HA's own UI kept its dead device's learned normals keyed to a
  reusable node id.
- **Honesty labels**: the fresh share is marked `lifetime` (cumulative — it
  cannot show current staleness); the learned normal is marked `this
  time-of-day band` (the store keeps one per 4-hour band); the History figure
  is marked a `span`, not coverage; zero samples renders a dash, never `0%`.
- The screenshot generator's `as HealthResult` assertion was hiding the
  deleted `rating` field from the very tsconfig gate added to catch it —
  assertion removed, field gone.

### Guards

- The v0.34 **bridge-completeness** test now round-trips every v0.35 member
  through `buildZwaveDataSource` — the object `index.ts` actually builds — so
  the class of defect that shipped a dead `M` key cannot recur on the new ones.
- Mutants added for pair-tallying, failure ranking, both panels' leftover
  funding and their bounded competition for it, both panels' single-subtraction
  disclosure, the monitoring-hole call, the fresh-share tone, the no-samples
  dash, un-graduated baselines and their band label, the socket-gated feed
  badges, the entity-name lead and the id's survival, the blocked ledger voice
  in both directions (endorses nothing, judges nothing), the zero-suppressed
  false-positive line, the companion count, and success-only baseline
  forgetting.

## 0.34.0 — 2026-08-17

**Route stability, measured.** `route-churn` has carried a detector and a full
planner card since v0.30 and has never once fired on the reference mesh — and
until now nothing could tell whether that meant *the mesh is stable* or *the
detector cannot see*. The evidence was being collected and persisted the whole
time; nothing read it back to a human.

- New `DataProvider.routeStability(nodeId)` sums the SAME `dRouteChanges`
  accumulator the detector reads, over the persisted coarse tier, and reports
  the measured span alongside it so the claim can never outrun its window.
- TOPOLOGY gains a **Route stability** panel:
  `every path held — 38 node(s), 3d measured, zero re-routes`.
  **Zero is a finding, not an empty state** — one confident line rather than 38
  rows each restating "0". When paths HAVE moved it ranks the culprits
  worst-first BY that per-DAY rate — the same number the row displays — because a
  6-hour store and a 6-day store are not comparable by raw count and the
  detector's own threshold is a rate. (Sorting by raw count put 10 re-routes over
  10 days above 4 over 2 hours, i.e. worst-SECOND.)
- An EMPTY measurement renders nothing at all. A confident "every path held"
  over no data would be exactly the fabrication the engine's collapse-method
  discipline exists to prevent; a mutant restores it and dies.
- The panel is **leftover-funded**: it spends only rows the route tree would
  have left blank. When the tree scrolls there is no pad, the panel does not
  exist, and the frame is byte-identical to before — the same rule the repeater
  panel follows since v0.29.

**Also fixes a defect v0.33.0 shipped:** `M` never worked. `ackEvent` was
implemented, wired through `dataProvider.ts`, unit-tested and mutation-proven —
and dead in production, because the running add-on builds its own
`ZwaveDataSource` in `index.ts` and that bridge omitted the method, so
`zwaveData.ackEvent?.(seq) ?? false` returned `false` on every real keypress.
Three things had to line up: the source members were declared OPTIONAL (so the
compiler stayed silent), the tests attached the methods to their own mocks (so
they exercised a path production never uses), and the live check confirmed the
add-on booted rather than that the key worked. `routeStability` was about to
ship through the same hole. The members are now REQUIRED — omitting one is a
compile error — and the bridge is extracted as `buildZwaveDataSource` so a test
can reach the object production actually runs.

Vertical pad at 200x80, measured against the 38-end-node fixture: baseline 32
blank rows; **30 in the zero state** (the panel's most valuable output is one
line, so it can only spend two); **1 when paths have moved**. The panel fills
the screen precisely when it has something to say. The zero-state remainder is
data-limited, not layout-limited: a 39-node mesh does not hold 77 rows of route
facts, and rearranging blocks into columns was tried, measured and reverted in
v0.29 — a sparse screen wants DATA, not furniture.

658 tests; 165 mutants, 0 survived (6 new this release). Render contract verified at
200x80, 160x40, 120x30, 100x24, 80x24 and 64x20.

## 0.33.0 — 2026-08-11

**The error-ack latch is real now.** Since v0.8 the Log screen declared
`acked?: boolean` and rendered errors two-tone (bold-red unacked, plain red
acked) — but nothing ever set the field, so errors latched bold-red forever
and the advertised acknowledgement did not exist (found by the v0.32.1 docs
verification; the README was corrected then, the interaction lands now).

- **`M` on the Log screen acknowledges the selected error**, releasing its RED
  latch to plain red. Keyed by the event's `seq`, so the head-inserting ring
  cannot drift the target under the cursor (the same anchor discipline the log
  cursor itself uses).
- Error-only and once-only **by refusal**: acking a non-error, a repeat, or a
  seq no longer on the ring returns false and the screen does not repaint.
- The latch is **shared**: the ring is one control-room log, so an ack records
  "a human has seen this" for every session — telnet and ingress alike.
- Not a mesh write (no RF, no HA call), so it deliberately sits outside the
  `write_actions_enabled` gate.
- The command bar advertises `[M] ACK` (drop priority 5 — first shed on narrow
  terminals, disclosed in the `+N` counter like every shed cap).

## 0.32.2 — 2026-08-11

- **Liveness probe default halved: 240 → 120 minutes** (`auto_ping_stale_min`).
  With the v0.32.1 timestamp fix proven live (every probe at 120–121 % of the
  threshold, one per node per cycle), the owner chose a two-hour check-in: a
  silently failed mains device is now discovered within two hours instead of
  four. Still self-balancing — a device that reports on its own is never probed
  — and still one probe per tick, stalest first.

## 0.32.1 — 2026-08-10

Three defects found by reading one evening's live log, plus the documentation
debt an adversarial docs audit surfaced.

- **Driver `lastSeen` timestamps are UTC without an offset — parse them that
  way.** zwave-js-server serializes `lastSeen` as an ISO date-time with no
  timezone suffix; `Date.parse` reads such strings as LOCAL time, so on any
  host west of UTC every timestamp landed hours in the future (seven, on the
  reference plant). Computed silence was wrong by that offset everywhere it was
  used — most visibly, the 240-minute liveness probe behaved as an 11-hour one.
  `parseLastSeen` now appends `Z` to offset-less date-times; explicit offsets
  are honoured untouched.
- **Shutdown can no longer crash on a mid-reconnect driver socket.**
  `terminate()` on a CONNECTING WebSocket emits `'error'` asynchronously; with
  listeners already stripped, that became an uncaught exception that killed the
  process mid-shutdown (observed after a watchdog SIGTERM during an HA Core
  restart). `teardownSocket` now parks a no-op error listener first — the same
  fix `haWsClient.stop()` received in v0.29.
- **The liveness-probe log line reports MEASURED silence.** It used to print
  the configured threshold as if it were the measurement, so every probe
  claimed exactly "240m" — a constant that masked the timezone skew for a full
  day. The line now carries the node's actual silence with the threshold
  alongside, so a wrong number can contradict itself in the log.
- Stale-probe cooldown bookkeeping is now swept when a node leaves the roster
  (a small leak, found while pinning the above).
- **Docs:** DOCS.md gains §11.12 — the full auto-ping register section the
  v0.30.0 release owed — and every "nothing auto-executes / advisory-only"
  absolute (intro, §1.8, §3, §11, §12.8, README) is corrected to name the one
  deliberate exception. §12.2 adds the four `auto_ping_*` option rows; §5.2,
  §7.3 and §9.1 catch up to v0.32.0's route-identity and s2-lane fields.
- **Screenshots regenerated** from the current renderer — and the generator's
  output path fixed: it wrote to `zwave_tui/docs/` (which nothing references)
  instead of the repo-root `docs/screenshots/` the README embeds, so a
  "successful" regeneration silently changed nothing.

## 0.32.0 — 2026-08-04

**`route-churn` fired on a definition, not on the mesh.**

The detector shipped in v0.30.0 and has never fired on the reference mesh. Why
it has not fired is still unmeasured — a stable mesh genuinely may not re-route
four times in ten minutes. What the investigation did establish is separate and
worse: the detector's input carried a **false-positive** vector, so the quiet
was not evidence of correctness. The codebase held TWO definitions of the
concept it counts.

`zwaveData` kept a private `routeKey()` that collapsed **"no LWR data"** and
**"direct link"** to the same empty string, while `evidenceStore.routeKeyOf()`
correctly distinguished `null` from `'direct'`. Under the private copy, a routed
node whose `lwr` blinked scored **two** route changes — one when the data
vanished, one when it returned — for a mesh that had re-routed nothing.
`route-churn` fires at four in ten minutes, so two driver hiccups could have lit
up every routed node at once with an entirely fabricated symptom.

The two definitions are now one exported function. `routeKeyOfLwr` returns
`null` for absent statistics, `'direct'` for an empty chain, `'r<a>-<b>'`
otherwise; `isRouteChange` requires both endpoints known and different. A route
that cannot be seen has not moved — `'direct'` is a fact about the mesh, `null`
is a fact about the add-on's knowledge of it. This is the discipline `dS2Resync`
already carried, where a dark log lane records `null` rather than a fabricated
`0`.

**`route-churn` recoveries are now measured instead of written off.**

The symptom mapped to the `none` recovery metric — permanently `unverifiable` —
justified in a comment as *"multi-node or mesh-scoped"*. That justification was
false for it: `route-churn` is emitted per node, with a `nodeId`, off a per-node
event accumulator, structurally identical to `s2-desync`, which was always
scored. Its remedies being physical is no reason to refuse to measure them;
`weak-signal` and `s2-desync` are physical too.

It now scores on the `route` metric — re-routes subsiding — gated on
`routeKnown`, the count of samples where a route was actually on record. That
gate exists because the route-key fix creates the hole it closes: a node whose
`lwr` goes dark now correctly scores ZERO changes, and without the gate that
clean run of zeros would read as a cure with no evidence behind it. The
after-window additionally requires the node to still be alive, since a node that
stopped talking cannot re-route and has not settled anything.

Six mutants pin this release, all killing: the route-key conflation, the
both-endpoints-known guard, the metric mapping, the visibility floor, and the
two pre-existing detector guards. 640 tests.

**What was measured, and what it does not show.** Polling every node's
last-working-route on the reference mesh — 14 samples over 7.8 minutes, 494
node-transitions — found **zero** re-routes and **zero** visibility blinks. The
mesh is quiet. That does NOT downgrade the defect: an `lwr` blink is least
likely in steady state and most likely at a driver restart or a re-interview,
which is precisely the moment it would hit many nodes at once and manufacture
the mass false positive. A steady-state window cannot sample the failure mode.
It also cannot settle whether four-in-ten-minutes is the right threshold; that
needs the engine's own long-horizon evidence, which now records it correctly.

Documentation: §7.2.3 listed `route-churn` as **declared, not built** two minor
versions after it was built; the recovery-metric table omitted `s2` entirely.
Both corrected, and §7.2.4 gains the detector's firing conditions and the route
identity contract.

## 0.31.2 — 2026-08-04

**Auto-ping was working the whole time. Its evidence was in the wrong place.**

v0.31.1 shipped a decision trace on the belief that auto-ping was a no-op. It was
not. It had been probing correctly since it was enabled:

    34 of 36 ping buttons pressed, at exactly one-minute intervals, all at :19s
    — the one-per-tick rate limit and tick offset, behaving as designed

And it worked. Ten nodes that had been silent for 35.7 HOURS were probed and
ANSWERED; their driver `lastSeen` now carries the probe timestamps
(n17 20:24:19, n24 20:25:19, n23 20:26:19, n49 20:28:19 — consecutive minutes).
The operator's original premise — that a quiet node comes back when pinged — is
confirmed by data.

The defect was observability, and it is real. `logAction()` writes ONLY to the
in-memory event ring behind the login gate (the TUI Log screen); it never touches
stdout. Auto-ping logged exclusively there, so every probe it fired was invisible
to anyone reading the add-on log — which is where an operator looks, and where
the diagnosis looked. The feature was declared broken because its evidence sat
somewhere the investigation never went.

Every autonomous action and every decision trace now goes to BOTH: the event ring
for the Log screen, and the server log for `ha addons logs`. A mutant pins it,
because ring-only logging is precisely the state that produced a confident wrong
conclusion.

Three separate measurement errors this session reached the same shape — a query
truncated by recorder retention read as "no dead episodes", a counter comparison
over an idle mesh read as "inconclusive", and a log grep in the wrong stream read
as "zero probes". In each case the system was fine and the instrument was wrong.

## 0.31.1 — 2026-08-04

**The auto-ping runner now says why it did nothing.**

v0.31.0 shipped enabled, healthy, and doing nothing — and there was no way to
tell that from the outside. The runner spoke only when it ACTED, so "there was
nothing to do" and "this is broken" produced byte-identical logs: an empty one.
Diagnosing it meant reading the source and guessing, and two of those guesses
were wrong.

Found by using it. With `auto_ping_enabled: true` on a live 39-node mesh, zero
probes fired. Forcing `auto_ping_stale_min` down to 2 and leaving it ~11 minutes
still produced zero — while the driver reported node 32 silent for 15.5 HOURS.
The boot log confirmed the runner had started (its config line prints from inside
the start branch), driver-ws was live with a 39-node state dump, statistics were
subscribed, and there were no errors on either boot. Everything observable said
healthy; nothing observable said what the runner was deciding.

Each tick now emits its decision and its inputs:

    auto-ping: candidates=36 dead=0 stale-due=12 stalest=931m -> probing 1
    auto-ping: candidates=36 dead=0 stale-due=0 -> suppressed: boot-window

Emitted on CHANGE, so a transition is never missed, plus a 30-minute heartbeat so
a steady state stays visible — at info level, because an operator should not have
to raise log_level to find out whether an autonomous feature is alive. Every tick
also goes to `log.debug` for real debugging.

The underlying cause of the no-op is NOT fixed here, deliberately. The earlier
hypothesis (that `mergedStats` masks staleness by taking the max of a
counter-derived stamp and the driver's own lastSeen) is weakened by the 2-minute
result: if staleness were merely being masked, a 2-minute window should still
have caught nearly every node. Instrument first, then fix what the instrument
shows — shipping a fix now would risk "fixing" the wrong thing and calling it
verified.

## 0.31.0 — 2026-08-03

**A node nobody talks to was never proven alive.**

Z-Wave JS sets `Dead` REACTIVELY — only when a transmission to a node FAILS. It
is not a timeout. A device nobody addresses produces no transmissions, therefore
no failures, therefore reports Alive indefinitely: a mains outlet could be
physically unplugged and still read "Alive" until something happened to reach it.
v0.30.0's auto-ping only helps AFTER a node has been proven dead that way, so for
a device nobody uses the trigger may simply never arrive.

Measured on the live 39-node mesh, and this is what prompted the feature:

    10 of 38 nodes silent for 35.7 HOURS — every one reporting Alive
    (n17 n23 n24 n30 n31 n40 n44 n45 n49 n50, all mains, all status=4)

Their `lastSeen` values cluster within TWO SECONDS of each other at
2026-08-02T15:37 — a batch event (the last controller restart), after which none
of them was ever heard from again.

`auto_ping_stale_min` (default 240) closes it. Each mains node is probed that
long after ITS OWN last contact, so the cadence is self-balancing: a device that
reports on its own keeps resetting its clock and is never probed, while a silent
one is checked every four hours. Silence becomes evidence — the node either
answers (refreshing lastSeen, and its route/RSSI statistics with it) or the send
fails and the driver marks it Dead, at which point v0.30.0's remediation path
takes over with its own dwell, backoff and attempt cap.

Guards, each tested and mutation-covered:

  • ONE probe per tick, stalest first — 36 mains nodes coming due together would
    otherwise fire 36 sends in a single second; ordering stops any node starving
  • one probe per node per window: an unreachable node never refreshes lastSeen,
    so without this it stays permanently "due" and would be re-probed on EVERY
    tick, forever
  • a node with no lastSeen at all is treated as maximally stale — never having
    been heard from is the strongest reason to ask
  • Dead nodes are skipped: they belong to the remediation path, and probing them
    here would bypass its dwell, backoff and cap
  • mains only, and the same storm / boot-window / rebuild / write-actions gates
  • `auto_ping_stale_min: 0` disables it outright

## 0.30.0 — 2026-08-03

**The engine acts for the first time — narrowly, and off by default.**

Everything this engine did until now was advisory: detect, explain, recommend,
and a human presses the key. `auto_ping_enabled` breaks that rule on purpose and
in exactly one place, so the rule stays meaningful everywhere else.

Ping is the right and only candidate: it is already the one action the TUI runs
WITHOUT a typed CONFIRM, because it is idempotent and has nothing to undo. A ping
to a live node is a no-op; to a dead one it is a probe. Nothing here can remove a
node, rewrite a route, or change a device's configuration.

**The 10-minute dwell is measured, not guessed.** Six dead episodes on the live
mesh across three days:

    West Closet Motion      0.8 min  -> self-recovered
    Hallway Closet Motion   1.5 min  -> self-recovered
    Dining Room Lamp        5.0 min  -> self-recovered
    Garage Workroom         5.1 min  -> self-recovered
    Garage Workroom       361.4 min  -> cleared by hand
    Hallway Closet Motion 531.4 min  -> cleared by hand

The distribution has a clean gap: self-healing finishes inside ~5 minutes, while
a stuck node runs SIX TO NINE HOURS. A 10-minute dwell sits in that gap — long
enough never to interrupt the mesh healing itself, short enough to turn a
six-hour outage into a ten-minute one. All four affected nodes are mains-powered
and expose a working ping button, so all four would have been eligible.

That evidence was nearly missed. A 14-day history query returned almost nothing
and was reported as "this mesh never fails" — but the recorder silently DEGRADES
a query whose start predates retention, returning one synthesized row per entity
instead of an error. The tell is cheap: a SHORTER window returning MORE rows
means the longer one is lying (3 days = 534 rows; 7 days = 153).

Whether a ping actually clears those long outages remains unproven, so the
feature instruments itself: every attempt lands in the M5 ledger against the
node's open episode, and `efficacyFor('dead-flap', 'ping')` turns "usually wakes
them up" into a measured recovery rate on REMEDY. If that rate comes back poor,
the honest answer is to switch this off, and the data will say so.

Gates, every one of them tested and mutation-covered:

  • `auto_ping_enabled` — OFF by default
  • obeys `write_actions_enabled` even when its own switch is on: auto-ping is a
    write, and a read-only add-on that pings would be lying
  • MAINS-POWERED nodes only. ASLEEP IS NOT DEAD — battery and FLiRS devices
    sleep by design and answer on their own wakeup; a ping cannot reach one
    before then and spends charge to fail. `isListening === null` means "not
    interviewed", which is not a licence to probe on an assumption
  • 10-minute dwell, then 10/30/60-minute backoff, capped at 3 per outage
  • STORM GUARD: a quarter of the mesh Dead at once is a controller wedge or a
    driver restart, not per-device failure — probing 20 nodes into a struggling
    controller only adds traffic. Absolute floor of 4, so 1-of-4 on a small mesh
    is not a "storm"
  • suppressed in the restart window and while routes are rebuilding
  • recovery clears the attempt budget, so a device that fails again next month
    is helped again rather than inheriting an exhausted one

**Also: `route-churn` finally has a detector.** The SymptomKind, its planner card
and its outcomes handling have existed since the planner was written, but nothing
ever emitted it — `grep "kind: 'route-churn'"` returned 0 — so REMEDY could never
surface route churn and the card was unreachable. The evidence was being
collected the whole time: `dRouteChanges` is an event-accumulator drain on every
sample, exactly like `dFlaps`. Fires at ≥4 LWR changes in 10m with the same dwell
and recency conjunct dead-flap uses, and never for Long-Range nodes — they hold
one direct link with no routes to churn, which the planner card already says.

### What the harness caught (all self-inflicted)

An off-by-one against this file's own docstring: `BACKOFF_MS[tries]` made the
first gap 30 minutes while the ladder documented 10/30/60.

The sleeping-node guard — the most safety-critical one — was **unprotected**, and
it took three rounds to make it testable. The check lived in an `isEligible()`
helper, in the decision filter, AND in `trackEpisodes`; each was individually
sufficient, so removing any one changed nothing observable and no test could pin
it. Duplicated safety checks are not defence in depth: they are three places to
believe a rule is enforced while none of them provably is. Collapsed to one
`isPingCandidate` predicate used by both call sites.

And the first runner test asserted that nothing was pinged after stopping the
handle before its timer could fire — true, and proof of nothing. The runner now
exposes `tick()` so a test drives it deterministically.

## 0.29.5 — 2026-08-03

**Security: `fast-uri` host confusion (2x HIGH, GHSA-7p8r-x3mc-p8w7).**

Dependabot raised two high-severity alerts against `fast-uri`, reachable twice
in the tree: `fastify → @fastify/ajv-compiler → ajv → fast-uri@3.1.4` and
`fastify → fast-json-stringify → fast-uri@4.1.1`. The flaw is host confusion via
a **backslash authority introducer** — a URL parser can be talked into reading a
different host than a reader expects.

That is the same class of bug fixed by hand in v0.29.3, where the ingress
redirect had to start rejecting `\` and `//` prefixes precisely so a header
could not redirect a browser to another origin. Worth noting the app's own guard
was written before the library one surfaced: the validation there does not defer
to `fast-uri` for the security decision.

Patched to 3.1.5 / 4.1.2 via the lockfile only. Fastify itself stays at 5.10.0 —
no runtime or API change — and `npm audit --omit=dev` now reports 0
vulnerabilities.

## 0.29.4 — 2026-08-03

**Home Assistant now pulls a prebuilt image instead of building on your Pi.**

`publish-release.yml` has published multi-arch GHCR images since v0.29.2, but
`config.yaml` deliberately carried no `image:` key while they were still private.
Both packages are public now and were verified anonymously pullable before this
key was added, so Supervisor pulls `ghcr.io/tesseractaz/{arch}-zwave-tui` and an
update takes seconds rather than minutes of on-device npm build.

The ORDER matters and is recorded in config.yaml so a future change keeps it.
The failure is asymmetric: publishing images nobody consumes is harmless, while
declaring `image:` against a package that is missing or private makes Supervisor
pull a tag it cannot fetch and EVERY install and update fails. So: publish, make
public, prove the pull, then point at it.

Verifying that pull took three wrong attempts, all mine, and each one looked
like a broken package:

  • a bare manifest GET returns 401 even for a PUBLIC image — the Registry v2
    flow answers with WWW-Authenticate and expects you to fetch a token. What
    distinguishes public from private is whether an ANONYMOUS token is granted.
  • with a token it returned 404, because the Accept header omitted
    `application/vnd.oci.image.manifest.v1+json`. buildx with provenance:false
    pushes a plain image manifest, not an index, and the registry 404s when it
    cannot satisfy the offered types.
  • the contract test then failed for a fourth reason: its regex matched the
    owner segment with `[^\s:]*`, but `${{ steps.owner.outputs.name }}` contains
    SPACES, so it matched nothing and would have passed vacuously in exactly the
    direction that matters. GitHub expressions are now collapsed before matching,
    and the guard is re-verified against a planted mismatch.

## 0.29.3 — 2026-08-03

**The Home Assistant sidebar panel showed a bare "404: Not Found".**

Everything about it pointed away from the real cause. The panel was registered
correctly — `get_panels` showed `local_zwave_tui` with the same shape as the
working Power panel — and the add-on served every route it should
(`/` → 302, `/console` → 200, `/api/health` → 200). The address bar stayed on
`/local_zwave_tui` throughout, so it read as a broken panel registration.

It was the redirect target. Home Assistant loads an ingress panel at
`/api/hassio_ingress/<token>/`, and the landing route replied
`Location: /console` — an ABSOLUTE path. The browser discards the ingress prefix
and asks Home Assistant itself for `/console`, which HA does not serve. Hence a
404 rendered inside an otherwise-healthy HA, from a redirect that had thrown its
own path away.

The rest of the console page was already ingress-safe — relative asset URLs
(`./console/xterm.js`) and a WebSocket URL derived from `location.pathname`.
This one line was not, and nothing covered it.

The fix reads `X-Ingress-Path` and prefixes the redirect. It lives in
`auth.ts` as `ingressRedirectTarget()` rather than inline at the route, so the
test and the mutant target the SAME code: the first version of the test
re-implemented the rule in the test file, which proves only that the rule is
self-consistent and would have let the mutant survive.

**That header is attacker-controllable, and the first cut of this fix handled it
badly in three ways.** CodeQL's gate caught one — `js/polynomial-redos`,
security-severity 7.5: trailing slashes were trimmed with `/\/+$/`, which
backtracks quadratically on a long run of `/` supplied by the caller. Reviewing
it turned up a worse one the scan did NOT flag: `//evil.com` is a
protocol-relative URL, so `Location: //evil.com/console` would have sent the
browser to another origin — an open redirect, introduced by the fix. A clean
scan is not the same as a safe input path.

The header is now validated rather than sanitised: rooted single slash only
(a second one disqualifies it), no CR/LF/backslash, a 256-character cap, and a
linear `charCodeAt` trim instead of a regex. Anything that does not look like an
ingress path falls back to `/console` — a redirect is not worth guessing at.

Direct (non-ingress) access on :8788 carries no header and still lands on
`/console`.

## 0.29.2 — 2026-08-02

**Release automation, container images, and a crash on shutdown.**

The release pipeline had a missing link, and it was not theoretical: v0.29.0 and
v0.29.1 both merged to main and sat UNTAGGED and unreleased, because
`publish-release.yml` only fires on a pushed tag and nothing pushed one. Tagging
was a manual step that looked automatic. `tag-release.yml` now closes it —
a "Release v…" commit touching config.yaml creates the tag and starts the
release. It dispatches explicitly rather than relying on the tag push, because a
tag pushed with GITHUB_TOKEN does not trigger other workflows; miss that and you
get a tag with no release, which is a silent half-failure. `release.yml` adds the
one-click bump (both version files — the suite pins them together).

`publish-release.yml` now also builds and pushes **multi-arch GHCR images**
(amd64 + aarch64 on native runners), reading BUILD_FROM from build.yaml rather
than a hardcoded matrix so an image can't be built on a different base than a
source install gets. The `.docx`/`.pdf` manual was already attached to every
Release and still is. `image:` is deliberately NOT set in config.yaml yet — see
the note there for why the order matters.

**A crash on shutdown, found by CI failing the v0.29.0 release.** `stop()` called
`removeAllListeners()` and then `close()`; on a socket still CONNECTING, ws emits
'error', and an 'error' event with no listener is re-thrown by EventEmitter as an
uncaught exception on a later tick — outside the try that wrapped the close. So
shutting down while a reconnect was mid-handshake killed the process, which is
exactly the flapping-Core churn this client exists to survive.

Also: seven contract tests now pin the release relay itself — the watched path,
the "Release v" subject shared by two workflows, that the dispatched workflow
exists and takes a version, that both version files move together, that
config.yaml and the publisher agree on the image name, that every workflow
parses, and that no action is on a floating tag. Every one of those joins is a
string match against another file, and none of them was checked before.


**A driver `0` was being drawn as the strongest link on the mesh.**

Found the moment the TUI became reachable for testing. Live on the 39-node
network, node 30 reported `repeaterRSSI [0, 0]` — and Topology rendered it as
`n3(+100)→n5(+100)`, a +100 dB margin on a row whose genuine hops read +14 to
+32. Every real reading on the mesh sits between -68 and -86 dBm; there is
nothing between -67 and -1.

`0` is the driver's other "no reading" placeholder, and it is not in the
documented set (127 not-available / 126 receiver-saturated / 125 no-signal). So
every call site that ENUMERATED those markers let it through, and a positive
value passed to a margin calculation ranks as the best link on the network —
the exact defect the sentinel guard exists to prevent, one value short.

The guard was also duplicated in **seven files**, and only `dataProvider.ts`
had it right: it alone tested `v < 0`. The domain rule had already been
discovered once and never propagated, so the same question — "is this a
reading?" — had two different answers in one codebase. `health.ts` even
documented the correct intent (*"a finite RSSI in real dBm range"*) while
checking only the marker list.

There is now ONE definition, `rssiReading()`, and it tests the DOMAIN RULE
rather than a list: a reading is a finite negative number. A marker list can
only ever be as current as the last driver release; the physics cannot go
stale. Every screen, sort key, history filter and statistic routes through it,
and the six duplicate definitions are deleted.

Beyond Topology, this also fixed: the Overview signal cell, the Heatmap margin,
Detail's per-hop chain and both history sparklines, the health score's RSSI
gate, and the `sort by signal` key — where a `0` sorted as the single strongest
node on the mesh, i.e. the opposite end of the list from where an unknown
belongs.

## 0.29.1 — 2026-08-02

**The startup log told the truth about the telnet listener's auth posture.**

Found while live-verifying 0.29.0: the boot line read

    telnet TUI on :::2324 (no auth — trusted LAN only)

on a deployment where the login gate is ON, required on ingress, with write
actions enabled — and the very next thing that happened was the telnet session
presenting a login prompt. The suffix was a hardcoded string printed on every
boot regardless of the policy handed to the listener two lines earlier, so it
was a false statement about a security control in the one place an operator
goes to check that control. (It was equally uninformative when auth was off:
right by accident, not by derivation.)

Nothing covered it because a log line assembled inline during boot is not
reachable from a unit test. The description is now `describeTelnetAuth()` — a
pure function beside the policy it describes — with a test and a mutant.

## 0.29.0 — 2026-08-02

**Topology draws the per-hop readings it already held, and stops publishing a
number it could not honestly compute.**

The screen's empty space was measured before anything was drawn into it, and the
measurement changed the plan. Topology saturates at 55 rows — beyond that, added
height yields only blank rows — which reads like a vertical problem. It is not
the dominant one. `lr(left, right, cols)` pins a short left block and a short
right block to opposite edges, so at 200 columns every node row carried a
~152-column gutter and ink sat at 30% even at a height where ZERO rows were
blank. Counted another way, the seven full-width rules were drawing more
characters than the data between them.

So the fix is horizontal. `RouteStat.repeaterRSSI[]` — the strength measured AT
each repeater — was already collected, already rendered by Detail, and never
read by the screen whose entire subject is routes. Topology read only
`lwr.rssi`, which is the LAST hop's reading, which is exactly why `nodeLine`
greys it on a routed node: it describes the repeater's link, not the device's.
The per-hop array is the quantity that comment says is missing.

Also new: **observed route churn** (`↻N` per row, `N REROUTES/<span>` in the
header) from the `kind:'route'` events the data layer already emitted; a
**surplus-funded repeater panel** that no longer hides repeaters behind a flat
cap of five; a **name budget** that stops silently shortening long names at 200
columns; and a **REBUILDING** marker, because a route tree drawn while the
controller is rewriting routes is provisional and never said so.

Every addition is surplus-funded: **80×24 is byte-identical to 0.28.0.**

| frame  | 0.28.0 | 0.29.0 |
|--------|--------|--------|
| 80×24  | 991    | **991** (byte-identical) |
| 120×40 | 1830   | **1967** |
| 200×60 | 3269   | **3551** |

### Honesty rules this release had to get right

**Detail's idiom is not portable.** Detail has no unit toggle; this screen does,
and its own rule is that every number on a row shares one unit and one band. A
raw `-93` beside a `+11dB est` cell is two units on one row, so the per-hop
readings follow `signalDisplay`.

**The chain sizes itself.** It cannot be left to `lr()`, which truncates the
LEFT — where the chain lives — and returned `⚠n153↮n1`: half a failed pair,
naming one node and implying another. Each degradation step drops a whole token.

**A count is never shown without its window.** The event ring is bounded and
session-scoped, so an unqualified "0 reroutes" would read as "this mesh is
stable" when it may only mean "this add-on started four minutes ago". Count and
span share one width gate, and the count is never divided into a rate, because
the denominator would just be time-since-boot.

**Sentinels are positive.** 127/126/125 mean "no reading"; treated as levels
they rank as the strongest link on the mesh. They never render as a value and
never enter a statistic.

### What review removed

A first cut published a per-repeater failure rate from
`Σ timeoutResponse / Σ commandsTX` over the repeater's dependents. It is not a
per-link quantity: those are per-node LIFETIME totals covering every route the
node has ever used, so a node routed through two repeaters charged all of its
failures to BOTH, and a repeater that joined a route a minute ago inherited
everything from before it was involved — the same history the `↻` token on that
row attributes elsewhere. The driver exposes no per-link counter, so the rate is
gone rather than approximated. The aggregate now reports `worst -84 n5/8`, with
the sample size beside the population so the claim carries its own weight.

Review also caught the degradation ladder running backwards: chains were tried
outermost and markers innermost, so the first fit was "widest chain, weakest
marker" and a fully annotated chain rendered beside a bare `⚠` while the columns
needed to name the failed pair sat free. Which link failed outranks what the
healthy hops measured.

## 0.28.0 — 2026-08-02

**Two screens now draw data they had already collected.**

The Interference screen holds a 200-bucket six-day noise-floor history and a
24-hour diurnal timeout profile. Both are measured, both are persisted across
restarts, and both were drawn as a single sparkline row — a resolution that
cannot answer the question they are collected for. The Controller screen read
only `controller()`, `nodes()` and `scoreFor()`, leaving the per-hour serial
rates and the engine's mesh-scoped symptoms untouched.

Where rows are genuinely spare, those series are now drawn properly:

| screen | 80x24 | 120x40 | 200x60 |
|---|---|---|---|
| interference | 699c (unchanged) | 762 → **1266c** | 842 → **1693c** |
| controller | 944c (unchanged) | 1414 → **1768c** | 1814 → **2328c** |

*(non-space characters actually drawn, identical fixture)*

`chartRows` in `gauges.ts` renders a series as N rows of block glyphs at
sub-cell resolution. It scales over what is **drawn** — the rule `sparkline`
already followed, so an extreme that has scrolled off cannot flatten the visible
trend — and gives any present reading at least one eighth, so a real sample
never renders as blank space.

The noise chart keeps the fixed −110…−80 scale it shares with the fine trend so
the two stay comparable, and widens to represent more of the retained series
rather than only its newest 24 buckets. The diurnal chart sits above the
existing heat strip on the same 24-hour axis: the strip answers *which* hour is
hot, the chart answers *by how much*. On the Controller, **RECENT RATES** gives
the per-hour view its lifetime counters cannot ("63 reply timeouts" says nothing
about whether the link is failing now), and **ACTIVE MESH EVENTS** surfaces
network-scoped symptoms that a per-node screen structurally cannot show.

**What was tried and rejected.** Laying these screens out in side-by-side
columns was implemented, measured, and reverted. Fixing its truncation bug was
not enough — ink still fell (controller 1814c → 1194c), because these blocks are
gauges, bar rows and field strips *designed* to use width, so narrowing them
costs information whether it is cut or legitimately shrunk. Detail's entity and
parameter lists were the right case for columns in 0.27; these are not. Their
sparseness is vertical, and the answer is more data, not rearranged data.

That ink count is the standing check for this class of change: layout alone
cannot alter it, so a drop means characters were destroyed and a rise means
information was added.

Every addition is surplus-funded and absent below its threshold, so an 80x24
terminal renders byte-identically to 0.27.0.

554 tests, up from 551.

## 0.27.0 — 2026-08-02

**The Configuration page is grouped — without renaming a single option.**

Home Assistant does render nested `schema:` objects as collapsible panels, so
grouping the fourteen options into `display:` / `access:` / `auth:` blocks looked
like the obvious answer. It is unsafe, and the reason is worth stating plainly
because the tidy version is the dangerous one.

An add-on has **no options-migration hook**, so nesting a key is a **rename** —
and no merge strategy saves it, deep or shallow. The operator's value sits at the
old path, which the new schema no longer declares; the new path has never been
written, so it resolves to its default; and the orphaned old key is discarded as
unknown. Checked against a real deployment carrying
`auth_enabled: true`, `auth_require_on_ingress: true` and
`write_actions_enabled: true`, that regrouping would have returned the login gate
to its `false` default while write actions stayed on — an unauthenticated LAN
telnet listener offering lock/unlock and remove-failed-node — and done it
invisibly, since `users` keeps its key so the form still shows populated rows and
the "auth enabled but no users" warning never fires.

Shadow-key migration is worse, not better: `bashio::config.exists` cannot
distinguish a value cleared to `""` from an absent one, and `users` is a
structured list that cannot be shadowed at all, so a restrictive merge locks the
operator out of telnet, the direct port and the sidebar simultaneously.

Structure therefore lives in the **label prefix** — `Display · `, `Access · `,
`Login gate · `, `Advanced · ` — which groups every field visibly with zero
migration risk. The reasoning is recorded in `translations/en.yaml` so a later
release does not rediscover the hazard the hard way.

**The screens now use the frames they are given.**

Measured against a populated 39-node mesh, ink as a fraction of the frame with
fully blank rows counted separately:

| screen | 80x24 | 200x60 before | 200x60 after |
|---|---|---|---|
| Overview | unchanged | 27%, 16 blank | **25%, 0 blank** |
| Heatmap | 16% → **38%** | 4%, 54 blank | **10%, 9 blank** |

* **Overview** — the roster drew every node and then padded the remainder with
  empty strings. A mesh roll-up (status counts, grade distribution, worst-node
  queue) now claims those rows, funded *strictly by surplus*: it is drawn only
  when every node already has a row and rows remain, so it can never push the
  roster into scrolling. The NODE column's cap rose 40 → 64, since the fixed
  columns and separators total 107 and the old cap froze content at 147, leaving
  53 dead columns on every row at 200 wide. 160 columns is now fully used.
* **Heatmap** — structurally one row per *area*, so 38 devices collapsed into
  about eight rows however tall the terminal. Surplus rows now name the devices
  behind each area's grade, weakest first, from readings `groupByArea` already
  computed and discarded.
* **Detail** — its entity and parameter lists are short rows that were drawn one
  per line, wasting width and pushing the rest of the dossier out of the scroll
  window. On a 10-entity, 18-parameter node they fall from 28 rows to 10.

New shared primitives `hstack` and `splitCols` back the column work. `hstack`
guarantees output height equals the tallest column, every row is exactly
Σw + gaps visible columns, and each cell is truncated to its own width before
being padded back — so a long line can never displace its neighbour, and an
ANSI-aware pad keeps a cut cell from leaking colour across a boundary.
`splitCols` returns nothing rather than dividing a frame below a usable pane
width, because density bought by truncating values is not density.

**Nothing here pads.** Blank rows that remain are honest: when every device is
already on screen, or every node grades A and the worst-node list is genuinely
empty, the frame is not filled to hide it. Two proposed additions were dropped
on review — an RF-headroom distribution would have bucketed nodes by a last-hop
ACK reading the Overview already refuses to health-colour, and an extra
command-bar token would have changed what the command bar *drops* at 80 and 120
columns, costing information on small terminals to decorate large ones.

547 tests, up from 542.

## 0.26.1 — 2026-08-01

### Screenshot generator: attribute-safe escaping

The SVG screenshot generator's escape helper handled the markup
metacharacters (`&`, `<`, `>`) but not quotes, while its output is
interpolated into double-quoted attributes (`aria-label`, `<title>`); an
unescaped `"` would terminate the attribute (CodeQL
`js/incomplete-html-attribute-sanitization`). The helper now escapes `"` and
`'` as well. Build-time tooling only — no runtime change.

## 0.26.0 — 2026-08-01

### The S2 SPAN-resync watch — a fault class the counters cannot see

Z-Wave S2 keeps a rolling nonce (the SPAN) in step between controller and
device. When a frame is lost the two sides disagree and the protocol recovers by
resynchronising. An occasional resync is normal. A **storm** of them means the
link is losing frames faster than the recovery absorbs — and it is invisible to
every statistic the add-on has ever collected: the command eventually succeeds,
so `commandsTX` increments, no reply times out, and `commandsDroppedTX` stays
near-silent as always. A secure node can burn airtime on retries while every
screen reads healthy.

It surfaces only in the driver's log stream. So the read-only driver-WS client
now also subscribes to it (`start_listening_logs`, added to the frozen
allowlist — a subscription, not a mutation), matches the node-attributed S2
desync lines, and drains them into the evidence store through the same
event-accumulator discipline as Alive↔Dead flaps. The new `s2-desync` detector
fires on 12+ resyncs in 30 minutes, and its remedy card is blunt about
direction: this is an **RF** fault surfaced through the security layer, so
re-interviewing is offered only as a blocked candidate — it re-reads
capabilities over the same bad link, does not re-key the device or repair SPAN
sync, and on a marginal link often leaves the node half-interviewed.

Three properties of zwave-js-server made naïve log listening unsafe, all
verified in its source and defended against here: the log forwarder is **global
and shared** (the first subscriber's filter wins, and any log-level change drops
the filter entirely — so filtering is done client-side and no filter is
requested); there is **no throttling of any kind**, one message per log line per
client, which at `debug` level is every serial frame (a storm guard stops the
stream above 3000 events/min and continues without the lane); and the stream
follows the **driver's current log level**, which this add-on does not control.

**Coverage is honestly partial.** At the stock `info` level node-zwave-js emits
only the *outgoing* desync pair. The incoming family is `verbose`, so on a
default install this detector sees roughly half the S2 picture. It under-reports
rather than over-reports, and both DOCS §6.11 and §7.2.4 say so.

### Assessment fix wave

A 27-agent adversarial assessment of v0.25.1 against the live 39-node mesh
confirmed 19 findings. The measurement core came through clean — disjoint
counter denominators, RSSI sentinel discipline, last-hop RSSI on routed nodes,
unit-correct RTT, one timeout-% definition, and the exact-rows render contract
all held under attack. What follows is what did not.

**Dwell was not persistence.** Windowed detectors combined a 10–30 minute
lookback with a 5-minute dwell, and because the lookback is longer, one
transient burst kept the breach asserted for the whole lookback — maturing a
"persistent" symptom off evidence that had already stopped. The dwell was armed
by the calendar, not the mesh. Burst-prone detectors now conjoin their windowed
threshold with evidence inside the dwell horizon, so a storm that ends
de-asserts.

**Reconnects fabricated freshness.** `lastSeen` was stamped at event arrival,
and every re-subscribe replays each node's snapshot — so a reconnect reset all
39 nodes to "seen 0s ago" with no RF traffic at all, precisely when an operator
is looking. The evidence path always had the replay rule; the display path now
gets it. A first delivery, which cannot be told from a replay, no longer stamps
anything.

**A superseded subscribe left a zombie feed.** A subscription run parked inside
`state_changed` when the socket died would wake on the *new* connection and land
a duplicate feed beside the live one, double-delivering every activity row and
costing HA a fanout per state change in the whole house until the next
disconnect. Runs are now epoch-pinned and release themselves.

**A flapping Core was rejoined at ~1 s forever.** The backoff reset on
`auth_ok`, which a Core that authenticates then dies satisfies on every cycle.
The reset now requires the connection to survive.

**Battery and firmware were frozen on a stable connection.** Both were fetched
only on (re)subscribe, so on a long-lived healthy connection battery drain past
25% and newly-available firmware updates never reached the roster, the low-
battery gate, or the advisory engine. They now refresh on their own cadence.

**A never-measured node claimed to be fine.** The documented "no statistics ⇒
unknown, ≤15" gate was unreachable — the data layer always substitutes a zeroed
stats object — so a node with no measurements scored **84/B "ok"** and reported
"RF health nominal". The gate now tests the never-measured fingerprint. A cached
RSSI still counts as contact.

**"✓ helped 75% (n=4)" had no sampling-error control.** Near a coin flip at the
minimum sample size. The claim is now gated on the Wilson score lower bound:
*even pessimistically, this beats leaving it alone.*

**Steady-state `/data` writes cut ~3×, against a failing SD card.**
`history.json` was rewritten every 30 seconds with **no dirty gate at all** — a
full-file rewrite whether or not a sample had been added. It now has one, and
its cadence moved to 120 s. `evidence.json` already had a dirty gate (that gate
is *not* new — an earlier draft of this entry said it was, which was wrong); its
cadence moved from 5 to 15 minutes. Both gates are, in honesty, near no-ops in
live steady state: a mesh recording a sample every ~10 s is dirty at almost
every flush, so the real saving is the cadence, and the measured reduction is
about **3×**, not the order of magnitude first claimed. The remaining cost is
dominated by the 14-day coarse tier, which is still rewritten in full on every
flush; compacting that is future work.

`outcomes.json` was found to have **no dirty gate** while its own documentation
claimed one — 288 unconditional full rewrites/day. It now has the same gate as
`baselines.json` and `evidence.json`.

**Render honesty.** The Detail ROUTES row blind-truncated, clipping a 100k rate
to `1` and a −70 dBm route RSSI to `-7` at the documented 80-column default —
plausible, wrong numbers on exactly the rows studied for multi-hop nodes. It now
sheds whole tokens with a disclosed `+N`. The `Sig 2h` trend drew only its
newest ~56 minutes while the label and caption claimed two hours. A dead node's
trend sparklines rendered health-green on Detail while the Overview greyed the
same cell. The Overview's margin bar anchor had drifted from the shared
weak-margin threshold, and the noise floor printed unrounded where every other
surface rounds.

**Two East-Asian-Wide blocks could overflow a row.** The width-fold class missed
Hangul Jamo Extended-A and Vertical Forms. Fixing it exposed that the two call
sites had silently diverged: one range began at U+F900, the other at U+8C48 — a
**homoglyph** that renders identically, so thousands of narrow code points were
being folded to `?` in log text. Both now share one constant written with `\u`
escapes, because that is a divergence review can see.

### Verification

534 tests (up from 521). Two files that had never existed: `haWsClient.test.ts`
— the Core WebSocket client had **no test file at all**, leaving the exact
reconnect path today's zwave-js update exercised entirely unproven — and
`zwaveDataChurn.test.ts`, which drives the replay, epoch and dirty-gate
behaviours through a real reconnect. The controller-statistics mapper, including
its `timout_response` misspelling fallback, was extracted and pinned; it had
zero tests through five releases.

The mutation harness gained **14 entries covering the statistics and learning
engine**, which previously had none — so the standing "83/83 clean" attested the
render layer only. Every new fix is now reverted-and-caught, including the
recency conjunct, the Wilson gate, the replay guard, the zombie-feed release and
the dirty gate.

## 0.25.1 — 2026-07-28

**Dependency and CI maintenance.** No behaviour change to the add-on.

Adding Dependabot in v0.25.0 immediately produced eight pull requests and
exposed two things worth recording:

* `github/codeql-action/{init,autobuild,analyze}` are **one action whose parts
  must move in lockstep**, but Dependabot sees three dependencies and opened a
  separate PR for each. Every one of them left the trio mismatched and CodeQL
  failed with `CodeQL job status was configuration error` — those PRs were not
  risky-but-reviewable, they were unmergeable individually. A `groups:` rule now
  bumps all three together.
* `@types/node` was offered a 22 → 26 major bump. The container installs Node 22
  and CI runs 22, so types for a newer major would let `tsc` accept APIs that do
  not exist at runtime — a green typecheck proving nothing. Major bumps of that
  package are now ignored; it moves when the runtime does.

**The aarch64 smoke build now runs on a native ARM runner.** v0.25.0 added it
correctly but ran it on an x86 runner, so `apk add` and `npm ci` went through
QEMU user-mode emulation: the first real run passed **35 minutes** and was still
going, blocking every PR behind a required check. `ubuntu-24.04-arm` is free for
public repositories, and the same build now completes in about a minute.

**Runtime dependencies bumped** — `@fastify/cors` 10 → 11, `@fastify/compress`
8 → 9, `ws` 8.21.0 → 8.21.1, `tsx` 4.23.0 → 4.23.1. Both Fastify plugin majors
were checked beyond the green suite, because `index.ts` — where plugins are
registered — has no test coverage, so a passing suite would not notice a plugin
that refuses to load. The full stack (compress + cors + websocket, in the order
`index.ts` uses) was registered against the resolved tree on Fastify 5.10.0 and
a request exercised end-to-end: registration succeeds and the CORS header is
still returned.

**`main` is now a protected branch.** The five CI contexts are required,
force-pushes and deletion are blocked, and admin bypass is deliberately left on
so a solo maintainer can still land an urgent fix. v0.25.0 documented, correctly
at the time, that no protection existed; that note is now corrected.

## 0.25.0 — 2026-07-28

**The add-on could not be installed from the store.** `repository.yaml` and the
README both describe adding this repository in Home Assistant and installing
Z-Wave TUI from the Add-on Store. Home Assistant builds an add-on from **its own
directory**, and `zwave_tui/` held only `config.yaml`, `CHANGELOG.md`, `DOCS.md`,
`apparmor.txt` and `translations/` — no `Dockerfile`, no `build.yaml`, no
`server/`, no `rootfs/`. Those sat at the repository root, where a store install
can never reach them; the root `Dockerfile` even does `COPY server/ ./server/`,
confirming it expected the root as its build context. The add-on worked only via
the *local* `/addons` path, whose deploy step happens to flatten the two trees
together. **`Dockerfile`, `build.yaml`, `server/`, `rootfs/` and `.dockerignore`
now live inside `zwave_tui/`,** so the directory is self-contained and the
documented install path builds. CI's smoke build uses `context: ./zwave_tui` —
exactly what Supervisor does — so this stays true.

**The 30-minute idle timeout added in v0.24.4 never fired.** It used
`socket.setTimeout`, and a code comment asserted that this "fires on READ
inactivity, so the server's own 1 Hz redraw does not keep a dead socket alive."
Node does not behave that way: the socket timer is reset by reads **and writes**,
so the redraw refreshed it forever. The feature was inert from the day it
shipped, and the test that covered it only grepped for the source line — from a
branch that never executed. Reclamation is now an explicit sweep over the last
time each connection **received** data, which a write cannot refresh. Both the
reclaim and the TCP keepalive now have behavioural tests, and both are in the
mutation harness.

**`log_level` was dead config.** Declared in `config.yaml`, given a translation,
exported by the run script as `LOG_LEVEL`, parsed into `config.logLevel` — and
read by nobody. Setting it to `warning` to quiet the add-on did nothing at all,
which is worse than not offering the knob. There is now a real levelled sink
(`logger.ts`): the informational stream is suppressed above its threshold while
warnings and errors still surface.

**`telnet_port` silently killed LAN telnet.** The published `ports:` key is the
**container** port and a hard-coded literal, so the option moved only the
in-container bind. Any value but `2324` left the published mapping pointing at
nothing, with no error anywhere. The option is **removed**; the LAN port is
remapped where Home Assistant already offers it, in the add-on's Network panel.

**A contract test now guards the whole option surface** — option ↔ schema ↔
translation ↔ run-script export ↔ `config.ts` consumer, plus bound-port ↔
published-port and `package.json` ↔ `config.yaml` version. `config.ts`'s header
had asked readers to "keep the two in lock-step" for fourteen releases with
nothing enforcing it; both defects above are exactly what it failed to catch.
Writing it immediately surfaced two more: `ha_ws_url` is a **clearable** (`str?`)
option parsed with `??`, so clearing the field to restore the default yielded
`''` rather than the default; and `DB_PATH` / `config.dbPath` was dead plumbing
maintained in three files and consumed by none. Both fixed.

**Documentation had drifted from the code, including on security.** `DOCS.md`
still documented `panel_admin: false`, the deleted `requireWriteAuth` /
`X-Zwave-Write-Token` gate, and ingress trust as the `172.30.32.0/23` subnet
check — i.e. the reference manual described the exact pre-fix posture that
v0.24.3 and v0.24.4 had corrected. Also fixed: the action-failure message is
sanitized, not "verbatim"; there are nine mutating verbs, not seven; the
driver-WS allowlist is exactly two commands; `parseUsers` requires a non-empty
password; three cross-references pointed at sections that do not exist.
`DESIGN.md` claimed the edge-cluster detector was unbuilt (it shipped in
v0.20.0), listed two detectors that were never implemented without saying so,
advertised an `engine_enabled` option that does not exist, and still called the
repository private. `SECURITY.md` gained the admin-only panel, the pinned
ingress trust, the connection caps and the C1 sanitization. The README's test
count and mutation-harness path were wrong, and `server/package.json` had said
`0.10.0` since v0.10.

**CI now builds `aarch64`.** It smoke-built `amd64` only — while `aarch64` is
the sole architecture actually deployed, so an arch-specific regression would
have reached the Pi unseen. `BUILD_FROM` is read from `build.yaml` instead of
being duplicated in the workflow with nothing checking the two agreed.

**Release-workflow hardening.** `${{ inputs.version }}` was interpolated
directly into a `run:` script in a `contents: write` job — expanded as raw text
*before* bash parses the line, and on the line *above* the regex that was
supposed to validate it, so the validation could not protect anything. Only repo
writers can dispatch the workflow, so this was self-inflicted rather than
remotely exploitable; it now goes through the environment. The workflow also
verifies the pushed tag matches `config.yaml`, fails instead of substituting a
placeholder when a CHANGELOG section is missing, only claims `--latest` when the
version really is the newest, no longer reports success on the skip path, and no
longer calls a public Release "private".

Mutation harness: **83 killed, 0 survived, 0 invalid**, over an entry list that
now includes every behavioural change in this release and the four from v0.24.4
that shipped without one.

## 0.24.4 — 2026-07-27

**Security — the remaining findings from the v0.24.3 posture audit.** No
privilege boundary here was as consequential as the ingress bypass v0.24.3
closed; these are the seven that survived refutation alongside it.

**The sidebar panel was visible to every Home Assistant user.** `panel_admin`
was `false`. The console can remove a failed node, rebuild every route, and —
with write actions on — unlock a lock or open a garage door, while the add-on
treats *"arrived via ingress"* as full operator authority. So the only
authorization the mesh-mutating console received was "HA let this browser
through", and that boolean had lowered the bar to non-admin users. It is now
`true`, matching the official Z-Wave JS add-on (`require_admin: true`).

**A dead write-token gate was persisting a live secret.** `requireWriteAuth`,
`tokenEquals` and `loadOrCreateWriteToken` were registered on **zero** routes
and had no callers — there are no mutating HTTP routes; every action goes
through the TUI behind `write_actions_enabled` plus a typed CONFIRM. The
bootstrap nonetheless wrote a long-lived token to `/data` on every boot, and the
module docstring described the gate as protecting "any mutating HTTP command
route". A control that authorises nothing while persisting a secret is worse
than none: it implies a protection that does not exist. Removed, docstring
corrected. **Existing installs may still have a stale
`/data/zwave-write-token.txt` — it authorises nothing and can be deleted.**

**The frame's control-character backstop did not cover C1.** `CTL_RE` matched
`\x00-\x1f` and DEL but not **U+0080–U+009F** — which is exactly the range that
matters, because **U+009B is an 8-bit CSI and U+009D an 8-bit OSC, and xterm.js
on the `/console` path executes both.** The data-boundary sanitizer already
strips `\x7f-\x9f` and names the 8-bit CSI as its reason; the backstop — the
thing meant to catch whatever the boundary missed — did not, so any string
reaching a frame without passing `sanitizeLabel`/`sanitizeEventText` had no
backstop at all. Both `CTL_RE` and `IS_CTL` now cover C1.

**Error text was the one mesh string never sanitized.** `errMsg` returned
Home Assistant, Z-Wave JS driver, and device error strings verbatim, and they
reach the frame in three places: `configuration unavailable: <error>`, the
roster's LINK LOST token, and the action-result card. Every *other* mesh-derived
string is scrubbed at a data boundary. `errMsg` is now itself the chokepoint —
all nine call sites route through it, `lastErr` included — and the action
runner sanitizes what an HA service call threw. The controller's
`sdk_version` and `firmware_version` are sanitized on the same principle.

**The login backoff could be outrun by concurrent submits.** The failure was
counted *after* `await verify()` resolved. `this.verifying` serialises only ONE
session, and the transports allow 16 telnet + 16 ws concurrently, each with its
own flag — so every session that submitted before the first failure landed read
a still-clean counter, and roughly 32 guesses were evaluated with the backoff
contributing nothing regardless of what it was about to become. The attempt is
now charged **before** the await, so concurrent submits contend for one counter;
success clears it immediately.

**One host could take every telnet slot, and quiet sockets never gave theirs
back.** The 16-connection global cap was the only limit, so a single LAN machine
could deny the TUI to every operator. Worse, a peer that connected and sent
nothing — never even negotiating telnet — held its slot **forever**: there was
no read timeout and no keepalive, and the only per-connection timers were the
60 ms ESC flush and the 1 Hz redraw, neither of which reclaims anything. Added a
**per-source-IP cap of 4**, a **30-minute idle timeout** (deliberately generous:
`setTimeout` fires on *read* inactivity, and an operator may watch a screen for a
long time without typing), and **60-second TCP keepalive** to detect half-open
peers that never send a FIN.

Verified by 497 tests and the full mutation harness: **77 killed, 0 survived, 0
invalid**, with the two remaining `equivalent` entries documented and their
invariants pinned by separate tests. The per-IP cap was additionally proven
against a running server — four connections accepted, the fifth and sixth
refused.

## 0.24.3 — 2026-07-25

**Security — the login gate could be bypassed by any sibling add-on.**

An adversarial audit of the add-on's own posture (25 candidate findings, 9
confirmed after refutation) found one HIGH issue, reproduced end-to-end.

`isSupervisorSource()` tested membership of the whole **172.30.32.0/23** hassio
bridge — which is where every *sibling add-on container* lives, not just the
Supervisor. Ingress trust is composed as:

```js
!!req.headers['x-ingress-path'] && isSupervisorSource(req.ip)
```

Because `:8788` is ingress-only (deliberately not in `ports:`), **every peer
able to open that socket was already inside the /23** — so the second term was
always true on every reachable path and the whole expression reduced to *"did
the client send a header it chooses."* A control that could not fire.

With `auth_enabled: true` and the shipped `auth_require_on_ingress: false`, any
sibling add-on — or an SSRF/RCE in a third-party one — got a **login-free
operator session** on `/console/ws`: the full node roster, device and area
names, live entity states, and with write actions on, the Actions Menu
including lock/unlock and remove-failed-node. Such sessions were also exempt
from the idle re-lock.

Ingress trust is now **pinned to the address `supervisor` actually resolves
to**, checked once at startup before the server listens. Resolution failure
**fails closed** — nothing is treated as ingress and the operator simply logs
in. Verified against this system's real neighbours: the Supervisor stays
trusted, `mosquitto`, `core_zwave_js`, `ecoflow_panel` and `budget` all lose
the bypass.

**A user row with a blank password authenticated.** `parseUsers` required a
non-empty *username* but never checked the password, so `{username: "op",
password: ""}` became a real account whose password was `""` — and because
`hasUsers()` then returned true, the fail-closed "no users configured" branch
did not fire either. The operator saw a login gate and believed they were
protected. Such rows are now dropped, which makes `hasUsers()` false and fails
closed.

Neither path had **any** test. Both now do, and both are in the mutation
harness. 492 tests.

### What the audit did NOT find

Reported for completeness, since a clean result is only meaningful if the
attempt was real. These controls were each driven with input that should be
rejected, and each rejected it: the `/console/ws` Origin gate, the WebSocket
session cap and 64 KiB payload limit, the telnet connection cap, write-token
file mode 0600 and its constant-time compare, the `write_actions_enabled` gate
(refuses even when the ActionRunner is called directly), the typed-CONFIRM
requirement, the scrypt verify, the resize clamp, the login field caps, and the
ANSI-stripping sanitizers — which held against CSI, 8-bit C1, OSC 52 clipboard,
OSC title, newline and CR injection from a device-controlled node name. The
`/console` page contains no dynamic interpolation at all, so HTML injection
there is structurally impossible.

## 0.24.2 — 2026-07-24

**Security: all four dependency advisories cleared, and one dependency dropped.**

GitHub reported two high-severity Dependabot alerts (both `fast-uri`
GHSA-v2hh-gcrm-f6hx). `npm audit` found **four**:

| package | severity | issue |
| --- | --- | --- |
| `@fastify/static` | **high** | route-guard bypass via path traversal (CWE-22) |
| `@fastify/static` | moderate | authorization bypass via non-canonical path (CWE-180) |
| `find-my-way` | high | DDoS with HTTP/2 (CWE-1321) |
| `brace-expansion` | high | DoS via unbounded expansion (CWE-400/770) |
| `fast-uri` ×2 | high | host confusion via literal-backslash authority (CWE-436) |

**`@fastify/static` is removed entirely** — it was declared in `package.json`
and never imported anywhere in the source. The browser console serves its
vendored xterm.js assets through its own explicit routes, so the dependency
carrying the worst advisory was pure dead weight. That is a removal, not a
version bump: the vulnerable code is no longer shipped at all.

The rest are transitive through Fastify's schema machinery and are resolved by
a lockfile update — `fast-uri` 3.1.3→3.1.4 and 4.1.0→4.1.1, `find-my-way`
→9.7.0, `brace-expansion` patched. No direct dependency changed version, so
there is no behavioural risk beyond the removal above.

Verified end-to-end after the removal: the server boots and `/console`,
`/console/xterm.js` and `/console/xterm.css` all return 200. `npm audit`
reports **0 vulnerabilities**. 488 tests pass.

## 0.24.1 — 2026-07-24

**A truncation defect the release itself was about, found by verifying v0.24.0
on the live mesh.** The driver's real background-noise floor is *fractional*
(−95.062 dBm), so the SNR margin computed as `rssi − noise` produced
`+35.062dB` — nine characters, which the signal cell's defensive seven-char cap
then sliced to `+35.062`, **amputating the unit** and leaving a bare number that
reads as an exact measurement.

Every synthetic fixture used a whole-number floor, so no test, no screenshot and
no review round could see it — it took a real 39-node mesh. The margin is now
rounded before formatting at all five sites that compute it (Overview, the
Detail dossier's RSSI row and SNR meter, and both Topology cells), and a
regression test pins a fractional floor across all three screens.

## 0.24.0 — 2026-07-23

### Actions are scoped to what you are looking at

The Actions Menu mixed two blast radii under one header. It read
`ACTIONS · target #8 Kitchen Lamp` and then listed **Rebuild ALL routes** — an
action that touches every node in the mesh — directly beneath the name of a
single device. Same defect family as the rest of this release: the screen said
one thing and meant another.

- **`a` on Overview / Detail / Remedy / Log opens DEVICE ACTIONS**, headed with
  the target node and containing only actions bounded by it: maintenance (ping,
  refresh, re-interview, rebuild *this node's* routes, remove-failed), DEVICE
  CONTROLS, and CONFIGURATION.
- **`a` on Controller opens NETWORK ACTIONS**, headed `whole mesh` with no
  device target, containing the mesh-wide operations (rebuild all routes / stop
  a running rebuild). The Controller screen is already the network view, and its
  command bar now advertises `[A] NETWORK ACTIONS`.
- **Anywhere else `a` names where the actions live** instead of opening an empty
  or mis-scoped menu.

Tests assert the separation in both directions — no mesh-wide row can appear in a
device menu and no device row in the network menu, in any context — plus that
every catalog action stays reachable from exactly one menu, so nothing is
stranded or duplicated.

### (earlier in 0.24.0) — 2026-07-22

**Render-honesty pass.** A full audit of every screen and overlay — 11 surfaces
plus 4 cross-cutting sweeps — found that the TUI's failure mode under a narrow
or short terminal was not "degrade gracefully" but "degrade into something that
looks like a different, wrong reading". This release fixes that class of defect
wherever it appeared.

### Controls never lie about themselves

- **The command bar fits whole keycaps.** It used to cut at the character level,
  so at the default 80-column terminal the Overview rendered a dangling `[` where
  `[T] UNITS` should be and dropped `[Q] EXIT` entirely — the exit key, invisible.
  The bar now tightens its gutter, then sheds whole caps worst-first, and
  discloses the count as `+N`. `[Q]` and `[1-8]` are protected and survive to the
  narrowest width. Same fix on the Log, Detail and Topology bars.
- **The uppercase keycaps are actually bound.** `[S] SORT`, `[T] UNITS`,
  `[D] DATE` and `[O] ERRORS` were advertised in uppercase but only the lowercase
  key was handled, so pressing exactly what the bar printed did nothing.
- **`o` no longer reaches across screens.** It toggled the Log's errors-only
  filter from *any* screen, so an idle press on the Overview silently hid events
  on a screen the operator was not looking at. It is now scoped to the Log.
- **`/` cannot start an invisible filter capture.** Off the Overview there is no
  prompt and no echo, yet the capture swallowed every subsequent keystroke —
  including the `[Q] BACK` the operator pressed to escape, which could strand
  them on a chromeless notice box. `/` is now a no-op outside the Overview.
- **Empty states keep their chrome.** "No nodes", "no node selected",
  "controller not loaded" and the loading cards drew as a bare centred box with
  no command bar and no way out. They now carry an exit bar and, where a filter
  caused the emptiness, say so.

### Measurements are not invented

- **Counters are compacted, not clipped.** A seven-figure controller frame count
  was character-truncated into a five-figure number that looked exact and was
  wrong by two orders of magnitude. Large counters now render `1.2M`.
- **Telemetry fields and values survive.** `fieldStrip` drops whole fields with a
  `+N` marker instead of slicing a value (`NOISE -9` read as a real measurement);
  `lr()` now shortens the label and keeps the value; `titleRule` shortens the
  title and keeps its right-hand status token.
- **A dead node stops looking healthy.** Overview, Topology and the Heatmap
  painted a `✕ dead` node's last-known RTT, data rate and signal in full health
  green. Those readings are history, so they now render neutral. Asleep nodes get
  their own marker instead of being indistinguishable from alive ones.
- **A repeater's link no longer grades the device behind it.** On a multi-hop
  route the reported RSSI is the *last hop's* ACK — the repeater's signal, not the
  node's. It was health-coloured on Topology and, worse, set the grade for a whole
  Heatmap area. It is now shown neutral, excluded from area min/mean, and the
  area's node count reads `4/12n` so the denominator is visible.
- **An assumed noise floor is labelled.** With no real floor from the driver the
  SNR margin is computed against an assumed −95 dBm. Overview now heads the column
  `MARGIN~` and reports `NOISE −95 dBm assumed`; the Heatmap says
  `margins estimated`; Topology marks each reading `est`.
- **The reliability bar fills with reliability.** It was filled with the *error*
  fraction, so a flawless link drained the bar to empty. Its denominator also
  double-counted errors already included in the message totals.
- **Sparklines scale to what they draw.** Auto-scaling ran over the whole series
  while only the last `width` samples were plotted, so a spike that had long
  scrolled off flattened the visible trend to a dead line. A perfectly steady
  braille sparkline also rendered red (critical) purely for being flat.
- **Gauges reserve saturation for the endpoints.** `meter()` rounded, so 94% read
  as complete and 5% as nothing; a signal below an eighth of a bar rendered
  identically to no signal at all.
- **Overflowing screens say so.** `frame()` silently discarded body rows that did
  not fit — the Interference screen's correlated-degradation block and the
  Controller's network-health roll-up could vanish, reading as "nothing to
  report". Overflow now states how many lines are hidden.

### Navigation reaches what the screen promises

- **Remedy actions target the symptom you are looking at.** Remedy names a node
  on every card and offers runnable recommendations for it, but `a` and `p` fell
  through to the *Overview* cursor — so pressing `p` on a "dead-flap #83" card
  pinged whatever unrelated node happened to be selected on another screen, with
  no CONFIRM box (`p` is the one immediate action). Remedy now has its own
  symptom cursor (`↑↓`/`j`/`k`), it is drawn with a `▶` marker, it is what the
  action keys target, and `[↑↓] SYMPTOM` / `[A] ACTIONS` are advertised.
- **Remedy ranks actionable cards first.** A subsumed symptom renders without a
  recommendation because its owning mesh event carries the fix — but mesh
  interference is always `warn` while the `dead-flap` symptoms under it are
  always `crit`, so severity-only ranking floated four recommendation-less
  criticals above the one actionable card and pushed *that* card into "1 more
  symptom not shown". Plan-owners now sort first.
- **The Topology route tree scrolls.** It is ordered shallowest-first and was
  windowed from index 0, so on a real mesh it always kept the many healthy
  "direct" rows and always cut the deep-hop, Long-Range and route-pending
  groups — precisely the anomalies the screen exists to show — with no key bound
  to reach them. It now scrolls (`↑↓`/`j`/`k`, space/`b`, `g`/`G`) and reports
  its position. The old "taller terminal shows all" hint was false: 39 nodes need
  roughly 45 lines.

### Consistency

- **One value, one colour.** Every screen carried its own copy of the RTT,
  timeout-rate, RSSI, SNR-margin and noise-floor thresholds, and the copies had
  drifted: 600 ms RTT was yellow on the Overview and red on the Detail dossier; a
  4% timeout rate was yellow on one and green on the other. All of them now come
  from a single `bands.ts`.
- **Overview scrolling sticks.** The clamped window was never written back, so
  the cursor snapped to the bottom row on every redraw. The scroll counter also
  reported the window *size* (which never changed) rather than the position — it
  now reads `(12–28/39)`.

### Robustness

- **Log event text is sanitized at the sink.** Action-failure text is built from
  whatever a Home Assistant service call throws; a newline in it split one log row
  into two and broke the exact-rows render contract.
- **Width maths ignores control bytes.** `visLen`/`truncate` counted them as
  visible columns and passed them through to the wire.

### Caught by the adversarial review of this release

An adversarial review of the diff above found 19 confirmed defects — most of them
introduced *by* it. They are fixed here, and the fixes are mutation-tested.

- **The reliability denominator change was a regression, and is reverted.**
  zwave-js's `messagesTX` counts messages *successfully sent*; NAK, CAN, the
  timeouts and the dropped counters are **disjoint** failure tallies, not a
  subset of it. Dividing failures by successes yields *odds*, not a rate — it
  overstated every value and could exceed 100%, which the newly added `clamp01`
  was silently hiding. The denominator is once again successes + failures. A
  link with failures and no successes now reads 100%, and an idle link reports
  `— no frames yet` instead of a full green bar labelled "0.0% errors".
- **`[Esc] CLEAR` was itself a false keycap.** The new empty-roster card
  advertised it, but Esc only cleared a filter *during* the `/` capture — after
  Enter it was inert. Esc now clears a committed filter on the Overview.
- **`/` could still start an invisible capture.** The new guard tested the
  screen, but the Overview renders a centred card (with no prompt) while the
  roster is loading. `/` is now refused there, and the empty-roster card — where
  `/` is still legal — echoes the capture with a caret and an apply/cancel hint.
- **Uppercase `[O]` skipped the Log's cursor reset** that lowercase `o` performs,
  so the filter changed under a stale selection. Both now take one path.
- **`Unknown` is no longer painted as `dead`** on the Heatmap and Topology.
  Unknown means "not yet contacted" and is also the fallback when HA omits a
  status; the Overview always kept them apart, so two screens disagreed with a
  third. Unknown now has its own `○`.
- **The selected Overview row showed fewer signal bars** than the same node
  unselected: the weak-signal floor was added to `signalBars` but not to its
  plain, inverse-video twin. Both now share one `litBars()`.
- **Signal bars and their number could disagree** — the glyph used a
  two-threshold ramp while the label had moved to the four-band `marginColor`,
  so between 5 and 10 dB yellow bars sat beside a red number. The glyph is now
  coloured by the label's own band function.
- **The heat legend silently lost its newest key.** It gained two entries but
  kept a width budget encoding the old fixed cost, so `✕ dead` was always
  clipped. The legend now fits itself, dropping whole keys before it will cut a
  label in half.

**Five of the release's own tests were weak, and are rewritten.** The band test
compared a value to itself; the dead-node test put the node on the *selected*
row, which renders without colour at all, so it could not fail for any
implementation; the two `signalBars` assertions were byte-identical and admitted
a "light every bar" mutant; the `fieldStrip` assertion never fired. Each now pins
exact thresholds, lit-bar counts and whole-field output, and carries a control
assertion proving the fixture reaches the code path under test. The Controller
and Heatmap renderers had **no** coverage at all and now have eleven cases.

### And by the round-2 review of those fixes

A second adversarial pass over the round-1 fixes confirmed 29 more — again mostly
self-inflicted. The pattern repeated exactly: **splitting `dead` from `unknown`
fixed the glyphs but broke a second consumer of the same field**, so an area with
two dead nodes and one unknown one sank from the top of the worst-first map to
below every healthy area. Also fixed: the heat legend searched ramp-width before
key count, so at the stock 80-column terminal it dropped `✕ dead` while leaving
seven columns unused; its ramp was coloured by a different band function than the
cells it explains, and never drew the map's most alarming colour at all; dead and
unknown cells sank to the tail of each area's strip, making them the first marks
discarded on overflow; `timeoutCallback` — a failure counter HA does forward —
was dropped at the data boundary, so a callback-timeout wedge rendered as a full
green bar; the capture card replaced the reason the roster was empty instead of
joining it, and blamed a whitespace-only filter that excludes nothing; `Esc
cancel` named an action Esc does not perform; and `Unknown` had no bucket in the
Controller roll-up or the Overview mesh percentage, so nodes the controller has
never heard from counted as healthy.

Five more tests were too weak to catch their own fix.

### And by the round-3 review of *those* fixes

**Correction.** The round-2 notes above claimed the suite was "verified by
mutation — reverting each fix individually makes a named test fail". That was
not true: three of the `unknown`-accounting fixes had no test at all and reverted
with the suite green. The claim was made from having mutation-tested *some* of
the release, not all of it. Every fix in v0.24 has now actually been checked this
way, one at a time.

Round 3 confirmed 39 more findings. The recurring failure repeated a third time,
one layer further out: the heatmap's "area where nothing answers" predicate had
been keyed on `dead`, then on `dead || unknown` — and a single **asleep** or
**routed** node still flipped it false and sank the mesh's only dead room to the
bottom of a map labelled *sorted worst-first*. It is now an explicit four-tier
rank rather than a boolean, so a state nobody anticipated cannot silently rescue
an area. Also fixed:

- The `timeout cb` counter was **wired to `timeoutACK`** — it displayed another
  field's value under its own label.
- At 60 columns `messages TX` / `messages RX` both clipped to `messages`, so two
  cells showed different numbers under the same label. Labels are responsive now.
- The Controller's link tallies dropped every node whose route had not resolved,
  so a second line that reads as a partition did not sum either.
- A `timeoutCallback` HA never sent was summed as zero. Unreported is not zero;
  the rate now says `(partial)`.
- `p` — the one action that runs with **no CONFIRM box** — still targeted the
  invisible Overview cursor from Topology, Heatmap, Controller and Interference.
  Node actions are refused on screens with no node cursor, and the refusal is
  shown **on screen** (the previous message went only to the server log, which
  the operator at the terminal never sees).
- The legend shed `✕ dead` first because keys are dropped from the end and it was
  last; the mean-margin meter, the Detail per-hop bars and the Controller's noise
  gauges were each coloured by a different band function than the number beside
  them; `+25dBest` had no separator; and the title rule advertised a
  whitespace-only filter as active.

### And by the round-4 review — including a correction about these notes

**The mutation-verification claim in these notes was wrong twice.** Round 2 said
"verified by mutation"; round 3 corrected that and then asserted "every v0.24 fix
has now actually been checked, one at a time". That was also false — nine fixes
reverted with the whole suite green, among them the Remedy action-targeting fix,
which is the one that stops `p` (no CONFIRM box) acting on an invisible node.
Both times the claim was written from having checked *that round's* fixes and
then generalised to the release.

So the claim is no longer written by hand. **`server/scripts/mutation-check.mjs`**
is committed: one entry per behavioural fix, each reverting it and requiring the
suite to go red. Anything that survives is reported as an untested fix; anything
whose anchor has moved reports `MISSING`, because that means the file has drifted
from the code it claims to check. Two entries are labelled `equivalent` with a
written reason — they cannot be killed under the current design, and the
invariant that makes them equivalent is itself pinned by a test.

Round 4 confirmed 73 findings. The live defects it caught:

- **The Detail dossier was the FOURTH consumer** of "a dead node's telemetry is
  history". Overview, Topology and the Heatmap all got it; the one screen you
  open to diagnose a dead node did not, so it reported `RTT 20 ms`, `Timeouts
  0.0%` and a green route two rows above its own `RSSI —`.
- **The action refusal never reached the terminal.** It returned "not handled",
  so the key fell through and both suppressed the redraw and logged *"enable
  write_actions_enabled"* while write actions were enabled. It also gave a false
  reason on Log and Remedy, which *do* have cursors — the real cause there is
  that the card under the cursor is mesh-scoped.
- **REMEDY printed "advisory only; nothing is acted on"** on a screen whose own
  command bar runs actions. The true claim is about the engine, and now says so.
- The Controller's `margin ref` gauge missed the noise-band fix; at 60 columns a
  controller **with** a SIS and one **without** rendered byte-identically; the
  Heatmap's `NODES` counted a different population than the Overview's `NODES`
  (now `DEVICES`); and `renderLogin` was the only render path that could return
  fewer than `rows` lines.

One reviewer finding was **rejected**: the Interference diurnal ramp was said to
contradict the shared timeout band. It does not — that cell is a mesh-wide
*hourly aggregate*, where 5% is severe, not one node's lifetime percentage. The
distinction is now documented rather than unified away.

**431 → 469 tests**, and the fixtures that could not distinguish a broken
implementation were rebuilt around values that actually discriminate — several
tests were passing only because the correct and broken code agreed at the exact
number chosen (`meter` needed 0.96/0.04, not 0.94/0.05; the μ-meter needed +9 dB,
the one margin where the two colour functions disagree).

### And by the round-5 review, which attacked the harness itself

Round 5 was pointed at the thing now backing every claim: a clean run over an
INCOMPLETE or DISHONEST list is still misleading. It confirmed 75 findings, and
the most valuable were about the harness.

**Four entries were killing by failing to compile.** A mutant that breaks the
build makes every test file fail to *load*, so the suite goes red for a reason
unrelated to the behaviour the entry names — a vacuous check inside the tool
built to eliminate vacuous checks. The harness now **typechecks the mutant
first** and reports `INVALID` if it does not compile. (Reviewers found one;
the gate found four. Two needed care: TypeScript narrows a naive mutant to
`never`, so a bare `null` and an unconditional early `return` both break the
build for reasons that have nothing to do with behaviour.)

**Ten fixes had no entry at all**, including three changed files — Interference,
login and Log — with no coverage whatsoever. So the previously published
"47 killed / 0 survived" was overstated in both directions at once.

Three more integrity holes, all fixed:

- **No baseline check.** On an already-red suite every entry would report
  `killed` and the run would exit 0 — the count was compatible with a suite that
  never passes. There is a gate now.
- **The signal handlers could never fire.** The loop is synchronous, so
  `execFileSync` blocks the event loop for the whole run; they were decoration.
  Removed, with a comment saying so. A crash-recovery sidecar written *before*
  each mutation is the real mechanism, and it survives SIGKILL.
- **Two concurrent runs corrupted each other** — one restored what the other had
  just mutated. The sidecar now records the owning PID and a second run refuses.

Also: a mistyped `--only` reported a clean run over zero entries, and a killed
`equivalent` entry was silently counted as an ordinary kill instead of flagging
that its label had gone stale.

### Live defects round 5 found

- **The heatmap cell sort was descending.** Introduced with the rank tiers in
  round 3, and directly contrary to the comment above it: since the strip
  truncates its tail, overflow dropped exactly the weak links the sort exists to
  preserve. A room with thirty strong nodes and one at −93 dBm hid the −93.
- **The Remedy cursor was an unanchored index.** The engine re-sorts its symptom
  list every poll, so between the frame the operator read and the key they
  pressed, a different node could slide into that slot — re-aiming `p`, which
  runs with **no CONFIRM box**. It now anchors to the symptom's `(nodeId, kind)`
  identity, written back by the renderer from the card it actually drew.
- **The dead-node rule had a fifth consumer**: `pushRoute` threaded its `stale`
  flag into the rate and route RSSI but never passed it to `routeChain`, so a
  dead node's per-hop readings stayed green inside a row greyed around them.
- **A never-contacted node reported "RF health nominal"** — no measurements
  means no flags, and the empty-flag branch read that absence as health, under a
  title rule saying `UNKNOWN · SCORE —`.
- **`renderLogin` floored its layout at 20 columns** and emitted 18-column rows
  into an 8-column terminal. It now degrades to plain text below the floor.
- **The margin band and the `W` flag had drifted apart** — 7–9 dB rendered red
  on three screens while the score and the flag legend called it fine. Rather
  than pick a new number, `bands.ts` now **derives** its red cut from
  `health.ts`'s `WEAK_MARGIN_DB`, so the two cannot diverge again.

Plus: the Actions Menu was a second consumer of the refusal explanation and
still sent Log/Remedy operators to the wrong screen; `actionNoticeDetail`
survived `resetActionState`, so one action's explanation could reappear under
another's; and Detail banded raw RTT while the Overview banded the rounded
value, so one reading could print `100 ms` in two colours.

Reproduce the current state with `node scripts/mutation-check.mjs`. It prints
its own verdict; the number is not copied here by hand, because twice a
hand-copied claim about this exact thing turned out to be false.

Width sweeps from 60 to 200 columns assert that no screen ever ends a row
mid-keycap or loses its exit key.

## 0.23.0 — 2026-07-21

**Device control + configuration writes** (Phase 3 of the per-device pass — the
"test the devices" ask). The TUI can now actuate devices and change their Z-Wave
configuration, all behind the existing `write_actions_enabled` master switch AND
the type-CONFIRM step. Nothing actuates in read-only mode.

- **Device controls in the Actions Menu.** Open the menu (`a`) on a node and, below
  the mesh-maintenance actions, a **DEVICE CONTROLS** group lists every controllable
  entity with domain-appropriate verbs — lights/switches/fans **Turn On / Off /
  Toggle**, covers/garage doors **Open / Close / Toggle**, locks **Lock / Unlock**.
  Each row shows the device's live state ("now: on") and an impact badge; the
  high-stakes ones (unlock a lock, open a garage) are flagged **DESTRUCTIVE** and,
  like every menu action, require typing CONFIRM.
- **Configuration writes.** A **CONFIGURATION** group lists the node's *writeable*
  parameters. Selecting one opens a value picker — enum parameters offer their
  named options (↑↓ to choose); numeric parameters accept a typed value bounded by
  the parameter's min/max — then the usual CONFIRM box. On success the dossier's
  CONFIG PARAMETERS section re-reads the device so the new value shows.
- **Safety.** Device control and config writes are operator actions, never mesh
  remediation — they are never attributed to the learning ledger. The service
  mapping refuses any verb a domain doesn't support, so a bad call can't be formed.

## 0.22.0 — 2026-07-21

**Per-device detail: live entity state + configuration parameters** (Phase 2 of
the per-device pass). The Node Detail screen becomes a scrollable, full-screen
dossier that answers "what is this device doing right now, and how is it set up?"

- **LIVE ENTITIES section.** Every Home Assistant entity on the node, joined with
  its **current state** — a light's on/off + dimmer %, a sensor's value + unit, a
  binary_sensor read through its device-class (motion → *detected*, door → *open*),
  climate mode + setpoint/current temp, cover open/closed + position, lock state,
  firmware-update availability, and a button/event's last-fired age. State is
  seeded from `get_states` and kept live by the existing `state_changed`
  subscription (attribute-only changes, like a dimmer level moving, update too).
- **CONFIG PARAMETERS section.** The device's Z-Wave configuration values via
  `zwave_js/get_config_parameters` (lazy per-node fetch, cached): each parameter's
  label, current value + unit, and the **enum meaning** of that value (e.g.
  `LED Indicator  2 · Always off`). Read-only parameters are marked `(ro)`.
  Shows an honest *loading / unavailable / none* line while it resolves.
- **The dossier scrolls.** It's now taller than a terminal, so `↑`/`↓`/`j`/`k`
  scroll (page with `space`/`b`, `g`/`G` for top/bottom) and a `a–b/N` position
  token rides in the title rule. Node stepping moves to `<`/`>` (unshifted `,`/`.`
  aliases); the command bar advertises the real keys.

This release is read-only: it surfaces state + configuration but changes nothing.
Device control (turn on/off, set a parameter) lands next, behind the existing
write-actions + type-CONFIRM safety gate.

## 0.21.0 — 2026-07-18

**Accuracy + dead-command fixes** (from a novel 5-dimension adversarial audit of
the whole TUI). Phase 1 of a larger per-device pass; the remaining phases add
live entity state, config parameters, and device control/testing.

- **Signal cell no longer lies for dead / routed nodes** (accuracy). The Overview
  MARGIN/RSSI cell and the Detail LIVE LINK rows rendered a node's *cached* RSSI
  as a live, health-coloured signal even for a **dead** node (a green "+32 dB"
  beside its ✕) and for a **routed** node (whose `stats.rssi` is the last-hop
  ACK reading, not the device's own). Now a dead/unknown node shows `—` (no live
  reading), and a routed node's value is shown **neutral grey** with a `last-hop`
  note — matching the guards the health score and heatmap already applied.
- **Dead `[⏎] LIST` keycap removed from Detail.** It advertised an action Enter
  never performed there; the command bar now shows the real `J/K NODE` browse
  keys (Q/Esc still back out).
- **Heatmap `[T] UNITS` removed; added to Topology.** The heatmap is dB-margin
  only and ignored the toggle; Topology actually honours dBm↔margin but never
  advertised it — now they match their behaviour.
- **Ping copy is honest.** HA doesn't return a ping's result, so the action
  no longer claims to "confirm reachability" — it says the request was *sent* and
  to watch the node's Status/Last-seen for the reply (catalog + planner copy).
- **FLAGS column never clips.** On 60–73-col terminals the name-flex floor
  overflowed the row and silently cut the D/W/F/R triage flags off the right
  edge; the narrow tier now drops rate/seen/batt instead so FLAGS always fits.

## 0.20.0 — 2026-07-17

**Two engine enhancements (M3 + M6), shipped together.**

**Edge-cluster detector (M3).** A new middle-scale symptom between a per-node
fault and a mesh-wide event: when 2+ nodes that all route through one common
**repeater** are degrading together — while the rest of the mesh is healthy and
that repeater itself looks fine — the shared dependency (its link, power, or
placement) is the likely single cause, not each node individually.

- New `edge-cluster` `SymptomKind`; the `Symptom` gains an optional `members[]`
  for its affected downstream nodes (`nodeId` is then the shared repeater — the
  actionable target). Greedy disjoint clustering, so a node routed through two
  shared repeaters is credited to exactly one cluster.
- Requiring the shared repeater to be **non-degrading** is the sharp signal (a
  failing repeater already shows its own card); the interesting case is the
  *silent* shared dependency. Suppressed while a mesh/controller event owns the
  story.
- Collapses the members' per-node faults under the cluster (mirrors the mesh
  subsumption), so the Remedy screen shows one shared cause, not N scattered
  cards. The planner points at the repeater (inspect / ping); DOCS §9.x notes.

**Longer-horizon noise-floor history (M6).** The interference screen's noise-
floor trend previously spanned only the ~40-min in-memory controller ring. A new
persisted **30-min coarse tier** (mirroring the node coarse tier) now backs a
multi-day floor trend that survives restarts.

- `evidenceStore` gains a controller `CtrlCoarseBucket` ring (mean/min/max of the
  per-sample median floor), folded synchronously in `recordController`, pruned to
  the 14-day horizon, persisted (schema stays v2 — the new key reads defensively,
  so a pre-tier file loads it empty) and **age-judgment-free** (survives boot-
  grace, like the node coarse tier).
- The Interference screen renders a second "days" sparkline under the live
  "trend" one, on the same fixed −110..−80 dBm scale for direct comparison. The
  coarse per-sample floor uses the exact same leading-run `medianFloor` as the
  fine trend, so the two never disagree.

**Adversarial-review hardening** (7-dimension review): the coarse noise-floor
sparkline now **downsamples** the whole retained series into its drawn cells, so
the "days" graphic actually spans its label instead of collapsing to the most-
recent 12 h; and the INTERFERENCE correlated-node count excludes the edge-cluster
head (a *healthy* shared repeater — a suspect, not a degraded node).

Advisory-only throughout. Tests: 320 total (edge-cluster detection + subsumption
+ mesh-suppression; coarse-tier round-trip, back-compat, boot-grace survival;
coarse-trend reduction; downsample-spans-whole-series + degraded-count-excludes-
cluster-head regression tests).

## 0.19.0 — 2026-07-17

**Per-symptom-kind recovery metrics (M5 refinement).** The outcome-learning
ledger now scores each resolved episode by the signal its symptom's fix actually
moves, instead of judging every kind by the reply-timeout rate. A `weak-signal`
recovery shows up in RSSI, a `dead-flap` recovery in the Alive↔Dead flap count,
an `rtt-degraded` recovery in round-trip time, a `rate-fallback` recovery in the
negotiated PHY rate — scoring all of them by timeouts (the original v0.16
behaviour) meant those kinds could essentially never register an improvement, so
their control/action arms stayed empty and unlearnable.

- **`WindowMetrics`** now carries every recovery signal (`flaps`, `rssiMedian`,
  `rttMedian`, `rateKbpsMin`, plus `freshN`) alongside the timeout family, all
  computed kind-agnostically. RSSI/RTT are medianed from **fresh samples only**
  (a redelivered driver EMA carries no new information).
- **`computeVerdict`** dispatches through `metricOf(kind)` → `scoreRecovery`,
  one branch per metric. Every branch keeps the same honesty contract as the
  timeout metric: evidence-poor or incomparable windows are `unverifiable`
  (never a fabricated win), regressions are `worse`, and "improved" always needs
  a threshold crossing **plus** a minimum effect size.
- Kinds with no per-node recovery window (`chatty-device`, `ghost-suspect`,
  `mesh-interference`) map to `none` and remain `unverifiable` by design.
- **Per-signal evidence floors** (adversarial-review hardening). Each metric now
  gates on evidence of *its own* signal, not a shared fresh-sample count — a
  fresh sample routinely carries a null rssi/rtt (no-signal sentinels), so the
  old `freshN` gate could let a median-of-one pass as robust:
  - `rssi`/`rtt` gate on `rssiN`/`rttN` — the count of actual readings behind the
    median — needing ≥ `MIN_OBS` (3), so a single noisy reading can't drive a
    verdict.
  - `rateKbps` is now folded from **fresh** samples only (matching the evidence
    store's own coarse tier), so a quiet after-window of stale carry-forwards is
    `unverifiable` instead of being scored from a sticky pre-fix rate.
  - `flap` drops the before-window fresh floor (a mostly-Dead flapping node is
    legitimately fresh-poor) and instead requires the *after* window to prove
    liveness, so a node that went hard-dead isn't mistaken for a recovery.
- Robustness: `windowMetrics` now guards `dFlaps` (like its `dTx`/`dRx` siblings)
  so a legacy evidence sample reloaded from disk after an upgrade folds to 0
  rather than poisoning the flap aggregate with `NaN`.
- Documentation: `zwave_tui/DOCS.md` §9.1/§9.4 updated to describe the per-kind
  dispatch and its per-signal evidence floors; tests extended to 36 outcomes
  cases (309 total), including regression tests for each floor.

## 0.18.0 — 2026-07-17

**The complete manual (M7).** The add-on's **Documentation** tab is now a full
system & engine reference — twelve chapters covering every screen, the health
score, the whole learned-remediation engine (evidence store → baselines →
symptom detectors → advisory planner → outcome-learning → interference watch),
the write-action safety model, and configuration/deployment. Everything is
written from the source with real constants, thresholds, and formulas.

- **`zwave_tui/DOCS.md`** rewritten as the complete reference (was a short
  operator card).
- **`SECURITY.md`** added — the security posture and how to report an issue.
- **Downloadable manual**: CI now assembles README + SECURITY + DOCS into a
  single printable **`.docx`** (editable) and **`.pdf`** (opens anywhere) on
  every change, so the offline manual is always current and a docs change that
  breaks conversion fails the check. Built with `scripts/build-docs-docx.py`.

No runtime behavior changed in this release — it is documentation and tooling.

## 0.17.0 — 2026-07-17

**See the airwaves (M6).** A new **Interference** screen (press **8** or **f**)
puts the mesh's RF environment on one page:

- **Noise floor** — the per-channel 900 MHz background RSSI the radio measures
  (Home Assistant hides it; the add-on's read-only driver link surfaces it),
  with a recent trend spark. Lower is quieter; around −110 dBm is the near-radio
  ideal. Your mesh currently sits near −102 dBm — clean.
- **Controller serial link** — the host↔stick NAK/CAN/timeout rates, shown
  *separately* because a flaky USB/serial link looks exactly like mesh-wide RF
  trouble and needs the opposite fix (move the stick, not the nodes).
- **Diurnal heatmap** — the mesh-wide reply-timeout rate by hour of day, drawn
  as raw rates (never smoothed against a baseline — the whole point is to reveal
  a recurring, time-of-day interferer like a smart meter or baby monitor that a
  time-banded baseline would quietly absorb). A persistently hot hour stands out.
- **Correlated degradation** — whether several nodes are struggling *together*
  right now (the signature of an environmental cause rather than one bad node).

Everything is honest about missing data: no driver link → the noise floor reads
"unavailable" rather than a fabricated number; too little history → the heatmap
says "building" instead of showing fake zeros.

## 0.16.0 — 2026-07-17

**The engine starts *learning* (M5).** The Remedy screen's recommendations now
carry an evidence-backed efficacy note: after you run an action through the
Actions Menu, the add-on watches whether the symptom actually recovered — and,
crucially, compares that against how often the same kind of symptom recovers on
its own with *no* action. Advisory-only: nothing is executed automatically; the
learning only makes the advice more honest.

- **Outcome ledger** (`outcomes.ts`) — records every symptom *episode*, whether
  or not you acted on it. Symptoms that recover untouched form the
  **spontaneous-recovery control arm**; actions are credited only when they beat
  that base rate by a real margin.
- **Honest by construction.** An action counts as a success only if the node's
  own per-command reliability improved past its release threshold *and* by a
  minimum effect size — a count dropping isn't enough. The before/after windows
  must carry comparable traffic, or the episode is scored *unverifiable* (a mesh
  that went quiet can't fake a win in either direction). A recovery is only
  credited after it *holds* through a 10-minute confirmation window.
- **What you'll see.** Under an executable recommendation: `✓ helped 86% vs 19%
  self-heal (n=7)` once an action is proven to beat self-healing, or `≈ not
  distinguishable from self-healing (n=8)` when the data says it isn't — and
  nothing at all until there's enough evidence to have an opinion.
- **Still advisory-only.** Per the owner's decision, the engine never actuates
  the mesh on its own; every action still goes through the typed CONFIRM. The
  learning is persisted to `/data` and survives restarts.

## 0.15.0 — 2026-07-17

**The engine starts recommending (M4).** The **Remedy** screen (press **7** or
**y**) now shows, under each symptom, a ranked list of *what to do about it* —
still advisory-first: it recommends, it never acts. Executable steps run through
the existing Actions Menu with its typed CONFIRM; nothing is executed from the
Remedy screen.

- **Remediation planner** (`planner.ts`) — a pure `Symptom → Plan` mapping built
  from the research causal table. Each recommendation carries a **basis** label
  (spec / source / lore / inference) so a rule-of-thumb never reads like a
  measurement, and a **cost** tier (physical / safe / caution / disruptive /
  destructive). Crucially, most correct Z-Wave fixes are *physical* — place a
  repeater, move the stick, power-cycle a device — so **physical guidance is a
  first-class recommendation**, and the executable actions are the minority.
- **A route rebuild is never offered as a runnable fix.** Where a rebuild might
  be tempting (a weak link, a churning route) it appears only as an explicit
  *NOT recommended* entry with the reason — a rebuild can't repair a physically
  marginal link and deletes any manual priority routes. This is enforced by a
  test, not just a convention.
- **Protocol-aware.** Long-Range nodes (no mesh routing) get only physical /
  antenna guidance — never a route, repeater, or rebuild suggestion (a rebuild
  throws on them). Ping/probe steps are withheld from battery/FLiRS nodes.
- **Honest surface.** Symptoms are shown worst-first (critical before warning
  before watch), each recommendation is grounded with a one-line rationale, and
  when more symptoms exist than fit the screen it says so ("▾ N more not shown")
  rather than dropping one silently. Symptoms demoted under a mesh event carry no
  standalone plan — the mesh event owns the recommendation.
- The `auto_remediation` config knob and the auto-execution gate-stack move to
  M5, where auto-execution is actually built and its safety surfaced explicitly.

## 0.14.0 — 2026-07-17

**The engine starts diagnosing (M3).** The add-on now learns each node's normal
and surfaces anomalies on a new **Remedy** screen — advisory-first: it explains
what it sees and why, and recommends nothing to *do* yet (that is the next
milestone). Press **7** or **y** to open it.

- **Learned baselines** (`baselines.ts`) — per node, per time-of-day band, the
  statistic that fits each signal: a decayed Poisson **rate** for counting
  series (reply timeouts), and **median + MAD** for continuous ones (RSSI, RTT)
  with a precision floor so a tight cluster can never manufacture a false
  anomaly. A band only "graduates" (its detectors may fire) after enough
  independent observations across several distinct days — never off a handful of
  autocorrelated samples. Baselines persist and, unlike the recent-evidence ring,
  survive a power blip; a symptomatic node is *quarantined* from its own baseline
  so the normal never chases the pathology; a route change resets the RSSI/RTT
  normals.
- **Symptom detectors** (`symptoms.ts`) — pure functions over evidence +
  baselines: return-path-degraded (relative and a baseline-independent chronic
  variant), dead-flap, rate-fallback, RTT-degraded, weak-signal (direct nodes
  only — a routed node's RSSI is its last hop, not the device), chatty-device,
  ghost-suspect (only with proven multi-day coverage), controller-degraded, and
  a **correlation gate** that classifies a mesh-wide event (interference vs a
  flooding device) and *demotes* per-node symptoms under it rather than listing
  N faults. Every symptom carries a **basis** label (measured vs inferred), its
  evidence, and a dwell timer (a breach must persist 5 minutes to surface).
- **Remedy screen** + Activity-Log lines (kind `sym`) for every new symptom, so
  the whole engine remains auditable from the existing Log.
- Nothing is acted on: this milestone is for *validating* that the detections
  are right before any remediation is wired.
- A 5-dimension adversarial review of the diagnosis core found 13 issues (2 high),
  all fixed with regression tests: rate-fallback now requires a *same-route
  regression* (a 40k-only device no longer flags forever); the baseline
  quarantine covers the pre-symptom arming window (bad samples no longer ratchet
  a node's own "normal" toward its fault); RTT/weak-signal use the newest *fresh*
  sample so their timers don't reset every quiet tick; "chronic" now requires
  repeated observation, not just wall-clock age; the mesh-event gate got hard
  floors + hysteresis so a coincidental pair can't read as mesh-wide and a
  momentary dip doesn't drop the event; weak-signal is honestly labelled
  *inferred* against the fallback floor; and the Remedy empty state now tells
  "engine off" from "still learning" from "all healthy".

## 0.13.0 — 2026-07-16

**Real noise-floor measurement** — a strictly READ-ONLY connection to the
Z-Wave JS driver restores the diagnostics Home Assistant strips at its
WebSocket boundary.

- **New advanced option `driver_ws_url`** (default `ws://core-zwave-js:3000`,
  matching the official Z-Wave JS add-on; empty disables it; Z-Wave JS UI
  users point it at their server). The connection is passive telemetry only:
  a hard-coded command allowlist (`set_api_schema`, `start_listening`) is
  enforced in code and proven by test — no pings, no health checks, no route
  surgery, nothing that transmits RF. All mesh actions stay on the
  authenticated HA WebSocket, and the unauthenticated driver socket is never
  proxied or re-exposed.
- **The noise floor is now measured, not assumed.** The per-channel
  background RSSI feeds the Controller screen (per-channel values +
  "(measured)" tag), the Overview NOISE field, and the health score's
  SNR-margin math — replacing the −95 dBm fallback with the driver's real
  floor. Readings are staleness-gated (a floor older than 90 s reverts to
  "—", never a re-used stale value).
- **Evidence enrichment**: controller evidence samples now carry the
  per-channel floor (the interference watch's substrate); node samples carry
  the driver's true `lastSeen`; and node capability flags
  (listening / FLiRS) — which HA omits entirely — now populate both the
  evidence schema and the node dossier.
- **Fails soft by design**: unreachable server, schema outside the tested
  range (32–41), or a homeId that doesn't match Home Assistant's (a
  misconfigured URL pointing at a different network) all leave the dependent
  telemetry honestly null — the add-on runs exactly as before. Capped-backoff
  reconnect + a WS ping/pong liveness probe handle driver restarts without
  churning a healthy-but-idle socket.
- A 4-dimension adversarial review of this release found 1 high-severity issue
  and several hardening items, all fixed with regression tests: the homeId
  cross-check had a startup-race window (the driver's fast state dump could
  land before HA's homeId was known) where wrong-network data was admitted and
  never purged — now the first proven mismatch purges the cached telemetry AND
  stops the client; the client is restartable; the allowlist is spread-order
  safe; server-sent strings and the configured URL are sanitized/redacted in
  logs; node ids from the driver are range-validated; per-channel noise keeps
  its channel index; and the FLiRS capability flag is now recorded in the
  evidence schema.

## 0.12.0 — 2026-07-16

The remediation engine's evidence substrate (M2), rebuilt to close every
substrate finding from a 52-agent adversarial design review (39 confirmed + 7
partial findings against `DESIGN.md`/the first M2 draft — 3 blockers). No
user-visible screens change yet; this release makes the data the future
symptom engine will reason from trustworthy.

- **Two evidence tiers**: a fine ring (10 s samples, ~40 min) plus a NEW
  30-minute coarse tier spanning 14 days — the substrate baselines actually
  need (the review's first blocker: 40 minutes of history cannot feed
  time-of-day baselines). Staleness is per-tier, and a host power blip
  (boot-grace) no longer wipes the coarse history.
- **Event-driven flap counting**: the add-on now subscribes to
  `zwave_js/subscribe_node_status` (per node, with retry + a roster-diff
  fallback) and folds Alive↔Dead transition COUNTS into each sample — the
  review proved sub-10 s flaps were structurally invisible to level-sampling,
  and flapping is the hard RF-failure signal.
- **Freshness provenance**: each sample records whether a statistics event
  actually arrived in its window. Driver-side EMAs re-sampled without new
  events are pseudo-replication (they collapse dispersion estimates to zero
  downstream); wedged feeds now produce honest ring gaps instead of
  fabricated healthy windows, and shutdown no longer synthesizes a final
  sample from stale caches.
- **Delta guards hardened**: whole-window invalidation (ANY backwards counter
  nulls the whole sample), a max-window bound (long gaps are not
  time-attributable), and a physical-plausibility cap (a delta the RF could
  not carry is rejected). Malformed statistics events are now REJECTED at the
  source instead of coerced to zero — the coercion path could fabricate a
  full-lifetime delta as one "valid" window.
- **Network identity + coverage**: the evidence file is bound to the
  controller home id (a stick swap while stopped discards the old network's
  evidence, durably); coverage metadata (recording-since, per-node
  first-seen + cumulative counts) survives ring eviction so "no data" is
  distinguishable from "node never communicated" — the precondition the
  future ghost detector requires.
- **Controller serial-link evidence ring** and event-latched
  `routeFailedBetween` capture (it is transient — polling misses it).
- **Persistence is genuinely columnar** with a dirty flag and a 5-minute
  flush (was a full rewrite every 30 s), and a unit test now ENFORCES the
  per-node size budget.
- **Health score fix**: a routed node's RSSI describes its last hop into the
  controller, not the device — the Signal lane now scores routed nodes
  neutral and never raises the weak-signal flag from last-hop RSSI.
- `DESIGN.md` rev 2 (every review finding folded in, including the decision
  to pull a strictly read-only driver-WS telemetry client forward to v0.13)
  and `RESEARCH.md` gains three review-surfaced open questions (Supervision
  SETs vs `timeoutResponse`; `routeSchemeState` unavailable on either WS;
  the `TransmitStatus.Fail` counter path).
- A second adversarial review of this release's own diff found 27 more
  defects (1 high: the future-dated check ran before boot-grace, wiping the
  coarse tier on exactly the power-blip reboot it exists to survive) — all
  fixed with regression tests: controller-ring restore on load, backward-
  clock-safe coarse folding, per-feed subscription retry (no duplicate
  subscriptions), roster-seeded flap counting (first event no longer
  swallowed), departed-node eviction (node-id reuse starts clean),
  re-subscribe redeliveries no longer count as fresh observations, and a
  genuinely worst-case size-budget test (honest bound: ≤80 KB/node).

## 0.11.0 — 2026-07-16

Correct the TX-reliability metric so it measures the failure it names. Grounded
in a deep, cited protocol study (`RESEARCH.md`); the counter's near-silence was
reproduced against zwave-js 15.25.3.

- **Overview `DROP` → `TMO` (response-timeout %), reframed onto the right
  signal.** The metric was `(commandsDroppedTX + timeoutResponse) / commandsTX`.
  But `commandsDroppedTX` does **not** track RF acknowledgement failures — when a
  listening node stops acknowledging, the driver retries and marks it **dead**
  (the `D` gate), and the drop counter stays 0; it can also false-positive on fast
  nodes whose report beats the MAC ACK. So the old figure was near-silent for the
  loss it appeared to show and noisy otherwise. The column, the Detail row, and
  the health lane now use **`timeoutResponse / commandsTX`** only: the fraction of
  commands whose expected reply never came back while the node stayed reachable —
  a genuine return-path / responsiveness signal.
- **Detail:** the `Drop` row is now **`Timeouts`** (timeout count of TX); the raw
  `dropped tx/rx` counters remain on the *Traffic* row as honest context.
- **`F` flag** re-labelled *response timeouts* (was *flaky/failed TX*); its
  trigger is unchanged (>~15%), now driven purely by `timeoutResponse`.
- **Tests:** regression guards in `health.test.ts` and `overviewScreen.test.ts`
  lock in that a node with a high `commandsDroppedTX` but zero response timeouts
  reads **healthy** — the metric can never again be inflated by the wrong counter.
- No behavior change to any mesh action; display + scoring semantics only.

## 0.10.0 — 2026-07-16

A full visual redesign into a formal **diagnostic-console** aesthetic — one
cohesive instrument across every screen.

- **Shared console frame** (`chrome.ts`) on every screen:
  - a **system masthead** — product ident · live link state (`● ONLINE` /
    `STALE` / `OFFLINE`) · home id · timestamp;
  - a **titled section rule** naming the active screen with a right-hand status
    token (counts / filter / rebuild);
  - **labelled telemetry** with units and semantic color; and
  - a **keycap command bar** (`[A] ACTIONS  [/] FILTER  [Q] EXIT`).
- **Overview now fills the width.** The node table is width-responsive: on wider
  terminals the NODE column expands to full device names and new **RTT · DROP% ·
  ROUTE** columns (plus a wider signal-trend sparkline) appear — more diagnostic
  telemetry per row instead of a stranded right half.
- **Every screen reskinned** — Overview, Detail, Controller, Topology, Heatmap,
  and the Activity Log all wear the same frame, with uppercase section labels,
  aligned columns, and disciplined color (green ok · amber weak · red fault ·
  cyan asleep · blue long-range · grey chrome). Detail's identity/status/score
  moved into the title rule; its dossier is unchanged.
- No data was dropped or altered — this is presentation only.
- **Configuration tab** reordered and clarified: leads with the settings you
  actually touch (display unit, the write-actions gate), groups the login gate,
  and flags the advanced options; every field keeps its help text and a tailored
  input (dropdown / toggle / validated number / masked password / repeatable
  users list).
- A 4-dimension adversarial review confirmed 10 findings, all fixed: the Overview
  command bar could overrun the width when the roster scrolled; RTT rendered
  unrounded (overflowing its column); the Overview DROP% and Detail Drop% used
  different formulas (now one shared `txDropPct`); the FLAGS column was one cell
  short of the 9 possible flags; and Detail/Controller could silently clip
  content on very short terminals (now show a "…more" marker). `tsc` clean;
  147 tests (incl. Overview width + inverse-video-safety and `chrome.ts`
  width/height contracts at 40→200 cols).

## 0.9.0 — 2026-07-14

An **Actions Menu** with a deliberate type-`CONFIRM` gate for every command.

- **Press `a`** (from any screen) to open the Actions Menu — a clear, grouped
  layout of every action the add-on can run, each with a colour-coded
  **`SAFE` / `CAUTION` / `DESTRUCTIVE`** badge and a one-line description of
  exactly what it does:
  - **Device actions** (on the selected node): Ping · Refresh values ·
    Re-interview · Rebuild node routes · Remove failed node.
  - **System-wide**: Rebuild ALL routes (or Stop route rebuild while one runs).
- **Type-`CONFIRM` modal** — selecting an action opens a box restating the
  action, its target, and its impact, then requires typing the literal word
  **CONFIRM** to arm it (Enter to execute). Esc cancels back to the menu; a
  wrong or lowercase string won't arm.
- **Read-only by default** — the menu still *opens* so you can read every
  action's impact, but shows a `READ-ONLY` badge and won't execute until
  `write_actions_enabled` is set. (The old `confirm_destructive` option is
  removed — a typed CONFIRM is now always required.)
- **Safety hardening** from a 6-dimension adversarial review: a half-armed
  CONFIRM can no longer survive an idle re-lock / re-login (it's abandoned at
  the auth boundary, so a different operator can't fire it); the menu freezes
  its target node + item list at open, so streaming Log events or a rebuild
  starting mid-menu can't redirect the action under the cursor.
- 22 new tests (**139 total**); `tsc` clean.

## 0.8.0 — 2026-07-14

A real-time **Activity Log** — see everything the mesh does, as it happens.

- **Live activity feed.** The Log screen (press `6` or `e`) now streams *device*
  activity in real time — a light toggles, a sensor reads, a lock changes — on
  top of the existing node status/route changes and operator-action outcomes.
  Device changes come from Home Assistant `state_changed` events, filtered to
  this mesh's entities; `zwave_js` notifications are surfaced too. Each line is
  category-tagged (`val`/`sts`/`rte`/`ntf`/`act`/`sys`).
- **Scroll + detail pane.** Move the cursor with `j`/`k` (or arrows), page with
  `space`/`b`, jump with `g`/`G`. A detail pane shows the selected event in full:
  timestamp, category, severity, the **associated device** (node + area + status),
  the entity, and the old → new value. Press `⏎` to jump straight to that
  device's Node Detail screen.
- **Date filter.** `d` cycles the window: all time · last hour · last 24h ·
  today · yesterday · last 7 days. Combine with `o` (errors only). The active
  filters show in the header. (The log is an in-memory, session-scoped ring of
  the last 2000 events — it isn't persisted across restarts.)
- Chatty numeric telemetry sensors are throttled so one meter can't flood the
  feed; discrete events (motion/lock/switch/…) are never throttled. All
  HA-sourced strings are sanitized before they reach the frame.
- 33 new tests (115 total). Multi-agent adversarial review.

## 0.7.0 — 2026-07-13

Two additions: a rebuild-routes progress indicator and a long-horizon trend.

- **Rebuild-routes indicator.** While a network rebuild is running, the
  Controller screen shows a live banner — a spinner, an indeterminate sweeping
  bar, and **elapsed time** — and the Overview summary bar shows `⟳ rebuilding
  routes 3m12s`. Home Assistant exposes only the `is_rebuilding_routes` boolean
  (no per-node progress), so this reports honest elapsed time, never a
  fabricated percentage. The animation is present only while rebuilding, so the
  idle screen keeps its anti-flicker.
- **Long-horizon RSSI trend.** Alongside the recent RSSI/latency sparklines, the
  Detail screen now shows a coarse **~2 h** signal trend (`Sig 2h`), downsampled
  to one point per minute (120 points). It persists to `/data/history.json`
  next to the fine ring and reloads at boot, so the long trend survives a
  restart too. History file schema is now v2; existing v1 files load unchanged
  (their coarse tier just fills in over time).
- 4 new tests (82 total): two-tier persistence round-trip, v1 back-compat,
  coarse bloat-cap, and the elapsed/spinner helpers. `tsc --noEmit` clean.

## 0.6.0 — 2026-07-13

Firmware-update surfacing — see at a glance which nodes have a Z-Wave firmware
update available (read-only; no update is ever triggered from the TUI).

- **Per-node firmware** on the Detail screen: installed version, and when an
  update is available `5.54 → 5.60 ⬆ update` (or `updating 42%…` while applying).
- **Overview** gains an advisory **`U`** flag (blue) on nodes with an update —
  it never affects the health score (a pending update is maintenance, not a
  fault), exactly like the battery `B` flag.
- **Controller** screen shows a fleet roll-up: `Node FW — N node(s) update
  available` (or `none pending`).
- Reads the `update.*` firmware entities via `get_states` on the same slow
  cadence as battery. A node may expose multiple firmware targets
  (`_firmware` + `_firmware_2`) — they're aggregated (update available if any
  target has one). The add-on/integration `update.*` entities are correctly
  excluded (they aren't on a node device).
- 11 new tests (78 total): firmware aggregation (multi-target, in-progress,
  missing attrs, version coercion) + the advisory `U` flag across node states.

## 0.5.0 — 2026-07-13

Persistent sparkline history — the RSSI/RTT trends now survive a restart.

- **Trends persist across restarts.** The per-node RSSI/RTT sample rings that
  feed the Overview/Detail sparklines were in-memory only, so every add-on
  restart / HA-Core reconnect / power blip wiped them and the graphs came back
  empty for minutes. They now flush to `/data/history.json` every 30s (and on
  shutdown) and reload at boot, so a deploy or restart is visually seamless.
  Dependency-free atomic JSON (temp-file + `rename`) — no `node:sqlite`, no
  native build, portable to any Node.
- **Two staleness guards** so a restored trend is never misleading: a 1h
  wall-clock age cap, plus a host-boot guard that distrusts the snapshot when
  the host has been up < 3min (on a no-RTC Pi the wall clock is pre-NTP right
  after a power loss, so a "fresh"-looking timestamp can be hours stale — the
  monotonic `os.uptime()` is immune). Future-dated snapshots are also dropped.
- **Network-identity guard.** Per-node stats + history are now cleared only when
  the controller `home_id` changes (a stick swap / different NVM backup), not on
  every reconnect — so history survives an HA-Core restart but never aliases one
  physical node's trend onto another after a controller change. (Supersedes the
  0.4.1 "self-heal clears the history ring" behaviour, which wiped trends on
  routine reconnects.)
- 13 new tests (67 total). Reviewed by an adversarial pass; all findings
  addressed or documented.

## 0.4.1 — 2026-07-11

Graphics polish from an adversarial verification (12 confirmed + 3 plausible; no
data or behavior regressions — all color/edge-case fixes).

- **Colors now match their numbers.** The Overview trend sparkline, the Detail
  drop% meter, the Topology route bars (dBm mode), and the Heatmap cells were
  colored by a different band than the value beside them — a healthy node could
  show a red trend, a 20%-drop a green bar. Each now uses the same color band as
  its number, so a green bar always means a healthy number.
- **Gauge robustness.** NaN/Infinity and degenerate inputs could render the
  literal "undefined" (blowing a fixed column to 9 cells) or collapse a bar to
  width 0 — `clamp01` now sanitizes non-finite input and `signalBars` guards
  `bars<=1`. A flat (steady) sparkline reads grey-steady instead of alarming red.
- `brailleSparkline` was vertically inverted (filled top-down); now bottom-up so
  a rising trend rises. Overview trend excludes RSSI sentinels; self-heal clears
  the history ring; Controller drops the redundant Home-ID decimal at 60 cols.
- 4 new edge-case tests (54 total).

## 0.4.0 — 2026-07-11

Terminal graphics — the TUI is now a control-room display.

- New `gauges.ts` graphics library (unit-tested width contracts): block
  **sparklines** + denser braille sparklines, **WiFi-style signal bars**,
  zone-colored **meters**, labeled **gauges**, gradient **heat cells**.
- **Per-node RSSI/RTT history** (rolling rings) drives the sparklines.
- **Overview**: WiFi signal bars in the Signal column, a health micro-gauge by
  each score, a mesh-health meter in the summary, and a right-hand RSSI trend
  sparkline column (wide terminals).
- **Detail**: a health gauge, RSSI + latency sparklines (min…max), an SNR-margin
  meter, a drop% meter, a battery gauge, and per-hop signal bars in the routes.
- **Controller**: a network-health gauge, a reliability meter, and the A–F grade
  histogram as meter bars.
- **Topology**: a hop-distribution histogram, per-node route signal bars, and
  repeater-load meter bars flagging single-points-of-failure.
- **Heatmap**: a real gradient heat-cell grid per area + per-area mean-margin
  meters + a gradient legend.
- All graphics are additive — every measured value is preserved; every screen
  still returns exactly `rows` lines with zero width overflow (agent harnesses:
  300+ geometry checks per screen). 50 tests.

## 0.3.0 — 2026-07-11

Safe remediation actions — the TUI can now *act* on the mesh, not just report.

- **Mutating actions** behind **Enable Write Actions** (default off, so nothing
  changes until you opt in): **ping** (safe/idempotent, runs immediately),
  **re-interview** (`refresh_node_info`), **refresh values**, **heal** a node's
  routes (`rebuild_node_routes`), **rebuild ALL routes**
  (`begin_rebuilding_routes` / `stop`), and **remove a failed node**.
- **Confirmation gate**: non-ping actions prompt `y` to confirm when **Confirm
  Destructive Actions** is on; **rebuild-all** and **remove-failed** always
  confirm regardless (mesh-wide / destructive). Cancelling returns to the screen
  with no side effect.
- **Closed-loop logging**: every action's start + outcome is written to the
  **Log** screen (`ping node 3 → ok`, `rebuild routes node 5 → failed: …`).
- The **Detail** footer lists the per-node actions when write actions are on.
- Command shapes were probed against the live driver (`rebuild_node_routes`,
  not the removed `heal_node`; ping via the `button.*_ping` entity). New tests
  cover the runner (gating + exact command construction) and the session
  confirm/cancel safety gates (41 total).

## 0.2.1 — 2026-07-11

Fixes from an aggressive live verification (14 confirmed findings).

- **Live statistics no longer freeze (was HIGH).** HA delivers the initial
  on-subscribe event with `nodeId` (camelCase) but every subsequent live push
  with `node_id` (snake_case); the handler only accepted `nodeId`, so after the
  first reading every node's stats froze at their subscribe-time values. Now
  accepts both — verified live that a pinged node's stats update again.
- **Health: an alive node no longer decays.** Reachability now follows the
  authoritative alive-poll, so a quiet-but-alive mains node can't drift into a
  false `S` (stale) flag or lose score just because its detailed statistics
  hadn't pushed recently.
- **Battery %** now shown (and the `B` low-battery flag fires) — read from the
  battery-level sensors.
- New **`L` (high latency)** advisory flag for sustained multi-second RTT.
- Route mapping keeps `repeaters`/`repeaterRSSI` index-aligned even if a hop
  fails to resolve; `route_failed_between` guarded.
- Statistics subscriptions re-establish after an entry self-heal (previously
  they'd orphan until a Core-WS reconnect); frozen stats cleared on re-discovery.
- Detail/Controller show a "…N more" marker instead of silently dropping
  sections on a short terminal; Detail drop% clamped to ≤100%.
- Topology labels its per-node dB as the route margin (vs the Overview's node
  RSSI); Log drops the inert follow/pause toggle.
- Sanitize device manufacturer/model/area (were bypassing the label sanitizer).
- `/api/health` reports `lastStatsUpdated`. New tests pin the casing fix +
  route mapping (30 total).

## 0.2.0 — 2026-07-11

Live statistics + the full six-screen interface. The health scores now reflect
real RF conditions instead of a uniform placeholder.

- **Live node + controller statistics**: subscribes to
  `zwave_js/subscribe_node_statistics` and `subscribe_controller_statistics`.
  Subscribing delivers each node's current stats immediately (no pinging), so
  the Overview populates within seconds. Fills the Margin / Hop / Rate / Seen
  columns with real RSSI, route, data-rate, and last-seen data — and the health
  score now spreads across the mesh (e.g. a weak, multi-hop node grades below a
  strong direct one) instead of every node reading the same.
- **Detail** screen: full per-node dossier — identity, security, live link
  (RTT / RSSI / SNR margin / drop%), the LWR + NLWR route chains with per-hop
  RSSI and data rate, TX/RX counters, and power source.
- **Controller** screen: node-1 identity + roles, live traffic counters, and an
  A–F network-health histogram.
- **Topology** screen: nodes grouped by hop count with their repeater chains,
  plus a repeater-load (single-point-of-failure) tally.
- **Signal Heatmap** screen: nodes by area, cells graded by SNR margin,
  worst-area-first.
- **Event & Command Log** screen: node status changes and mesh re-routing,
  severity-coloured.
- Correct field mapping under the hood: HA's snake_case stat fields → the
  internal model, the misspelled `timout_response` controller key, and route
  `repeaters` given as HA device_ids resolved back to Z-Wave node ids.

## 0.1.0 — 2026-07-10

Initial skeleton: a read-only Z-Wave mesh health TUI served over telnet
(`:2324`) and the Home Assistant sidebar (Ingress `/console`).

- Full Home Assistant add-on scaffold — `config.yaml` / `build.yaml` /
  `repository.yaml` / `Dockerfile` / s6 `run` service / AppArmor — building a
  prebuilt multi-arch GHCR image, `init: false`, Ingress-ready.
- HA Core WebSocket client (SUPERVISOR_TOKEN auth) with a subscription event
  demux and auto-reconnect.
- Z-Wave data layer: `zwave_js` entry-id auto-discovery, device + entity
  registry join, and a `network_status` roster poll.
- Telnet TUI + xterm.js browser console sharing one TUI session and data
  provider, with an anti-flicker draw loop.
- Overview node-list home sorted worst-health-first, over a composite health
  model (SNR margin over the live noise floor, Long-Range aware, battery as a
  separate lane, hard gates for dead/unknown/asleep).
- Read-only by default: mutating actions are gated off
  (`write_actions_enabled` defaults false); ping is wired but gated.
- Optional **login gate** for direct (non-ingress) access: users + passwords
  set in the add-on config, plaintext or `scrypt:` hashes. HA-sidebar access is
  trusted (already HA-authenticated). Hardened after an adversarial review —
  async scrypt (never blocks the event loop), startup normalization to scrypt
  (constant-cost verify, no username enumeration), a per-client backoff that
  survives reconnects, and a telnet connection cap. Fails closed when enabled
  with no users configured.
- Portable by design: no controller/mesh specifics hard-coded — the entry id is
  auto-discovered and the roster comes from the registries, so it runs on any
  Home Assistant install with the Z-Wave JS integration.
