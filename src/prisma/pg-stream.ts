import { lookup, resolve4 } from 'node:dns/promises';
import net from 'node:net';
import tls from 'node:tls';

const PROBE_TIMEOUT_MS = 2500;
const CACHE_TTL_MS = 30_000;
const SSL_REQUEST = (() => {
  const payload = Buffer.alloc(8);
  payload.writeInt32BE(8, 0);
  payload.writeInt32BE(80877103, 4);
  return payload;
})();

let cache: {
  hostname: string;
  port: number;
  address: string;
  expiresAt: number;
} | null = null;

function isDirectHost(hostname: string) {
  return (
    !hostname ||
    hostname === 'localhost' ||
    hostname.startsWith('/') ||
    net.isIP(hostname) !== 0
  );
}

async function listIpv4(hostname: string): Promise<string[]> {
  try {
    return await resolve4(hostname);
  } catch {
    const rows = await lookup(hostname, { all: true });
    return rows.filter((row) => row.family === 4).map((row) => row.address);
  }
}

function probePostgresTls(
  address: string,
  servername: string,
  port: number,
): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const socket = new net.Socket();
    const finish = (ok: boolean) => {
      if (settled) {
        return;
      }
      settled = true;
      socket.destroy();
      resolve(ok);
    };

    socket.setTimeout(PROBE_TIMEOUT_MS, () => finish(false));
    socket.once('error', () => finish(false));
    socket.connect(port, address, () => {
      socket.write(SSL_REQUEST);
    });
    socket.once('data', (chunk) => {
      if (chunk[0] !== 0x53) {
        finish(false);
        return;
      }
      const secure = tls.connect(
        { socket, servername, rejectUnauthorized: true },
        () => finish(true),
      );
      secure.once('error', () => finish(false));
    });
  });
}

export async function resolveReachablePostgresAddress(
  hostname: string,
  port: number,
): Promise<string | undefined> {
  if (isDirectHost(hostname)) {
    return undefined;
  }
  if (
    cache &&
    cache.hostname === hostname &&
    cache.port === port &&
    cache.expiresAt > Date.now()
  ) {
    return cache.address;
  }

  const addresses = await listIpv4(hostname);
  if (addresses.length <= 1) {
    return addresses[0];
  }

  const results = await Promise.all(
    addresses.map(async (address) => ({
      address,
      ok: await probePostgresTls(address, hostname, port),
    })),
  );
  const winner = results.find((row) => row.ok)?.address;
  if (winner) {
    cache = {
      hostname,
      port,
      address: winner,
      expiresAt: Date.now() + CACHE_TTL_MS,
    };
  }
  return winner;
}

export function createPgStream() {
  const socket = new net.Socket();
  const connect = socket.connect.bind(socket);

  socket.connect = ((
    portOrOptions: number | net.NetConnectOpts,
    hostOrListener?: string | (() => void),
    maybeListener?: () => void,
  ) => {
    if (typeof portOrOptions !== 'number' || typeof hostOrListener !== 'string') {
      return connect(portOrOptions as net.NetConnectOpts, hostOrListener as () => void);
    }

    const port = portOrOptions;
    const host = hostOrListener;
    const listener = maybeListener;
    void resolveReachablePostgresAddress(host, port)
      .then((address) => {
        connect(port, address ?? host, listener);
      })
      .catch(() => {
        connect(port, host, listener);
      });
    return socket;
  }) as typeof socket.connect;

  return socket;
}
