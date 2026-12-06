/**
 * src/web/dashboard.js
 * Admin dashboard HTML renderer and shared game capacity calculator.
 */
import { escapeHtml, formatBookingDate } from '../db/exportCsv.js';
import { getGamesArchive } from '../games/gamesArchive.js';

function matchesGame(booking, game) {
  if (!booking || booking.status === 'cancelled' || booking.status === 'waitlist') return false;
  const gTitle = String(booking.game_title || '').toLowerCase().trim();
  const gDate = String(booking.game_date || '').toLowerCase().trim();
  const target = String(game.title || '').toLowerCase().trim();
  if (gTitle && target && (gTitle.includes(target) || target.includes(gTitle))) {
    return true;
  }
  if (game.dateStr) {
    const rawDate = String(game.dateStr).toLowerCase().trim();
    const dayMonth = rawDate.match(/^0?(\d{1,2})\s+([а-яёa-z]+)/i);
    if (dayMonth) {
      const day = parseInt(dayMonth[1], 10);
      const month = dayMonth[2].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(`(?:^|\\D)0?${day}\\s+${month}`, 'i');
      if (re.test(gTitle) || re.test(gDate)) return true;
    } else {
      const escaped = rawDate.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(`(?:^|\\D)${escaped}(?:$|\\D)`, 'i');
      if (re.test(gTitle) || re.test(gDate)) return true;
    }
  }
  return false;
}

/**
 * Computes booked players and remaining seats per active game (single source of truth
 * for both the admin dashboard and GET /api/public/seats).
 * @param {Array} activeGames
 * @param {Array} bookings
 * @param {number} [venueCapacity=60]
 */
export function computeGamesCapacity(activeGames = [], bookings = [], venueCapacity = 60) {
  const cap = Math.max(1, Number(venueCapacity) || 60);
  const lowThreshold = Math.max(10, Math.round(cap * 0.2));

  return activeGames.map((game) => {
    const matchingBookings = bookings.filter((b) => matchesGame(b, game));
    const bookedPlayers = matchingBookings.reduce((sum, b) => sum + (Number(b.players_count) || 0), 0);
    const seatsLeft = Math.max(0, cap - bookedPlayers);
    const pct = Math.min(100, Math.round((bookedPlayers / cap) * 100));
    const status = seatsLeft <= 0 ? 'full' : seatsLeft <= lowThreshold ? 'low' : 'open';

    return {
      title: game.title || '',
      dateStr: game.dateStr || '',
      timeStr: game.timeStr || '19:30',
      teamsCount: matchingBookings.length,
      bookedPlayers,
      venueCapacity: cap,
      seatsLeft,
      pct,
      status
    };
  });
}

/**
 * Renders HTML for the QR code and Bookings Admin Dashboard.
 */
export function renderWebDashboard({ db, config, activeGames, isConnected, botPhone, qrDataUrl }) {
  const bookings = db.bookings.list({ limit: 1000 }) || [];
  const contactsCount = db.contacts ? db.contacts.list({ limit: 1000 }).length : 0;
  const pricePerPlayer = Number(config.quiz?.pricePerPlayer) || 3000;
  const activeBookings = bookings.filter((b) => b.status !== 'cancelled' && b.status !== 'waitlist');
  const totalPlayers = activeBookings.reduce((sum, b) => sum + (Number(b.players_count) || 0), 0);
  const totalRevenue = totalPlayers * pricePerPlayer;
  const checkedInPlayers = activeBookings.filter((b) => b.checked_in).reduce((sum, b) => sum + (Number(b.players_count) || 0), 0);
  const paidRevenue = activeBookings.filter((b) => b.paid).reduce((sum, b) => sum + (Number(b.players_count) || 0) * pricePerPlayer, 0);
  const venueCapacity = Number(config.quiz?.venueCapacity) || 60;

  // 0. Historical Games Archive
  const archiveData = getGamesArchive(db, config);
  const archiveRowsHtml = archiveData.games.map((g, idx) => {
    const isCompleted = g.status === 'completed';
    const statusPill = isCompleted
      ? '<span class="badge badge-emerald">Завершена</span>'
      : '<span class="badge badge-blue">Идет запись</span>';

    const winnersHtml = g.winners
      ? `🥇 <b>${escapeHtml(g.winners.first)}</b><br><span style="font-size:11.5px;color:var(--muted)">🥈 ${escapeHtml(g.winners.second)} • 🥉 ${escapeHtml(g.winners.third)}</span>`
      : `<span class="text-muted">${escapeHtml(g.notes || '—')}</span>`;

    return `
      <tr>
        <td class="cell-center text-muted"><b>${idx + 1}</b></td>
        <td class="cell-date"><b>${escapeHtml(g.date)}</b></td>
        <td>
          <div style="font-weight:700;color:var(--text);font-size:14px">${escapeHtml(g.title)}</div>
          <div style="font-size:12px;color:var(--muted);margin-top:2px">${escapeHtml(g.theme)} • ${escapeHtml(g.venue)}</div>
        </td>
        <td class="cell-center">${statusPill}</td>
        <td class="cell-center"><span class="players-pill">👥 ${g.teamsCount} ком.</span></td>
        <td class="cell-center" style="font-size:13.5px;font-weight:700"><b>${g.playersCount} чел.</b></td>
        <td class="cell-sum">${g.revenue.toLocaleString('ru-RU')} ₸</td>
        <td style="font-size:13px;line-height:1.4">${winnersHtml}</td>
      </tr>
    `;
  }).join('\n');

  // 1. Capacity progress cards for active games
  const capacityStats = computeGamesCapacity(activeGames, bookings, venueCapacity);
  const capacityCardsHtml = capacityStats.map((stat, idx) => {
    const barGradient = stat.pct >= 90
      ? 'linear-gradient(90deg, #ef4444, #dc2626)'
      : stat.pct >= 65
      ? 'linear-gradient(90deg, #f59e0b, #d97706)'
      : 'linear-gradient(90deg, #10b981, #059669)';

    return `
      <div class="capacity-game-card">
        <div class="capacity-card-header">
          <div class="capacity-game-info">
            <span class="capacity-game-badge">Игра #${idx + 1}</span>
            <span class="capacity-game-title">${escapeHtml(stat.title)}</span>
          </div>
          <div class="capacity-pct-badge">${stat.pct}%</div>
        </div>
        <div class="capacity-card-meta">
          <span>📅 <b>${escapeHtml(stat.dateStr)}</b> в ${escapeHtml(stat.timeStr)}</span>
          <span>📍 ${escapeHtml(config.quiz?.location || 'Караоке-бар «То Место»')}</span>
        </div>
        <div class="capacity-track">
          <div class="capacity-fill" style="width: ${stat.pct}%; background: ${barGradient};"></div>
        </div>
        <div class="capacity-card-footer">
          <span>Занято: <b>${stat.bookedPlayers}</b> / ${stat.venueCapacity} мест (<b>${stat.teamsCount}</b> команд)</span>
          <span class="${stat.seatsLeft > 0 ? 'text-success' : 'text-danger'}">
            ${stat.seatsLeft > 0 ? `🟢 Свободно: <b>${stat.seatsLeft}</b> мест` : '🔴 <b>Все места заняты!</b>'}
          </span>
        </div>
      </div>
    `;
  }).join('\n');

  // 2. Table rows
  const tableRows = bookings.map((b, i) => {
    const players = Number(b.players_count) || 0;
    const sum = players * pricePerPlayer;
    let rawPhone = b.captain_phone || '';
    let digits = String(rawPhone).replace(/\D/g, '');
    if (digits.startsWith('8') && digits.length === 11) digits = '7' + digits.slice(1);
    const waUrl = digits ? `https://wa.me/${digits}` : '#';

    const isWeb = b.source === 'web' || b.source === 'website';
    const sourceBadge = isWeb
      ? '<span class="badge badge-blue">🌐 Сайт</span>'
      : '<span class="badge badge-green">💬 WhatsApp</span>';

    const statusBadge = b.status === 'cancelled'
      ? '<span class="badge badge-red">Отменена</span>'
      : b.status === 'waitlist'
      ? '<span class="badge" style="background:rgba(245,158,11,0.18);color:#fbbf24;border:1px solid rgba(245,158,11,0.4);">⏳ Лист ожидания</span>'
      : '<span class="badge badge-emerald">✅ Подтверждена</span>';

    const rsvpBadge = b.rsvp_status === 'yes'
      ? '<div style="margin-top:4px;font-size:11px;color:#34d399;font-weight:700;">RSVP: + (будут)</div>'
      : b.rsvp_status === 'no'
      ? '<div style="margin-top:4px;font-size:11px;color:#f87171;font-weight:700;">RSVP: - (отмена)</div>'
      : '';

    const isCheckedIn = Boolean(b.checked_in);
    const isPaid = Boolean(b.paid);

    const isNoTeam = Boolean(
      (b.notes && b.notes.includes('ИЩЕТ КОМАНДУ')) ||
      (b.team_name && b.team_name.toLowerCase().includes('ищу команду')) ||
      b.no_team
    );

    return `
      <tr id="booking-row-${b.id}" class="booking-row ${isNoTeam ? 'row-no-team' : ''}" data-id="${b.id}" data-team="${escapeHtml(b.team_name || '')}" data-captain="${escapeHtml(b.captain_name || '')}" data-phone="${escapeHtml(rawPhone)}" data-notes="${escapeHtml(b.notes || '')}" data-status="${escapeHtml(b.status || 'confirmed')}" data-game="${escapeHtml(b.game_title || '')}" data-players="${players}" data-sum="${sum}" data-checked-in="${isCheckedIn ? '1' : '0'}" data-paid="${isPaid ? '1' : '0'}" ${isNoTeam ? 'style="background:rgba(245, 158, 11, 0.06);"' : ''}>
        <td class="cell-center text-muted"><b>${b.id || (i + 1)}</b></td>
        <td class="cell-date">${escapeHtml(formatBookingDate(b.created_at))}</td>
        <td class="cell-team">
          <span class="team-name">${escapeHtml(b.team_name)}</span>
          ${isNoTeam ? '<br><span class="badge" style="background:#f59e0b;color:#000;font-weight:700;font-size:11px;padding:2px 6px;border-radius:4px;margin-top:3px;display:inline-block">🔍 ИЩЕТ КОМАНДУ</span>' : ''}
        </td>
        <td class="cell-center"><span class="players-pill">👥 ${players} чел.</span></td>
        <td class="cell-captain"><b>${escapeHtml(b.captain_name)}</b></td>
        <td class="cell-phone">
          <span class="phone-num">${escapeHtml(rawPhone)}</span>
          ${digits ? `<a href="${waUrl}" target="_blank" class="wa-btn" title="Написать капитану в WhatsApp">💬 WhatsApp</a>` : ''}
        </td>
        <td class="cell-game">${escapeHtml(b.game_title)}</td>
        <td class="cell-date"><b>${escapeHtml(b.game_date)}</b></td>
        <td class="cell-sum">${sum.toLocaleString('ru-RU')} ₸</td>
        <td class="cell-center">${sourceBadge}</td>
        <td class="cell-center">
          ${statusBadge}${rsvpBadge}
          <div style="display:flex;gap:4px;justify-content:center;margin-top:6px;">
            <button type="button" onclick="toggleBookingFlag(${b.id}, 'checkedIn', this)" data-active="${isCheckedIn ? '1' : '0'}" style="border:1px solid ${isCheckedIn ? '#10b981' : 'rgba(255,255,255,0.16)'};background:${isCheckedIn ? 'rgba(16,185,129,0.2)' : 'transparent'};color:${isCheckedIn ? '#34d399' : '#9ca3af'};border-radius:6px;padding:3px 7px;font-size:11px;font-weight:700;cursor:pointer;" title="Отметить прибытие команды">${isCheckedIn ? '✓ В зале' : 'Ждём'}</button>
            <button type="button" onclick="toggleBookingFlag(${b.id}, 'paid', this)" data-active="${isPaid ? '1' : '0'}" style="border:1px solid ${isPaid ? '#f59e0b' : 'rgba(255,255,255,0.16)'};background:${isPaid ? 'rgba(245,158,11,0.2)' : 'transparent'};color:${isPaid ? '#fbbf24' : '#9ca3af'};border-radius:6px;padding:3px 7px;font-size:11px;font-weight:700;cursor:pointer;" title="Отметить оплату">${isPaid ? '💵 Опл.' : 'Не опл.'}</button>
          </div>
        </td>
        <td class="cell-center" style="white-space:nowrap;">
          <button type="button" onclick="openEditBookingModal(${b.id})" class="del-btn" style="margin-right:4px;" title="Редактировать бронь">✏️</button>
          <button type="button" onclick="deleteBooking(${b.id})" class="del-btn" title="Удалить бронь">🗑️</button>
        </td>
      </tr>
    `;
  }).join('\n');

  return `<!DOCTYPE html>
<html lang="ru">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
  <title>ACTION Киноквиз — Панель бронирований</title>

  <!-- PWA & Mobile Web App Meta -->
  <meta name="mobile-web-app-capable" content="yes">
  <meta name="apple-mobile-web-app-capable" content="yes">
  <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
  <meta name="apple-mobile-web-app-title" content="Киноквиз">
  <meta name="theme-color" content="#f59e0b">
  <link rel="manifest" href="/manifest.json">
  <link rel="icon" href="/icon.svg" type="image/svg+xml">

  <style>
    :root {
      --bg: #0b0914;
      --card-bg: #151126;
      --card-border: #2c244d;
      --accent: #f59e0b;
      --accent-hover: #d97706;
      --text: #f3f4f6;
      --muted: #9ca3af;
      --border: #231c3d;
      --success: #10b981;
      --error: #ef4444;
      --excel: #107c41;
      --excel-hover: #0b5c30;
      --csv: #2563eb;
      --csv-hover: #1d4ed8;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; }
    body {
      background-color: var(--bg);
      color: var(--text);
      min-height: 100vh;
      padding: 24px 16px;
      display: flex;
      flex-direction: column;
      align-items: center;
    }
    .wrapper {
      max-width: 1240px;
      width: 100%;
      display: flex;
      flex-direction: column;
      gap: 20px;
    }
    .header-card {
      background: var(--card-bg);
      border: 1px solid var(--card-border);
      border-radius: 16px;
      padding: 20px 24px;
      display: flex;
      justify-content: space-between;
      align-items: center;
      flex-wrap: wrap;
      gap: 16px;
    }
    .logo-title {
      font-size: 26px;
      font-weight: 800;
      color: var(--accent);
      letter-spacing: 0.5px;
    }
    .logo-sub {
      font-size: 13.5px;
      color: var(--muted);
      margin-top: 3px;
    }
    .status-badge {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      padding: 8px 18px;
      border-radius: 9999px;
      font-size: 13.5px;
      font-weight: 700;
    }
    .status-connected {
      background: rgba(16, 185, 129, 0.15);
      color: var(--success);
      border: 1px solid rgba(16, 185, 129, 0.4);
    }
    .status-waiting {
      background: rgba(245, 158, 11, 0.15);
      color: var(--accent);
      border: 1px solid rgba(245, 158, 11, 0.4);
    }
    .metrics-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
      gap: 16px;
    }
    .metric-card {
      background: var(--card-bg);
      border: 1px solid var(--card-border);
      border-radius: 14px;
      padding: 18px 20px;
      display: flex;
      align-items: center;
      gap: 16px;
    }
    .metric-icon {
      font-size: 32px;
      background: rgba(255,255,255,0.03);
      padding: 10px;
      border-radius: 12px;
      border: 1px solid var(--border);
    }
    .metric-val {
      font-size: 24px;
      font-weight: 800;
      color: var(--text);
    }
    .metric-lbl {
      font-size: 12.5px;
      color: var(--muted);
      margin-top: 3px;
    }
    .qr-card-compact {
      background: var(--card-bg);
      border: 1px solid var(--accent);
      border-radius: 16px;
      padding: 20px 24px;
      display: flex;
      align-items: center;
      justify-content: space-around;
      flex-wrap: wrap;
      gap: 24px;
    }
    .qr-box {
      background: #ffffff;
      padding: 10px;
      border-radius: 12px;
      display: inline-block;
    }
    .qr-box img {
      display: block;
      width: 170px;
      height: 170px;
    }
    .qr-info {
      max-width: 500px;
      font-size: 13.5px;
      line-height: 1.6;
      color: var(--muted);
    }
    .qr-info h4 {
      color: var(--accent);
      font-size: 16px;
      margin-bottom: 8px;
    }
    .qr-info ol { margin-left: 20px; margin-top: 6px; }

    /* Capacity Progress Section */
    .archive-section {
      background: var(--card-bg);
      border: 1px solid var(--card-border);
      border-radius: 16px;
      padding: 20px 24px;
      display: flex;
      flex-direction: column;
      gap: 14px;
    }
    .capacity-section {
      background: var(--card-bg);
      border: 1px solid var(--card-border);
      border-radius: 16px;
      padding: 20px 24px;
      display: flex;
      flex-direction: column;
      gap: 14px;
    }
    .section-title {
      font-size: 14px;
      font-weight: 700;
      color: var(--muted);
      text-transform: uppercase;
      letter-spacing: 0.5px;
    }
    .capacity-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(320px, 1fr));
      gap: 16px;
    }
    .capacity-game-card {
      background: rgba(255,255,255,0.02);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 16px 18px;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .capacity-card-header {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      gap: 12px;
    }
    .capacity-game-info {
      display: flex;
      flex-direction: column;
      gap: 3px;
    }
    .capacity-game-badge {
      font-size: 11px;
      font-weight: 700;
      color: var(--accent);
      text-transform: uppercase;
      letter-spacing: 0.5px;
    }
    .capacity-game-title {
      font-size: 15px;
      font-weight: 700;
      color: var(--text);
    }
    .capacity-pct-badge {
      font-size: 13px;
      font-weight: 800;
      padding: 3px 8px;
      border-radius: 8px;
      background: rgba(245, 158, 11, 0.15);
      color: var(--accent);
      border: 1px solid rgba(245, 158, 11, 0.3);
      white-space: nowrap;
    }
    .capacity-card-meta {
      font-size: 12.5px;
      color: var(--muted);
      display: flex;
      flex-wrap: wrap;
      gap: 12px;
    }
    .capacity-track {
      background: rgba(255,255,255,0.06);
      height: 10px;
      border-radius: 999px;
      overflow: hidden;
    }
    .capacity-fill {
      height: 100%;
      border-radius: 999px;
      transition: width 0.4s ease;
    }
    .capacity-card-footer {
      font-size: 12.5px;
      color: var(--muted);
      display: flex;
      justify-content: space-between;
      align-items: center;
      flex-wrap: wrap;
      gap: 8px;
    }
    .text-success { color: #10b981; }
    .text-danger { color: #ef4444; }

    /* Dedicated Export & Actions Section */
    .export-section {
      background: var(--card-bg);
      border: 1px solid var(--card-border);
      border-radius: 16px;
      padding: 20px 24px;
      display: flex;
      flex-direction: column;
      gap: 14px;
    }
    .export-header {
      font-size: 14px;
      font-weight: 700;
      color: var(--muted);
      text-transform: uppercase;
      letter-spacing: 0.5px;
    }
    .export-buttons-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
      gap: 16px;
    }
    .export-action-btn {
      display: flex;
      align-items: center;
      gap: 16px;
      padding: 16px 20px;
      border-radius: 12px;
      text-decoration: none;
      cursor: pointer;
      border: none;
      transition: all 0.2s ease;
      color: #fff;
    }
    .export-action-btn:hover {
      transform: translateY(-2px);
      box-shadow: 0 8px 20px rgba(0,0,0,0.3);
    }
    .btn-excel-card {
      background: linear-gradient(135deg, #107c41, #0b5c30);
      border: 1px solid #15803d;
    }
    .btn-csv-card {
      background: linear-gradient(135deg, #2563eb, #1d4ed8);
      border: 1px solid #1e40af;
    }
    .btn-add-card {
      background: linear-gradient(135deg, #f59e0b, #d97706);
      border: 1px solid #b45309;
      color: #0b0914;
    }
    .btn-add-card .btn-title-main { color: #0b0914; }
    .btn-add-card .btn-desc-sub { color: #451a03; }
    .btn-add-card .btn-icon-large { background: rgba(0,0,0,0.12); color: #0b0914; }
    .btn-sync-card {
      background: linear-gradient(135deg, #374151, #1f2937);
      border: 1px solid #4b5563;
    }
    .btn-icon-large {
      font-size: 26px;
      background: rgba(255,255,255,0.15);
      width: 48px;
      height: 48px;
      border-radius: 10px;
      display: flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
    }
    .btn-content {
      display: flex;
      flex-direction: column;
      text-align: left;
    }
    .btn-title-main {
      font-size: 15.5px;
      font-weight: 700;
    }
    .btn-desc-sub {
      font-size: 12px;
      opacity: 0.85;
      margin-top: 3px;
    }

    /* Filter Pills Bar */
    .filter-pills-bar {
      display: flex;
      gap: 10px;
      overflow-x: auto;
      padding-bottom: 4px;
      flex-wrap: wrap;
    }
    .filter-pill {
      background: var(--card-bg);
      border: 1px solid var(--border);
      color: var(--muted);
      padding: 10px 18px;
      border-radius: 999px;
      font-size: 13.5px;
      font-weight: 600;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 8px;
      transition: all 0.2s ease;
      white-space: nowrap;
    }
    .filter-pill:hover {
      border-color: var(--accent);
      color: var(--text);
    }
    .filter-pill.active {
      background: var(--accent);
      border-color: var(--accent);
      color: #0b0914;
      font-weight: 700;
      box-shadow: 0 4px 14px rgba(245, 158, 11, 0.3);
    }
    .pill-badge {
      background: rgba(0,0,0,0.2);
      padding: 2px 8px;
      border-radius: 12px;
      font-size: 11.5px;
    }
    .filter-pill.active .pill-badge {
      background: rgba(0,0,0,0.25);
      color: #0b0914;
      font-weight: 800;
    }

    /* Table Toolbar */
    .table-toolbar-card {
      background: var(--card-bg);
      border: 1px solid var(--card-border);
      border-radius: 14px;
      padding: 14px 20px;
      display: flex;
      justify-content: space-between;
      align-items: center;
      flex-wrap: wrap;
      gap: 12px;
    }
    .search-input {
      background: rgba(255,255,255,0.04);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 12px 18px;
      color: var(--text);
      font-size: 14px;
      width: 380px;
      max-width: 100%;
      outline: none;
      transition: border 0.2s;
    }
    .search-input:focus {
      border-color: var(--accent);
    }
    .search-counter {
      color: var(--muted);
      font-size: 13.5px;
      font-weight: 600;
    }

    /* Bookings Table */
    .table-card {
      background: var(--card-bg);
      border: 1px solid var(--card-border);
      border-radius: 16px;
      overflow: hidden;
      box-shadow: 0 10px 30px rgba(0,0,0,0.4);
    }
    .table-responsive {
      overflow-x: auto;
      width: 100%;
    }
    table {
      width: 100%;
      border-collapse: collapse;
      text-align: left;
      font-size: 13.5px;
    }
    thead th {
      background: linear-gradient(135deg, #f59e0b 0%, #d97706 100%);
      color: #000000;
      font-weight: 800;
      font-size: 12.5px;
      text-transform: uppercase;
      letter-spacing: 0.5px;
      padding: 15px 16px;
      border: none;
      white-space: nowrap;
    }
    tbody td {
      padding: 14px 16px;
      border-bottom: 1px solid rgba(255,255,255,0.04);
      vertical-align: middle;
    }
    tbody tr:nth-child(even) {
      background: rgba(255,255,255,0.015);
    }
    tbody tr:hover {
      background: rgba(245, 158, 11, 0.05);
    }
    tfoot td {
      background: rgba(255,255,255,0.04);
      padding: 16px;
      font-weight: 800;
      font-size: 14px;
      color: var(--text);
      border-top: 2px solid var(--border);
    }
    .cell-center { text-align: center; }
    .text-muted { color: var(--muted); }
    .cell-date { white-space: nowrap; color: var(--muted); font-size: 12.5px; }
    .cell-team { color: var(--text); font-size: 14px; }
    .team-name { color: #fff; font-weight: 700; }
    .cell-captain { font-weight: 600; color: #e5e7eb; }
    .cell-game { color: var(--accent); font-weight: 600; }
    .cell-sum { font-weight: 800; color: #fbbf24; font-size: 14px; white-space: nowrap; }
    .players-pill {
      background: rgba(245, 158, 11, 0.15);
      color: var(--accent);
      padding: 5px 12px;
      border-radius: 12px;
      font-weight: 700;
      font-size: 12.5px;
      display: inline-block;
      white-space: nowrap;
    }
    .cell-phone {
      white-space: nowrap;
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .phone-num {
      font-family: monospace;
      font-size: 13px;
    }
    .wa-btn {
      background: #25d366;
      color: #fff;
      padding: 4px 10px;
      border-radius: 6px;
      text-decoration: none;
      font-size: 11.5px;
      font-weight: 700;
      display: inline-flex;
      align-items: center;
      gap: 4px;
      transition: background 0.2s;
    }
    .wa-btn:hover { background: #1ebd5b; }
    .del-btn {
      background: transparent;
      border: none;
      cursor: pointer;
      font-size: 16px;
      opacity: 0.6;
      transition: opacity 0.2s, transform 0.2s;
    }
    .del-btn:hover {
      opacity: 1;
      transform: scale(1.2);
    }
    .badge {
      display: inline-block;
      padding: 5px 12px;
      border-radius: 8px;
      font-size: 12px;
      font-weight: 700;
      white-space: nowrap;
    }
    .badge-blue { background: rgba(59, 130, 246, 0.15); color: #60a5fa; border: 1px solid rgba(59, 130, 246, 0.3); }
    .badge-green { background: rgba(16, 185, 129, 0.15); color: #34d399; border: 1px solid rgba(16, 185, 129, 0.3); }
    .badge-emerald { background: rgba(16, 185, 129, 0.2); color: #10b981; border: 1px solid rgba(16, 185, 129, 0.4); }
    .badge-red { background: rgba(239, 68, 68, 0.15); color: #f87171; }
    .empty-state {
      padding: 50px 20px;
      text-align: center;
      color: var(--muted);
      font-size: 14.5px;
    }

    /* Modal Dialog */
    .modal-backdrop {
      position: fixed;
      top: 0;
      left: 0;
      width: 100vw;
      height: 100vh;
      background: rgba(0,0,0,0.75);
      backdrop-filter: blur(4px);
      display: flex;
      align-items: center;
      justify-content: center;
      z-index: 9999;
      padding: 16px;
    }
    .modal-card {
      background: #18132e;
      border: 1px solid var(--accent);
      border-radius: 20px;
      max-width: 540px;
      width: 100%;
      padding: 26px 28px;
      box-shadow: 0 20px 50px rgba(0,0,0,0.6);
      animation: modalIn 0.25s ease-out;
    }
    @keyframes modalIn {
      from { opacity: 0; transform: scale(0.95); }
      to { opacity: 1; transform: scale(1); }
    }
    .modal-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 20px;
      padding-bottom: 12px;
      border-bottom: 1px solid var(--border);
    }
    .modal-title {
      font-size: 18px;
      font-weight: 800;
      color: var(--accent);
    }
    .modal-close {
      background: transparent;
      border: none;
      color: var(--muted);
      font-size: 22px;
      cursor: pointer;
      line-height: 1;
      padding: 4px;
      transition: color 0.2s;
    }
    .modal-close:hover { color: #fff; }
    .form-group {
      display: flex;
      flex-direction: column;
      gap: 6px;
      margin-bottom: 16px;
    }
    .form-row {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 16px;
    }
    @media (max-width: 520px) {
      .form-row { grid-template-columns: 1fr; gap: 0; }
    }
    .form-label {
      font-size: 12.5px;
      font-weight: 600;
      color: var(--muted);
    }
    .form-label .req { color: var(--error); }
    .form-input {
      background: rgba(255,255,255,0.05);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 11px 14px;
      color: #fff;
      font-size: 14px;
      outline: none;
      transition: border-color 0.2s;
    }
    .form-input:focus {
      border-color: var(--accent);
    }
    .form-input option {
      background: #18132e;
      color: #fff;
    }
    .modal-error {
      background: rgba(239, 68, 68, 0.15);
      border: 1px solid var(--error);
      color: #f87171;
      border-radius: 8px;
      padding: 10px 14px;
      font-size: 13px;
      margin-bottom: 16px;
    }
    .modal-actions {
      display: flex;
      justify-content: flex-end;
      gap: 12px;
      margin-top: 24px;
    }
    .btn-cancel {
      background: transparent;
      border: 1px solid var(--border);
      color: var(--muted);
      padding: 10px 18px;
      border-radius: 10px;
      cursor: pointer;
      font-weight: 600;
      font-size: 13.5px;
    }
    .btn-cancel:hover { color: #fff; border-color: var(--muted); }
    .btn-submit {
      background: var(--accent);
      border: none;
      color: #0b0914;
      padding: 10px 22px;
      border-radius: 10px;
      cursor: pointer;
      font-weight: 800;
      font-size: 13.5px;
      transition: background 0.2s, transform 0.1s;
    }
    .btn-submit:hover { background: #d97706; transform: translateY(-1px); }
    .btn-submit:disabled { opacity: 0.5; cursor: not-allowed; }

    .btn-broadcast-card {
      background: linear-gradient(135deg, rgba(236, 72, 153, 0.12), rgba(168, 85, 247, 0.18));
      border: 1px solid rgba(236, 72, 153, 0.35);
    }
    .btn-broadcast-card:hover {
      background: linear-gradient(135deg, rgba(236, 72, 153, 0.22), rgba(168, 85, 247, 0.28));
      border-color: #ec4899;
      transform: translateY(-2px);
      box-shadow: 0 6px 20px rgba(236, 72, 153, 0.25);
    }
    .btn-broadcast-card .btn-title-main { color: #f472b6; }

    .modal-card-lg {
      max-width: 680px;
      width: 95%;
    }
    .type-pill-selector {
      display: flex;
      gap: 8px;
      margin-bottom: 16px;
      background: rgba(0,0,0,0.25);
      padding: 6px;
      border-radius: 12px;
    }
    .type-pill {
      flex: 1;
      text-align: center;
      padding: 9px 12px;
      border-radius: 8px;
      cursor: pointer;
      font-weight: 700;
      font-size: 13px;
      color: var(--muted);
      border: 1px solid transparent;
      transition: all 0.2s ease;
      background: transparent;
    }
    .type-pill:hover {
      color: #fff;
      background: rgba(255,255,255,0.05);
    }
    .type-pill.active {
      background: var(--accent);
      color: #0b0914;
      border-color: var(--accent);
      box-shadow: 0 2px 8px rgba(245, 158, 11, 0.3);
    }
    .preview-box {
      background: #0d0a1a;
      border: 1px solid rgba(255,255,255,0.1);
      border-radius: 10px;
      padding: 14px;
      font-family: monospace;
      font-size: 12.5px;
      line-height: 1.5;
      color: #e2e8f0;
      white-space: pre-wrap;
      max-height: 190px;
      overflow-y: auto;
      margin-top: 8px;
    }
    .queue-status-banner {
      background: rgba(59, 130, 246, 0.12);
      border: 1px solid rgba(59, 130, 246, 0.3);
      border-radius: 8px;
      padding: 10px 14px;
      font-size: 12.5px;
      color: #93c5fd;
      margin-bottom: 16px;
      display: flex;
      align-items: center;
      justify-content: space-between;
    }
    .recipients-list-box {
      background: #0d0a1a;
      border: 1px solid rgba(255,255,255,0.1);
      border-radius: 10px;
      padding: 6px 8px;
      max-height: 165px;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      gap: 3px;
    }
    .recipient-item {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 6px 8px;
      border-radius: 6px;
      background: rgba(255,255,255,0.03);
      border: 1px solid rgba(255,255,255,0.04);
      cursor: pointer;
      font-size: 12.5px;
      transition: background 0.15s;
    }
    .recipient-item:hover {
      background: rgba(255,255,255,0.08);
    }
    .recipient-item input[type="checkbox"] {
      cursor: pointer;
      accent-color: var(--accent);
      width: 15px;
      height: 15px;
      margin: 0;
    }
    .recipient-phone {
      font-family: monospace;
      font-weight: 700;
      color: #38bdf8;
      white-space: nowrap;
    }
    .recipient-team {
      font-weight: 600;
      color: #f8fafc;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      max-width: 170px;
    }
    .recipient-captain {
      color: var(--muted);
      font-size: 11.5px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .recipient-tag {
      margin-left: auto;
      font-size: 10.5px;
      background: rgba(255,255,255,0.08);
      padding: 2px 6px;
      border-radius: 4px;
      color: #cbd5e1;
      white-space: nowrap;
    }
  </style>

  <script>
    function apiFetch(path, options = {}) {
      const cleanOrigin = window.location.protocol + '//' + window.location.host;
      const urlObj = new URL(path, cleanOrigin);
      return fetch(urlObj.toString(), {
        ...options,
        credentials: 'include'
      });
    }

    let currentFilter = 'all';

    async function logoutAdmin() {
      try { await apiFetch('/api/logout', { method: 'POST' }); } catch (e) {}
      window.location.reload();
    }

    async function checkStatusAndQr() {
      try {
        const res = await apiFetch('/api/qr-data');
        const data = await res.json();
        if (data.status === 'connected') {
          const badge = document.getElementById('status-badge');
          if (badge && !badge.classList.contains('status-connected')) {
            window.location.reload();
          }
          return;
        }
        if (data.qrDataUrl) {
          const img = document.getElementById('qr-img');
          if (img && img.src !== data.qrDataUrl) {
            img.src = data.qrDataUrl;
          }
          const box = document.getElementById('qr-box-container');
          if (box) box.style.display = 'block';
        }
      } catch (e) {}
    }

    async function requestFreshQr() {
      const btn = document.getElementById('refresh-btn');
      if (btn) btn.innerText = '⏳ Обновляем...';
      try {
        await apiFetch('/api/restart-auth', { method: 'POST' });
        setTimeout(async () => {
          await checkStatusAndQr();
          if (btn) btn.innerText = '🔄 Получить новый QR-код';
        }, 3000);
      } catch (e) {
        if (btn) btn.innerText = '🔄 Получить новый QR-код';
      }
    }

    async function syncGames() {
      const titleSpan = document.getElementById('sync-btn-title');
      if (titleSpan) titleSpan.innerText = '⏳ Синхронизация...';
      try {
        const res = await apiFetch('/api/sync-games', { method: 'POST' });
        const data = await res.json();
        if (data.ok) {
          alert('✅ Расписание игр успешно синхронизировано с GitHub!\\n\\n' + (data.message || 'Все игры актуальны.'));
          window.location.reload();
        } else {
          alert('⚠️ Ошибка обновления: ' + (data.error || 'Не удалось обновить'));
        }
      } catch (e) {
        alert('⚠️ Ошибка соединения с сервером');
      } finally {
        if (titleSpan) titleSpan.innerText = 'Обновить игры';
      }
    }

    async function toggleBookingFlag(id, field, btn) {
      const nextVal = btn.getAttribute('data-active') !== '1';
      btn.disabled = true;
      try {
        const res = await apiFetch('/api/bookings/update', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id, [field]: nextVal })
        });
        const data = await res.json();
        if (data.ok) {
          window.location.reload();
        } else {
          alert('Ошибка обновления: ' + (data.error || 'не удалось сохранить'));
        }
      } catch (e) {
        alert('Ошибка сети при обновлении статуса');
      } finally {
        btn.disabled = false;
      }
    }

    function openEditBookingModal(id) {
      const row = document.getElementById('booking-row-' + id);
      if (!row) return;
      document.getElementById('eBookingId').value = id;
      document.getElementById('eTeamName').value = row.getAttribute('data-team') || '';
      document.getElementById('eCaptainName').value = row.getAttribute('data-captain') || '';
      document.getElementById('eCaptainPhone').value = row.getAttribute('data-phone') || '+7 ';
      document.getElementById('ePlayersCount').value = row.getAttribute('data-players') || '5';
      document.getElementById('eStatus').value = row.getAttribute('data-status') || 'confirmed';
      document.getElementById('eNotes').value = row.getAttribute('data-notes') || '';
      const errEl = document.getElementById('editModalError');
      if (errEl) errEl.style.display = 'none';
      const modal = document.getElementById('editBookingModal');
      if (modal) modal.style.display = 'flex';
    }

    function closeEditBookingModal() {
      const modal = document.getElementById('editBookingModal');
      if (modal) modal.style.display = 'none';
    }

    async function submitEditBooking(event) {
      event.preventDefault();
      const errEl = document.getElementById('editModalError');
      const btn = document.getElementById('eSubmitBtn');
      if (errEl) errEl.style.display = 'none';
      if (btn) { btn.disabled = true; btn.innerText = '⏳ Сохраняем...'; }
      try {
        const res = await apiFetch('/api/bookings/update', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: Number(document.getElementById('eBookingId').value),
            teamName: document.getElementById('eTeamName').value.trim(),
            captainName: document.getElementById('eCaptainName').value.trim(),
            captainPhone: document.getElementById('eCaptainPhone').value.trim(),
            playersCount: Number(document.getElementById('ePlayersCount').value) || 1,
            status: document.getElementById('eStatus').value,
            notes: document.getElementById('eNotes').value.trim()
          })
        });
        const data = await res.json();
        if (data.ok) {
          closeEditBookingModal();
          window.location.reload();
        } else if (errEl) {
          errEl.innerText = 'Ошибка: ' + (data.error || 'Не удалось сохранить');
          errEl.style.display = 'block';
        }
      } catch (e) {
        if (errEl) { errEl.innerText = 'Ошибка сети при сохранении'; errEl.style.display = 'block'; }
      } finally {
        if (btn) { btn.disabled = false; btn.innerText = '💾 Сохранить изменения'; }
      }
    }

    async function triggerTelegramBackup() {
      const span = document.getElementById('backup-btn-title');
      if (span) span.innerText = '⏳ Отправка...';
      try {
        const res = await apiFetch('/api/ops/backup', { method: 'POST' });
        const data = await res.json();
        if (data.ok) {
          alert('✅ Резервная копия базы SQLite отправлена в Telegram-чат организаторов!');
        } else {
          alert('⚠️ Не удалось отправить бэкап: ' + (data.error || 'проверьте Telegram в .env'));
        }
      } catch (e) {
        alert('⚠️ Ошибка соединения с сервером');
      } finally {
        if (span) span.innerText = 'Бэкап в Telegram';
      }
    }

    async function deleteBooking(id) {
      const row = document.getElementById('booking-row-' + id);
      const teamName = row ? (row.querySelector('.team-name')?.innerText || '#' + id) : '#' + id;
      if (!confirm('Удалить бронь команды «' + teamName + '»?')) return;
      try {
        const res = await apiFetch('/api/bookings/delete?id=' + id, { method: 'POST' });
        const data = await res.json();
        if (data.ok) {
          if (row) {
            row.style.transition = 'all 0.3s ease';
            row.style.opacity = '0';
            row.style.transform = 'scale(0.95)';
            setTimeout(() => {
              row.remove();
              applyFilters();
            }, 300);
          } else {
            window.location.reload();
          }
        } else {
          alert('Ошибка при удалении брони: ' + (data.error || 'Не удалось удалить'));
        }
      } catch (e) {
        console.error('Delete error:', e);
        alert('Ошибка при удалении: ' + (e?.message || e));
      }
    }

    function setGameFilter(game, btnEl) {
      currentFilter = game;
      document.querySelectorAll('.filter-pill').forEach(p => p.classList.remove('active'));
      if (btnEl) btnEl.classList.add('active');
      applyFilters();
    }

    function filterTable() {
      applyFilters();
    }

    function applyFilters() {
      const searchVal = (document.getElementById('searchInput')?.value || '').toLowerCase().trim();
      const rows = document.querySelectorAll('#bookingsTable tbody tr.booking-row');
      let visibleCount = 0;
      let visiblePlayers = 0;
      let visibleSum = 0;

      rows.forEach(r => {
        const rowText = r.innerText.toLowerCase();
        const rowGame = (r.getAttribute('data-game') || '').toLowerCase();
        const players = Number(r.getAttribute('data-players')) || 0;
        const sum = Number(r.getAttribute('data-sum')) || 0;

        const matchesSearch = !searchVal || rowText.includes(searchVal);
        let matchesGame = true;
        if (currentFilter !== 'all') {
          const filterLower = currentFilter.toLowerCase();
          matchesGame = rowGame.includes(filterLower) || filterLower.includes(rowGame);
        }

        const visible = matchesSearch && matchesGame;
        r.style.display = visible ? '' : 'none';

        if (visible) {
          visibleCount++;
          visiblePlayers += players;
          visibleSum += sum;
        }
      });

      const countEl = document.getElementById('search-count');
      if (countEl) countEl.innerText = 'Показано: ' + visibleCount + ' из ' + rows.length;

      const fPlayers = document.getElementById('footer-players');
      if (fPlayers) fPlayers.innerText = '👥 ' + visiblePlayers + ' чел.';

      const fSum = document.getElementById('footer-sum');
      if (fSum) fSum.innerText = visibleSum.toLocaleString('ru-RU') + ' ₸';
    }

    function toggleManualNoTeam(checked) {
      const t = document.getElementById('mTeamName');
      const pl = document.getElementById('mPlayersCount');
      if (checked) {
        if (t) { t.value = 'Ищу команду'; t.disabled = true; }
        if (pl) pl.value = '1';
      } else {
        if (t) { t.value = ''; t.disabled = false; }
        if (pl) pl.value = '5';
      }
    }

    function openBookingModal() {
      const modal = document.getElementById('bookingModal');
      if (modal) {
        modal.style.display = 'flex';
        const t = document.getElementById('mTeamName'); if (t) { t.value = ''; t.disabled = false; }
        const nt = document.getElementById('mNoTeam'); if (nt) nt.checked = false;
        const c = document.getElementById('mCaptainName'); if (c) c.value = '';
        const p = document.getElementById('mCaptainPhone'); if (p) p.value = '+7 ';
        const pl = document.getElementById('mPlayersCount'); if (pl) pl.value = '6';
        const n = document.getElementById('mNotes'); if (n) n.value = '';
        document.getElementById('mTeamName')?.focus();
      }
    }

    function closeBookingModal() {
      const modal = document.getElementById('bookingModal');
      if (modal) modal.style.display = 'none';
      const errEl = document.getElementById('modalError');
      if (errEl) errEl.style.display = 'none';
      const t = document.getElementById('mTeamName'); if (t) { t.value = ''; t.disabled = false; }
      const nt = document.getElementById('mNoTeam'); if (nt) nt.checked = false;
      const c = document.getElementById('mCaptainName'); if (c) c.value = '';
      const p = document.getElementById('mCaptainPhone'); if (p) p.value = '+7 ';
      const pl = document.getElementById('mPlayersCount'); if (pl) pl.value = '6';
      const n = document.getElementById('mNotes'); if (n) n.value = '';
    }

    async function submitBooking(event) {
      event.preventDefault();
      const errEl = document.getElementById('modalError');
      const submitBtn = document.getElementById('mSubmitBtn');
      if (errEl) errEl.style.display = 'none';

      const noTeam = Boolean(document.getElementById('mNoTeam')?.checked);
      let teamName = document.getElementById('mTeamName')?.value.trim();
      const captainName = document.getElementById('mCaptainName')?.value.trim();
      const captainPhone = document.getElementById('mCaptainPhone')?.value.trim();
      let playersCount = parseInt(document.getElementById('mPlayersCount')?.value, 10) || 5;
      if (noTeam) {
        teamName = 'Ищу команду';
        playersCount = 1;
      }
      const gameRaw = document.getElementById('mGameSelect')?.value || '';
      const [gameTitle, gameDate] = gameRaw.split('|');
      let notes = document.getElementById('mNotes')?.value.trim() || '';
      if (noTeam && !notes.includes('ИЩЕТ КОМАНДУ')) {
        notes = ('[ИЩЕТ КОМАНДУ] ' + notes).trim();
      }

      if ((!teamName && !noTeam) || !captainName || !captainPhone) {
        if (errEl) {
          errEl.innerText = 'Пожалуйста, заполните все обязательные поля';
          errEl.style.display = 'block';
        }
        return;
      }

      const pDigits = captainPhone.replace(/\D/g, '');
      if (pDigits.length < 11) {
        if (errEl) {
          errEl.innerText = 'Пожалуйста, введите полный номер WhatsApp (+7 7XX XXX-XX-XX)';
          errEl.style.display = 'block';
        }
        document.getElementById('mCaptainPhone')?.focus();
        return;
      }

      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.innerText = '⏳ Сохранение...';
      }

      try {
        const res = await apiFetch('/api/bookings/create', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            teamName,
            captainName,
            captainPhone,
            playersCount,
            gameTitle,
            gameDate,
            source: 'web',
            status: 'confirmed',
            notes,
            noTeam
          })
        });

        const data = await res.json();
        if (data.ok) {
          alert('✅ Бронь команды «' + teamName + '» успешно добавлена!\\nУведомление отправлено в Telegram.');
          closeBookingModal();
          window.location.reload();
        } else {
          if (errEl) {
            errEl.innerText = 'Ошибка: ' + (data.error || 'Не удалось сохранить бронь');
            errEl.style.display = 'block';
          }
        }
      } catch (err) {
        if (errEl) {
          errEl.innerText = 'Ошибка сети при сохранении';
          errEl.style.display = 'block';
        }
      } finally {
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.innerText = '💾 Зарегистрировать';
        }
      }
    }

    let selectedBcType = 'reschedule';
    let currentRecipients = [];

    function openBroadcastModal() {
      const modal = document.getElementById('broadcastModal');
      if (modal) {
        modal.style.display = 'flex';
        updateBroadcastFields();
        refreshBroadcastQueueStatus();
        loadBroadcastRecipients();
      }
    }

    function closeBroadcastModal() {
      const modal = document.getElementById('broadcastModal');
      if (modal) modal.style.display = 'none';
      const errEl = document.getElementById('bcError');
      if (errEl) errEl.style.display = 'none';
    }

    function setBroadcastType(type, btnEl) {
      selectedBcType = type;
      document.querySelectorAll('.type-pill').forEach(b => b.classList.remove('active'));
      if (btnEl) btnEl.classList.add('active');
      updateBroadcastFields();
    }

    function updateBroadcastFields() {
      const resched = document.getElementById('bcRescheduleFields');
      const cancel = document.getElementById('bcCancelFields');
      const custom = document.getElementById('bcCustomFields');

      if (resched) resched.style.display = selectedBcType === 'reschedule' ? 'block' : 'none';
      if (cancel) cancel.style.display = selectedBcType === 'cancel' ? 'block' : 'none';
      if (custom) {
        custom.style.display = (selectedBcType === 'custom' || selectedBcType === 'freeform') ? 'block' : 'none';
        const lbl = document.getElementById('bcCustomLabel');
        const txt = document.getElementById('bcCustomText');
        if (selectedBcType === 'freeform') {
          if (lbl) lbl.innerHTML = 'Текст сообщения (произвольный текст без рамок) <span class="req">*</span>';
          if (txt) txt.placeholder = 'Введите любой текст... Сообщение уйдет слово в слово. Доступны теги {{captain}}, {{team}}, {{game}}.';
        } else {
          if (lbl) lbl.innerHTML = 'Текст сообщения <span class="req">*</span>';
          if (txt) txt.placeholder = 'Введите текст сообщения для участников...';
        }
      }

      updateBroadcastPreview();
    }

    function onBroadcastTargetChanged() {
      loadBroadcastRecipients();
      updateBroadcastPreview();
    }

    async function loadBroadcastRecipients() {
      const targetVal = document.getElementById('bcTargetSelect')?.value || 'all';
      const listEl = document.getElementById('bcRecipientsList');
      const badgeEl = document.getElementById('bcRecipientsBadge');
      const manualBox = document.getElementById('bcManualInputContainer');
      const searchBox = document.getElementById('bcSearchWrapper');
      const toolbar = document.getElementById('bcToolbarButtons');

      if (targetVal === 'manual') {
        if (listEl) listEl.style.display = 'none';
        if (searchBox) searchBox.style.display = 'none';
        if (toolbar) toolbar.style.display = 'none';
        if (manualBox) manualBox.style.display = 'block';
        if (badgeEl) badgeEl.innerText = '(ручной ввод)';
        onManualPhonesChanged();
        return;
      }

      if (manualBox) manualBox.style.display = 'none';
      if (searchBox) searchBox.style.display = 'block';
      if (toolbar) toolbar.style.display = 'flex';
      if (listEl) {
        listEl.style.display = 'flex';
        listEl.innerHTML = '<div style="color:var(--muted);font-size:12px;padding:12px;text-align:center;">⏳ Загрузка списка номеров...</div>';
      }

      let target = 'all';
      let gameTitle = '';
      let gameDate = '';

      if (targetVal.startsWith('game_')) {
        target = 'game';
        const parts = targetVal.split('|');
        gameTitle = parts[1] || '';
        gameDate = parts[2] || '';
      }

      try {
        const q = new URLSearchParams({ target, gameTitle, gameDate }).toString();
        const res = await apiFetch('/api/broadcast/recipients?' + q);
        const data = await res.json();
        if (data.ok && Array.isArray(data.recipients)) {
          currentRecipients = data.recipients;
          renderRecipientsList();
        } else {
          currentRecipients = [];
          if (listEl) listEl.innerHTML = '<div style="color:var(--muted);font-size:12px;padding:12px;text-align:center;">Получатели не найдены</div>';
        }
      } catch (err) {
        if (listEl) listEl.innerHTML = '<div style="color:#f87171;font-size:12px;padding:12px;text-align:center;">Ошибка загрузки списка номеров</div>';
      }
    }

    function renderRecipientsList() {
      const listEl = document.getElementById('bcRecipientsList');
      const badgeEl = document.getElementById('bcRecipientsBadge');
      const searchVal = (document.getElementById('bcRecipientSearch')?.value || '').toLowerCase().trim();

      if (!listEl) return;

      if (currentRecipients.length === 0) {
        listEl.innerHTML = '<div style="color:var(--muted);font-size:12px;padding:12px;text-align:center;">Нет зарегистрированных контактов для выбранной аудитории</div>';
        if (badgeEl) badgeEl.innerText = '(0 номеров)';
        updateRecipientsSummary(0, 0);
        return;
      }

      const filtered = currentRecipients.filter(r => {
        if (!searchVal) return true;
        const p = (r.phone || '').toLowerCase();
        const t = (r.team || '').toLowerCase();
        const n = (r.name || '').toLowerCase();
        return p.includes(searchVal) || t.includes(searchVal) || n.includes(searchVal);
      });

      if (filtered.length === 0) {
        listEl.innerHTML = '<div style="color:var(--muted);font-size:12px;padding:12px;text-align:center;">Ничего не найдено по фильтру «' + searchVal + '»</div>';
        return;
      }

      listEl.innerHTML = filtered.map(function(r) {
        var safePhone = (r.phone || '').replace(/"/g, '&quot;');
        var safeTeam = (r.team || 'Команда').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        var safeName = (r.name || 'Капитан').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        var safeTag = (r.game ? r.game.slice(0, 22) : 'База').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        return '<label class="recipient-item">' +
          '<input type="checkbox" class="bc-recipient-checkbox" value="' + safePhone + '" checked onchange="onRecipientCheckChanged()">' +
          '<span class="recipient-phone">' + safePhone + '</span>' +
          '<span class="recipient-team">«' + safeTeam + '»</span>' +
          '<span class="recipient-captain">(' + safeName + ')</span>' +
          '<span class="recipient-tag">' + safeTag + '</span>' +
        '</label>';
      }).join('');

      if (badgeEl) badgeEl.innerText = '(' + currentRecipients.length + ' ном.)';
      onRecipientCheckChanged();
    }

    function filterRecipientsDisplay() {
      renderRecipientsList();
    }

    function toggleAllRecipients(checked) {
      const boxes = document.querySelectorAll('.bc-recipient-checkbox');
      boxes.forEach(cb => { cb.checked = checked; });
      onRecipientCheckChanged();
    }

    function onRecipientCheckChanged() {
      const checkedBoxes = document.querySelectorAll('.bc-recipient-checkbox:checked');
      const totalBoxes = document.querySelectorAll('.bc-recipient-checkbox');
      updateRecipientsSummary(checkedBoxes.length, totalBoxes.length);
    }

    function updateRecipientsSummary(selected, total) {
      const selEl = document.getElementById('bcSelectedCount');
      if (selEl) selEl.innerText = selected + ' из ' + total;
      const submitBtn = document.getElementById('bcSubmitBtn');
      if (submitBtn && !submitBtn.disabled) {
        submitBtn.innerText = '🚀 Запустить рассылку (' + selected + ')';
      }
    }

    function onManualPhonesChanged() {
      const text = document.getElementById('bcManualPhones')?.value || '';
      const phones = text.split(/[\\n,;]+/).map(p => p.trim()).filter(Boolean);
      updateRecipientsSummary(phones.length, phones.length);
      const badgeEl = document.getElementById('bcRecipientsBadge');
      if (badgeEl) badgeEl.innerText = '(' + phones.length + ' введено)';
    }

    function updateBroadcastPreview() {
      const previewEl = document.getElementById('bcLivePreview');
      if (!previewEl) return;

      const targetSelect = document.getElementById('bcTargetSelect');
      const selectedOption = targetSelect ? targetSelect.options[targetSelect.selectedIndex] : null;
      let gameName = 'Киномарафон: 100 вопросов';
      let gameDate = '17 ноября';

      if (selectedOption && selectedOption.value.startsWith('game_')) {
        const parts = selectedOption.value.split('|');
        if (parts[1]) gameName = parts[1];
        if (parts[2]) gameDate = parts[2];
      }

      let text = '';
      if (selectedBcType === 'reschedule') {
        const newDate = document.getElementById('bcNewDate')?.value || '20 ноября (среда)';
        const newTime = document.getElementById('bcNewTime')?.value || '19:30';
        const reason = document.getElementById('bcRescheduleReason')?.value || 'Технические работы в зале';
        text = '⚠️ *ACTION КИНОКВИЗ — ПЕРЕНОС ИГРЫ!*\\n\\n' +
          'Приветствуем, Алексей!\\n' +
          'Сообщаем об изменении даты/времени проведения игры *«' + gameName + '»*:\\n\\n' +
          '📅 *Новая дата:* ' + newDate + '\\n' +
          '⏰ *Время сбора:* ' + newTime + '\\n' +
          '📍 *Место:* Караоке-бар «То Место» (пр. Нуркена Абдирова, 5)\\n' +
          '📌 *Причина:* ' + reason + '\\n\\n' +
          'Бронь команды *«ДНК»* (6 чел.) автоматически сохранена за вами!\\n' +
          'Если вашей команде не подходит новое время, просто напишите нам в ответном сообщении.\\n\\n' +
          'Приносим извинения за неудобства и ждём вас на игре! 🎬✨';
      } else if (selectedBcType === 'cancel') {
        const reason = document.getElementById('bcCancelReason')?.value || 'Форс-мажорные обстоятельства площадки';
        text = '❌ *ACTION КИНОКВИЗ — ОТМЕНА ИГРЫ*\\n\\n' +
          'Здравствуйте, Алексей!\\n' +
          'К сожалению, игра *«' + gameName + '»* (' + gameDate + ') отменяется.\\n' +
          '📌 *Причина:* ' + reason + '\\n\\n' +
          'Бронь команды *«ДНК»* аннулирована. Все внесенные предоплаты (если были) будут возвращены в полном объеме.\\n\\n' +
          'Будем искренне рады видеть команду *«ДНК»* на наших следующих играх! Расписание квизов доступно на сайте и в боте.\\n\\n' +
          'Приносим искренние извинения за доставленные неудобства! 🙏🎬';
      } else if (selectedBcType === 'freeform') {
        const freeText = document.getElementById('bcCustomText')?.value || 'Приветствуем! Сообщаем важную информацию о квизе.';
        text = freeText
          .replace(/\{\{\s*captain\s*\}\}/gi, 'Алексей')
          .replace(/\{\{\s*team\s*\}\}/gi, 'ДНК')
          .replace(/\{\{\s*game\s*\}\}/gi, gameName)
          .replace(/\{\{\s*date\s*\}\}/gi, gameDate);
      } else {
        const customText = document.getElementById('bcCustomText')?.value || 'Напоминаем, что сбор команд начинается за 30 минут до старта! Ждём вас в баре «То Место».';
        text = '📢 *ACTION КИНОКВИЗ — ВАЖНОЕ СООБЩЕНИЕ*\\n\\n' +
          'Здравствуйте, Алексей (команда *«ДНК»*)!\\n\\n' +
          customText + '\\n\\n' +
          '📍 Караоке-бар «То Место», пр. Нуркена Абдирова, 5\\n' +
          'Организаторы ACTION Киноквиз Караганда 🎬';
      }

      previewEl.innerText = text;
    }

    async function refreshBroadcastQueueStatus() {
      try {
        const res = await apiFetch('/api/broadcast/status');
        const data = await res.json();
        if (data.ok && data.status) {
          const s = data.status;
          const statusEl = document.getElementById('bcQueueStatusText');
          if (statusEl) {
            statusEl.innerText = 'Очередь: ' + s.queueLength + ' | Отправлено: ' + s.sentCount + ' | Ошибок: ' + s.failedCount + ' | Пропущено: ' + s.skippedCount;
          }
        }
      } catch (e) {}
    }

    async function submitBroadcast(event) {
      event.preventDefault();
      const errEl = document.getElementById('bcError');
      const submitBtn = document.getElementById('bcSubmitBtn');
      if (errEl) errEl.style.display = 'none';

      const targetVal = document.getElementById('bcTargetSelect')?.value || 'all';
      let target = 'all';
      let gameTitle = '';
      let gameDate = '';
      let selectedPhones = null;
      let manualRecipients = null;

      if (targetVal === 'manual') {
        target = 'manual';
        const rawPhones = document.getElementById('bcManualPhones')?.value || '';
        const lines = rawPhones.split(/[\\n,;]+/).map(p => p.trim()).filter(Boolean);
        if (lines.length === 0) {
          alert('Пожалуйста, введите хотя бы один номер телефона для рассылки.');
          return;
        }
        manualRecipients = lines.map(p => ({ phone: p, name: 'Участник', team: 'Команда' }));
      } else {
        if (targetVal.startsWith('game_')) {
          target = 'game';
          const parts = targetVal.split('|');
          gameTitle = parts[1] || '';
          gameDate = parts[2] || '';
        }

        const checkedBoxes = document.querySelectorAll('.bc-recipient-checkbox:checked');
        if (checkedBoxes.length === 0) {
          alert('Пожалуйста, отметьте галочками хотя бы один номер в списке для отправки.');
          return;
        }
        selectedPhones = Array.from(checkedBoxes).map(cb => cb.value);
      }

      const countToSend = target === 'manual' ? (manualRecipients ? manualRecipients.length : 0) : (selectedPhones ? selectedPhones.length : 0);
      const targetDesc = target === 'manual' ? 'на указанные вручную номера' : (target === 'game' ? 'командам игры «' + gameTitle + '»' : 'контактам из базы');

      if (!confirm('Вы действительно хотите запустить рассылку в WhatsApp (' + targetDesc + ')?\\n\\n👥 Будет отправлено: ' + countToSend + ' номеров\\n⚡ Защита от бана: FIFO-очередь с интервалом 3–7 сек.')) {
        return;
      }

      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.innerText = '⏳ Запуск...';
      }

      const newDate = document.getElementById('bcNewDate')?.value || '';
      const newTime = document.getElementById('bcNewTime')?.value || '19:30';
      const reason = (selectedBcType === 'reschedule' ? document.getElementById('bcRescheduleReason')?.value : document.getElementById('bcCancelReason')?.value) || '';
      const customText = document.getElementById('bcCustomText')?.value || '';

      try {
        const res = await apiFetch('/api/broadcast/send', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            type: selectedBcType,
            target,
            gameTitle,
            gameDate,
            newDate,
            newTime,
            reason,
            customText,
            overrideTemplate: selectedBcType === 'freeform' ? customText : null,
            selectedPhones,
            manualRecipients
          })
        });

        const data = await res.json();
        if (data.ok) {
          alert('✅ Рассылка успешно поставлена в очередь!\\n\\n👥 Получателей: ' + (data.queuedCount || 0) + '\\n🆔 ID пакета: ' + (data.batchId || 'N/A') + '\\n\\nСообщения отправляются с интервалом 3–7 секунд для защиты от бана.');
          closeBroadcastModal();
        } else {
          if (errEl) {
            errEl.innerText = 'Ошибка: ' + (data.error || 'Не удалось запустить рассылку');
            errEl.style.display = 'block';
          }
        }
      } catch (err) {
        if (errEl) {
          errEl.innerText = 'Ошибка сети при запуске рассылки';
          errEl.style.display = 'block';
        }
      } finally {
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.innerText = '🚀 Запустить рассылку (' + countToSend + ')';
        }
      }
    }

    function formatKazakhPhoneValue(val) {
      let digits = String(val || '').replace(/\D/g, '');
      if (digits.length === 11 && digits.startsWith('8')) {
        digits = '7' + digits.slice(1);
      } else if (digits.length === 10) {
        digits = '7' + digits;
      } else if (!digits.startsWith('7')) {
        digits = '7' + digits;
      }
      digits = digits.slice(0, 11);

      let formatted = '+7';
      if (digits.length > 1) {
        formatted += ' (' + digits.slice(1, Math.min(4, digits.length));
        if (digits.length >= 4) {
          formatted += ') ' + digits.slice(4, Math.min(7, digits.length));
          if (digits.length >= 7) {
            formatted += '-' + digits.slice(7, Math.min(9, digits.length));
            if (digits.length >= 9) {
              formatted += '-' + digits.slice(9, 11);
            }
          }
        }
      }
      return formatted;
    }

    function attachPhoneMask(el) {
      if (!el) return;
      if (!el.value || !el.value.startsWith('+7')) {
        el.value = '+7 ';
      }

      el.addEventListener('focus', () => {
        if (!el.value || el.value.trim() === '+7' || !el.value.startsWith('+7')) {
          el.value = '+7 ';
        }
      });

      el.addEventListener('keydown', (e) => {
        if ((e.key === 'Backspace' || e.key === 'Delete') && el.selectionStart <= 3 && el.selectionEnd <= 3) {
          e.preventDefault();
        }
      });

      el.addEventListener('input', () => {
        const raw = el.value;
        const digits = raw.replace(/\D/g, '');
        if (digits.length === 0) {
          el.value = '+7 ';
          return;
        }
        el.value = formatKazakhPhoneValue(raw);
      });

      el.addEventListener('blur', () => {
        if (el.value.trim() === '+7' || el.value.trim() === '+7 (') {
          el.value = '+7 ';
        }
      });
    }

    document.addEventListener('DOMContentLoaded', () => {
      attachPhoneMask(document.getElementById('mCaptainPhone'));
    });
    setTimeout(() => attachPhoneMask(document.getElementById('mCaptainPhone')), 50);

    setInterval(checkStatusAndQr, 4000);
  </script>
</head>
<body>
  <div class="wrapper">
    <!-- Header -->
    <div class="header-card">
      <div>
        <div class="logo-title">🎬 ACTION Киноквиз</div>
        <div class="logo-sub">Панель управления бронированиями и WhatsApp Бот • г. Караганда</div>
      </div>
      <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;justify-content:flex-end;">
        ${
          isConnected
            ? `<div id="status-badge" class="status-badge status-connected"><span>●</span> Бот онлайн: +${botPhone || 'WhatsApp'}</div>`
            : `<div id="status-badge" class="status-badge status-waiting"><span>●</span> Ожидание привязки WhatsApp</div>`
        }
        <button type="button" onclick="logoutAdmin()" style="background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.14);color:#cbd5e1;padding:7px 12px;border-radius:8px;font-size:12px;font-weight:600;cursor:pointer;" title="Выйти из панели">Выйти</button>
      </div>
    </div>

    <!-- QR block (if waiting) -->
    ${
      !isConnected
        ? `
      <div class="qr-card-compact">
        <div style="text-align: center;">
          <div id="qr-box-container">
            <div class="qr-box">
              <img id="qr-img" src="${qrDataUrl || ''}" alt="WhatsApp QR">
            </div>
          </div>
          <button id="refresh-btn" onclick="requestFreshQr()" class="btn-sync-card" style="margin-top: 10px; font-size: 12px; padding: 6px 14px; border-radius: 6px; cursor: pointer; color: #fff;">🔄 Новый QR-код</button>
        </div>
        <div class="qr-info">
          <h4>📲 Привязка номера WhatsApp</h4>
          <p>Отсканируйте этот QR-код прямо с телефона организатора:</p>
          <ol>
            <li>Откройте <b>WhatsApp</b> на телефоне.</li>
            <li>Зайдите в <b>Настройки</b> ➔ <b>Связанные устройства</b>.</li>
            <li>Нажмите <b>Привязка устройства</b> и наведите камеру на QR-код.</li>
          </ol>
        </div>
      </div>
      `
        : ''
    }

    <!-- Metrics Grid -->
    <div class="metrics-grid">
      <div class="metric-card">
        <div class="metric-icon">🎯</div>
        <div>
          <div class="metric-val">${bookings.length}</div>
          <div class="metric-lbl">Команд зарегистрировано</div>
        </div>
      </div>
      <div class="metric-card">
        <div class="metric-icon">👥</div>
        <div>
          <div class="metric-val">${totalPlayers}</div>
          <div class="metric-lbl">Участников (в зале: <b>${checkedInPlayers}</b>)</div>
        </div>
      </div>
      <div class="metric-card">
        <div class="metric-icon">💰</div>
        <div>
          <div class="metric-val">${totalRevenue.toLocaleString('ru-RU')} ₸</div>
          <div class="metric-lbl">Оплачено: <b style="color:#34d399">${paidRevenue.toLocaleString('ru-RU')} ₸</b></div>
        </div>
      </div>
      <div class="metric-card">
        <div class="metric-icon">📱</div>
        <div>
          <div class="metric-val">${contactsCount}</div>
          <div class="metric-lbl">Капитанов в базе</div>
        </div>
      </div>
    </div>

    <!-- Capacity Progress Bars for Active Games -->
    <div class="capacity-section">
      <div class="section-title">📊 Заполняемость зала («То Место», макс ${venueCapacity} мест)</div>
      <div class="capacity-grid">
        ${capacityCardsHtml || '<div class="text-muted">Нет активных игр в расписании</div>'}
      </div>
    </div>

    <!-- Actions & Export Buttons Section -->
    <div class="export-section">
      <div class="export-header">📥 Действия и выгрузка</div>
      <div class="export-buttons-grid">
        <button onclick="openBookingModal()" class="export-action-btn btn-add-card">
          <div class="btn-icon-large">➕</div>
          <div class="btn-content">
            <span class="btn-title-main">Добавить бронь</span>
            <span class="btn-desc-sub">Быстрая регистрация команды</span>
          </div>
        </button>

        <button onclick="openBroadcastModal()" class="export-action-btn btn-broadcast-card">
          <div class="btn-icon-large">📢</div>
          <div class="btn-content">
            <span class="btn-title-main">Срочная рассылка</span>
            <span class="btn-desc-sub">Перенос, отмена, объявления</span>
          </div>
        </button>

        <a href="/api/export/excel" class="export-action-btn btn-excel-card" download target="_blank">
          <div class="btn-icon-large">📊</div>
          <div class="btn-content">
            <span class="btn-title-main">Скачать в Excel (.xlsx)</span>
            <span class="btn-desc-sub">Официальный формат для телефона и ПК</span>
          </div>
        </a>

        <a href="/api/export/csv" class="export-action-btn btn-csv-card" download target="_blank">
          <div class="btn-icon-large">📄</div>
          <div class="btn-content">
            <span class="btn-title-main">Скачать в CSV (.csv)</span>
            <span class="btn-desc-sub">Таблица с разделителями UTF-8</span>
          </div>
        </a>

        <button id="sync-btn" onclick="syncGames()" class="export-action-btn btn-sync-card">
          <div class="btn-icon-large">🔄</div>
          <div class="btn-content">
            <span id="sync-btn-title" class="btn-title-main">Обновить игры</span>
            <span class="btn-desc-sub">Синхронизация расписания с GitHub</span>
          </div>
        </button>

        <button id="backup-btn" onclick="triggerTelegramBackup()" class="export-action-btn btn-csv-card">
          <div class="btn-icon-large">💾</div>
          <div class="btn-content">
            <span id="backup-btn-title" class="btn-title-main">Бэкап в Telegram</span>
            <span class="btn-desc-sub">Отправить копию базы SQLite в чат</span>
          </div>
        </button>
      </div>
    </div>

    <!-- Filter Pills for Bookings Table -->
    <div class="filter-pills-bar">
      <button class="filter-pill active" onclick="setGameFilter('all', this)">
        🌟 Все игры <span class="pill-badge">${bookings.length}</span>
      </button>
      ${activeGames.map((game) => {
        const matchingCount = bookings.filter(b => {
          const gTitle = (b.game_title || '').toLowerCase();
          const target = (game.title || '').toLowerCase();
          return gTitle.includes(target) || target.includes(gTitle) || (game.dateStr && gTitle.includes(game.dateStr.toLowerCase()));
        }).length;
        const shortTitle = game.title.length > 28 ? game.title.slice(0, 26) + '…' : game.title;
        return `
          <button class="filter-pill" onclick="setGameFilter('${escapeHtml(game.title)}', this)">
            🎬 ${escapeHtml(shortTitle)} (${escapeHtml(game.dateStr)}) <span class="pill-badge">${matchingCount}</span>
          </button>
        `;
      }).join('\n')}
    </div>

    <!-- Table Toolbar: Search & Counter -->
    <div class="table-toolbar-card">
      <input type="text" id="searchInput" class="search-input" placeholder="🔍 Быстрый поиск по команде, капитану, телефону..." oninput="filterTable()">
      <div id="search-count" class="search-counter">Показано: ${bookings.length} из ${bookings.length}</div>
    </div>

    <!-- Bookings Table -->
    <div class="table-card">
      <div class="table-responsive">
        <table id="bookingsTable">
          <thead>
            <tr>
              <th class="cell-center" style="width: 45px;">№</th>
              <th>Дата заявки</th>
              <th>Команда</th>
              <th class="cell-center">Игроков</th>
              <th>Капитан</th>
              <th>Телефон</th>
              <th>Игра</th>
              <th>Дата игры</th>
              <th>К оплате</th>
              <th class="cell-center">Источник</th>
              <th class="cell-center">Статус / Чек-ин</th>
              <th class="cell-center" style="width: 84px;">Действия</th>
            </tr>
          </thead>
          <tbody>
            ${
              tableRows ||
              '<tr><td colspan="12" class="empty-state">Броней пока нет. Они появятся здесь сразу при регистрации с сайта или из WhatsApp!</td></tr>'
            }
          </tbody>
          <tfoot>
            <tr>
              <td colspan="3" style="text-align: right; color: var(--accent);">ИТОГО (показано):</td>
              <td class="cell-center" style="color: var(--accent);"><span id="footer-players">👥 ${totalPlayers} чел.</span></td>
              <td colspan="4"></td>
              <td style="color: #fbbf24; font-size: 15px;"><span id="footer-sum">${totalRevenue.toLocaleString('ru-RU')} ₸</span></td>
              <td colspan="3"></td>
            </tr>
          </tfoot>
        </table>
      </div>
    </div>

    <!-- Games Archive & History Section -->
    <div class="archive-section" id="archiveSection" style="margin-top: 10px;">
      <div class="section-title">📜 Архив и история всех игр (Сезон 02)</div>

      <div class="metrics-grid" style="margin-top: 4px; margin-bottom: 6px;">
        <div class="metric-card">
          <div class="metric-icon">🏆</div>
          <div>
            <div class="metric-val">${archiveData.stats.completedGames} игр</div>
            <div class="metric-lbl">Проведено в Сезоне 02 (+${archiveData.stats.upcomingGames} в анонсе)</div>
          </div>
        </div>
        <div class="metric-card">
          <div class="metric-icon">👥</div>
          <div>
            <div class="metric-val">${archiveData.stats.totalPlayers} чел.</div>
            <div class="metric-lbl">Всего участников (в ср. ${archiveData.stats.avgPlayersPerGame} чел./игра)</div>
          </div>
        </div>
        <div class="metric-card">
          <div class="metric-icon">💰</div>
          <div>
            <div class="metric-val">${archiveData.stats.totalRevenue.toLocaleString('ru-RU')} ₸</div>
            <div class="metric-lbl">Общий сбор (в ср. ${archiveData.stats.avgRevenuePerGame.toLocaleString('ru-RU')} ₸/игра)</div>
          </div>
        </div>
        <div class="metric-card">
          <div class="metric-icon">📍</div>
          <div>
            <div class="metric-val">«То Место»</div>
            <div class="metric-lbl">Основная площадка проведения</div>
          </div>
        </div>
      </div>

      <div class="table-card">
        <div class="table-responsive">
          <table>
            <thead>
              <tr>
                <th class="cell-center" style="width: 40px;">№</th>
                <th>Дата</th>
                <th>Игра / Тема</th>
                <th class="cell-center">Статус</th>
                <th class="cell-center">Команд</th>
                <th class="cell-center">Игроков</th>
                <th>Касса / Сбор</th>
                <th>Призёры / Победители</th>
              </tr>
            </thead>
            <tbody>
              ${archiveRowsHtml}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  </div>

  <!-- Modal for Fast Manual Booking -->
  <div id="bookingModal" class="modal-backdrop" style="display: none;" onclick="if(event.target === this) closeBookingModal()">
    <div class="modal-card">
      <div class="modal-header">
        <div class="modal-title">➕ Быстрая регистрация команды</div>
        <button type="button" class="modal-close" onclick="closeBookingModal()">✕</button>
      </div>
      <form id="manualBookingForm" onsubmit="submitBooking(event)">
        <div class="form-group">
          <label class="form-label">Название команды <span class="req">*</span></label>
          <input type="text" id="mTeamName" class="form-input" required placeholder="Например: Акацуки, Томас Шелби">
        </div>
        <div class="form-group" style="margin-top:-6px;margin-bottom:12px;background:rgba(255,255,255,0.03);padding:8px 12px;border-radius:8px;border:1px solid rgba(255,255,255,0.06);display:flex;align-items:center;gap:8px;">
          <input type="checkbox" id="mNoTeam" style="width:16px;height:16px;cursor:pointer;accent-color:#f59e0b;" onchange="toggleManualNoTeam(this.checked)">
          <label for="mNoTeam" style="margin:0;font-size:12.5px;cursor:pointer;color:var(--text);font-weight:normal;">🙋 Игрок без команды (ищет команду / подобрать состав)</label>
        </div>
        <div class="form-row">
          <div class="form-group">
            <label class="form-label">Имя капитана / игрока <span class="req">*</span></label>
            <input type="text" id="mCaptainName" class="form-input" required placeholder="Имя капитана или игрока">
          </div>
          <div class="form-group">
            <label class="form-label">Телефон (WhatsApp) <span class="req">*</span></label>
            <input type="tel" id="mCaptainPhone" class="form-input" required value="+7 " placeholder="+7 (701) 186-31-90" maxlength="18">
          </div>
        </div>
        <div class="form-row">
          <div class="form-group">
            <label class="form-label">Кол-во участников <span class="req">*</span></label>
            <select id="mPlayersCount" class="form-input">
              <option value="2">👥 2 человека</option>
              <option value="3">👥 3 человека</option>
              <option value="4">👥 4 человека</option>
              <option value="5" selected>👥 5 человек (стандарт)</option>
              <option value="6">👥 6 человек</option>
              <option value="7">👥 7 человек</option>
              <option value="8">👥 8 человек</option>
              <option value="9">👥 9 человек</option>
              <option value="10">👥 10 человек</option>
            </select>
          </div>
          <div class="form-group">
            <label class="form-label">Игра <span class="req">*</span></label>
            <select id="mGameSelect" class="form-input">
              ${activeGames.map((g) => `<option value="${escapeHtml(g.title)}|${escapeHtml(g.dateStr)}">${escapeHtml(g.title)} (${escapeHtml(g.dateStr)})</option>`).join('\n')}
            </select>
          </div>
        </div>
        <div class="form-group">
          <label class="form-label">Примечание / пожелания (необязательно)</label>
          <input type="text" id="mNotes" class="form-input" placeholder="Например: стол у сцены, день рождения">
        </div>
        <div id="modalError" class="modal-error" style="display: none;"></div>
        <div class="modal-actions">
          <button type="button" class="btn-cancel" onclick="closeBookingModal()">Отмена</button>
          <button type="submit" id="mSubmitBtn" class="btn-submit">💾 Зарегистрировать</button>
        </div>
      </form>
    </div>
  </div>

  <!-- Modal for Urgent Broadcast -->
  <div id="broadcastModal" class="modal-backdrop" style="display: none;" onclick="if(event.target === this) closeBroadcastModal()">
    <div class="modal-card modal-card-lg">
      <div class="modal-header">
        <div class="modal-title">📢 Срочная рассылка в WhatsApp</div>
        <button type="button" class="modal-close" onclick="closeBroadcastModal()">✕</button>
      </div>

      <div class="queue-status-banner">
        <div>
          <span>🛡️ <b>Защита от бана:</b> Очередь FIFO с задержкой 3–7 сек + симуляция набора текста</span>
          <div id="bcQueueStatusText" style="font-size: 11.5px; opacity: 0.85; margin-top: 2px;">Очередь: 0 | Отправлено: 0</div>
        </div>
        <button type="button" onclick="refreshBroadcastQueueStatus()" class="btn-cancel" style="padding: 4px 10px; font-size: 11.5px;">🔄</button>
      </div>

      <div id="bcError" class="modal-error" style="display: none;"></div>

      <form id="broadcastForm" onsubmit="submitBroadcast(event)">
        <div class="form-group">
          <label class="form-label">Тип рассылки <span class="req">*</span></label>
          <div class="type-pill-selector">
            <button type="button" class="type-pill active" onclick="setBroadcastType('reschedule', this)">⚠️ Перенос игры</button>
            <button type="button" class="type-pill" onclick="setBroadcastType('cancel', this)">❌ Отмена игры</button>
            <button type="button" class="type-pill" onclick="setBroadcastType('custom', this)">📢 Объявление</button>
            <button type="button" class="type-pill" onclick="setBroadcastType('freeform', this)">💬 Свой текст</button>
          </div>
        </div>

        <div class="form-group">
          <label class="form-label">Целевая аудитория (кому отправлять) <span class="req">*</span></label>
          <select id="bcTargetSelect" class="form-input" onchange="onBroadcastTargetChanged()">
            ${activeGames.map((game, i) => {
              const count = bookings.filter(b => b.status !== 'cancelled' && (b.game_title || '').includes(game.title)).length;
              return `<option value="game_${i}|${escapeHtml(game.title)}|${escapeHtml(game.dateStr)}">🎯 Записанные на: ${escapeHtml(game.title)} (${escapeHtml(game.dateStr)}) — ${count} ком.</option>`;
            }).join('\n')}
            <option value="all">👥 Все подписанные контакты из базы (${contactsCount} капитанов)</option>
            <option value="manual">✍️ Ввести свои номера вручную</option>
          </select>
          <div class="form-help">При переносе или отмене рекомендуется выбирать только зарегистрированных на эту игру!</div>
        </div>

        <!-- Recipients & Phone Numbers Viewer Block -->
        <div class="form-group" id="bcRecipientsBox" style="margin-top: -4px;">
          <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px;">
            <label class="form-label" style="margin: 0;">
              📱 Список номеров для отправки:
              <span id="bcRecipientsBadge" style="color: var(--accent); font-weight: 700;">(загрузка...)</span>
            </label>
            <div id="bcToolbarButtons" style="display: flex; gap: 6px;">
              <button type="button" class="btn-cancel" style="padding: 3px 8px; font-size: 11px;" onclick="toggleAllRecipients(true)">✓ Выбрать все</button>
              <button type="button" class="btn-cancel" style="padding: 3px 8px; font-size: 11px;" onclick="toggleAllRecipients(false)">✗ Снять все</button>
            </div>
          </div>

          <div id="bcSearchWrapper" style="margin-bottom: 6px;">
            <input type="text" id="bcRecipientSearch" class="form-input" style="padding: 7px 11px; font-size: 12px; width: 100%; box-sizing: border-box;" placeholder="🔍 Поиск в списке (по номеру, названию команды или имени)..." oninput="filterRecipientsDisplay()">
          </div>

          <div id="bcRecipientsList" class="recipients-list-box">
            <!-- Dynamic recipient items rendered here -->
          </div>

          <div id="bcManualInputContainer" style="display: none; margin-top: 6px;">
            <textarea id="bcManualPhones" class="form-input" rows="3" placeholder="+7 701 123 45 67, +7 702 987 65 43 (введите номера через запятую или с новой строки)" oninput="onManualPhonesChanged()"></textarea>
            <div class="form-help">Номера будут добавлены в очередь рассылки с защитой от бана (интервал 3–7 сек).</div>
          </div>

          <div id="bcRecipientsSummary" style="font-size: 12px; color: var(--muted); margin-top: 5px; display: flex; justify-content: space-between;">
            <span>Выбрано получателей: <b id="bcSelectedCount" style="color: #38bdf8;">0</b></span>
          </div>
        </div>

        <!-- Fields for Reschedule -->
        <div id="bcRescheduleFields">
          <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 12px;">
            <div class="form-group">
              <label class="form-label">Новая дата <span class="req">*</span></label>
              <input type="text" id="bcNewDate" class="form-input" placeholder="Например: 20 ноября (среда)" oninput="updateBroadcastPreview()">
            </div>
            <div class="form-group">
              <label class="form-label">Новое время</label>
              <input type="text" id="bcNewTime" class="form-input" value="19:30" placeholder="19:30" oninput="updateBroadcastPreview()">
            </div>
          </div>
          <div class="form-group">
            <label class="form-label">Причина переноса</label>
            <input type="text" id="bcRescheduleReason" class="form-input" placeholder="Например: Технические работы в зале" oninput="updateBroadcastPreview()">
          </div>
        </div>

        <!-- Fields for Cancellation -->
        <div id="bcCancelFields" style="display: none;">
          <div class="form-group">
            <label class="form-label">Причина отмены</label>
            <input type="text" id="bcCancelReason" class="form-input" placeholder="Например: Форс-мажорные обстоятельства площадки" oninput="updateBroadcastPreview()">
          </div>
        </div>

        <!-- Fields for Custom Announcement -->
        <div id="bcCustomFields" style="display: none;">
          <div class="form-group">
            <label id="bcCustomLabel" class="form-label">Текст сообщения <span class="req">*</span></label>
            <textarea id="bcCustomText" class="form-input" rows="4" placeholder="Введите текст сообщения для участников..." oninput="updateBroadcastPreview()"></textarea>
          </div>
        </div>

        <!-- Live Preview -->
        <div class="form-group" style="margin-top: 14px;">
          <label class="form-label">👁️ Превью отправляемого сообщения в WhatsApp:</label>
          <div id="bcLivePreview" class="preview-box"></div>
          <div class="form-help">Переменные <code>{{captain}}</code>, <code>{{team}}</code>, <code>{{game}}</code> подставляются индивидуально для каждого получателя.</div>
        </div>

        <div class="modal-actions">
          <button type="button" class="btn-cancel" onclick="closeBroadcastModal()">Отмена</button>
          <button type="submit" id="bcSubmitBtn" class="btn-submit">🚀 Запустить рассылку</button>
        </div>
      </form>
    </div>
  </div>
  <!-- Modal for Editing Existing Booking -->
  <div id="editBookingModal" class="modal-backdrop" style="display: none;" onclick="if(event.target === this) closeEditBookingModal()">
    <div class="modal-card">
      <div class="modal-header">
        <div class="modal-title">✏️ Редактировать бронь</div>
        <button type="button" class="modal-close" onclick="closeEditBookingModal()">✕</button>
      </div>
      <form id="editBookingForm" onsubmit="submitEditBooking(event)">
        <input type="hidden" id="eBookingId">
        <div class="form-group">
          <label class="form-label">Название команды <span class="req">*</span></label>
          <input type="text" id="eTeamName" class="form-input" required>
        </div>
        <div class="form-row">
          <div class="form-group">
            <label class="form-label">Капитан <span class="req">*</span></label>
            <input type="text" id="eCaptainName" class="form-input" required>
          </div>
          <div class="form-group">
            <label class="form-label">Телефон <span class="req">*</span></label>
            <input type="tel" id="eCaptainPhone" class="form-input" required>
          </div>
        </div>
        <div class="form-row">
          <div class="form-group">
            <label class="form-label">Кол-во игроков <span class="req">*</span></label>
            <input type="number" id="ePlayersCount" class="form-input" min="1" max="30" required>
          </div>
          <div class="form-group">
            <label class="form-label">Статус</label>
            <select id="eStatus" class="form-input">
              <option value="confirmed">✅ Подтверждена</option>
              <option value="waitlist">⏳ Лист ожидания</option>
              <option value="cancelled">❌ Отменена</option>
            </select>
          </div>
        </div>
        <div class="form-group">
          <label class="form-label">Примечание</label>
          <input type="text" id="eNotes" class="form-input">
        </div>
        <div id="editModalError" class="modal-error" style="display: none;"></div>
        <div class="modal-actions">
          <button type="button" class="btn-cancel" onclick="closeEditBookingModal()">Отмена</button>
          <button type="submit" id="eSubmitBtn" class="btn-submit">💾 Сохранить изменения</button>
        </div>
      </form>
    </div>
  </div>
</body>
</html>`;
}
