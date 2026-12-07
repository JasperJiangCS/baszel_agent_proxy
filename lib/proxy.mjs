import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import { HttpError, config } from './config.mjs';

const STATIC_EXT_RE =
  /\.(js|mjs|css|png|jpe?g|gif|svg|ico|json|woff2?|ttf|eot|map|webp|avif|txt|xml|webmanifest)$/i;

/** @type {Map<string, number>} */
const authCache = new Map();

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
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;

    req.on('data', (chunk) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        settled = true;
        req.destroy();
        reject(new HttpError(413, 'Request body too large'));
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new HttpError(400, 'Invalid JSON body'));
      }
    });

    req.on('error', () => {
      if (settled) return;
      settled = true;
      reject(new HttpError(400, 'Failed to read request body'));
    });
  });
}

function queryPocketBaseRecords(path, rawToken) {
  return new Promise((resolve) => {
    const req = http.request(
      {
        hostname: config.upstreamHost,
        port: config.upstreamPort,
        path,
        method: 'GET',
        headers: {
          Authorization: rawToken,
          Accept: 'application/json',
        },
        timeout: 3_000,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          if (res.statusCode !== 200) {
            resolve(false);
            return;
          }
          try {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            resolve(typeof body?.totalItems === 'number' && body.totalItems > 0);
          } catch {
            resolve(false);
          }
        });
      }
    );

    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.on('error', () => resolve(false));
    req.end();
  });
}

function pocketBaseToken(authorization) {
  return typeof authorization === 'string' ? authorization.replace(/^Bearer\s+/i, '').trim() : '';
}

function tokenCacheKey(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export async function requireBeszelSession(authorization, { admin = false } = {}) {
  const token = pocketBaseToken(authorization);
  if (!token) throw new HttpError(401, 'Beszel 登录已失效');

  let user;
  try {
    const response = await fetch(
      `http://${config.upstreamHost}:${config.upstreamPort}/api/collections/users/auth-refresh`,
      {
        method: 'POST', headers: { Authorization: token },
        redirect: 'error', signal: AbortSignal.timeout(3000),
      },
    );
    if ([401, 403, 404].includes(response.status)) {
      authCache.delete(tokenCacheKey(token));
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
    throw new HttpError(403, '此设置需要 Beszel 管理员权限');
  }
}

export async function verifyPocketBaseToken(authHeader) {
  const rawToken = pocketBaseToken(authHeader);
  if (!rawToken) return false;

  const tokenHash = tokenCacheKey(rawToken);
  const cachedExpiry = authCache.get(tokenHash);
  if (cachedExpiry && cachedExpiry > Date.now()) {
    return true;
  }
  if (cachedExpiry) {
    authCache.delete(tokenHash);
  }

  let valid = await queryPocketBaseRecords('/api/collections/users/records?perPage=1', rawToken);
  if (!valid) {
    valid = await queryPocketBaseRecords('/api/collections/user_settings/records?perPage=1', rawToken);
  }

  if (valid) {
    const now = Date.now();
    for (const [k, exp] of authCache) {
      if (exp <= now) authCache.delete(k);
    }
    if (authCache.size >= config.authCacheMaxSize) {
      const oldestKey = authCache.keys().next().value;
      if (oldestKey) authCache.delete(oldestKey);
    }
    authCache.set(tokenHash, now + config.authCacheTtlMs);
  }
  return valid;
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

export function injectAssetsIntoHtml(html) {
  let out = html;
  if (!out.includes('/_agy/styles.css')) {
    const cssTag = '<link id="agy-usage-style" rel="stylesheet" href="/_agy/styles.css">';
    out = /<\/head>/i.test(out)
      ? out.replace(/<\/head>/i, `${cssTag}\n</head>`)
      : `${cssTag}\n${out}`;
  }
  if (!out.includes('/_agy/widget.js')) {
    const jsTag = '<script type="module" src="/_agy/widget.js"></script>';
    out = /<\/body>/i.test(out)
      ? out.replace(/<\/body>/i, `${jsTag}\n</body>`)
      : `${out}\n${jsTag}`;
  }
  return out;
}

export function proxyHttp(req, res, pathname) {
  const shouldTryInject = shouldInjectForPath(req.method || 'GET', pathname);
  const isRealtimeRoute = pathname === '/api/realtime';

  const forwardHeaders = { ...req.headers };
  if (shouldTryInject) {
    delete forwardHeaders['accept-encoding'];
  }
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
          const injected = injectAssetsIntoHtml(original);
          const outHeaders = { ...upstreamRes.headers };
          delete outHeaders['content-encoding'];
          delete outHeaders['transfer-encoding'];
          outHeaders['content-length'] = String(Buffer.byteLength(injected, 'utf8'));
          res.writeHead(upstreamRes.statusCode || 200, outHeaders);
          res.end(injected);
        });
        upstreamRes.on('error', () => {
          if (!res.headersSent) {
            sendJson(res, 502, { error: 'Upstream response failed' });
          } else {
            res.destroy();
          }
        });
        return;
      }

      res.writeHead(upstreamRes.statusCode || 200, upstreamRes.headers);
      upstreamRes.pipe(res);
      upstreamRes.on('error', () => res.destroy());
    }
  );

  if (isRealtimeRoute) {
    upstreamReq.setTimeout(0);
  }

  res.on('close', () => {
    if (!res.writableEnded) upstreamReq.destroy();
  });

  upstreamReq.on('error', (err) => {
    console.error('[beszel-agy-proxy] upstream error:', err?.code || err?.message);
    if (!res.headersSent) {
      sendJson(res, 502, { error: 'Beszel upstream unavailable' });
    } else {
      res.destroy();
    }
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
