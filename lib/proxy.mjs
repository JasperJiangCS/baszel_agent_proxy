import http from 'node:http';
import net from 'node:net';
import { HttpError, config } from './config.mjs';

const STATIC_EXT_RE =
  /\.(js|mjs|css|png|jpe?g|gif|svg|ico|json|woff2?|ttf|eot|map|webp|avif|txt|xml|webmanifest)$/i;

export function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body, 'utf8'),
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

export function readJsonBody(req, maxBytes = 8192) {
  const declaredLength = Number(req.headers?.['content-length']);
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    req.resume?.();
    return Promise.reject(new HttpError(413, 'Request body too large'));
  }

  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;

    const cleanup = () => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('aborted', onAborted);
      req.off('close', onClose);
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onData = (chunk) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        req.resume?.();
        fail(new HttpError(413, 'Request body too large'));
        return;
      }
      chunks.push(chunk);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new HttpError(400, 'Invalid JSON body'));
      }
    };

    const onError = () => fail(new HttpError(400, 'Failed to read request body'));
    const onAborted = () => fail(new HttpError(400, 'Request body aborted'));
    const onClose = () => {
      if (!req.complete) fail(new HttpError(400, 'Request body closed prematurely'));
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
    req.on('close', onClose);
  });
}

function pocketBaseToken(authorization) {
  return typeof authorization === 'string' ? authorization.replace(/^Bearer\s+/i, '').trim() : '';
}

/**
 * Single authentication check against Beszel PocketBase `auth-refresh`.
 * Upstream outages/5xx strictly return 503 (never 401), so transient failures never log users out.
 */
export async function requireBeszelSession(authorization, { admin = false } = {}) {
  const token = pocketBaseToken(authorization);
  if (!token) throw new HttpError(401, 'Beszel 登录已失效');

  let user;
  try {
    const response = await fetch(
      `http://${config.upstreamHost}:${config.upstreamPort}/api/collections/users/auth-refresh`,
      {
        method: 'POST',
        headers: { Authorization: token },
        redirect: 'error',
        signal: AbortSignal.timeout(3_000),
      }
    );
    if ([401, 403, 404].includes(response.status)) {
      throw new HttpError(401, 'Beszel 登录已失效');
    }
    if (!response.ok) throw new HttpError(503, '暂时无法验证 Beszel 登录');
    user = (await response.json()).record;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(503, '暂时无法验证 Beszel 登录');
  }
  if (!user?.id) throw new HttpError(503, '暂时无法验证 Beszel 登录');
  if (admin && user.role !== 'admin') {
    throw new HttpError(403, '此操作需要 Beszel 管理员权限');
  }
  return user;
}

function shouldInjectForPath(method, pathname) {
  if (method !== 'GET') return false;
  if (
    pathname.startsWith('/_/') ||
    pathname.startsWith('/api/') ||
    pathname.startsWith('/assets/') ||
    pathname.startsWith('/static/') ||
    pathname.startsWith('/_agy/')
  ) {
    return false;
  }
  return !STATIC_EXT_RE.test(pathname);
}

export function injectAssetsIntoHtml(html, assetVersion = '') {
  let out = html;
  const qs = assetVersion ? `?v=${encodeURIComponent(assetVersion)}` : '';
  if (!out.includes('/_agy/styles.css')) {
    const cssTag = `<link id="agy-usage-style" rel="stylesheet" href="/_agy/styles.css${qs}">`;
    out = /<\/head>/i.test(out)
      ? out.replace(/<\/head>/i, `${cssTag}\n</head>`)
      : `${cssTag}\n${out}`;
  }
  if (!out.includes('/_agy/widget.js')) {
    const jsTag = `<script type="module" src="/_agy/widget.js${qs}"></script>`;
    out = /<\/body>/i.test(out)
      ? out.replace(/<\/body>/i, `${jsTag}\n</body>`)
      : `${out}\n${jsTag}`;
  }
  return out;
}

export function proxyHttp(req, res, pathname, { assetVersion = '' } = {}) {
  const shouldTryInject = shouldInjectForPath(req.method || 'GET', pathname);
  const isRealtimeRoute = pathname === '/api/realtime';

  const forwardHeaders = { ...req.headers };
  if (shouldTryInject) delete forwardHeaders['accept-encoding'];
  if (!forwardHeaders['x-forwarded-for'] && req.socket?.remoteAddress) {
    forwardHeaders['x-forwarded-for'] = req.socket.remoteAddress;
  }
  if (!forwardHeaders['x-forwarded-host'] && req.headers.host) {
    forwardHeaders['x-forwarded-host'] = req.headers.host;
  }

  const upstreamReq = http.request(
    {
      hostname: config.upstreamHost,
      port: config.upstreamPort,
      path: req.url,
      method: req.method,
      headers: forwardHeaders,
    },
    (upstreamRes) => {
      const contentType = String(upstreamRes.headers['content-type'] || '').toLowerCase();
      const isSse = isRealtimeRoute || contentType.includes('text/event-stream');

      if (isSse) {
        req.socket?.setNoDelay(true);
        req.setTimeout(0);
        res.setTimeout(0);
        res.writeHead(upstreamRes.statusCode || 200, upstreamRes.headers);
        res.flushHeaders?.();
        upstreamRes.pipe(res);
        upstreamRes.on('error', () => res.destroy());
        return;
      }

      if (shouldTryInject && contentType.includes('text/html')) {
        const chunks = [];
        upstreamRes.on('data', (chunk) => chunks.push(chunk));
        upstreamRes.on('end', () => {
          const original = Buffer.concat(chunks).toString('utf8');
          const injected = injectAssetsIntoHtml(original, assetVersion);
          const outHeaders = { ...upstreamRes.headers };
          delete outHeaders['content-encoding'];
          delete outHeaders['transfer-encoding'];
          outHeaders['content-length'] = String(Buffer.byteLength(injected, 'utf8'));
          res.writeHead(upstreamRes.statusCode || 200, outHeaders);
          res.end(injected);
        });
        upstreamRes.on('error', () => {
          if (!res.headersSent) sendJson(res, 502, { error: 'Upstream response failed' });
          else res.destroy();
        });
        return;
      }

      res.writeHead(upstreamRes.statusCode || 200, upstreamRes.headers);
      upstreamRes.pipe(res);
      upstreamRes.on('error', () => res.destroy());
    }
  );

  if (isRealtimeRoute) upstreamReq.setTimeout(0);

  res.on('close', () => {
    if (!res.writableEnded) upstreamReq.destroy();
  });

  upstreamReq.on('error', (err) => {
    console.error('[beszel-agy-proxy] upstream error:', err?.code || err?.message);
    if (!res.headersSent) sendJson(res, 502, { error: 'Beszel upstream unavailable' });
    else res.destroy();
  });

  req.pipe(upstreamReq);
}

export function attachUpgradeProxy(server) {
  server.on('upgrade', (req, socket, head) => {
    const upstream = net.connect(config.upstreamPort, config.upstreamHost, () => {
      socket.setNoDelay(true);
      upstream.setNoDelay(true);

      let raw = `${req.method || 'GET'} ${req.url || '/'} HTTP/${req.httpVersion || '1.1'}\r\n`;
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        raw += `${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`;
      }
      raw += '\r\n';
      upstream.write(raw);
      if (head && head.length > 0) upstream.write(head);

      socket.pipe(upstream);
      upstream.pipe(socket);
    });

    const cleanup = () => {
      if (!socket.destroyed) socket.destroy();
      if (!upstream.destroyed) upstream.destroy();
    };

    socket.on('error', cleanup);
    upstream.on('error', cleanup);
    socket.on('close', cleanup);
    upstream.on('close', cleanup);
  });
}
