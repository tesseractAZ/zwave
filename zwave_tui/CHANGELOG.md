# Changelog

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

## Older releases

Earlier releases are in the full changelog history on GitHub:
[docs/CHANGELOG-history.md](https://github.com/tesseractAZ/zwave/blob/main/docs/CHANGELOG-history.md)
