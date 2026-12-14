// Optional SSH tunnel to the database: with WEALTH_TUNNEL_HOST set, 127.0.0.1:WEALTH_TUNNEL_PORT forwards over SSH to the database port on that host.
// The login can only forward to the database (restricted on the server); the server's key must match WEALTH_TUNNEL_HOSTKEY (SHA256, base64) or the tunnel is refused.
import net from 'node:net';

const DEFAULT_LOCAL_PORT = 15432;
const RETRY_MS = 5000;

export function tunnelSettings(env = process.env) {
  const host = String(env.WEALTH_TUNNEL_HOST || '').trim();
  if (!host) return null;
  const key = env.WEALTH_TUNNEL_KEY_B64 ? Buffer.from(String(env.WEALTH_TUNNEL_KEY_B64), 'base64').toString('utf8') : String(env.WEALTH_TUNNEL_KEY || '').replace(/\\n/g, '\n');
  const hostKey = String(env.WEALTH_TUNNEL_HOSTKEY || '').replace(/^SHA256:/, '');
  if (!key || !hostKey) return { host, invalid: true };
  return {
    host,
    port: Number(env.WEALTH_TUNNEL_PORT_SSH || 22),
    username: String(env.WEALTH_TUNNEL_USER || 'agenttunnel'),
    key,
    hostHash: Buffer.from(hostKey, 'base64').toString('hex'),
    localPort: Number(env.WEALTH_TUNNEL_PORT || DEFAULT_LOCAL_PORT),
    target: String(env.WEALTH_TUNNEL_TARGET || '127.0.0.1:5432'),
  };
}

export async function startTunnel({ env = process.env, importImpl = () => import('ssh2'), log = console } = {}) {
  const settings = tunnelSettings(env);
  if (!settings) return null;
  if (settings.invalid) {
    log.warn('Database tunnel not started: the key or the host key is missing.');
    return null;
  }
  const ssh2 = await importImpl();
  const Client = ssh2.Client || ssh2.default?.Client;
  const [targetHost, targetPort] = [settings.target.split(':')[0], Number(settings.target.split(':')[1])];
  let client = null;
  let ready = false;
  let stopped = false;

  const connect = () => {
    if (stopped) return;
    const next = new Client();
    client = next;
    next.on('ready', () => {
      ready = true;
      log.info('Database tunnel is up.');
    });
    const lost = (why) => {
      if (client !== next) return;
      ready = false;
      client = null;
      log.warn('Database tunnel is down (' + why + '); trying again.');
      setTimeout(connect, RETRY_MS).unref?.();
    };
    next.on('error', (e) => lost(e && e.level ? e.level : 'error'));
    next.on('close', () => lost('closed'));
    next.connect({
      host: settings.host,
      port: settings.port,
      username: settings.username,
      privateKey: settings.key,
      readyTimeout: 15000,
      keepaliveInterval: 15000,
      keepaliveCountMax: 3,
      hostHash: 'sha256',
      hostVerifier: (hash) => hash === settings.hostHash,
    });
  };

  const server = net.createServer((socket) => {
    const current = client;
    if (!ready || !current) {
      socket.destroy();
      return;
    }
    current.forwardOut('127.0.0.1', 0, targetHost, targetPort, (err, stream) => {
      if (err) {
        socket.destroy();
        return;
      }
      socket.pipe(stream).pipe(socket);
      stream.on('error', () => socket.destroy());
      socket.on('error', () => stream.destroy());
      socket.on('close', () => stream.destroy());
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(settings.localPort, '127.0.0.1', resolve);
  });
  connect();
  const until = Date.now() + 20000;
  while (!ready && Date.now() < until) await new Promise((r) => setTimeout(r, 200));
  return {
    port: settings.localPort,
    stop() {
      stopped = true;
      server.close();
      client?.end();
    },
  };
}
