/**
 * src/security.js
 * Security middleware, authentication, and brute-force protection for Kinoquiz Admin Web Server.
 */

import crypto from 'node:crypto';

function isPrivateProxyIp(ip) {
  if (!ip) return false;
  const clean = String(ip).replace(/^::ffff:/, '');
  return (
    clean === '127.0.0.1' ||
    clean === '::1' ||
    clean.startsWith('10.') ||
    clean.startsWith('192.168.') ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(clean)
  );
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Extracts client IP from socket, trusting X-Forwarded-For only from a loopback/private proxy.
 * @param {import('node:http').IncomingMessage} req
 * @returns {string}
 */
export function getClientIp(req) {
  const remote = req.socket?.remoteAddress || '127.0.0.1';
  const forwarded = req.headers?.['x-forwarded-for'];
  if (forwarded && (process.env.TRUST_PROXY === 'true' || isPrivateProxyIp(remote))) {
    return String(forwarded).split(',')[0].trim();
  }
  return remote;
}

/**
 * Creates security manager for admin HTTP server.
 *
 * @param {Object} options
 * @param {string} [options.adminUser='admin'] - Admin username
 * @param {string} [options.adminPassword=''] - Admin password (required; empty fails closed)
 * @param {string} [options.apiSecret=''] - API token for scripts/webhooks (required; empty fails closed)
 * @param {boolean} [options.allowQueryToken=false] - Allow ?token= query auth (disabled by default to avoid URL leaks)
 * @param {number} [options.maxFailedAttempts=5] - Maximum failed auth attempts before lock
 * @param {number} [options.lockoutDurationMs=900000] - Lockout duration (default 15 minutes)
 * @returns {Object} Security manager instance
 */
const SESSION_COOKIE_NAME = 'kq_session';

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        out[key] = decodeURIComponent(val);
      } catch {
        out[key] = val;
      }
    }
  }
  return out;
}

export function createSecurityManager({
  adminUser = 'admin',
  adminPassword = '',
  apiSecret = '',
  allowQueryToken = false,
  maxFailedAttempts = 5,
  lockoutDurationMs = 15 * 60 * 1000,
  sessionTtlMs = 7 * 24 * 60 * 60 * 1000
} = {}) {
  const failedAttempts = new Map();
  const MAX_TRACKED_IPS = 2000;
  const sessionSigningKey = adminPassword
    ? crypto.createHash('sha256').update(`kq-session:${adminUser}:${adminPassword}:${apiSecret}`).digest()
    : null;

  function verifyCredentials(username, password) {
    if (!adminPassword) return false;
    return safeEqual(String(username || ''), adminUser) && safeEqual(String(password || ''), adminPassword);
  }

  function createSessionToken(now = Date.now()) {
    if (!sessionSigningKey) return null;
    const expiresAt = now + sessionTtlMs;
    const payload = `${Buffer.from(adminUser, 'utf8').toString('base64url')}.${expiresAt}`;
    const sig = crypto.createHmac('sha256', sessionSigningKey).update(payload).digest('base64url');
    return `${payload}.${sig}`;
  }

  function verifySessionToken(token, now = Date.now()) {
    if (!sessionSigningKey || !token || typeof token !== 'string') return false;
    const parts = token.split('.');
    if (parts.length !== 3) return false;
    const [userB64, expStr, sig] = parts;
    const expiresAt = Number(expStr);
    if (!Number.isFinite(expiresAt) || expiresAt <= now) return false;
    const payload = `${userB64}.${expStr}`;
    const expectedSig = crypto.createHmac('sha256', sessionSigningKey).update(payload).digest('base64url');
    if (!safeEqual(sig, expectedSig)) return false;
    try {
      const decodedUser = Buffer.from(userB64, 'base64url').toString('utf8');
      return safeEqual(decodedUser, adminUser);
    } catch {
      return false;
    }
  }

  function buildSessionCookie(token, { secure = false, clear = false } = {}) {
    const secureFlag = secure ? '; Secure' : '';
    if (clear) {
      return `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secureFlag}`;
    }
    const maxAgeSec = Math.max(60, Math.floor(sessionTtlMs / 1000));
    return `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${secureFlag}`;
  }

  function pruneFailedAttempts(now) {
    for (const [ip, rec] of failedAttempts) {
      if ((rec.lockUntil && now >= rec.lockUntil) || (now - rec.firstAttempt > lockoutDurationMs * 2)) {
        failedAttempts.delete(ip);
      }
    }
    while (failedAttempts.size >= MAX_TRACKED_IPS) {
      const oldestKey = failedAttempts.keys().next().value;
      if (oldestKey === undefined) break;
      failedAttempts.delete(oldestKey);
    }
  }

  /**
   * Checks if an IP is currently locked out due to brute-force attempts.
   * @param {string} ip
   * @returns {boolean}
   */
  function isBlocked(ip) {
    const record = failedAttempts.get(ip);
    if (!record) return false;
    if (record.lockUntil && Date.now() < record.lockUntil) {
      return true;
    }
    if (record.lockUntil && Date.now() >= record.lockUntil) {
      failedAttempts.delete(ip);
      return false;
    }
    return false;
  }

  /**
   * Records a failed authentication attempt.
   * @param {string} ip
   */
  function recordFailure(ip) {
    const now = Date.now();
    if (failedAttempts.size >= MAX_TRACKED_IPS / 2) {
      pruneFailedAttempts(now);
    }
    const record = failedAttempts.get(ip) || { count: 0, firstAttempt: now, lockUntil: 0 };
    record.count += 1;
    if (record.count >= maxFailedAttempts) {
      record.lockUntil = now + lockoutDurationMs;
    }
    failedAttempts.set(ip, record);
  }

  /**
   * Clears failed attempt tracking upon successful authentication.
   * @param {string} ip
   */
  function recordSuccess(ip) {
    failedAttempts.delete(ip);
  }

  /**
   * Checks if requested path is public (static assets, health check).
   * @param {string} pathname
   * @returns {boolean}
   */
  function isPublicPath(pathname) {
    if (
      pathname === '/icon.svg' ||
      pathname === '/avatar.png' ||
      pathname === '/logo.png' ||
      pathname === '/manifest.json' ||
      pathname === '/api/health' ||
      pathname === '/api/public/book' ||
      pathname === '/api/public/seats' ||
      pathname === '/api/login' ||
      pathname === '/api/logout' ||
      pathname.startsWith('/.well-known/acme-challenge/')
    ) {
      return true;
    }
    return false;
  }

  /**
   * Verifies credentials from Basic Auth, Bearer token, or (if explicitly enabled) query parameters.
   * Fails closed if adminPassword and apiSecret are unset.
   * @param {import('node:http').IncomingMessage} req
   * @returns {boolean}
   */
  function authenticateRequest(req) {
    if (!adminPassword && !apiSecret) {
      return false;
    }

    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

    // 1. Optional query parameter token (disabled by default)
    if (allowQueryToken) {
      const token = url.searchParams.get('token') || url.searchParams.get('key');
      if (token && (safeEqual(token, apiSecret) || safeEqual(token, adminPassword))) {
        return true;
      }
    }

    // 2. Check Authorization header
    const authHeader = req.headers['authorization'] || '';
    if (authHeader.startsWith('Bearer ')) {
      const bToken = authHeader.slice(7).trim();
      if (safeEqual(bToken, apiSecret) || safeEqual(bToken, adminPassword)) {
        return true;
      }
    }

    if (authHeader.startsWith('Basic ')) {
      try {
        const decoded = Buffer.from(authHeader.slice(6).trim(), 'base64').toString('utf8');
        const [u, ...pParts] = decoded.split(':');
        const p = pParts.join(':');
        if (verifyCredentials(u, p)) {
          return true;
        }
      } catch (e) {}
    }

    // 3. Signed HttpOnly session cookie (used by the HTML login form)
    const cookies = parseCookies(req.headers?.cookie);
    if (cookies[SESSION_COOKIE_NAME] && verifySessionToken(cookies[SESSION_COOKIE_NAME])) {
      return true;
    }

    return false;
  }

  /**
   * Sends 401 Unauthorized response.
   * For interactive browser HTML requests, serves a styled login form without triggering
   * a blocking Basic Auth browser modal (works cleanly on mobile and embedded webviews).
   * @param {import('node:http').ServerResponse} res
   * @param {import('node:http').IncomingMessage} [req]
   */
  function sendUnauthorized(res, req = null) {
    const accept = String(req?.headers?.accept || '');
    const isHtmlBrowser = accept.includes('text/html');
    const headers = {
      'Content-Type': 'text/html; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Cache-Control': 'no-store'
    };
    if (!isHtmlBrowser) {
      headers['WWW-Authenticate'] = 'Basic realm="ACTION Kinoquiz Admin Area"';
    }
    res.writeHead(401, headers);
    res.end(`<!DOCTYPE html>
<html lang="ru">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Вход в панель | ACTION Киноквиз</title>
  <style>
    * { box-sizing: border-box; }
    body {
      background: #0b0914;
      color: #f3f4f6;
      font-family: system-ui, -apple-system, sans-serif;
      display: flex;
      align-items: center;
      justify-content: center;
      min-height: 100vh;
      margin: 0;
      padding: 16px;
    }
    .card {
      background: #131127;
      border: 1px solid #2e2850;
      border-radius: 16px;
      padding: 32px 26px;
      max-width: 400px;
      width: 100%;
      box-shadow: 0 18px 40px rgba(0,0,0,0.55);
    }
    .badge {
      display: inline-block;
      background: rgba(245, 158, 11, 0.14);
      color: #fbbf24;
      border: 1px solid rgba(245, 158, 11, 0.32);
      padding: 5px 12px;
      border-radius: 20px;
      font-size: 12px;
      font-weight: 700;
      margin-bottom: 14px;
    }
    h2 { color: #f8fafc; margin: 0 0 8px; font-size: 22px; }
    p { color: #9ca3af; font-size: 13.5px; line-height: 1.5; margin: 0 0 22px; }
    label {
      display: block;
      font-size: 12px;
      font-weight: 700;
      color: #cbd5e1;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      margin-bottom: 6px;
    }
    input {
      width: 100%;
      background: #0b0914;
      border: 1px solid #352e5c;
      color: #f8fafc;
      border-radius: 10px;
      padding: 12px 14px;
      font-size: 15px;
      margin-bottom: 14px;
      outline: none;
    }
    input:focus { border-color: #f59e0b; }
    button {
      width: 100%;
      background: linear-gradient(135deg, #f59e0b, #d97706);
      color: #0b0914;
      border: 0;
      border-radius: 10px;
      padding: 13px 16px;
      font-size: 15px;
      font-weight: 800;
      cursor: pointer;
      margin-top: 4px;
    }
    button:disabled { opacity: 0.65; cursor: wait; }
    .err {
      display: none;
      background: rgba(239, 68, 68, 0.14);
      border: 1px solid rgba(239, 68, 68, 0.35);
      color: #fca5a5;
      border-radius: 8px;
      padding: 10px 12px;
      font-size: 13px;
      margin-bottom: 14px;
    }
  </style>
</head>
<body>
  <div class="card">
    <div class="badge">🔒 ACTION Киноквиз · Админка</div>
    <h2>Вход для организаторов</h2>
    <p>Введите логин и пароль из <code>whatsapp-bot/.env</code>, чтобы открыть список броней, QR WhatsApp и рассылки.</p>
    <div id="err" class="err" role="alert"></div>
    <form id="loginForm">
      <label for="username">Логин</label>
      <input id="username" name="username" type="text" autocomplete="username" value="admin" required>
      <label for="password">Пароль</label>
      <input id="password" name="password" type="password" autocomplete="current-password" placeholder="Введите пароль" required autofocus>
      <button id="submitBtn" type="submit">Войти в панель</button>
    </form>
  </div>
  <script>
    document.getElementById('loginForm').addEventListener('submit', async function (e) {
      e.preventDefault();
      var errEl = document.getElementById('err');
      var btn = document.getElementById('submitBtn');
      errEl.style.display = 'none';
      btn.disabled = true;
      btn.textContent = 'Проверяем...';
      try {
        var res = await fetch('/api/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({
            username: document.getElementById('username').value.trim(),
            password: document.getElementById('password').value
          })
        });
        var data = await res.json().catch(function () { return {}; });
        if (res.ok && data.ok) {
          window.location.reload();
          return;
        }
        errEl.textContent = data.error || 'Неверный логин или пароль';
        errEl.style.display = 'block';
      } catch (err) {
        errEl.textContent = 'Ошибка соединения с сервером. Попробуйте ещё раз.';
        errEl.style.display = 'block';
      } finally {
        btn.disabled = false;
        btn.textContent = 'Войти в панель';
      }
    });
  </script>
</body>
</html>`);
  }

  /**
   * Sends 429 Too Many Requests response for locked IPs.
   * @param {import('node:http').ServerResponse} res
   */
  function sendRateLimited(res) {
    res.writeHead(429, {
      'Content-Type': 'application/json; charset=utf-8',
      'Retry-After': '900',
      'X-Content-Type-Options': 'nosniff'
    });
    res.end(JSON.stringify({
      ok: false,
      error: 'Слишком много неудачных попыток входа. Доступ временно заблокирован на 15 минут.'
    }));
  }

  return {
    isBlocked,
    recordFailure,
    recordSuccess,
    isPublicPath,
    verifyCredentials,
    createSessionToken,
    verifySessionToken,
    buildSessionCookie,
    authenticateRequest,
    sendUnauthorized,
    sendRateLimited
  };
}
