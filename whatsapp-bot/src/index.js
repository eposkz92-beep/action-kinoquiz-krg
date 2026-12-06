/**
 * src/index.js
 * Main entry point for ACTION Kinoquiz WhatsApp Bot
 *
 * Implements:
 * - Direct Baileys WhatsApp connection with persistent multi-file auth
 * - Dual QR presentation: Terminal ANSI output + Web viewer at http://localhost:PORT
 * - Interactive 5-state booking FSM dialogue engine
 * - Web modal direct booking interceptor
 * - Automatic SQLite database persistence (bookings, contacts, teams, sessions)
 * - Telegram organizer alert integration (HTML card with wa.me link)
 * - Safe broadcast queue with randomized 3-7s anti-ban delay
 * - Automated Tuesday 12:00 game-day reminder scheduler
 * - Web dashboard with status API and instant CSV export
 */
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  Browsers
} from '@whiskeysockets/baileys';
import { Boom } from '@hapi/boom';
import qrcodeTerminal from 'qrcode-terminal';
import QRCode from 'qrcode';
import pino from 'pino';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import cron from 'node-cron';

const execAsync = promisify(exec);

import config from './config.js';
import { initDatabase, normalizePhone } from './db/database.js';
import { exportBookingsCsv, exportBookingsToCsv, exportBookingsToExcelHtml, escapeHtml, formatBookingDate } from './db/exportCsv.js';
import { exportBookingsToXlsxBuffer } from './db/exportXlsx.js';
import { exportBookingsToGoogleSheets } from './db/exportSheets.js';
import { getActiveGames } from './games/gameLoader.js';
import { getGamesArchive } from './games/gamesArchive.js';
import { handleIncomingMessage, FSM_STATES } from './dialog/fsm.js';
import { sendBookingAlert, sendBroadcastLaunchAlert, sendTelegramMessage, sendTelegramDocument } from './telegram/notifier.js';
import { startTelegramPoller } from './telegram/botPoller.js';
import {
  createBroadcaster,
  isOptOutMessage,
  isOptInMessage,
  handleOptOut,
  handleOptIn,
  phoneToJid
} from './broadcast/broadcaster.js';
import { initGameDayScheduler, parseRsvpReply, buildPreGameSummary } from './broadcast/scheduler.js';
import {
  executeManualBroadcast,
  prepareBroadcastTemplate,
  BROADCAST_TEMPLATES,
  resolveBroadcastRecipients
} from './broadcast/manualBroadcast.js';
import { createSecurityManager, getClientIp } from './security.js';
import { handleAcmeChallenge, startHttpsServer } from './ssl.js';
import { computeGamesCapacity, renderWebDashboard } from './web/dashboard.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const botRootDir = path.resolve(__dirname, '..');

const securityManager = createSecurityManager({
  adminUser: config.security?.adminUser || 'admin',
  adminPassword: config.security?.adminPassword || '',
  apiSecret: config.security?.apiSecret || '',
  allowQueryToken: false
});

const publicBookingHits = new Map();
const PUBLIC_BOOK_WINDOW_MS = 10 * 60 * 1000;
const PUBLIC_BOOK_MAX_PER_IP = 5;

function checkPublicBookingRateLimit(ip) {
  const now = Date.now();
  if (publicBookingHits.size > 1000) {
    for (const [k, stamps] of publicBookingHits) {
      const fresh = stamps.filter((t) => now - t < PUBLIC_BOOK_WINDOW_MS);
      if (fresh.length === 0) publicBookingHits.delete(k);
      else publicBookingHits.set(k, fresh);
    }
  }
  const stamps = (publicBookingHits.get(ip) || []).filter((t) => now - t < PUBLIC_BOOK_WINDOW_MS);
  if (stamps.length >= PUBLIC_BOOK_MAX_PER_IP) {
    publicBookingHits.set(ip, stamps);
    return false;
  }
  stamps.push(now);
  publicBookingHits.set(ip, stamps);
  return true;
}

function readJsonBody(req, maxBytes = 16384) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    let aborted = false;
    req.on('data', (chunk) => {
      if (aborted) return;
      total += chunk.length;
      if (total > maxBytes) {
        aborted = true;
        const err = new Error('Payload too large');
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (aborted) return;
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(JSON.parse(raw || '{}'));
      } catch {
        const err = new Error('Invalid JSON payload');
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

// 1. Logger
const logger = pino({
  level: config.logLevel || 'info',
  transport:
    config.env === 'development'
      ? {
          target: 'pino/file',
          options: { destination: 1 }
        }
      : undefined
});

// 2. Initialize SQLite Database
logger.info({ dbPath: config.dbPath }, 'Initializing SQLite database...');
const db = initDatabase(config.dbPath);

// Global bot state
let currentQrCode = null;
let isConnected = false;
let botPhone = null;
let currentSock = null;
let scheduler = null;
let waEverConnected = false;
let waDisconnectTimer = null;
let waDisconnectAlertSent = false;

async function sendPreGameBriefToTelegram(forceDate = new Date()) {
  if (!config.telegram?.enabled) return { ok: false, error: 'Telegram disabled' };
  const activeGames = getActiveGames();
  const summary = buildPreGameSummary({ db, activeGames, config, date: forceDate });
  if (!summary) return { ok: false, error: 'No active game found' };
  const msgRes = await sendTelegramMessage(summary.html);
  try {
    const xlsxBuf = exportBookingsToXlsxBuffer(db, { pricePerPlayer: config.quiz?.pricePerPlayer || 3000 });
    const stamp = new Date().toISOString().slice(0, 10);
    await sendTelegramDocument(
      xlsxBuf,
      `kinoquiz_evening_${stamp}.xlsx`,
      `📊 Список команд на вечер (${summary.game.title})`,
      null,
      { mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }
    );
  } catch (e) {
    logger.warn({ err: e.message }, 'Failed attaching evening XLSX to pre-game brief');
  }
  return { ok: Boolean(msgRes?.success), summary };
}

async function sendDatabaseBackupToTelegram(reason = 'scheduled') {
  if (!config.telegram?.enabled) return { ok: false, error: 'Telegram disabled' };
  const stamp = new Date().toISOString().slice(0, 10);
  try {
    try {
      db.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } catch {}
    const dbFile = path.resolve(config.dbPath);
    if (fs.existsSync(dbFile)) {
      const dbBuf = fs.readFileSync(dbFile);
      const total = db.bookings.count();
      const res = await sendTelegramDocument(
        dbBuf,
        `kinoquiz-backup-${stamp}.db`,
        `💾 <b>Резервная копия базы SQLite</b> (${reason})\n📋 Броней в базе: <b>${total}</b>`,
        null,
        { mimeType: 'application/x-sqlite3' }
      );
      return { ok: Boolean(res?.success), error: res?.error };
    }
    return { ok: false, error: 'Database file not found on disk' };
  } catch (err) {
    logger.warn({ err: err.message }, 'SQLite backup to Telegram failed');
    return { ok: false, error: err.message };
  }
}

// Initialize persistent Broadcaster with dynamic socket routing
const broadcaster = createBroadcaster({
  db,
  senderFn: async (jid, content) => {
    if (!currentSock) {
      throw new Error('WhatsApp bot is not connected (no active session)');
    }
    return currentSock.sendMessage(jid, content);
  },
  presenceFn: async (presence, jid) => {
    if (currentSock?.sendPresenceUpdate) {
      return currentSock.sendPresenceUpdate(presence, jid);
    }
  },
  logger,
  delayRange: [config.broadcast.minDelayMs, config.broadcast.maxDelayMs]
});

async function restartAuth() {
  logger.info('Received request for fresh QR code generation - clearing auth directory...');
  currentQrCode = null;
  isConnected = false;
  if (currentSock) {
    try {
      currentSock.end();
    } catch (e) {}
    currentSock = null;
  }
  try {
    const authDir = path.resolve(config.authDir);
    if (fs.existsSync(authDir)) {
      const files = fs.readdirSync(authDir);
      for (const file of files) {
        fs.rmSync(path.join(authDir, file), { recursive: true, force: true });
      }
    }
  } catch (err) {
    logger.error({ err }, 'Failed to clear auth directory in restartAuth');
  }
  setTimeout(() => {
    startBot().catch((e) => logger.error({ e }, 'Error restarting bot'));
  }, 1000);
}

// 3. Start Lightweight Web Dashboard & Status Server
async function handleWebRequest(req, res) {
  // ACME HTTP-01 challenge handler for automatic Let's Encrypt SSL
  if (handleAcmeChallenge(req, res)) {
    return;
  }

  // Hardened Security Headers
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-XSS-Protection', '1; mode=block');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');

  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const clientIp = getClientIp(req);

  // Handle CORS for public endpoints
  if (url.pathname === '/api/public/book' || url.pathname === '/api/public/seats' || url.pathname === '/api/health') {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }
  }

  // Public health-check endpoint
  if (url.pathname === '/api/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, status: 'healthy', uptime: process.uptime() }));
    return;
  }

  // Public seats availability endpoint (aggregate counts only — zero PII)
  if (url.pathname === '/api/public/seats' && req.method === 'GET') {
    const venueCapacity = Number(config.quiz?.venueCapacity) || 60;
    const bookings = db.bookings.list({ limit: 1000 }) || [];
    const activeGames = getActiveGames();
    const games = computeGamesCapacity(activeGames, bookings, venueCapacity).map((g) => ({
      title: g.title,
      dateStr: g.dateStr,
      timeStr: g.timeStr,
      bookedPlayers: g.bookedPlayers,
      seatsLeft: g.seatsLeft,
      venueCapacity: g.venueCapacity,
      status: g.status
    }));
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'public, max-age=30'
    });
    res.end(JSON.stringify({ ok: true, venueCapacity, games }));
    return;
  }

  // HTML login form session endpoints (signed HttpOnly cookie)
  if (url.pathname === '/api/login') {
    if (req.method !== 'POST') {
      res.writeHead(405, { 'Content-Type': 'application/json', 'Allow': 'POST' });
      res.end(JSON.stringify({ ok: false, error: 'Method Not Allowed. Use POST.' }));
      return;
    }
    if (securityManager.isBlocked(clientIp)) {
      securityManager.sendRateLimited(res);
      return;
    }
    try {
      const payload = await readJsonBody(req, 4096);
      if (!securityManager.verifyCredentials(payload.username, payload.password)) {
        securityManager.recordFailure(clientIp);
        logger.warn({ ip: clientIp }, 'Failed dashboard form login attempt');
        res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'Неверный логин или пароль' }));
        return;
      }
      securityManager.recordSuccess(clientIp);
      const token = securityManager.createSessionToken();
      const isHttps = Boolean(req.socket?.encrypted || req.headers['x-forwarded-proto'] === 'https');
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Set-Cookie': securityManager.buildSessionCookie(token, { secure: isHttps }),
        'Cache-Control': 'no-store'
      });
      res.end(JSON.stringify({ ok: true }));
    } catch (err) {
      res.writeHead(err.statusCode || 400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: err.message }));
    }
    return;
  }

  if (url.pathname === '/api/logout') {
    if (req.method !== 'POST') {
      res.writeHead(405, { 'Content-Type': 'application/json', 'Allow': 'POST' });
      res.end(JSON.stringify({ ok: false, error: 'Method Not Allowed. Use POST.' }));
      return;
    }
    const isHttps = Boolean(req.socket?.encrypted || req.headers['x-forwarded-proto'] === 'https');
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Set-Cookie': securityManager.buildSessionCookie('', { secure: isHttps, clear: true }),
      'Cache-Control': 'no-store'
    });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // Enforce authentication on all non-public endpoints
  if (!securityManager.isPublicPath(url.pathname)) {
    if (securityManager.isBlocked(clientIp)) {
      logger.warn({ ip: clientIp, path: url.pathname }, 'Blocked request from rate-limited IP');
      securityManager.sendRateLimited(res);
      return;
    }

    if (!securityManager.authenticateRequest(req)) {
      const hasAuthAttempt = Boolean(req.headers['authorization'] || (req.headers['cookie'] || '').includes('kq_session='));
      const isLoginPageLoad = (url.pathname === '/' || url.pathname === '/qr') && !hasAuthAttempt;
      if (!isLoginPageLoad) {
        securityManager.recordFailure(clientIp);
        logger.warn({ ip: clientIp, path: url.pathname }, 'Unauthorized access attempt blocked');
      }
      securityManager.sendUnauthorized(res, req);
      return;
    }

    securityManager.recordSuccess(clientIp);
  }

  if (url.pathname === '/' || url.pathname === '/qr') {
    let qrDataUrl = null;
    if (currentQrCode) {
      try {
        qrDataUrl = await QRCode.toDataURL(currentQrCode, { width: 1024, margin: 2 });
      } catch (err) {
        logger.error({ err }, 'Failed to generate QR data URL');
      }
    }
    const html = renderWebDashboard({
      db,
      config,
      activeGames: getActiveGames(),
      isConnected,
      botPhone,
      qrDataUrl
    });
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
    return;
  }

  if (url.pathname === '/api/status') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        status: isConnected ? 'connected' : currentQrCode ? 'qr_ready' : 'starting',
        phone: botPhone,
        uptime: process.uptime(),
        bookingsCount: db.bookings.count()
      })
    );
    return;
  }

  if (url.pathname === '/api/qr-data') {
    let qrDataUrl = null;
    if (currentQrCode) {
      try {
        qrDataUrl = await QRCode.toDataURL(currentQrCode, { width: 1024, margin: 2 });
      } catch (err) {
        logger.error({ err }, 'Failed to generate QR data URL');
      }
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        status: isConnected ? 'connected' : currentQrCode ? 'qr_ready' : 'starting',
        qrDataUrl,
        rawQr: currentQrCode
      })
    );
    return;
  }

  if (url.pathname === '/qr.png' || url.pathname === '/api/qr.png') {
    if (currentQrCode) {
      try {
        const qrBuffer = await QRCode.toBuffer(currentQrCode, { width: 1024, margin: 2 });
        res.writeHead(200, {
          'Content-Type': 'image/png',
          'Content-Length': qrBuffer.length,
          'Cache-Control': 'no-cache, no-store, must-revalidate'
        });
        res.end(qrBuffer);
        return;
      } catch (err) {
        logger.error({ err }, 'Failed to generate QR buffer');
      }
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('QR-код еще не сгенерирован или WhatsApp уже подключен');
    return;
  }

  if (url.pathname === '/avatar.png' || url.pathname === '/logo.png') {
    try {
      const avatarPath = path.resolve(botRootDir, '../assets/images/logo-hd.png');
      if (fs.existsSync(avatarPath)) {
        const buf = fs.readFileSync(avatarPath);
        res.writeHead(200, {
          'Content-Type': 'image/png',
          'Content-Length': buf.length,
          'Cache-Control': 'public, max-age=86400'
        });
        res.end(buf);
        return;
      }
    } catch (e) {}
  }

  if (url.pathname === '/manifest.json') {
    const manifest = {
      name: 'ACTION Киноквиз — Панель',
      short_name: 'Киноквиз',
      description: 'Панель управления бронированиями и ботом ACTION Киноквиз Караганда',
      start_url: '/',
      display: 'standalone',
      background_color: '#0b0914',
      theme_color: '#f59e0b',
      icons: [
        {
          src: '/icon.svg',
          sizes: '192x192 512x512',
          type: 'image/svg+xml',
          purpose: 'any maskable'
        }
      ]
    };
    res.writeHead(200, { 'Content-Type': 'application/manifest+json; charset=utf-8' });
    res.end(JSON.stringify(manifest, null, 2));
    return;
  }

  if (url.pathname === '/api/games/archive') {
    const archive = getGamesArchive(db, config);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(archive, null, 2));
    return;
  }

  if (url.pathname === '/icon.svg') {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" width="128" height="128">
  <defs>
    <linearGradient id="g" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#f59e0b" />
      <stop offset="100%" stop-color="#d97706" />
    </linearGradient>
  </defs>
  <rect width="128" height="128" rx="28" fill="url(#g)" />
  <text x="50%" y="54%" font-size="64" text-anchor="middle" dominant-baseline="middle">🎬</text>
</svg>`;
    res.writeHead(200, { 'Content-Type': 'image/svg+xml; charset=utf-8' });
    res.end(svg);
    return;
  }

  if (url.pathname === '/api/restart-auth') {
    if (req.method !== 'POST') {
      res.writeHead(405, { 'Content-Type': 'application/json', 'Allow': 'POST' });
      res.end(JSON.stringify({ ok: false, error: 'Method Not Allowed. Use POST.' }));
      return;
    }
    await restartAuth();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, message: 'Cleared credentials and restarting auth...' }));
    return;
  }

  if (url.pathname === '/api/export/csv') {
    try {
      const csvContent = await exportBookingsCsv(db);
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const filename = `bookings_${timestamp}.csv`;
      const csvBuffer = Buffer.from(csvContent, 'utf8');
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${filename}"`,
        'Content-Length': csvBuffer.length,
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        'Pragma': 'no-cache',
        'Expires': '0'
      });
      res.end(csvBuffer);
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  if (url.pathname === '/api/export/excel' || url.pathname === '/api/export/xlsx') {
    try {
      const xlsxBuffer = exportBookingsToXlsxBuffer(db, { pricePerPlayer: config.quiz?.pricePerPlayer || 3000 });
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const filename = `kinoquiz_bookings_${timestamp}.xlsx`;
      res.writeHead(200, {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'Content-Disposition': `attachment; filename="${filename}"`,
        'Content-Length': xlsxBuffer.length,
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        'Pragma': 'no-cache',
        'Expires': '0'
      });
      res.end(xlsxBuffer);
    } catch (err) {
      logger.error({ err }, 'Error exporting to XLSX');
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  if (url.pathname === '/api/export/xls') {
    try {
      const excelHtml = exportBookingsToExcelHtml(db, { pricePerPlayer: config.quiz?.pricePerPlayer || 3000 });
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const filename = `kinoquiz_bookings_${timestamp}.xls`;
      const excelBuffer = Buffer.from(excelHtml, 'utf8');
      res.writeHead(200, {
        'Content-Type': 'application/vnd.ms-excel; charset=utf-8',
        'Content-Disposition': `attachment; filename="${filename}"`,
        'Content-Length': excelBuffer.length,
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        'Pragma': 'no-cache',
        'Expires': '0'
      });
      res.end(excelBuffer);
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  if (url.pathname === '/api/sync-games' && req.method === 'POST') {
    logger.info('Manual games sync triggered via dashboard');
    const syncRes = await syncRepositoryGames();
    if (syncRes.ok) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, message: syncRes.output }));
      if (syncRes.hasUpdates) {
        setTimeout(() => process.exit(0), 1000);
      }
    } else {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: syncRes.error }));
    }
    return;
  }

  if (url.pathname === '/api/restart-server' && req.method === 'POST') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, message: 'Server restarting...' }));
    setTimeout(() => process.exit(0), 500);
    return;
  }

  if (url.pathname === '/api/setup-ssl' && req.method === 'POST') {
    try {
      logger.info('Manual SSL & HTTPS setup triggered via admin API');
      const installRes = await execAsync('npm install --omit=dev', { cwd: botRootDir });
      logger.info({ installOutput: installRes.stdout }, 'npm install completed on VM');
      const srv = await startHttpsServer({
        requestHandler: handleWebRequest,
        logger,
        config,
        dataDir: path.dirname(config.dbPath)
      });
      if (srv) {
        httpsServerInstance = srv;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, httpsRunning: Boolean(srv) }));
    } catch (sslErr) {
      logger.error({ sslErr: sslErr.message }, 'Failed during /api/setup-ssl');
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: sslErr.message }));
    }
    return;
  }

  if (url.pathname === '/api/diag') {
    let acmeAvailable = false;
    try {
      await import('acme-client');
      acmeAvailable = true;
    } catch (e) {}

    let hasSudo = false;
    let iptablesRules = '';
    try {
      const { stdout } = await execAsync('sudo -n iptables -t nat -L PREROUTING -n -v');
      hasSudo = true;
      iptablesRules = stdout;
    } catch (e) {
      iptablesRules = e.message;
    }

    const sslDir = path.resolve(path.dirname(config.dbPath), 'ssl');
    const certPath = path.join(sslDir, 'cert.pem');
    const keyPath = path.join(sslDir, 'key.pem');
    const certExists = fs.existsSync(certPath);
    const keyExists = fs.existsSync(keyPath);

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      ok: true,
      uptime: process.uptime(),
      nodeVersion: process.version,
      hasSudo,
      iptablesRules,
      acmeAvailable,
      certExists,
      keyExists,
      httpsRunning: Boolean(httpsServerInstance),
      user: process.env.USER || process.env.USERNAME,
      qrPort: config.qrPort,
      bindHost: config.bindHost
    }, null, 2));
    return;
  }

  // Public website booking endpoint: rate-limited, size-capped, deduplicated
  if (url.pathname === '/api/public/book' && req.method === 'POST') {
    if (!checkPublicBookingRateLimit(clientIp)) {
      res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '600' });
      res.end(JSON.stringify({ ok: false, error: 'Слишком много заявок. Попробуйте снова через несколько минут.' }));
      return;
    }
    try {
      const payload = await readJsonBody(req, 16384);
      const isNoTeam = Boolean(
        payload.noTeam ||
        payload.no_team ||
        (payload.notes && payload.notes.includes('ИЩЕТ КОМАНДУ')) ||
        payload.teamName === 'Ищу команду' ||
        payload.team === 'Ищу команду'
      );
      let teamName = (payload.teamName || payload.team_name || payload.team || '').trim();
      let captainName = (payload.captainName || payload.captain_name || payload.captain || '').trim();

      if (isNoTeam) {
        if (!teamName || teamName === 'Ищу команду') {
          teamName = 'Ищу команду';
        }
        if (!captainName) {
          captainName = 'Игрок без команды';
        }
      } else if (!teamName && captainName) {
        teamName = captainName;
      }

      const rawPhone = (payload.captainPhone || payload.captain_phone || payload.phone || '').trim();
      let rawPlayers = payload.playersCount || payload.players_count || payload.players || (isNoTeam ? 1 : 6);
      if (typeof rawPlayers === 'string') {
        const matchNum = rawPlayers.match(/\d+/);
        rawPlayers = matchNum ? parseInt(matchNum[0], 10) : (isNoTeam ? 1 : 6);
      }
      const playersCount = isNaN(rawPlayers) || rawPlayers <= 0 ? (isNoTeam ? 1 : 6) : Math.min(rawPlayers, 30);
      let gameTitle = (payload.gameTitle || payload.game_title || payload.game || '').trim();
      let gameDate = (payload.gameDate || payload.game_date || payload.date || '').trim();
      let notes = (payload.notes || payload.comment || payload.league || '').trim().slice(0, 500);
      if (isNoTeam && !notes.includes('ИЩЕТ КОМАНДУ')) {
        notes = ('[ИЩЕТ КОМАНДУ] ' + notes).trim();
      }

      // Smart game date extraction if not provided directly
      if (!gameDate && gameTitle.includes('(')) {
        const dateMatch = gameTitle.match(/\(([^)]+)\)/);
        if (dateMatch) {
          gameDate = dateMatch[1].trim();
          gameTitle = gameTitle.replace(/\s*\([^)]+\)/, '').trim();
        }
      }

      // Match with catalog active games if date is still missing
      if (!gameDate) {
        try {
          const activeGames = getActiveGames();
          const matchedGame = activeGames.find(g =>
            (g.title || '').toLowerCase().includes(gameTitle.toLowerCase()) ||
            gameTitle.toLowerCase().includes((g.title || '').toLowerCase())
          ) || activeGames[0];
          if (matchedGame && matchedGame.dateStr) {
            gameDate = `${matchedGame.dateStr} в ${matchedGame.timeStr || '19:30'}`;
          }
        } catch (e) {}
      }

      if (!gameDate) {
        gameDate = 'Ближайший вторник в 19:30';
      }

      if (!teamName && !captainName) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Пожалуйста, укажите название команды или ваше имя' }));
        return;
      }

      if (!rawPhone) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Пожалуйста, укажите номер телефона капитана' }));
        return;
      }

      let digits = String(rawPhone).replace(/\D/g, '');
      if (digits.length === 11 && digits.startsWith('8')) {
        digits = '7' + digits.slice(1);
      } else if (digits.length === 10) {
        digits = '7' + digits;
      }

      if (digits.length < 11 || !digits.startsWith('7')) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Некорректный номер телефона. Укажите номер в формате +7 (7XX) XXX-XX-XX' }));
        return;
      }

      const normPhone = '+' + digits;
      const finalGameTitle = gameTitle || 'ACTION Киноквиз';

      // Guard against accidental double-clicks / retries within 5 minutes
      const existingDup = db.bookings.findRecentDuplicate({
        captainPhone: normPhone,
        gameTitle: finalGameTitle,
        windowMinutes: 5
      });
      if (existingDup) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          duplicate: true,
          message: 'Бронь уже принята и сохранена в базе!',
          booking: existingDup,
          waSent: false,
          telegramSent: false
        }));
        return;
      }

      // Determine if the target game is already at full venue capacity -> honest waitlist
      const venueCapacity = Number(config.quiz?.venueCapacity) || 60;
      const capList = computeGamesCapacity(getActiveGames(), db.bookings.list({ limit: 1000 }) || [], venueCapacity);
      const matchedCap = capList.find((c) => {
        const ct = String(c.title || '').toLowerCase();
        const ft = finalGameTitle.toLowerCase();
        return ct && ft && (ct.includes(ft) || ft.includes(ct));
      });
      const isWaitlist = Boolean(matchedCap && matchedCap.seatsLeft <= 0);
      if (isWaitlist && !notes.includes('ЛИСТ ОЖИДАНИЯ')) {
        notes = ('[ЛИСТ ОЖИДАНИЯ] ' + notes).trim();
      }

      // 1. Create booking in DB (atomic transaction upserts team + contact)
      const booking = db.bookings.create({
        teamName: isNoTeam ? 'Ищу команду' : teamName,
        captainName: captainName || teamName,
        captainPhone: normPhone,
        playersCount: isNoTeam ? 1 : playersCount,
        gameTitle: finalGameTitle,
        gameDate: gameDate,
        source: 'website',
        status: isWaitlist ? 'waitlist' : 'confirmed',
        notes
      });

      // 2. Keep solo player role accurate in contacts
      if (isNoTeam && db.contacts) {
        try {
          db.contacts.upsert({
            phone: normPhone,
            name: captainName || teamName,
            teamName: 'Ищу команду',
            role: 'player'
          });
        } catch (cErr) {
          logger.warn({ cErr: cErr.message }, 'Failed to update solo player contact role');
        }
      }

      // 3. Send WhatsApp confirmation message directly to captain
      let waSent = false;
      if (currentSock && isConnected) {
        try {
          const captainJid = phoneToJid(normPhone);
          if (captainJid) {
            const greetingName = captainName ? `, ${captainName}` : '';
            const datePart = booking.game_date ? ` (${booking.game_date})` : '';
            const confirmationText = isWaitlist
              ? [
                  `⏳ *Здравствуйте${greetingName}!*`,
                  '',
                  `Зал на *«${booking.game_title}»* сейчас заполнен, но мы записали вашу заявку в *лист ожидания*!`,
                  '',
                  `👥 *Команда:* «${booking.team_name}» (${booking.players_count} чел.)`,
                  `📅 *Игра:* ${booking.game_title}${datePart}`,
                  '',
                  `Как только освободится стол — организаторы сразу напишут вам в этот чат. 🎬`
                ].join('\n')
              : isNoTeam
              ? [
                  `🎉 *Здравствуйте${greetingName}!*`,
                  '',
                  `Ваша заявка на *ACTION Киноквиз* успешно принята! 🎬🍿`,
                  '',
                  `🙋‍♂️ *Статус:* 🔍 *Игрок без команды (подбираем состав)*`,
                  `♟️ *Количество участников:* 1 чел.`,
                  `📅 *Игра:* ${booking.game_title}${datePart}`,
                  `📍 *Место:* ${config.quiz?.location || 'Караоке-бар «То Место» (пр. Нуркена Абдирова, 5)'}`,
                  `💰 *Взнос:* 3 000 ₸ с игрока`,
                  '',
                  `Организаторы подберут вам классную команду перед началом игры к 19:30! ✨`,
                  '',
                  `_Если возникнут вопросы или изменятся планы — просто ответьте на это сообщение._`
                ].join('\n')
              : [
                  `🎉 *Здравствуйте${greetingName}!*`,
                  '',
                  `Ваша бронь стола на *ACTION Киноквиз* успешно принята! 🎬🍿`,
                  '',
                  `👥 *Команда:* «${teamName}»`,
                  `♟️ *Количество игроков:* ${booking.players_count} чел.`,
                  `📅 *Игра:* ${booking.game_title}${datePart}`,
                  `📍 *Место:* ${config.quiz?.location || 'Караоке-бар «То Место» (пр. Нуркена Абдирова, 5)'}`,
                  `💰 *Взнос:* 3 000 ₸ с игрока`,
                  '',
                  `Стол закреплён за вашей командой! Ждём вас к 19:30! ✨`,
                  '',
                  `_Если изменятся планы или состав команды — просто напишите нам в ответ на это сообщение._`
                ].join('\n');

            await currentSock.sendMessage(captainJid, { text: confirmationText });
            waSent = true;
            logger.info({ captainPhone: normPhone, captainJid, bookingId: booking.id }, 'WhatsApp confirmation sent to captain');
          }
        } catch (waErr) {
          logger.warn({ waErr: waErr.message, normPhone }, 'Failed to deliver WhatsApp confirmation to captain');
        }
      } else {
        logger.info({ normPhone, isConnected }, 'WhatsApp not connected, skipped direct message');
      }

      // 4. Send Telegram alert to organizers
      let telegramResult = null;
      try {
        telegramResult = await sendBookingAlert(booking, null, { isWebBooking: true, isWaitlist });
        logger.info({ telegramResult, bookingId: booking.id }, 'Telegram alert dispatched for website booking');
      } catch (tgErr) {
        logger.warn({ tgErr: tgErr.message }, 'Telegram alert failed in /api/public/book');
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        waitlist: isWaitlist,
        message: isWaitlist
          ? 'Зал заполнен — вы добавлены в лист ожидания!'
          : 'Бронь успешно создана и сохранена в базу!',
        booking,
        waSent,
        telegramSent: Boolean(telegramResult?.success)
      }));
    } catch (err) {
      const status = err.statusCode || 500;
      logger.error({ err: err.message, status }, 'Error handling /api/public/book');
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: err.message }));
    }
    return;
  }

  if (url.pathname === '/api/bookings/create' && req.method === 'POST') {
    try {
      const payload = await readJsonBody(req, 65536);
      const isNoTeam = Boolean(
        payload.noTeam ||
        payload.no_team ||
        (payload.notes && payload.notes.includes('ИЩЕТ КОМАНДУ')) ||
        payload.teamName === 'Ищу команду' ||
        payload.team_name === 'Ищу команду'
      );
      let teamName = (payload.teamName || payload.team_name || (isNoTeam ? 'Ищу команду' : '')).trim();
      let captainName = (payload.captainName || payload.captain_name || (isNoTeam ? 'Игрок без команды' : teamName)).trim();
      let notes = (payload.notes || '').trim();
      if (isNoTeam && !notes.includes('ИЩЕТ КОМАНДУ')) {
        notes = ('[ИЩЕТ КОМАНДУ] ' + notes).trim();
      }
      let rawPhone = (payload.captainPhone || payload.captain_phone || '').trim();
      let digits = String(rawPhone).replace(/\D/g, '');
      if (digits.length === 11 && digits.startsWith('8')) {
        digits = '7' + digits.slice(1);
      } else if (digits.length === 10) {
        digits = '7' + digits;
      }
      const cleanPhone = digits ? ('+' + digits) : rawPhone;

      const booking = db.bookings.create({
        teamName: isNoTeam ? 'Ищу команду' : (teamName || captainName),
        captainName: captainName || teamName,
        captainPhone: cleanPhone,
        playersCount: isNoTeam ? 1 : (payload.playersCount || payload.players_count || 5),
        gameTitle: payload.gameTitle || payload.game_title,
        gameDate: payload.gameDate || payload.game_date,
        source: payload.source || 'web',
        status: payload.status || 'confirmed',
        notes
      });

      if (isNoTeam && db.contacts && booking.captain_phone) {
        try {
          db.contacts.upsert({
            phone: normalizePhone(booking.captain_phone),
            name: booking.captain_name,
            teamName: booking.team_name,
            role: 'player'
          });
        } catch (cErr) {}
      }

      let telegramResult = null;
      try {
        telegramResult = await sendBookingAlert(booking);
      } catch (tgErr) {
        logger.warn({ tgErr }, 'Telegram alert failed in /api/bookings/create');
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, booking, telegram: telegramResult }));
    } catch (err) {
      res.writeHead(err.statusCode || 400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: err.message }));
    }
    return;
  }

  if (url.pathname === '/api/bookings/delete' && req.method === 'POST') {
    const id = url.searchParams.get('id');
    if (id && db.bookings.delete(id)) {
      logger.info({ bookingId: id }, 'Booking deleted via dashboard');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    } else {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Booking not found' }));
    }
    return;
  }

  if (url.pathname === '/api/bookings/update' && req.method === 'POST') {
    try {
      const payload = await readJsonBody(req, 16384);
      const id = payload.id || url.searchParams.get('id');
      const updated = db.bookings.update(id, payload);
      if (!updated) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Booking not found' }));
        return;
      }
      logger.info({ bookingId: updated.id }, 'Booking updated via dashboard');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, booking: updated }));
    } catch (err) {
      res.writeHead(err.statusCode || 400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: err.message }));
    }
    return;
  }

  if (url.pathname === '/api/ops/backup' && req.method === 'POST') {
    const result = await sendDatabaseBackupToTelegram('manual');
    res.writeHead(result.ok ? 200 : 500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result));
    return;
  }

  if (url.pathname === '/api/ops/summary' && req.method === 'POST') {
    const result = await sendPreGameBriefToTelegram(new Date());
    res.writeHead(result.ok ? 200 : 500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: result.ok, error: result.error }));
    return;
  }

  if (url.pathname === '/api/broadcast/status' && req.method === 'GET') {
    const status = broadcaster ? broadcaster.getStatus() : { queueLength: 0, isRunning: false };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, status }));
    return;
  }

  if (url.pathname === '/api/broadcast/recipients' && req.method === 'GET') {
    const target = url.searchParams.get('target') || 'all';
    const gameTitle = url.searchParams.get('gameTitle') || '';
    const gameDate = url.searchParams.get('gameDate') || '';

    const recipients = resolveBroadcastRecipients({
      db,
      target,
      gameTitle,
      gameDate
    });

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      ok: true,
      count: recipients.length,
      recipients: recipients.map(r => ({
        phone: r.phone,
        name: r.name || r.params?.captain || 'Капитан',
        team: r.team || r.params?.team || 'Команда',
        game: r.params?.game || '',
        date: r.params?.date || '',
        players: r.params?.players || ''
      }))
    }));
    return;
  }

  if (url.pathname === '/api/broadcast/send' && req.method === 'POST') {
    try {
      const payload = await readJsonBody(req, 65536);
      const result = await executeManualBroadcast({
        db,
        broadcaster,
        type: payload.type || 'custom',
        target: payload.target || 'game',
        gameTitle: payload.gameTitle || '',
        gameDate: payload.gameDate || '',
        customText: payload.customText || '',
        newDate: payload.newDate || '',
        newTime: payload.newTime || '19:30',
        reason: payload.reason || '',
        overrideTemplate: payload.overrideTemplate || (payload.type === 'freeform' ? payload.customText : null),
        selectedPhones: payload.selectedPhones || null,
        manualRecipients: payload.manualRecipients || null,
        telegramAlertFn: (alertData) => sendBroadcastLaunchAlert(alertData)
      });

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
    } catch (err) {
      logger.error({ err }, 'Error in /api/broadcast/send');
      res.writeHead(err.statusCode || 400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: err.message }));
    }
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not Found');
}

const webServer = http.createServer(handleWebRequest);
let httpsServerInstance = null;

/**
 * Automatically pulls latest games and repository changes from GitHub.
 */
async function syncRepositoryGames() {
  try {
    const repoDir = path.resolve(botRootDir, '..');
    const { stdout, stderr } = await execAsync('git pull --ff-only', { cwd: repoDir });
    const output = (stdout || '').trim();
    const hasUpdates = output.includes('Updating') || output.includes('Fast-forward') || output.includes('files changed');
    if (hasUpdates) {
      try {
        await execAsync('npm install --omit=dev', { cwd: botRootDir });
      } catch (npmErr) {
        logger.warn({ npmErr: npmErr.message }, 'npm install during sync failed or partial');
      }
    }
    logger.info({ stdout: output, stderr: (stderr || '').trim(), hasUpdates }, 'Repository auto-synced from GitHub');
    return { ok: true, output: output || 'Уже обновлено (Already up to date).', hasUpdates };
  } catch (err) {
    logger.warn({ err: err.message }, 'Auto-sync git pull skipped or failed');
    return { ok: false, error: err.message, hasUpdates: false };
  }
}

const host = config.bindHost || '0.0.0.0';
webServer.listen(config.qrPort, host, () => {
  logger.info(`Web QR & Dashboard running at http://${host}:${config.qrPort} (Password Auth: ACTIVE)`);

  // Initialize and start HTTPS server with automated Let's Encrypt SSL
  startHttpsServer({
    requestHandler: handleWebRequest,
    logger,
    config,
    dataDir: path.dirname(config.dbPath)
  }).then((srv) => {
    httpsServerInstance = srv;
  }).catch((httpsErr) => {
    logger.warn({ httpsErr: httpsErr.message }, 'HTTPS background initialization error');
  });

  // Schedule auto-sync: Nightly at 00:30 (after Instagram sync at 00:00) and every 4 hours
  try {
    cron.schedule('30 0 * * *', () => {
      logger.info('Scheduled nightly git sync triggered...');
      syncRepositoryGames();
    }, { timezone: config.timezone });

    cron.schedule('0 */4 * * *', () => {
      logger.info('Scheduled 4-hour periodic git sync triggered...');
      syncRepositoryGames();
    }, { timezone: config.timezone });

    // Tuesday 17:00 pre-game summary + Excel to organizers Telegram chat
    cron.schedule('0 17 * * 2', () => {
      logger.info('Scheduled Tuesday 17:00 pre-game summary triggered...');
      sendPreGameBriefToTelegram(new Date()).catch((e) => logger.warn({ e: e.message }, 'Pre-game brief error'));
    }, { timezone: config.timezone });

    // SQLite backup to Telegram every Wednesday 01:00 (after game) and Sunday 03:00
    cron.schedule('0 1 * * 3', () => {
      logger.info('Scheduled post-game SQLite backup triggered...');
      sendDatabaseBackupToTelegram('после игры').catch(() => {});
    }, { timezone: config.timezone });
    cron.schedule('0 3 * * 0', () => {
      logger.info('Scheduled weekly SQLite backup triggered...');
      sendDatabaseBackupToTelegram('еженедельный').catch(() => {});
    }, { timezone: config.timezone });

    logger.info('Automated game sync, Tuesday 17:00 brief, and SQLite Telegram backup cron jobs initialized');
  } catch (cronErr) {
    logger.warn({ cronErr }, 'Failed to schedule automatic git sync cron');
  }

  // Start Telegram Bot Poller for direct in-chat management, Excel downloads, and broadcasts
  if (config.telegram?.enabled) {
    try {
      startTelegramPoller({
        db,
        config,
        logger,
        syncRepositoryGames,
        broadcaster,
        getWhatsAppStatus: () => ({ isConnected, botPhone, currentQrCode }),
        restartAuth
      });
      logger.info('Telegram Bot Poller active for @actionquiz_bot');
    } catch (tgPollerErr) {
      logger.warn({ tgPollerErr }, 'Failed to start Telegram Bot Poller');
    }
  }
});

// 4. Baileys WhatsApp Connection Manager
async function startBot() {
  const authDir = path.resolve(config.authDir);
  if (!fs.existsSync(authDir)) {
    fs.mkdirSync(authDir, { recursive: true });
  }

  const { state, saveCreds } = await useMultiFileAuthState(authDir);
  const { version, isLatest } = await fetchLatestBaileysVersion();
  logger.info({ version, isLatest }, 'Using Baileys version');

  const sock = makeWASocket({
    version,
    logger: pino({ level: 'silent' }), // Suppress internal Baileys noise
    printQRInTerminal: false,
    auth: state,
    browser: Browsers.ubuntu('Chrome'),
    syncFullHistory: false,
    connectTimeoutMs: 60000,
    defaultQueryTimeoutMs: 60000
  });

  currentSock = sock;

  // Initialize Tuesday Game-Day Scheduler once cleanly (stop prior task on reconnects)
  if (scheduler && typeof scheduler.stop === 'function') {
    scheduler.stop();
  }
  scheduler = await initGameDayScheduler({
    db,
    getActiveGames,
    broadcaster,
    cronExpr: config.broadcast.reminderCron,
    timezone: config.timezone,
    parentDir: botRootDir,
    logger
  });

  // Creds persistence
  sock.ev.on('creds.update', saveCreds);

  // Connection Lifecycle
  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      currentQrCode = qr;
      logger.info('New WhatsApp QR code received! Scan from terminal or via Telegram /qr:');
      qrcodeTerminal.generate(qr, { small: true });
    }

    if (connection === 'close') {
      isConnected = false;
      currentQrCode = null;
      const statusCode = (lastDisconnect?.error instanceof Boom)
        ? lastDisconnect.error.output?.statusCode
        : (lastDisconnect?.error)?.statusCode;

      const isLoggedOut = statusCode === DisconnectReason.loggedOut || statusCode === 401;
      const shouldReconnect = !isLoggedOut;
      logger.warn({ statusCode, shouldReconnect, isLoggedOut }, 'WhatsApp connection closed');

      if (scheduler && typeof scheduler.stop === 'function') {
        scheduler.stop();
      }

      if (isLoggedOut) {
        if (waDisconnectTimer) { clearTimeout(waDisconnectTimer); waDisconnectTimer = null; }
        waDisconnectAlertSent = true;
        if (config.telegram?.enabled) {
          sendTelegramMessage('⚠️ <b>Сессия WhatsApp разлогинена!</b>\n\nНужно заново отсканировать QR-код в админке или командой /qr.').catch(() => {});
        }
        logger.warn('WhatsApp session was logged out by user. Clearing auth directory to generate a fresh QR code...');
        try {
          if (fs.existsSync(authDir)) {
            const files = fs.readdirSync(authDir);
            for (const file of files) {
              fs.rmSync(path.join(authDir, file), { recursive: true, force: true });
            }
          }
        } catch (clearErr) {
          logger.error({ clearErr }, 'Failed to clear auth directory on logout');
        }
        logger.info('Starting fresh bot session in 2 seconds...');
        setTimeout(() => startBot(), 2000);
      } else if (shouldReconnect) {
        if (waEverConnected && !waDisconnectTimer && !waDisconnectAlertSent && config.telegram?.enabled) {
          waDisconnectTimer = setTimeout(() => {
            waDisconnectTimer = null;
            if (!isConnected && !waDisconnectAlertSent) {
              waDisconnectAlertSent = true;
              sendTelegramMessage('🔴 <b>WhatsApp отключён уже более 10 минут!</b>\n\nБот не смог переподключиться сам — проверьте админку или запросите /qr.').catch(() => {});
            }
          }, 10 * 60 * 1000);
        }
        logger.info('Reconnecting to WhatsApp in 3 seconds...');
        setTimeout(() => startBot(), 3000);
      }
    } else if (connection === 'open') {
      const wasDownAlert = waDisconnectAlertSent;
      isConnected = true;
      waEverConnected = true;
      waDisconnectAlertSent = false;
      if (waDisconnectTimer) { clearTimeout(waDisconnectTimer); waDisconnectTimer = null; }
      currentQrCode = null;
      botPhone = sock.user?.id?.split(':')[0]?.split('@')[0] || '';
      logger.info(`🎉 ACTION Kinoquiz WhatsApp Bot connected! Account: +${botPhone}`);

      if (config.telegram?.enabled) {
        const prefix = wasDownAlert ? '🟢 <b>Связь WhatsApp восстановлена!</b>' : '🎉 <b>WhatsApp успешно подключен!</b>';
        sendTelegramMessage(`${prefix}\n\n📱 Номер: <b>+${botPhone}</b>\n🤖 Бот готов принимать бронирования команд и делать рассылки!`).catch(() => {});
      }
    }
  });

  // Incoming Messages Handler
  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (!messages || messages.length === 0) return;

    for (const msg of messages) {
      try {
        if (!msg.message || msg.key.fromMe) continue;

        const remoteJid = msg.key.remoteJid;
        if (!remoteJid || remoteJid.includes('@g.us') || remoteJid === 'status@broadcast') {
          // Skip group messages and status stories, only process direct chats
          continue;
        }

        // Extract message text content
        const text =
          msg.message.conversation ||
          msg.message.extendedTextMessage?.text ||
          msg.message.imageMessage?.caption ||
          '';

        if (!text || !text.trim()) continue;

        const senderPhone = remoteJid.split('@')[0].split(':')[0];
        const pushName = msg.pushName || '';

        logger.info({ from: senderPhone, name: pushName, text: text.slice(0, 60) }, 'Incoming message');

        // Mark as read
        try {
          await sock.readMessages([msg.key]);
        } catch {
          // Ignore read receipt errors
        }

        // 1. Opt-out ("СТОП") / Opt-in ("СТАРТ") handlers
        if (isOptOutMessage(text)) {
          const optOutRes = handleOptOut({ phone: remoteJid, db });
          await sock.sendMessage(remoteJid, { text: optOutRes.replyText });
          continue;
        }

        if (isOptInMessage(text)) {
          const optInRes = handleOptIn({ phone: remoteJid, db });
          await sock.sendMessage(remoteJid, { text: optInRes.replyText });
          continue;
        }

        // 1.5 Quick Tuesday RSVP (+/-) handler when user is IDLE and has an active booking
        try {
          const currentSession = db.sessions.get(remoteJid);
          const isIdle = !currentSession || currentSession.state === FSM_STATES.IDLE;
          if (isIdle) {
            const activeBooking = db.bookings.findLatestActiveByPhone(senderPhone);
            if (activeBooking && activeBooking.status === 'confirmed') {
              const hadReminder = db.broadcastLogs.hasRecentCampaign(senderPhone, 'game_day_reminder_tuesday', 24);
              const rsvpDecision = parseRsvpReply(text, { allowLoose: hadReminder });
              if (rsvpDecision === 'yes') {
                db.bookings.update(activeBooking.id, { rsvp_status: 'yes' });
                await sock.sendMessage(remoteJid, {
                  text: `✅ Отлично! Участие команды *«${activeBooking.team_name}»* (${activeBooking.players_count} чел.) подтверждено. Ждём вас к 19:30 в баре «То Место»! 🎬`
                });
                if (config.telegram?.enabled) {
                  sendTelegramMessage(`✅ <b>Явка подтверждена (+)</b>\n👥 Команда: <b>«${escapeHtml(activeBooking.team_name)}»</b> (${activeBooking.players_count} чел.)\n🎬 Игра: ${escapeHtml(activeBooking.game_title)}`).catch(() => {});
                }
                continue;
              } else if (rsvpDecision === 'no') {
                db.bookings.update(activeBooking.id, { rsvp_status: 'no', status: 'cancelled' });
                await sock.sendMessage(remoteJid, {
                  text: `Поняли, бронь команды *«${activeBooking.team_name}»* отменена. Спасибо, что предупредили! Будем ждать вас на следующих играх 🎬`
                });
                if (config.telegram?.enabled) {
                  sendTelegramMessage(`⚠️ <b>Команда отменила бронь (-)</b>\n👥 Команда: <b>«${escapeHtml(activeBooking.team_name)}»</b> (освободилось <b>${activeBooking.players_count} мест</b>)\n🎬 Игра: ${escapeHtml(activeBooking.game_title)}`).catch(() => {});
                }
                continue;
              }
            }
          }
        } catch (rsvpErr) {
          logger.warn({ err: rsvpErr.message }, 'RSVP handler check failed');
        }

        // 2. Process message through FSM / Web Booking Parser
        const response = await handleIncomingMessage({
          jid: remoteJid,
          text,
          pushName,
          db,
          parentDir: botRootDir
        });

        // 3. Send FSM replies with simulated typing indicator
        if (Array.isArray(response.replies) && response.replies.length > 0) {
          for (const reply of response.replies) {
            try {
              await sock.sendPresenceUpdate('composing', remoteJid);
              await new Promise((r) => setTimeout(r, 600));
              await sock.sendMessage(remoteJid, { text: reply });
              await sock.sendPresenceUpdate('paused', remoteJid);
            } catch (sendErr) {
              logger.error({ err: sendErr, remoteJid }, 'Failed to deliver message');
            }
          }
        }

        // 4. New Booking Side-Effects
        if (response.bookingCreated) {
          const booking = response.bookingCreated;
          logger.info({ bookingId: booking.id, team: booking.team_name }, 'New booking confirmed!');

          // Upsert into contacts database
          try {
            db.contacts.upsert({
              phone: booking.captain_phone,
              name: booking.captain_name,
              teamName: booking.team_name
            });
          } catch (contactErr) {
            logger.warn({ err: contactErr }, 'Failed to upsert contact');
          }

          // Dispatch Telegram notification to all configured organizer chats
          if (config.telegram.enabled) {
            logger.info('Dispatching booking alert to Telegram...');
            sendBookingAlert(booking).then((res) => {
              if (res.success) {
                logger.info({ messageId: res.messageId }, 'Telegram notification sent');
              } else {
                logger.warn({ error: res.error }, 'Telegram notification failed');
              }
            }).catch((err) => {
              logger.error({ err }, 'Telegram notification unexpected error');
            });
          }

          // Sync to Google Sheets if configured
          if (config.googleSheets.enabled) {
            logger.info('Exporting booking to Google Sheets...');
            exportBookingsToGoogleSheets(db, config.googleSheets).catch((sheetsErr) => {
              logger.warn({ err: sheetsErr }, 'Google Sheets sync failed');
            });
          }
        }
      } catch (msgErr) {
        logger.error({ err: msgErr }, 'Error processing incoming message');
      }
    }
  });
}

// 5. Graceful Process Teardown
function shutdown(signal) {
  logger.info({ signal }, 'Shutting down WhatsApp Bot...');

  if (scheduler && typeof scheduler.stop === 'function') {
    scheduler.stop();
  }

  if (webServer) {
    webServer.close();
  }

  if (httpsServerInstance) {
    try {
      httpsServerInstance.close();
    } catch (e) {}
  }

  if (db && typeof db.close === 'function') {
    db.close();
  }

  logger.info('Cleanup complete. Goodbye!');
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

// Start Bot
startBot().catch((err) => {
  logger.fatal({ err }, 'Fatal error during bot startup');
  process.exit(1);
});
