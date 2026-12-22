import json
import os
import shutil
import sys
import tempfile
import unittest
from datetime import datetime, timezone, timedelta
from unittest import mock

# Ensure scripts/ is importable
REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
sys.path.insert(0, os.path.join(REPO_ROOT, "scripts"))

import sync_instagram as sync  # noqa: E402


MINIMAL_INDEX_HTML = """<!doctype html>
<html lang="ru">
<head>
<script type="application/ld+json">
{
  "@context": "https://schema.org",
  "@graph": [
    {
      "@type": "Event",
      "name": "ACTION Киноквиз — Старое название",
      "startDate": "2026-12-01T19:30:00+05:00",
      "image": "https://action-kinoquiz-krg.web.app/assets/images/logo.png",
      "description": "Старое описание",
      "offers": {"@type": "Offer", "price": "3000", "priceCurrency": "KZT"}
    }
  ]
}
</script>
</head>
<body>
  <div class="poster-wrap">
    <!-- AUTOSYNC:HERO_POSTER_START -->
    <div class="poster">old</div>
    <!-- AUTOSYNC:HERO_POSTER_END -->
  </div>
  <section id="schedule">
    <div class="sec-head">
      <!-- AUTOSYNC:SCHEDULE_HEAD_START -->
      <h2>Афиша декабря</h2>
      <p>Старый подзаголовок</p>
      <!-- AUTOSYNC:SCHEDULE_HEAD_END -->
    </div>
    <div class="games" id="games">
      <!-- AUTOSYNC:GAMES_START -->
      <article class="game featured" data-category="season">
        <div class="game-top"><strong>ВТ, 22 ДЕКАБРЯ · 19:30</strong><span>Открыта запись</span></div>
        <div class="game-thumb"><img src="assets/images/art-dec22-s02e07.jpg" alt="Афиша"></div>
        <div class="game-body">
          <h3>Сезон 02 · Эпизод 07</h3>
          <div class="game-meta-line">Седьмая игра второго сезона [S02 E07]</div>
          <div class="game-info">
            <span>19:30 (Вторник)</span><span>Бар «То Место»</span><span>2–10 игроков</span><span>3 000 ₸ / чел.</span>
          </div>
          <p class="game-desc">Предфинальный эпизод второго сезона.</p>
          <button class="btn full" type="button" data-game="Сезон 02 · Эпизод 07 (22.12 в 19:30)">Забронировать стол →</button>
        </div>
      </article>
      <!-- AUTOSYNC:GAMES_END -->
    </div>
    <div>
      <!-- AUTOSYNC:SCHEDULE_LINK_START -->
      <a class="btn outline" href="https://www.instagram.com/action_kinoquiz_krg/">Расписание в Instagram ↗</a>
      <!-- AUTOSYNC:SCHEDULE_LINK_END -->
    </div>
  </section>
  <table><tbody>
    <!-- AUTOSYNC:STANDINGS_START -->
    <tr><td>old</td></tr>
    <!-- AUTOSYNC:STANDINGS_END -->
  </tbody></table>
  <div class="editorial-duo">
    <!-- AUTOSYNC:EDITORIAL_START -->
    <a class="editorial-frame" href="#">old editorial</a>
    <!-- AUTOSYNC:EDITORIAL_END -->
  </div>
  <div id="results">
    <!-- AUTOSYNC:RESULTS_START -->
        <article class="result-card">
          <div class="result-img-wrap">
            <span class="result-badge">07 ноября · Сезон 02 Эпизод 04</span>
            <img src="assets/images/result-20261107-OldCode1-0.jpg" alt="Итоги 4 игры: Halloween Vibes 🎃" width="960" height="720" loading="lazy">
          </div>
          <div class="result-body">
            <h3>Итоги 4 игры: Halloween Vibes 🎃</h3>
            <div class="result-podium">
              <div><span>1 место:</span> <b>ДНК</b></div>
              <div><span>2 место:</span> <b>Heavy Mental</b></div>
              <div><span>3 место:</span> <b>Неудержимые Белки</b></div>
            </div>
            <a class="btn subtle full" href="https://www.instagram.com/action_kinoquiz_krg/p/OldCode1/" target="_blank" rel="noopener">
              Смотреть фотоотчёт ↗
            </a>
          </div>
        </article>
    <!-- AUTOSYNC:RESULTS_END -->
  </div>
  <div class="gallery">
    <!-- AUTOSYNC:GALLERY_START -->
    <a class="gal-card" href="#">old gallery</a>
    <!-- AUTOSYNC:GALLERY_END -->
  </div>
  <select id="game">
    <!-- AUTOSYNC:SELECT_GAMES_START -->
    <option value="old">old</option>
    <!-- AUTOSYNC:SELECT_GAMES_END -->
  </select>
</body>
</html>
"""


class TestDateAndTextParsing(unittest.TestCase):
    def test_parse_game_date_parts_formats_and_rollover(self):
        dec_now = datetime(2026, 12, 21, 15, 0, tzinfo=sync.KRG_TZ)
        self.assertEqual(sync.parse_game_date_parts("22 декабря", dec_now), (2026, 12, 22))
        self.assertEqual(sync.parse_game_date_parts("05 января", dec_now), (2027, 1, 5))
        self.assertEqual(sync.parse_game_date_parts("12.01", dec_now), (2027, 1, 12))
        self.assertEqual(sync.parse_game_date_parts("2027-02-09", dec_now), (2027, 2, 9))
        self.assertEqual(sync.parse_game_date_parts("19.01.2027", dec_now), (2027, 1, 19))
        self.assertIsNone(sync.parse_game_date_parts("31 февраля", dec_now))
        self.assertIsNone(sync.parse_game_date_parts("скоро", dec_now))

        jan_now = datetime(2027, 1, 5, 12, 0, tzinfo=sync.KRG_TZ)
        self.assertEqual(sync.parse_game_date_parts("29 декабря", jan_now), (2026, 12, 29))

    def test_extract_price_and_season(self):
        self.assertEqual(sync.extract_price("💰 Взнос 3500 тг с игрока"), "3 500 ₸")
        self.assertEqual(sync.extract_price("Стоимость: 4 000 ₸"), "4 000 ₸")
        self.assertEqual(sync.extract_price("Без цены"), sync.DEFAULT_PRICE)

        self.assertEqual(sync.extract_season_label("Открываем Сезон 3! S03 E01"), "Сезон 03")
        self.assertEqual(sync.extract_season_label("Новая игра s02e08"), "Сезон 02")
        self.assertEqual(sync.extract_season_label("Просто квиз", default="Сезон 03"), "Сезон 03")

    def test_classify_post(self):
        self.assertEqual(sync.classify_post("Расписание на январь!\n05 января — ..."), "SCHEDULE_SUMMARY")
        self.assertEqual(sync.classify_post("Афиша на февраль"), "SCHEDULE_SUMMARY")
        self.assertEqual(sync.classify_post("Итоги S02E07\n🥇 ДНК\n🥈 Heavy Mental"), "RESULTS")
        self.assertEqual(sync.classify_post("Сезонная таблица после 7 игр"), "STANDINGS")
        self.assertEqual(sync.classify_post("Турнирная таблица Сезона 03"), "STANDINGS")
        self.assertEqual(sync.classify_post("🎬 Сезон 03 Эпизод 01\n⏱️ 12 января | 19:30"), "ANNOUNCEMENT")
        self.assertEqual(sync.classify_post("Поздравляем с праздником!"), "OTHER")


class TestParsers(unittest.TestCase):
    def setUp(self):
        self.tmp_dir = tempfile.mkdtemp(prefix="kq_test_")
        self.now_krg = datetime(2026, 12, 21, 15, 0, tzinfo=sync.KRG_TZ)

    def tearDown(self):
        shutil.rmtree(self.tmp_dir, ignore_errors=True)

    def test_parse_schedule_summary_multiformat_january(self):
        item = {
            "code": "JanSched123",
            "date_utc": datetime(2026, 12, 20, 10, 0, tzinfo=timezone.utc),
            "caption": (
                "Расписание на январь 🎬 Сезон 03!\n"
                "05 января (вт) — S03 E01 Открытие третьего сезона\n"
                "12.01 — Вселенная Marvel 20:00\n"
                "19 января: Культовые Аниме\n"
                "Стоимость: 3 500 ₸"
            ),
            "display_uri": "",
        }
        games = sync.parse_schedule_summary_item(item, self.tmp_dir, "UA", self.now_krg)
        self.assertEqual(len(games), 3)
        self.assertEqual(games[0]["date_key"], "2027-01-05")
        self.assertEqual(games[0]["title"], "Сезон 03 · Эпизод 01")
        self.assertEqual(games[0]["season"], "Сезон 03")
        self.assertEqual(games[0]["price"], "3 500 ₸")
        # Non-December games should NOT get hardcoded art-dec08-s02e06.jpg
        self.assertEqual(games[0]["image_path"], "assets/images/logo-hd.png?v=2")

        self.assertEqual(games[1]["date_key"], "2027-01-12")
        self.assertEqual(games[1]["title"], "Вселенная Marvel")
        self.assertEqual(games[1]["time_str"], "20:00")
        self.assertEqual(games[1]["category"], "franchise")

        self.assertEqual(games[2]["date_key"], "2027-01-19")
        self.assertEqual(games[2]["title"], "Культовые Аниме")
        self.assertEqual(games[2]["category"], "anime")

    def test_parse_standings_dynamic_any_teams_and_leagues(self):
        item = {
            "code": "Stand01",
            "date_utc": datetime(2026, 12, 20, 10, 0, tzinfo=timezone.utc),
            "caption": (
                "Турнирная таблица Сезона 03\n\n"
                "⚔️ Лига Джедаев:\n"
                "1. ДНК — 42,5 баллов\n"
                "2. Новая Команда КРГ — 38.0 баллов\n"
                "3. Heavy Mental - 35 баллов\n\n"
                "🌟 Лига Падаванов:\n"
                "4. Дебютанты Кино — 19.5 баллов\n"
                "5. Кинокоты — 12 баллов\n"
            ),
        }
        standings = sync.parse_standings_item(item)
        self.assertEqual(len(standings), 5)
        self.assertEqual(standings[0]["team"], "ДНК")
        self.assertEqual(standings[0]["points"], 42.5)
        self.assertEqual(standings[0]["league"], "jedi")
        self.assertEqual(standings[1]["team"], "Новая Команда КРГ")
        self.assertEqual(standings[3]["team"], "Дебютанты Кино")
        self.assertEqual(standings[3]["league"], "padawan")

        html_rows = sync.generate_standings_html(standings)
        self.assertIn("<td><b>Дебютанты Кино</b></td>", html_rows)
        self.assertIn("<td>Кинокоты</td>", html_rows)
        self.assertNotIn("<td><b>Кинокоты</b></td>", html_rows)

    def test_parse_results_dynamic_episode(self):
        item = {
            "code": "ResS03E01",
            "date_utc": datetime(2027, 1, 6, 12, 0, tzinfo=timezone.utc),
            "caption": "Итоги S03E01 🎬\n🥇 ДНК\n🥈 Новая Команда\n🥉 Heavy Mental",
            "display_uri": "",
        }
        parsed = sync.parse_results_item(item, self.tmp_dir, "UA")
        self.assertIn("Сезон 03 Эпизод 01", parsed["badge"])
        self.assertEqual(len(parsed["podium"]), 3)
        self.assertEqual(parsed["podium"][1]["team"], "Новая Команда")


class TestScheduleHeadingAndMerge(unittest.TestCase):
    def test_generate_schedule_head_single_and_multi_month(self):
        dec_games = [
            {"date_key": "2026-12-22", "title": "Сезон 02 · Эпизод 07"},
            {"date_key": "2026-12-29", "title": "Новогодний Киноквиз"},
        ]
        head_dec = sync.generate_schedule_head_html(dec_games)
        self.assertIn("<h2>Афиша декабря</h2>", head_dec)
        self.assertIn("2 ближайшие премьеры: Сезон 02 · Эпизод 07, Новогодний Киноквиз.", head_dec)

        mixed_games = [
            {"date_key": "2026-12-29", "title": "Новогодний Киноквиз"},
            {"date_key": "2027-01-05", "title": "Сезон 03 · Эпизод 01"},
        ]
        head_mixed = sync.generate_schedule_head_html(mixed_games)
        self.assertIn("<h2>Афиша декабря и января</h2>", head_mixed)

        head_empty = sync.generate_schedule_head_html([])
        self.assertIn("<h2>Ближайшие игры</h2>", head_empty)

    def test_merge_priority_and_hidden_dates(self):
        now_krg = datetime(2026, 12, 21, 15, 0, tzinfo=sync.KRG_TZ)
        candidates = [
            {"date_key": "2026-12-15", "date_str": "15 декабря", "title": "Expired", "source": "schedule_json"},
            {"date_key": "2026-12-22", "date_str": "22 декабря", "title": "From HTML", "source": "existing_html"},
            {"date_key": "2026-12-22", "date_str": "22 декабря", "title": "From IG Summary", "source": "schedule_summary"},
            {"date_key": "2026-12-22", "date_str": "22 декабря", "title": "From IG Ann", "source": "announcement"},
            {"date_key": "2026-12-22", "date_str": "22 декабря", "title": "From schedule.json", "source": "schedule_json"},
            {"date_key": "2026-12-29", "date_str": "29 декабря", "title": "Hidden Game", "source": "announcement"},
            {"date_key": "2027-01-05", "date_str": "05 января", "title": "Preserved HTML", "source": "existing_html"},
        ]
        merged = sync.merge_and_filter_announcements(candidates, now_krg, hidden_dates={"2026-12-29"})
        self.assertEqual([g["date_key"] for g in merged], ["2026-12-22", "2027-01-05"])
        self.assertEqual(merged[0]["title"], "From schedule.json")
        self.assertEqual(merged[1]["title"], "Preserved HTML")


class TestInstagramFallbackAndAlerts(unittest.TestCase):
    def test_expired_session_falls_back_to_anonymous_web_profile_info(self):
        sample_payload = {
            "data": {
                "user": {
                    "edge_owner_to_timeline_media": {
                        "edges": [
                            {
                                "node": {
                                    "shortcode": "ABC123",
                                    "taken_at_timestamp": 1797800000,
                                    "display_url": "https://example.com/img.jpg",
                                    "edge_media_to_caption": {
                                        "edges": [{"node": {"text": "🎬 Сезон 03 Эпизод 01\n⏱️ 05 января | 19:30"}}]
                                    },
                                }
                            }
                        ]
                    }
                }
            }
        }

        def fake_http_get(url, headers, cookies=None, timeout=15):
            if cookies and cookies.get("sessionid"):
                return 302, None, "Redirected (302) to https://www.instagram.com/accounts/login/"
            return 200, sample_payload, ""

        with mock.patch.object(sync, "_http_get_json", side_effect=fake_http_get):
            posts, meta = sync.fetch_timeline_posts(limit=5, session_id="expired_cookie")

        self.assertEqual(len(posts), 1)
        self.assertEqual(posts[0]["code"], "ABC123")
        self.assertTrue(meta["ok"])
        self.assertEqual(meta["method"], "web_profile_info_anon")
        self.assertTrue(meta["session_expired"])

    def test_telegram_alert_throttling_and_recovery(self):
        state = {"processed_posts": {}}
        t0 = datetime(2026, 12, 21, 10, 0, tzinfo=timezone.utc)
        fail_meta = {"ok": False, "method": "failed", "session_expired": True, "error": "Redirected to login"}

        with mock.patch.object(sync, "send_telegram_alert", return_value=True) as mock_tg:
            # First failure -> alert sent
            self.assertTrue(sync.maybe_notify_sync_health(state, fail_meta, now_utc=t0))
            self.assertEqual(mock_tg.call_count, 1)
            self.assertEqual(state["instagram_fetch_failures"], 1)

            # Failure 6 hours later -> throttled (no duplicate spam)
            self.assertFalse(sync.maybe_notify_sync_health(state, fail_meta, now_utc=t0 + timedelta(hours=6)))
            self.assertEqual(mock_tg.call_count, 1)

            # Failure 25 hours later -> alert sent again
            self.assertTrue(sync.maybe_notify_sync_health(state, fail_meta, now_utc=t0 + timedelta(hours=25)))
            self.assertEqual(mock_tg.call_count, 2)

            # Recovery -> recovery message sent & counters cleared
            ok_meta = {"ok": True, "method": "web_profile_info_session", "session_expired": False, "error": None}
            self.assertTrue(sync.maybe_notify_sync_health(state, ok_meta, now_utc=t0 + timedelta(hours=26)))
            self.assertEqual(mock_tg.call_count, 3)
            self.assertEqual(state["instagram_fetch_failures"], 0)
            self.assertIsNone(state["last_ig_alert_utc"])


class TestEndToEndSyncAndCliHelpers(unittest.TestCase):
    def setUp(self):
        self.tmp_dir = tempfile.mkdtemp(prefix="kq_e2e_")
        with open(os.path.join(self.tmp_dir, "index.html"), "w", encoding="utf-8") as f:
            f.write(MINIMAL_INDEX_HTML)
        self.now_krg = datetime(2026, 12, 21, 15, 0, tzinfo=sync.KRG_TZ)
        self.now_utc = datetime(2026, 12, 21, 10, 0, tzinfo=timezone.utc)

    def tearDown(self):
        shutil.rmtree(self.tmp_dir, ignore_errors=True)

    def test_schedule_json_upsert_sync_and_active_games_export(self):
        sched_path = os.path.join(self.tmp_dir, "schedule.json")
        sync.upsert_schedule_json_game(
            schedule_path=sched_path,
            date_str="2027-01-05",
            title="Сезон 03 · Эпизод 01",
            now_krg=self.now_krg,
            desc="Большой старт третьего сезона!",
        )

        res = sync.run_sync(
            site_dir=self.tmp_dir,
            local_only=True,
            now_krg=self.now_krg,
            now_utc=self.now_utc,
        )
        self.assertTrue(res["html_changed"])
        self.assertEqual(len(res["active_games"]), 2)
        self.assertEqual(res["active_games"][0]["dateKey"], "2026-12-22")
        self.assertEqual(res["active_games"][1]["dateKey"], "2027-01-05")
        self.assertEqual(res["active_games"][1]["rawOptionValue"], "Сезон 03 · Эпизод 01 (05.01 в 19:30)")

        with open(os.path.join(self.tmp_dir, "index.html"), "r", encoding="utf-8") as f:
            updated_html = f.read()
        self.assertIn("<h2>Афиша декабря и января</h2>", updated_html)
        self.assertIn("Сезон 03 · Эпизод 01", updated_html)
        self.assertIn("2026-12-22T19:30:00+05:00", updated_html)

        with open(os.path.join(self.tmp_dir, "instagram_state.json"), "r", encoding="utf-8") as f:
            state = json.load(f)
        self.assertEqual(len(state["active_games"]), 2)
        self.assertEqual(state["active_games"][0]["status"], "Ближайшая игра")
        self.assertEqual(state["active_games"][1]["status"], "Открыта запись")

        # Removing a date hides it from both schedule.json and existing HTML
        sync.remove_schedule_json_game(sched_path, "2026-12-22", self.now_krg)
        res2 = sync.run_sync(
            site_dir=self.tmp_dir,
            local_only=True,
            now_krg=self.now_krg,
            now_utc=self.now_utc,
        )
        self.assertEqual([g["dateKey"] for g in res2["active_games"]], ["2027-01-05"])

    def test_dry_run_makes_no_modifications(self):
        with open(os.path.join(self.tmp_dir, "index.html"), "r", encoding="utf-8") as f:
            before = f.read()
        res = sync.run_sync(
            site_dir=self.tmp_dir,
            dry_run=True,
            local_only=True,
            now_krg=self.now_krg,
            now_utc=self.now_utc,
        )
        self.assertTrue(res["html_changed"])
        with open(os.path.join(self.tmp_dir, "index.html"), "r", encoding="utf-8") as f:
            after = f.read()
        self.assertEqual(before, after)
        self.assertFalse(os.path.exists(os.path.join(self.tmp_dir, "instagram_state.json")))


class TestPhotoReportsAndCarousels(unittest.TestCase):
    def setUp(self):
        self.tmp_dir = tempfile.mkdtemp(prefix="kq_photos_")
        with open(os.path.join(self.tmp_dir, "index.html"), "w", encoding="utf-8") as f:
            f.write(MINIMAL_INDEX_HTML)
        self.now_krg = datetime(2026, 12, 21, 15, 0, tzinfo=sync.KRG_TZ)
        self.now_utc = datetime(2026, 12, 21, 10, 0, tzinfo=timezone.utc)

    def tearDown(self):
        shutil.rmtree(self.tmp_dir, ignore_errors=True)

    def test_extract_slide_urls_sidecar_and_carousel_media(self):
        sidecar_node = {
            "display_url": "https://cdn.example/cover.jpg",
            "edge_sidecar_to_children": {
                "edges": [
                    {"node": {"display_url": "https://cdn.example/cover.jpg"}},
                    {"node": {"display_url": "https://cdn.example/p1.jpg"}},
                    {"node": {"display_url": "https://cdn.example/p2.jpg"}},
                    {"node": {"display_url": "https://cdn.example/p3.jpg"}},
                ]
            },
        }
        self.assertEqual(
            sync._extract_slide_urls(sidecar_node),
            [
                "https://cdn.example/cover.jpg",
                "https://cdn.example/p1.jpg",
                "https://cdn.example/p2.jpg",
                "https://cdn.example/p3.jpg",
            ],
        )

        polaris_node = {
            "carousel_media": [
                {"image_versions2": {"candidates": [{"url": "https://cdn.example/c0.jpg"}]}},
                {"image_versions2": {"candidates": [{"url": "https://cdn.example/c1.jpg"}]}},
            ]
        }
        self.assertEqual(
            sync._extract_slide_urls(polaris_node),
            ["https://cdn.example/c0.jpg", "https://cdn.example/c1.jpg"],
        )

    def test_instagram_carousel_updates_all_three_photo_blocks_and_preserves_older_cards(self):
        def fake_download(url, dest_path, ua):
            os.makedirs(os.path.dirname(dest_path), exist_ok=True)
            with open(dest_path, "wb") as f:
                f.write(b"\xff\xd8" + b"0" * 1200)
            return True

        def fake_fetcher(limit=12):
            posts = [
                {
                    "code": "NewDec16Res",
                    "caption": (
                        "Итоги S02E06 🎬\n"
                        "🥇 Heavy Mental\n"
                        "🥈 ДНК\n"
                        "🥉 Ошиблись дверью"
                    ),
                    "display_uri": "https://cdn.example/hall.jpg",
                    "slide_urls": [
                        "https://cdn.example/hall.jpg",
                        "https://cdn.example/win1.jpg",
                        "https://cdn.example/win2.jpg",
                        "https://cdn.example/win3.jpg",
                    ],
                    "date_utc": datetime(2026, 12, 16, 18, 0, tzinfo=timezone.utc),
                }
            ]
            return posts, {"ok": True, "method": "web_profile_info_session", "session_expired": False, "error": None}

        with mock.patch.object(sync, "download_media", side_effect=fake_download):
            res = sync.run_sync(
                site_dir=self.tmp_dir,
                local_only=False,
                now_krg=self.now_krg,
                now_utc=self.now_utc,
                fetcher=fake_fetcher,
            )

        self.assertTrue(res["html_changed"])
        self.assertEqual(res["results_count"], 2)  # 1 new IG + 1 preserved existing HTML card

        with open(os.path.join(self.tmp_dir, "index.html"), "r", encoding="utf-8") as f:
            updated = f.read()

        # Editorial Duo updated to latest winner + hall photo
        self.assertIn("Первое место — Heavy Mental", updated)
        self.assertIn("assets/images/result-20261216-NewDec16Res-1.jpg", updated)
        self.assertIn("assets/images/result-20261216-NewDec16Res-0.jpg", updated)

        # Results Grid contains BOTH new S02E06 and preserved OldCode1
        self.assertIn("Итоги 6 игры: Сезон 02 Эпизод 06", updated)
        self.assertIn("Итоги 4 игры: Halloween Vibes", updated)

        # Gallery podium updated to all 3 new winners with distinct carousel slides
        self.assertIn("<h3>1 место: Heavy Mental</h3>", updated)
        self.assertIn("<h3>2 место: ДНК</h3>", updated)
        self.assertIn("<h3>3 место: Ошиблись дверью</h3>", updated)
        self.assertIn("assets/images/result-20261216-NewDec16Res-2.jpg", updated)
        self.assertIn("assets/images/result-20261216-NewDec16Res-3.jpg", updated)

    def test_schedule_json_photo_reports_override_local_only(self):
        sched = {
            "version": 1,
            "games": [],
            "photo_reports": [
                {
                    "shortcode": "ManualRep01",
                    "date_utc": "2026-12-20T18:00:00+00:00",
                    "badge": "15 декабря · Спецформат",
                    "title": "Итоги: Superaction «Обо всём» 🔥",
                    "podium": ["Лё Шифр", "ДНК", "MALUBULUL"],
                    "image": "assets/images/custom-cover.jpg",
                    "hall_image": "assets/images/custom-hall.jpg",
                    "podium_images": [
                        "assets/images/p1.jpg",
                        "assets/images/p2.jpg",
                        "assets/images/p3.jpg",
                    ],
                }
            ],
        }
        with open(os.path.join(self.tmp_dir, "schedule.json"), "w", encoding="utf-8") as f:
            json.dump(sched, f, ensure_ascii=False)

        res = sync.run_sync(
            site_dir=self.tmp_dir,
            local_only=True,
            now_krg=self.now_krg,
            now_utc=self.now_utc,
        )
        self.assertTrue(res["html_changed"])
        with open(os.path.join(self.tmp_dir, "index.html"), "r", encoding="utf-8") as f:
            updated = f.read()
        self.assertIn("Первое место — Лё Шифр", updated)
        self.assertIn("assets/images/custom-hall.jpg", updated)
        self.assertIn("<h3>1 место: Лё Шифр</h3>", updated)
        self.assertIn("assets/images/p3.jpg", updated)


class TestInstagramGraphAPI(unittest.TestCase):
    def test_graph_api_instagram_login_carousel_and_video_thumbnail(self):
        captured = {}
        graph_payload = {
            "data": [
                {
                    "id": "17999999999999901",
                    "caption": "Итоги S02E07 🎬\n🥇 ДНК\n🥈 Heavy Mental\n🥉 Неудержимые Белки",
                    "media_type": "CAROUSEL_ALBUM",
                    "media_url": "https://cdn.example/cover.jpg",
                    "permalink": "https://www.instagram.com/p/DgGraph07/",
                    "timestamp": "2026-12-23T18:30:00+0000",
                    "children": {
                        "data": [
                            {"id": "1", "media_type": "IMAGE", "media_url": "https://cdn.example/cover.jpg"},
                            {"id": "2", "media_type": "IMAGE", "media_url": "https://cdn.example/place1.jpg"},
                            {"id": "3", "media_type": "VIDEO", "media_url": "https://cdn.example/clip.mp4", "thumbnail_url": "https://cdn.example/place2_thumb.jpg"},
                            {"id": "4", "media_type": "IMAGE", "media_url": "https://cdn.example/place3.jpg"},
                        ]
                    },
                },
                {
                    "id": "17999999999999902",
                    "caption": "Анонс рилс",
                    "media_type": "VIDEO",
                    "media_url": "https://cdn.example/reel.mp4",
                    "thumbnail_url": "https://cdn.example/reel_thumb.jpg",
                    "permalink": "https://www.instagram.com/reel/DgReel99/",
                    "timestamp": "2026-12-22T12:00:00Z",
                },
            ]
        }

        def fake_http_get(url, headers, cookies=None, timeout=15):
            captured["url"] = url
            captured["headers"] = headers
            captured["cookies"] = cookies
            return 200, graph_payload, ""

        with mock.patch.object(sync, "_http_get_json", side_effect=fake_http_get):
            posts, meta = sync.fetch_timeline_posts(limit=10, access_token="IGAA_test_token_123")

        self.assertTrue(meta["ok"])
        self.assertEqual(meta["method"], "graph_api_instagram")
        self.assertIn("https://graph.instagram.com/v22.0/me/media?", captured["url"])
        self.assertNotIn("IGAA_test_token_123", captured["url"])
        self.assertEqual(captured["headers"]["Authorization"], "Bearer IGAA_test_token_123")
        self.assertIsNone(captured["cookies"])

        self.assertEqual(len(posts), 2)
        self.assertEqual(posts[0]["code"], "DgGraph07")
        self.assertEqual(posts[0]["typename"], "GraphSidecar")
        self.assertEqual(
            posts[0]["slide_urls"],
            [
                "https://cdn.example/cover.jpg",
                "https://cdn.example/place1.jpg",
                "https://cdn.example/place2_thumb.jpg",
                "https://cdn.example/place3.jpg",
            ],
        )
        # Video post must use thumbnail_url, never the .mp4 media_url
        self.assertEqual(posts[1]["code"], "DgReel99")
        self.assertEqual(posts[1]["display_uri"], "https://cdn.example/reel_thumb.jpg")

    def test_graph_api_facebook_login_routes_with_user_id_and_handles_expiry(self):
        captured = {}

        def fake_http_get(url, headers, cookies=None, timeout=15):
            captured["url"] = url
            return 400, {"error": {"message": "Error validating access token: Session has expired", "code": 190}}, "HTTP 400"

        with mock.patch.object(sync, "_http_get_json", side_effect=fake_http_get):
            posts, meta = sync._fetch_via_graph_api(limit=5, access_token="EAAB_fb_token", user_id="17841400000123")

        self.assertEqual(posts, [])
        self.assertFalse(meta["ok"])
        self.assertTrue(meta["token_expired"])
        self.assertIn("https://graph.facebook.com/v22.0/17841400000123/media?", captured["url"])

        state = {"processed_posts": {}}
        with mock.patch.object(sync, "send_telegram_alert", return_value=True) as mock_tg:
            sent = sync.maybe_notify_sync_health(
                state,
                {"ok": False, "method": "failed", "token_expired": True, "error": meta["error"]},
                now_utc=datetime(2026, 12, 22, 15, 0, tzinfo=timezone.utc),
            )
        self.assertTrue(sent)
        self.assertIn("INSTAGRAM_ACCESS_TOKEN", mock_tg.call_args[0][0])


if __name__ == "__main__":
    unittest.main()
