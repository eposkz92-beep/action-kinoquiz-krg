/**
 * tests/improvements.test.js
 * Unit tests for RSVP parsing, pre-game summary, booking edit/check-in/paid, and waitlist handling.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { initDatabase } from '../src/db/database.js';
import { parseRsvpReply, buildPreGameSummary } from '../src/broadcast/scheduler.js';
import { computeGamesCapacity, renderWebDashboard } from '../src/web/dashboard.js';
import { formatBookingAlert } from '../src/telegram/notifier.js';
import config from '../src/config.js';

test('Project Improvements Test Suite (Items 3-8)', async (t) => {
  await t.test('1. parseRsvpReply distinguishes strict +/- vs loose yes/no replies', () => {
    assert.equal(parseRsvpReply('+'), 'yes');
    assert.equal(parseRsvpReply('Будем!'), 'yes');
    assert.equal(parseRsvpReply('-'), 'no');
    assert.equal(parseRsvpReply('не придём'), 'no');
    assert.equal(parseRsvpReply('да', { allowLoose: false }), null);
    assert.equal(parseRsvpReply('да', { allowLoose: true }), 'yes');
    assert.equal(parseRsvpReply('нет', { allowLoose: true }), 'no');
    assert.equal(parseRsvpReply('Привет, запишите команду ДНК'), null);
  });

  await t.test('2. db.bookings.update, findLatestActiveByPhone, and broadcastLogs.hasRecentCampaign', () => {
    const db = initDatabase(':memory:');
    const created = db.bookings.create({
      teamName: 'ДНК',
      captainName: 'Алексей',
      captainPhone: '+77011863190',
      playersCount: 6,
      gameTitle: 'Сезон 02 · Эпизод 06',
      gameDate: '08 декабря в 19:30'
    });
    assert.equal(created.checked_in, 0);
    assert.equal(created.paid, 0);
    assert.equal(created.rsvp_status, 'pending');

    const updated = db.bookings.update(created.id, {
      playersCount: 8,
      checkedIn: true,
      paid: true,
      rsvpStatus: 'yes',
      notes: 'Стол у сцены'
    });
    assert.equal(updated.players_count, 8);
    assert.equal(updated.checked_in, 1);
    assert.equal(updated.paid, 1);
    assert.equal(updated.rsvp_status, 'yes');
    assert.equal(updated.notes, 'Стол у сцены');

    const found = db.bookings.findLatestActiveByPhone('77011863190');
    assert.equal(found.id, created.id);

    assert.equal(db.broadcastLogs.hasRecentCampaign('77011863190', 'game_day_reminder_tuesday', 24), false);
    db.broadcastLogs.create({
      campaign: 'game_day_reminder_tuesday',
      recipientPhone: '+77011863190',
      recipientName: 'Алексей',
      message: 'Напоминание',
      status: 'sent'
    });
    assert.equal(db.broadcastLogs.hasRecentCampaign('77011863190', 'game_day_reminder_tuesday', 24), true);

    db.close();
  });

  await t.test('3. Waitlist excluded from capacity, formatted distinctly, and shown in 17:00 summary & dashboard', () => {
    const db = initDatabase(':memory:');
    db.bookings.create({
      teamName: 'ДНК',
      captainName: 'Алексей',
      captainPhone: '+77011112233',
      playersCount: 59,
      gameTitle: 'Сезон 02 · Эпизод 06',
      gameDate: '08 декабря в 19:30',
      status: 'confirmed'
    });
    db.bookings.create({
      teamName: 'Ищу команду',
      captainName: 'Иван',
      captainPhone: '+77022223344',
      playersCount: 1,
      gameTitle: 'Сезон 02 · Эпизод 06',
      gameDate: '08 декабря в 19:30',
      status: 'confirmed',
      notes: '[ИЩЕТ КОМАНДУ]'
    });
    const wl = db.bookings.create({
      teamName: 'Опоздавшие',
      captainName: 'Мария',
      captainPhone: '+77055556677',
      playersCount: 5,
      gameTitle: 'Сезон 02 · Эпизод 06',
      gameDate: '08 декабря в 19:30',
      status: 'waitlist',
      notes: '[ЛИСТ ОЖИДАНИЯ]'
    });

    const activeGames = [{ title: 'Сезон 02 · Эпизод 06', dateStr: '08 декабря', timeStr: '19:30' }];
    const cap = computeGamesCapacity(activeGames, db.bookings.list({ limit: 100 }), 60);
    assert.equal(cap[0].bookedPlayers, 60);
    assert.equal(cap[0].seatsLeft, 0);
    assert.equal(cap[0].status, 'full');

    const alertHtml = formatBookingAlert(wl, { isWaitlist: true });
    assert.match(alertHtml, /ЛИСТ ОЖИДАНИЯ/);

    const summary = buildPreGameSummary({
      db,
      activeGames,
      config,
      date: new Date('2026-12-08T12:00:00Z')
    });
    assert.ok(summary);
    assert.equal(summary.confirmedCount, 2);
    assert.equal(summary.totalPlayers, 60);
    assert.equal(summary.soloPlayersCount, 1);
    assert.equal(summary.waitlistCount, 1);
    assert.match(summary.html, /Игроки без команды/);
    assert.match(summary.html, /Лист ожидания/);

    const dashHtml = renderWebDashboard({
      db,
      config,
      activeGames,
      isConnected: true,
      botPhone: '77011863190',
      qrDataUrl: null
    });
    assert.match(dashHtml, /editBookingModal/);
    assert.match(dashHtml, /toggleBookingFlag/);
    assert.match(dashHtml, /Бэкап в Telegram/);
    assert.match(dashHtml, /Лист ожидания/);

    db.close();
  });
});
