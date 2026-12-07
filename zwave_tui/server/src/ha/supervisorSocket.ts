/**
 * The Supervisor's Unix socket (v0.80.4).
 *
 * The Supervisor serves its API, Home Assistant Core's included, to each add-on
 * on a Unix socket of the add-on's own (`SUPERVISOR_SOCKET`). The socket is the
 * identity: no token is read on it. The TCP route with `SUPERVISOR_TOKEN` is
 * deprecated, and where the Supervisor issues no token an add-on that knows
 * only that route cannot reach Home Assistant at all.
 *
 * Two transports need it: the WebSocket (`ws` takes a `ws+unix:` address) and
 * the published states, which are plain POSTs. Node's `fetch` cannot be pointed
 * at a Unix socket without undici's dispatcher, which is not a dependency, so
 * `socketFetch` does what the publisher needs of it with `node:http`.
 */

import { request } from 'node:http';

/** The Supervisor's host name on the add-on network. */
const SUPERVISOR_HOST = 'supervisor';

/**
 * The `ws+unix:` address for a WebSocket URL, or null when it must be dialled
 * as it is: there is no socket, or the URL is not the Supervisor's (an operator
 * who set `ha_ws_url` to another address means that address).
 */
export function supervisorWsAddress(url: string, socketPath: string | null | undefined): string | null {
  if (!socketPath) return null;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null; // not a URL: the client reports it
  }
  return u.hostname === SUPERVISOR_HOST ? `ws+unix:${socketPath}:${u.pathname}${u.search}` : null;
}

/** The part of `fetch` the publisher uses; `fetch` itself satisfies it. */
export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal },
) => Promise<Response>;

/** Statuses a Response may not be given a body for. */
const NO_BODY = new Set([204, 205, 304]);

/**
 * `fetch`, over a Unix socket: the URL's host only names the peer. Resolves
 * once the whole reply has been read, rejects on any transport failure, and on
 * an abort with the signal's own reason, as `fetch` does. One connection per
 * request: a kept-alive one that the Supervisor had closed (its restart) would
 * fail the next request.
 */
export function socketFetch(socketPath: string): FetchLike {
  return (url, init) => new Promise<Response>((resolve, reject) => {
    const u = new URL(url);
    const body = Buffer.from(init.body);
    const fail = (e: unknown): void => reject(init.signal?.aborted ? init.signal.reason : e);
    const req = request({
      socketPath,
      agent: false,
      method: init.method,
      path: `${u.pathname}${u.search}`,
      headers: { host: u.host, ...init.headers, 'content-length': body.length },
      signal: init.signal,
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('error', fail);
      res.on('end', () => {
        // Response refuses a status outside 200–599, and a throw here would
        // have no caller.
        try {
          const status = res.statusCode ?? 0;
          resolve(new Response(NO_BODY.has(status) ? null : Buffer.concat(chunks), { status }));
        } catch (e) {
          fail(e);
        }
      });
    });
    req.on('error', fail);
    // With no listener, node drops an upgraded connection without an error, and
    // the promise would never settle.
    req.on('upgrade', (_res, sock) => {
      sock.destroy();
      fail(new Error('unexpected upgrade'));
    });
    req.end(body);
  });
}
