import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import zlib from 'node:zlib';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { classifyPlatform, extractEventName, redactBody, redactHeaders, redactUrl } from './classifier.ts';
import type { MitmCertificateAuthority } from './mitm-ca.ts';
import type { LogStore } from './store.ts';
import type { ActiveServer, Direction } from '../types.ts';

const MAX_BODY_BYTES = 64 * 1024;

interface ForwardTarget {
  readonly protocol: 'http:' | 'https:';
  readonly connectHost?: string;
  readonly hostname: string;
  readonly publicHost: string;
  readonly port: number;
  readonly path: string;
  readonly fullUrl: string;
}

export interface IncomingTapOptions {
  readonly listenPort: number;
  readonly targetPort: number;
  readonly serverName: ActiveServer;
  readonly publicHost: string;
  readonly store: LogStore;
}

export interface OutgoingProxyOptions {
  readonly listenHost?: string;
  readonly listenPort: number;
  readonly serverName: ActiveServer;
  readonly ca: MitmCertificateAuthority;
  readonly store: LogStore;
}

function readLimitedBody(stream: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    stream.on('data', (chunk: Buffer) => {
      if (size < MAX_BODY_BYTES) {
        chunks.push(chunk.subarray(0, MAX_BODY_BYTES - size));
        size += chunk.length;
      }
    });
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', () => resolve(Buffer.alloc(0)));
  });
}

function decodeBody(buf: Buffer, encoding?: string | string[]): string {
  if (!buf.length) return '';
  try {
    const rawEnc = Array.isArray(encoding) ? encoding.join(',') : (encoding ?? '');
    const enc = rawEnc.toLowerCase();
    let decoded: Buffer = buf;
    if (enc.includes('gzip')) decoded = zlib.gunzipSync(buf);
    else if (enc.includes('deflate')) decoded = zlib.inflateSync(buf);
    else if (enc.includes('br')) decoded = zlib.brotliDecompressSync(buf);
    return decoded.toString('utf8');
  } catch {
    return buf.toString('utf8');
  }
}

function createForwardHandler({
  serverName,
  direction,
  buildTarget,
  store,
}: {
  readonly serverName: ActiveServer;
  readonly direction: Direction;
  readonly buildTarget: (req: IncomingMessage) => ForwardTarget | null;
  readonly store: LogStore;
}): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    const started = Date.now();
    const reqChunks: Buffer[] = [];
    let reqBytes = 0;

    req.on('data', (chunk: Buffer) => {
      if (reqBytes < MAX_BODY_BYTES) {
        reqChunks.push(chunk.subarray(0, MAX_BODY_BYTES - reqBytes));
        reqBytes += chunk.length;
      }
    });

    const target = buildTarget(req);
    if (!target) {
      res.writeHead(400, { 'content-type': 'text/plain' });
      res.end('Bad Request');
      return;
    }

    const transport = target.protocol === 'https:' ? https : http;
    const headers: http.OutgoingHttpHeaders = { ...req.headers };
    delete headers['proxy-connection'];

    const upstreamReq = transport.request(
      {
        hostname: target.connectHost ?? target.hostname,
        port: target.port,
        method: req.method,
        path: target.path,
        headers,
      },
      async (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        const resBufPromise = readLimitedBody(upstreamRes);
        upstreamRes.pipe(res);

        const resBuf = await resBufPromise;
        const reqBody = decodeBody(Buffer.concat(reqChunks), req.headers['content-encoding']);
        const resBody = decodeBody(resBuf, upstreamRes.headers['content-encoding']);

        store.append({
          server: serverName,
          direction,
          platform: classifyPlatform(target.fullUrl, reqBody),
          method: req.method ?? 'GET',
          host: target.publicHost,
          path: redactUrl(target.path),
          url: redactUrl(target.fullUrl),
          eventName: extractEventName(target.fullUrl, reqBody),
          status: upstreamRes.statusCode ?? 0,
          durationMs: Date.now() - started,
          headers: redactHeaders(req.headers),
          requestBody: redactBody(reqBody),
          responseBody: redactBody(resBody).slice(0, 4096),
        });
      },
    );

    upstreamReq.on('error', (err) => {
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'text/plain' });
      }
      res.end('Bad Gateway');
      store.append({
        server: serverName,
        direction,
        platform: classifyPlatform(target.fullUrl),
        method: req.method ?? 'GET',
        host: target.publicHost,
        path: redactUrl(target.path),
        url: redactUrl(target.fullUrl),
        status: 502,
        durationMs: Date.now() - started,
        responseBody: err.message,
      });
    });

    req.pipe(upstreamReq);
  };
}

export function startIncomingTap({
  listenPort,
  targetPort,
  serverName,
  publicHost,
  store,
}: IncomingTapOptions): http.Server {
  const handler = createForwardHandler({
    serverName,
    direction: 'incoming',
    store,
    buildTarget: (req) => {
      const reqPath = req.url ?? '/';
      return {
        protocol: 'http:',
        connectHost: '127.0.0.1',
        hostname: publicHost,
        publicHost,
        port: targetPort,
        path: reqPath,
        fullUrl: `https://${publicHost}${reqPath}`,
      };
    },
  });

  const server = http.createServer(handler);
  server.listen(listenPort, '127.0.0.1', () => {
    console.log(`[tap] ${serverName} incoming tap on 127.0.0.1:${listenPort} -> 127.0.0.1:${targetPort}`);
  });
  return server;
}

export function startOutgoingMitmProxy({
  listenHost = '127.0.0.1',
  listenPort,
  serverName,
  ca,
  store,
}: OutgoingProxyOptions): http.Server {
  const mitmHttpServer = http.createServer(
    createForwardHandler({
      serverName,
      direction: 'outgoing',
      store,
      buildTarget: (req) => {
        const hostHeader = req.headers.host ?? 'localhost';
        const [hostname = 'localhost', rawPort] = hostHeader.split(':');
        const reqPath = req.url ?? '/';
        return {
          protocol: 'https:',
          hostname,
          publicHost: hostname,
          port: Number(rawPort) || 443,
          path: reqPath,
          fullUrl: `https://${hostHeader}${reqPath}`,
        };
      },
    }),
  );

  const plainHandler = createForwardHandler({
    serverName,
    direction: 'outgoing',
    store,
    buildTarget: (req) => {
      try {
        const parsed = new URL(req.url ?? '');
        const protocol = parsed.protocol === 'https:' ? 'https:' : 'http:';
        return {
          protocol,
          hostname: parsed.hostname,
          publicHost: parsed.hostname,
          port: Number(parsed.port) || (protocol === 'https:' ? 443 : 80),
          path: `${parsed.pathname}${parsed.search}`,
          fullUrl: parsed.toString(),
        };
      } catch {
        return null;
      }
    },
  });

  const server = http.createServer(plainHandler);

  server.on('connect', (req: IncomingMessage, clientSocket: Duplex, head: Buffer) => {
    const [host = 'localhost'] = (req.url ?? '').split(':');
    try {
      const secureContext = ca.getContextForHost(host);
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) clientSocket.unshift(head);

      const tlsSocket = new tls.TLSSocket(clientSocket, {
        isServer: true,
        secureContext,
        ALPNProtocols: ['http/1.1'],
      });
      tlsSocket.on('error', (err) => {
        console.error(`[proxy:${serverName}] TLS error (${host}):`, err.message);
      });
      mitmHttpServer.emit('connection', tlsSocket);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      clientSocket.destroy();
      store.append({
        server: serverName,
        direction: 'outgoing',
        platform: classifyPlatform(host),
        method: 'CONNECT',
        host,
        url: `https://${req.url ?? host}`,
        status: 502,
        responseBody: message,
      });
    }
  });

  server.listen(listenPort, listenHost, () => {
    console.log(`[proxy] ${serverName} outgoing MITM proxy on ${listenHost}:${listenPort}`);
  });

  return server;
}
