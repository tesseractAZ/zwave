/**
 * A minimal mock zwave-js-server, shared by the driver-WS client tests and the
 * zwaveData tests that need a REAL driver-WS link (v0.65.0 review).
 *
 * It lives here rather than inside one test file because the producer side of
 * two readings — the driver-restart stamp and the controller RF-off state —
 * has to be driven through `createZwaveData` to be pinned at all. Stubbing
 * those readings in the consumer's tests proves the consumer and nothing else:
 * deleting the line that writes the stamp left the whole suite green.
 */
import { WebSocketServer, type WebSocket as WsSocket } from 'ws';

/**
 * A minimal mock zwave-js-server: records every command the client sends
 * (the allowlist proof), answers the handshake, and lets tests push events.
 */
export async function mockServer(over: { controllerStatus?: number; minSchema?: number; maxSchema?: number; homeId?: number; nodes?: unknown[]; logLevel?: string; nodeFilter?: number[]; refuseLogs?: boolean; dropBeforeVersion?: number } = {}) {
  // Bound to 127.0.0.1, the address `url` names (v0.79.5). With no host the
  // server binds the wildcard address, and macOS can hand that bind a port
  // another process already listens on at 127.0.0.1: the two share it, and a
  // connection to 127.0.0.1 reaches the other process. The client then reads
  // that listener's answer (seen: an HTTP 404 or 407) at every retry, and the
  // test fails waiting for its first handshake.
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((r) => wss.once('listening', () => r()));
  const commands: string[] = [];
  let connections = 0;
  let sock: WsSocket | null = null;
  const stalled: import('node:net').Socket[] = [];
  wss.on('connection', (ws) => {
    connections += 1;
    // v0.79.3: end the next N connections before the version frame, as a
    // server that is still coming up (or going down) does.
    if ((over.dropBeforeVersion ?? 0) > 0) {
      over.dropBeforeVersion! -= 1;
      ws.terminate();
      return;
    }
    sock = ws;
    ws.on('message', (raw) => {
      const m = JSON.parse(String(raw)) as { messageId: string; command: string };
      commands.push(m.command);
      if (m.command === 'set_api_schema') {
        ws.send(JSON.stringify({ type: 'result', messageId: m.messageId, success: true, result: {} }));
      } else if (m.command === 'start_listening_logs' && over.refuseLogs) {
        ws.send(JSON.stringify({ type: 'result', messageId: m.messageId, success: false, errorCode: 'unknown_command' }));
      } else if (m.command === 'start_listening_logs' || m.command === 'stop_listening_logs') {
        ws.send(JSON.stringify({ type: 'result', messageId: m.messageId, success: true, result: {} }));
      } else if (m.command === 'start_listening') {
        ws.send(JSON.stringify({
          type: 'result', messageId: m.messageId, success: true,
          result: {
            state: {
              // v0.76.0: the driver's log config, as zwave-js-server's dumpState sends it.
              ...(over.logLevel != null || over.nodeFilter != null
                ? { driver: { logConfig: { enabled: true, level: over.logLevel ?? 'info', ...(over.nodeFilter ? { nodeFilter: over.nodeFilter } : {}) } } }
                : {}),
              controller: { status: over.controllerStatus ?? 0, statistics: { backgroundRSSI: { channel0: { average: -101, current: -99 }, channel1: { average: -97, current: -95 }, timestamp: 1 } } },
              nodes: over.nodes ?? [
                { nodeId: 6, isListening: true, isFrequentListening: false, statistics: { lastSeen: '2026-07-16T20:00:00.000Z' } },
                { nodeId: 44, isListening: false, isFrequentListening: true, statistics: {},
                  // v0.73.0: a Ring-style heartbeat parameter, beside one that is not.
                  values: [
                    { commandClass: 112, endpoint: 0, property: 2, value: 5, metadata: { label: 'Application Retries' } },
                    { commandClass: 112, endpoint: 0, property: 1, value: 70, metadata: { label: 'Heartbeat Interval', unit: 'minutes' } },
                  ] },
              ],
            },
          },
        }));
      }
    });
    ws.send(JSON.stringify({
      type: 'version', driverVersion: '15.25.0', serverVersion: '3.10.0',
      homeId: over.homeId ?? 3237998081,
      minSchemaVersion: over.minSchema ?? 0,
      maxSchemaVersion: over.maxSchema ?? 42,
    }));
  });
  const port = (wss.address() as { port: number }).port;
  return {
    url: `ws://127.0.0.1:${port}`,
    commands,
    connectionCount: () => connections,
    push: (event: unknown) => sock?.send(JSON.stringify({ type: 'event', event })),
    dropClient: () => sock?.terminate(),
    /** Send a text frame that is not UTF-8 (v0.79.3): the client's ws library
     *  closes the link itself (1007), a protocol error, not the server leaving. */
    sendMalformed: () => (sock as unknown as { _socket: import('node:net').Socket } | null)?._socket.write(Buffer.from([0x81, 0x02, 0xff, 0xfe])),
    /** Stop reading the client (v0.79.3): its pings go unanswered, so its
     *  liveness check — not the server — ends the link. A stalled socket never
     *  reads the client's close, so close() destroys it. */
    stall: () => {
      const raw = (sock as unknown as { _socket: import('node:net').Socket } | null)?._socket;
      if (raw) { raw.pause(); stalled.push(raw); }
    },
    /** Change what the next connection is told (v0.76.0): a server restarted
     *  at another level, another network. */
    configure: (o: typeof over) => Object.assign(over, o),
    /** Leave the client CLOSING (v0.76.0): a close frame written past ws's
     *  state machine, with our read side paused, so the client's close
     *  handshake never completes and its 'close' waits on ws's 30 s timer. */
    holdClose: () => {
      const raw = (sock as unknown as { _socket: import('node:net').Socket } | null)?._socket;
      raw?.pause();
      raw?.write(Buffer.from([0x88, 0x00]));
    },
    close: () => {
      for (const raw of stalled.splice(0)) raw.destroy();
      // A client still connected would hold close() open for ever (v0.79.3: a
      // failing assertion skipped a test's own stop, and a run hung).
      for (const c of wss.clients) c.terminate();
      return new Promise<void>((r) => wss.close(() => r()));
    },
  };
}

