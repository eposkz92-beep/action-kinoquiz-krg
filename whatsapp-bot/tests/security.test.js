/**
 * tests/security.test.js
 * Unit Test Suite for Server Security & Authentication Module
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSecurityManager, getClientIp } from '../src/security.js';
import { computeGamesCapacity } from '../src/web/dashboard.js';

test('Security & Authentication Module Test Suite', async (t) => {
  const security = createSecurityManager({
    adminUser: 'testadmin',
    adminPassword: 'secretpassword123',
    apiSecret: 'secrettoken456',
    maxFailedAttempts: 3,
    lockoutDurationMs: 1000
  });

  await t.test('1. Public path detection distinguishes public vs sensitive assets', () => {
    assert.equal(security.isPublicPath('/icon.svg'), true);
    assert.equal(security.isPublicPath('/avatar.png'), true);
    assert.equal(security.isPublicPath('/logo.png'), true);
    assert.equal(security.isPublicPath('/manifest.json'), true);
    assert.equal(security.isPublicPath('/api/health'), true);
    assert.equal(security.isPublicPath('/api/public/book'), true);
    assert.equal(security.isPublicPath('/api/public/seats'), true);
    assert.equal(security.isPublicPath('/api/login'), true);
    assert.equal(security.isPublicPath('/api/logout'), true);

    // Protected paths
    assert.equal(security.isPublicPath('/'), false);
    assert.equal(security.isPublicPath('/qr'), false);
    assert.equal(security.isPublicPath('/api/status'), false);
    assert.equal(security.isPublicPath('/api/export/excel'), false);
    assert.equal(security.isPublicPath('/api/export/csv'), false);
    assert.equal(security.isPublicPath('/api/sync-games'), false);
    assert.equal(security.isPublicPath('/api/restart-server'), false);
    assert.equal(security.isPublicPath('/api/broadcast/send'), false);
  });

  await t.test('2. Basic Auth validation with valid and invalid credentials', () => {
    const validCreds = Buffer.from('testadmin:secretpassword123').toString('base64');
    const validReq = {
      url: '/api/status',
      headers: { authorization: `Basic ${validCreds}` }
    };
    assert.equal(security.authenticateRequest(validReq), true);

    const invalidCreds = Buffer.from('testadmin:wrongpassword').toString('base64');
    const invalidReq = {
      url: '/api/status',
      headers: { authorization: `Basic ${invalidCreds}` }
    };
    assert.equal(security.authenticateRequest(invalidReq), false);

    const emptyReq = { url: '/api/status', headers: {} };
    assert.equal(security.authenticateRequest(emptyReq), false);
  });

  await t.test('3. Bearer token authentication', () => {
    const validReq = {
      url: '/api/sync-games',
      headers: { authorization: 'Bearer secrettoken456' }
    };
    assert.equal(security.authenticateRequest(validReq), true);

    const invalidReq = {
      url: '/api/sync-games',
      headers: { authorization: 'Bearer badtoken' }
    };
    assert.equal(security.authenticateRequest(invalidReq), false);
  });

  await t.test('4. Query parameter token authentication is disabled by default and opt-in only', () => {
    const validQueryReq = {
      url: '/api/sync-games?token=secrettoken456',
      headers: {}
    };
    assert.equal(security.authenticateRequest(validQueryReq), false);

    const optInSecurity = createSecurityManager({
      adminUser: 'testadmin',
      adminPassword: 'secretpassword123',
      apiSecret: 'secrettoken456',
      allowQueryToken: true
    });
    assert.equal(optInSecurity.authenticateRequest(validQueryReq), true);

    const validKeyReq = {
      url: '/api/export/excel?key=secrettoken456',
      headers: {}
    };
    assert.equal(optInSecurity.authenticateRequest(validKeyReq), true);

    const invalidQueryReq = {
      url: '/api/sync-games?token=wrong',
      headers: {}
    };
    assert.equal(optInSecurity.authenticateRequest(invalidQueryReq), false);

    // Empty credentials must fail closed
    const unconfigured = createSecurityManager({});
    assert.equal(unconfigured.authenticateRequest({ url: '/api/status', headers: { authorization: 'Bearer ' } }), false);
  });

  await t.test('5. Rate-limiting & brute force lockout after max failed attempts', () => {
    const testIp = '198.51.100.42';
    assert.equal(security.isBlocked(testIp), false);

    security.recordFailure(testIp);
    assert.equal(security.isBlocked(testIp), false);

    security.recordFailure(testIp);
    assert.equal(security.isBlocked(testIp), false);

    // 3rd failure reaches maxFailedAttempts
    security.recordFailure(testIp);
    assert.equal(security.isBlocked(testIp), true);

    // Successful login clears block
    security.recordSuccess(testIp);
    assert.equal(security.isBlocked(testIp), false);
  });

  await t.test('6. getClientIp trusts X-Forwarded-For only from private proxy and ignores spoofing from public IP', () => {
    const reqFromPrivateProxy = {
      headers: { 'x-forwarded-for': '203.0.113.195, 10.0.0.1' },
      socket: { remoteAddress: '10.0.0.1' }
    };
    assert.equal(getClientIp(reqFromPrivateProxy), '203.0.113.195');

    const reqSpoofedPublic = {
      headers: { 'x-forwarded-for': '1.2.3.4' },
      socket: { remoteAddress: '198.51.100.77' }
    };
    assert.equal(getClientIp(reqSpoofedPublic), '198.51.100.77');

    const reqDirect = {
      headers: {},
      socket: { remoteAddress: '192.168.1.100' }
    };
    assert.equal(getClientIp(reqDirect), '192.168.1.100');

    const reqEmpty = { headers: {} };
    assert.equal(getClientIp(reqEmpty), '127.0.0.1');
  });

  await t.test('7. Signed HttpOnly session cookie auth validates, expires, and rejects tampering', () => {
    assert.equal(security.verifyCredentials('testadmin', 'secretpassword123'), true);
    assert.equal(security.verifyCredentials('testadmin', 'wrong'), false);

    const token = security.createSessionToken();
    assert.ok(token);
    assert.equal(security.verifySessionToken(token), true);
    assert.equal(security.verifySessionToken(token + 'x'), false);
    assert.equal(security.verifySessionToken(token, Date.now() + 8 * 24 * 60 * 60 * 1000), false);

    // Cookie authentication via request headers
    const cookieReq = { url: '/api/status', headers: { cookie: `foo=bar; kq_session=${encodeURIComponent(token)}` } };
    assert.equal(security.authenticateRequest(cookieReq), true);

    const badCookieReq = { url: '/api/status', headers: { cookie: 'kq_session=tampered.9999999999999.sig' } };
    assert.equal(security.authenticateRequest(badCookieReq), false);

    // Build cookie flags
    const setCookie = security.buildSessionCookie(token, { secure: true });
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Lax/);
    assert.match(setCookie, /Secure/);
    const clearCookie = security.buildSessionCookie('', { clear: true });
    assert.match(clearCookie, /Max-Age=0/);

    // Unconfigured manager fails closed for sessions
    const unconfigured = createSecurityManager({});
    assert.equal(unconfigured.createSessionToken(), null);
    assert.equal(unconfigured.verifyCredentials('admin', ''), false);
  });

  await t.test('8. computeGamesCapacity excludes cancelled bookings and avoids substring date collisions', () => {
    const activeGames = [
      { title: 'Сезон 02 · Эпизод 06', dateStr: '08 декабря', timeStr: '19:30' },
      { title: 'Superaction: Обо всём', dateStr: '18 декабря', timeStr: '19:30' }
    ];
    const bookings = [
      { game_title: 'Сезон 02 · Эпизод 06', game_date: '08 декабря в 19:30', players_count: 8, status: 'confirmed' },
      { game_title: 'Отменённая', game_date: '08 декабря', players_count: 10, status: 'cancelled' },
      { game_title: 'Игра без названия', game_date: '18 декабря в 19:30', players_count: 52, status: 'confirmed' }
    ];

    const res = computeGamesCapacity(activeGames, bookings, 60);
    assert.equal(res[0].bookedPlayers, 8);
    assert.equal(res[0].seatsLeft, 52);
    assert.equal(res[0].status, 'open');

    // 18 декабря booking must not leak into 08 декабря, and 52/60 -> 8 left -> 'low'
    assert.equal(res[1].bookedPlayers, 52);
    assert.equal(res[1].seatsLeft, 8);
    assert.equal(res[1].status, 'low');
  });
});
