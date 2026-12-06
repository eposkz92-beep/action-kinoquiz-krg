/**
 * src/broadcast/scheduler.js
 * Tuesday Game-Day Scheduler for ACTION Kinoquiz WhatsApp Bot
 *
 * Implements:
 * - Automated game-day reminder cron: Tuesday 12:00 (Asia/Almaty) via node-cron
 * - Tonight's game matching from active games catalog
 * - Confirmed bookings filtering (status = 'confirmed') from SQLite
 * - Captain deduplication (only 1 reminder per unique phone number)
 * - Broadcast enqueueing with personalized reminder template
 * - Manual on-demand execution (runNow) with custom date for instant offline testing
 * - Orderly cancellation (stop)
 */
import { normalizePhone } from '../db/database.js';
import { phoneToJid } from './broadcaster.js';
import { escapeHtml, cleanPhoneForWa } from '../telegram/notifier.js';

const RU_MONTHS = [
  'января', 'февраля', 'марта', 'апреля', 'мая', 'июня',
  'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'
];

/**
 * Standard game-day reminder message template with quick RSVP (+/-).
 */
export const DEFAULT_REMINDER_TEMPLATE =
  'Привет, {{captain}}! Напоминаем, что сегодня в {{time}} состоится киноквиз «{{game}}». ' +
  'Ждём команду «{{team}}» в баре «То Место» (пр. Нуркена Абдирова, 5). До встречи! 🎬\n\n' +
  'Подтвердите, пожалуйста, участие: ответьте *+* если будете, или *-* если планы изменились.';

/**
 * Parses a short WhatsApp RSVP reply to a Tuesday game-day reminder.
 * Strict mode matches unambiguous +/- and attendance phrases; loose mode also accepts "да/нет/ок"
 * when a game-day reminder was recently sent.
 * @param {string} text
 * @param {{ allowLoose?: boolean }} [options]
 * @returns {'yes'|'no'|null}
 */
export function parseRsvpReply(text, { allowLoose = false } = {}) {
  const clean = String(text || '').trim().toLowerCase().replace(/[.!,?]+$/g, '').trim();
  if (!clean || clean.length > 24) return null;

  const strictYes = new Set(['+', '++', 'будем', 'мы будем', 'идем', 'идём', 'придем', 'придём', 'подтверждаю', 'подтверждаем']);
  const strictNo = new Set(['-', '--', 'не придем', 'не придём', 'не будем', 'не сможем', 'отменяем']);
  if (strictYes.has(clean)) return 'yes';
  if (strictNo.has(clean)) return 'no';

  if (allowLoose) {
    const looseYes = new Set(['да', 'ок', 'ok', 'окей', 'хорошо', 'конечно', 'ага']);
    const looseNo = new Set(['нет', 'отмена', 'пас']);
    if (looseYes.has(clean)) return 'yes';
    if (looseNo.has(clean)) return 'no';
  }
  return null;
}

/**
 * Builds the Tuesday 17:00 organizer pre-game summary HTML for Telegram.
 */
export function buildPreGameSummary({ db, activeGames = [], config = {}, date = new Date() }) {
  const tz = config.timezone || 'Asia/Almaty';
  const venueCapacity = Number(config.quiz?.venueCapacity) || 60;
  const dateInfo = getAlmatyDateInfo(date, tz);
  const game = findTonightGame(activeGames, dateInfo);
  if (!game) return null;

  const allBookings = db.bookings.list({ limit: 1000 }) || [];
  const targetLower = String(game.title || '').toLowerCase().trim();
  const gameBookings = allBookings.filter((b) => {
    const bt = String(b.game_title || '').toLowerCase().trim();
    return bt && targetLower && (bt.includes(targetLower) || targetLower.includes(bt));
  });

  const confirmed = gameBookings.filter((b) => !b.status || b.status === 'confirmed');
  const waitlist = gameBookings.filter((b) => b.status === 'waitlist');
  const cancelled = gameBookings.filter((b) => b.status === 'cancelled');

  const totalPlayers = confirmed.reduce((s, b) => s + (Number(b.players_count) || 0), 0);
  const seatsLeft = Math.max(0, venueCapacity - totalPlayers);
  const rsvpYes = confirmed.filter((b) => b.rsvp_status === 'yes').length;
  const rsvpPending = confirmed.filter((b) => !b.rsvp_status || b.rsvp_status === 'pending').length;
  const soloPlayers = confirmed.filter((b) =>
    (b.notes && b.notes.includes('ИЩЕТ КОМАНДУ')) ||
    String(b.team_name || '').toLowerCase().includes('ищу команду')
  );

  const lines = [
    `🎬 <b>СВОДКА ПЕРЕД ИГРОЙ (17:00)</b>`,
    '',
    `🎯 <b>Игра:</b> ${escapeHtml(game.title)}`,
    `📅 <b>Дата:</b> ${escapeHtml(game.dateStr || dateInfo.dateStrRu)} в ${escapeHtml(game.timeStr || '19:30')}`,
    '',
    `👥 <b>Команд:</b> ${confirmed.length} (игроков: <b>${totalPlayers}</b> / ${venueCapacity})`,
    `🪑 <b>Свободно мест:</b> ${seatsLeft > 0 ? `<b>${seatsLeft}</b>` : '<b>0 (полный зал!)</b>'}`,
    `📋 <b>Явка по напоминанию:</b> ✅ ${rsvpYes} подтв. | ⏳ ${rsvpPending} ждут | ❌ ${cancelled.length} отм.`
  ];

  if (soloPlayers.length > 0) {
    lines.push('', `🙋‍♂️ <b>Игроки без команды (${soloPlayers.length}) — нужно рассадить:</b>`);
    for (const sp of soloPlayers) {
      const wa = cleanPhoneForWa(sp.captain_phone);
      const link = wa ? `<a href="https://wa.me/${wa}">${escapeHtml(sp.captain_phone)}</a>` : escapeHtml(sp.captain_phone);
      lines.push(`• <b>${escapeHtml(sp.captain_name)}</b> — ${link}`);
    }
  }

  if (waitlist.length > 0) {
    lines.push('', `⏳ <b>Лист ожидания (${waitlist.length}):</b>`);
    for (const w of waitlist) {
      lines.push(`• «${escapeHtml(w.team_name)}» (${w.players_count} чел., ${escapeHtml(w.captain_name)})`);
    }
  }

  lines.push('', '📊 Актуальный Excel-файл со списком всех команд прикреплён ниже.');

  return {
    game,
    html: lines.join('\n'),
    confirmedCount: confirmed.length,
    totalPlayers,
    seatsLeft,
    soloPlayersCount: soloPlayers.length,
    waitlistCount: waitlist.length
  };
}

/**
 * Calculates calendar details in the Karaganda/Almaty timezone (Asia/Almaty, UTC+5).
 *
 * @param {Date|string|number} [date=new Date()]
 * @param {string} [timezone='Asia/Almaty']
 * @returns {Object} { year, month, day, weekday, isTuesday, dateStrRu, isoDateStr }
 */
export function getAlmatyDateInfo(date = new Date(), timezone = 'Asia/Almaty') {
  const d = date instanceof Date ? date : new Date(date);

  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    weekday: 'short'
  }).formatToParts(d);

  const partMap = {};
  for (const p of parts) {
    partMap[p.type] = p.value;
  }

  const year = parseInt(partMap.year, 10);
  const month = parseInt(partMap.month, 10);
  const day = parseInt(partMap.day, 10);
  const weekday = partMap.weekday; // 'Tue', 'Wed', etc.

  const isTuesday = weekday === 'Tue';
  const monthRu = RU_MONTHS[month - 1] || '';
  const dateStrRu = `${day} ${monthRu}`;
  const isoDateStr = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;

  return {
    year,
    month,
    day,
    weekday,
    isTuesday,
    dateStrRu,
    isoDateStr
  };
}

/**
 * Finds the game scheduled for tonight among the active games list.
 *
 * @param {Array<Object>} games - Array of active games from gameLoader
 * @param {Object} dateInfo - Date metadata from getAlmatyDateInfo
 * @returns {Object|null} Matching game info or null
 */
export function findTonightGame(games = [], dateInfo) {
  if (!Array.isArray(games) || games.length === 0) return null;

  const targetRu = (dateInfo?.dateStrRu || '').toLowerCase();
  const targetIso = (dateInfo?.isoDateStr || '').toLowerCase();
  const ruMatchParts = targetRu.match(/^(\d{1,2})\s+([а-яё]+)$/i);
  // Word/non-digit boundary prevents "8 декабря" from matching "18 декабря" or "28 декабря".
  const targetRuRegex = ruMatchParts
    ? new RegExp(`(?:^|\\D)0?${ruMatchParts[1]}\\s+${ruMatchParts[2]}`, 'i')
    : null;

  // 1. Direct date match in dateStr or rawOptionValue
  for (const game of games) {
    const dStr = (game.dateStr || '').toLowerCase();
    const rawVal = (game.rawOptionValue || '').toLowerCase();
    const ruMatched = targetRuRegex
      ? (targetRuRegex.test(dStr) || targetRuRegex.test(rawVal))
      : Boolean(targetRu && (dStr.includes(targetRu) || rawVal.includes(targetRu)));
    if (
      ruMatched ||
      (targetIso && (dStr.includes(targetIso) || rawVal.includes(targetIso)))
    ) {
      return game;
    }
  }

  // 2. Tuesday game match if today is Tuesday
  if (dateInfo?.isTuesday) {
    const tuesdayGame = games.find(
      (g) => g.dayName === 'ВТ' || g.status === 'Ближайшая игра' || g.status === 'ОТКРЫТА ЗАПИСЬ'
    );
    if (tuesdayGame) return tuesdayGame;
  }

  // 3. Fallback to first available game
  return games[0] || null;
}

/**
 * Retrieves confirmed bookings for a given game from the database.
 * Filters out cancelled or invalid bookings.
 *
 * @param {Object} db - Database instance
 * @param {Object} game - Game metadata object
 * @returns {Array<Object>} Confirmed bookings
 */
export function getTonightBookings(db, game) {
  if (!db?.bookings || !game) return [];
  const list = db.bookings.list({
    gameTitle: game.title,
    status: 'confirmed',
    limit: 500
  });
  return list.filter((b) => !b.status || b.status === 'confirmed');
}

/**
 * Initializes the Tuesday Game-Day Scheduler.
 *
 * @param {Object} options
 * @param {Object} options.db - SQLite database instance
 * @param {Function} options.getActiveGames - Game catalog loader function
 * @param {Object} options.broadcaster - Broadcaster instance with .enqueue()
 * @param {string} [options.cronExpr='0 12 * * 2'] - Cron expression (Tuesday 12:00)
 * @param {string} [options.timezone='Asia/Almaty'] - Timezone
 * @param {string} [options.reminderTemplate] - Custom reminder message template
 * @param {string} [options.parentDir] - Root directory for gameLoader
 * @param {Object} [options.cronModule] - Optional injectable node-cron module
 * @param {Object} [options.logger] - Optional logger
 * @returns {Promise<{ task: Object|null, runNow: Function, stop: Function }>}
 */
export async function initGameDayScheduler(options = {}) {
  const {
    db,
    getActiveGames,
    broadcaster,
    cronExpr = '0 12 * * 2',
    timezone = 'Asia/Almaty',
    reminderTemplate = DEFAULT_REMINDER_TEMPLATE,
    parentDir,
    cronModule = null,
    logger = null
  } = options;

  /**
   * Runs the game-day reminder workflow on demand.
   *
   * @param {Date|string|number} [customDate=new Date()]
   * @param {Object} [runOptions={}]
   * @param {boolean} [runOptions.force=false] - Ignore Tuesday check
   * @param {boolean} [runOptions.ignoreDayCheck=false] - Ignore Tuesday check
   * @param {Object} [runOptions.targetGame] - Explicit game override
   * @returns {Promise<Object>} Execution summary
   */
  async function runNow(customDate = new Date(), runOptions = {}) {
    const dateInfo = getAlmatyDateInfo(customDate, timezone);

    // Guard: Only run automatically on Tuesdays unless forced
    if (!runOptions.force && !dateInfo.isTuesday && !runOptions.ignoreDayCheck) {
      if (logger?.info) {
        logger.info('Scheduler: Current day is not Tuesday, skipping reminder execution.');
      }
      return { success: true, reason: 'not_tuesday', queuedCount: 0 };
    }

    const games = typeof getActiveGames === 'function' ? getActiveGames(parentDir) : [];
    if (!games || games.length === 0) {
      if (logger?.info) {
        logger.info('Scheduler: No active games found in catalog.');
      }
      return { success: true, reason: 'no_games_found', queuedCount: 0 };
    }

    const tonightGame = runOptions.targetGame || findTonightGame(games, dateInfo);
    if (!tonightGame) {
      if (logger?.info) {
        logger.info('Scheduler: No active game found for tonight.');
      }
      return { success: true, reason: 'no_game_tonight', queuedCount: 0 };
    }

    const confirmedBookings = getTonightBookings(db, tonightGame);
    if (confirmedBookings.length === 0) {
      if (logger?.info) {
        logger.info({ game: tonightGame.title }, 'Scheduler: No confirmed bookings for tonight.');
      }
      return {
        success: true,
        reason: 'no_confirmed_bookings',
        game: tonightGame,
        queuedCount: 0
      };
    }

    // Deduplicate by canonical WhatsApp JID so captains receive only 1 reminder
    const uniqueCaptains = new Map();
    for (const b of confirmedBookings) {
      const phoneKey = phoneToJid(b.captain_phone) || normalizePhone(b.captain_phone);
      if (phoneKey && !uniqueCaptains.has(phoneKey)) {
        uniqueCaptains.set(phoneKey, b);
      }
    }

    const recipients = Array.from(uniqueCaptains.values()).map((b) => ({
      phone: b.captain_phone,
      name: b.captain_name,
      team: b.team_name,
      params: {
        captain: b.captain_name,
        team: b.team_name,
        game: tonightGame.title,
        date: tonightGame.dateStr,
        time: tonightGame.timeStr || '19:30',
        players: b.players_count
      }
    }));

    let enqueueResult = { queuedCount: 0 };
    if (broadcaster && typeof broadcaster.enqueue === 'function') {
      enqueueResult = await broadcaster.enqueue({
        campaign: 'game_day_reminder_tuesday',
        recipients,
        messageTemplate: reminderTemplate,
        params: {
          game: tonightGame.title,
          date: tonightGame.dateStr,
          time: tonightGame.timeStr || '19:30'
        }
      });
    }

    return {
      success: true,
      game: tonightGame,
      bookingsCount: confirmedBookings.length,
      uniqueCaptainsCount: uniqueCaptains.size,
      queuedCount: enqueueResult.queuedCount ?? recipients.length
    };
  }

  // Load cron module (injectable or dynamic import)
  let cron = cronModule;
  if (!cron) {
    try {
      cron = (await import('node-cron')).default;
    } catch {
      if (logger?.warn) {
        logger.warn('node-cron module not available; running in on-demand mode');
      }
    }
  }

  let task = null;
  if (cron && typeof cron.schedule === 'function') {
    try {
      task = cron.schedule(
        cronExpr,
        async () => {
          try {
            await runNow(new Date());
          } catch (cronErr) {
            if (logger?.error) {
              logger.error({ err: cronErr }, 'Cron execution error');
            }
          }
        },
        { timezone }
      );
    } catch (schedErr) {
      if (logger?.error) {
        logger.error({ err: schedErr }, 'Failed to schedule cron');
      }
    }
  }

  function stop() {
    if (task && typeof task.stop === 'function') {
      task.stop();
    }
  }

  return {
    task,
    runNow,
    stop
  };
}

export default {
  initGameDayScheduler,
  getAlmatyDateInfo,
  findTonightGame,
  getTonightBookings,
  parseRsvpReply,
  buildPreGameSummary,
  DEFAULT_REMINDER_TEMPLATE
};
