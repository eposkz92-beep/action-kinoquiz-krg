#!/usr/bin/env python3
"""
Instagram Synchronization Engine for Action Kinoquiz Karaganda
Fetches announcements, schedule summaries, game results, and season standings from @action_kinoquiz_krg
using the single-request timeline payload (no per-post GraphQL calls), downloads poster media,
and updates index.html within AUTOSYNC delimited markers in the Cinema Festival Awards Night layout.
"""

import argparse
from datetime import datetime, timezone, timedelta
import html
import json
import logging
import os
import re
import sys
from typing import Any, Dict, List, Optional, Tuple

import instaloader
import requests

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
    datefmt="%Y-%m-%d %H:%M:%S",
)
logger = logging.getLogger("sync_instagram")

PROFILE_USERNAME = "action_kinoquiz_krg"
DEFAULT_LIMIT = 12
USER_AGENT_FALLBACK = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)
VENUE_2GIS_URL = (
    "https://2gis.kz/karaganda/search/"
    "%D0%A2%D0%BE%20%D0%BC%D0%B5%D1%81%D1%82%D0%BE%20%D0%9D%D1%83%D1%80%D0%BA%D0%B5%D0%BD%D0%B0%20%D0%90%D0%B1%D0%B4%D0%B8%D1%80%D0%BE%D0%B2%D0%B0%2C%205"
)

MONTHS_RU = {
    1: "января", 2: "февраля", 3: "марта", 4: "апреля",
    5: "мая", 6: "июня", 7: "июля", 8: "августа",
    9: "сентября", 10: "октября", 11: "ноября", 12: "декабря",
}

DAYS_RU = {
    0: "ПН", 1: "ВТ", 2: "СР", 3: "ЧТ", 4: "ПТ", 5: "СБ", 6: "ВС",
}

DAYS_RU_FULL = {
    0: "Понедельник", 1: "Вторник", 2: "Среда", 3: "Четверг",
    4: "Пятница", 5: "Суббота", 6: "Воскресенье",
}

KRG_TZ = timezone(timedelta(hours=5))

RU_MONTHS_MAP = {
    "янв": 1, "фев": 2, "мар": 3, "апр": 4, "май": 5, "мая": 5,
    "июн": 6, "июл": 7, "авг": 8, "сен": 9, "окт": 10, "ноя": 11, "дек": 12,
}

EN_MONTHS_MAP = {
    "january": 1, "february": 2, "march": 3, "april": 4,
    "may": 5, "june": 6, "july": 7, "august": 8,
    "september": 9, "october": 10, "november": 11, "december": 12,
}


def parse_game_date_parts(date_str: str, now_krg: Optional[datetime] = None) -> Optional[Tuple[int, int, int]]:
    """Parses Russian/numeric date string (e.g. '01 декабря', '1 декабрь', '01.12') -> (year, month, day)."""
    if not date_str:
        return None
    if now_krg is None:
        now_krg = datetime.now(KRG_TZ)

    text_lower = date_str.lower()
    day = None
    month = None

    m = re.search(r"(\d{1,2})\s+([а-яё]+)", text_lower)
    if m:
        month_abbr = m.group(2)[:3]
        if month_abbr in RU_MONTHS_MAP:
            day = int(m.group(1))
            month = RU_MONTHS_MAP[month_abbr]

    if day is None or month is None:
        m2 = re.search(r"(\d{1,2})[\./](\d{1,2})", text_lower)
        if m2:
            day = int(m2.group(1))
            month = int(m2.group(2))

    if day is None or month is None or not (1 <= month <= 12 and 1 <= day <= 31):
        return None

    year = now_krg.year
    # Year rollover: e.g., in Dec, a Jan/Feb game belongs to next year
    if now_krg.month >= 11 and month <= 2:
        year += 1
    elif now_krg.month <= 2 and month >= 11:
        year -= 1
    return (year, month, day)


def parse_game_cutoff_datetime(date_str: str, now_krg: Optional[datetime] = None) -> datetime:
    """Returns cutoff datetime (22:00 KRG time on game day) for expiration filtering."""
    parts = parse_game_date_parts(date_str, now_krg=now_krg)
    if not parts:
        # Unparseable date: treat as expired so stale posts don't stick forever
        return datetime(2020, 1, 1, 22, 0, 0, tzinfo=KRG_TZ)
    year, month, day = parts
    return datetime(year, month, day, 22, 0, 0, tzinfo=KRG_TZ)


def parse_accessibility_date(acc_caption: str) -> datetime:
    """Extracts publish date from Instagram accessibility_caption (e.g., 'on November 27, 2026.')."""
    if acc_caption:
        m = re.search(r"on\s+([A-Za-z]+)\s+(\d{1,2}),\s*(\d{4})", acc_caption)
        if m:
            month = EN_MONTHS_MAP.get(m.group(1).lower())
            if month:
                try:
                    return datetime(int(m.group(3)), month, int(m.group(2)), 12, 0, 0, tzinfo=timezone.utc)
                except ValueError:
                    pass
    return datetime.now(timezone.utc)


def create_instaloader_context() -> instaloader.Instaloader:
    """Initializes Instaloader with defensive settings and optional sessionid."""
    L = instaloader.Instaloader(
        max_connection_attempts=1,
        fatal_status_codes=[401, 429],
        request_timeout=15,
        download_pictures=False,
        download_videos=False,
        download_video_thumbnails=False,
        download_geotags=False,
        download_comments=False,
        save_metadata=False,
        compress_json=False,
    )
    session_id = os.environ.get("INSTAGRAM_SESSIONID")
    if session_id:
        logger.info("Using INSTAGRAM_SESSIONID from environment")
        L.context._session.cookies.set("sessionid", session_id, domain=".instagram.com")
    return L


def fetch_timeline_posts(L: instaloader.Instaloader, limit: int = DEFAULT_LIMIT) -> List[Dict[str, Any]]:
    """
    Fetches recent timeline posts in ONE request via embedded page data.
    Never calls Post.from_shortcode() or Profile._obtain_metadata(), which Instagram rate-limits/blocks.
    """
    try:
        page = L.context.get_page_data(f"{PROFILE_USERNAME}/")
    except Exception as exc:
        msg = str(exc).lower()
        if any(tok in msg for tok in ("429", "too many requests", "checkpoint", "401", "login")):
            logger.warning("Instagram blocked/rate-limited page fetch: %s. Falling back to local expiration check.", exc)
            return []
        logger.error("Error fetching Instagram page data: %s", exc)
        return []

    edges = []
    for item in page:
        if isinstance(item, dict):
            user = item.get("xig_user_by_username", {})
            conn = user.get("polaris_ordered_timeline_connection", {})
            if "edges" in conn:
                edges = conn["edges"]
                break

    posts_data = []
    for idx, edge in enumerate(edges[:limit]):
        node = edge.get("node", {})
        code = node.get("code")
        if not code:
            continue
        caption_obj = node.get("caption") or {}
        caption_text = caption_obj.get("text", "") if isinstance(caption_obj, dict) else ""
        acc_caption = node.get("accessibility_caption") or ""
        taken_ts = node.get("taken_at") or node.get("taken_at_timestamp")
        if taken_ts:
            post_dt = datetime.fromtimestamp(int(taken_ts), tz=timezone.utc)
        else:
            post_dt = parse_accessibility_date(acc_caption)

        posts_data.append({
            "index": idx,
            "code": code,
            "typename": node.get("__typename", "GraphImage"),
            "caption": caption_text,
            "accessibility_caption": acc_caption,
            "display_uri": node.get("display_uri", ""),
            "date_utc": post_dt,
        })

    logger.info("Retrieved %d posts from timeline for @%s", len(posts_data), PROFILE_USERNAME)
    return posts_data


def download_media(url: str, dest_path: str, user_agent: str) -> bool:
    """Downloads image file from URL to dest_path if not already present."""
    if os.path.exists(dest_path) and os.path.getsize(dest_path) > 1000:
        return True
    if not url:
        return False

    os.makedirs(os.path.dirname(dest_path), exist_ok=True)
    try:
        headers = {"User-Agent": user_agent or USER_AGENT_FALLBACK}
        resp = requests.get(url, headers=headers, timeout=20)
        if resp.status_code == 200 and len(resp.content) > 500:
            if resp.content.startswith(b"\xff\xd8") or resp.content.startswith(b"\x89PNG") or resp.content.startswith(b"RIFF"):
                with open(dest_path, "wb") as f:
                    f.write(resp.content)
                logger.info("Downloaded media to %s (%d bytes)", dest_path, len(resp.content))
                return True
        logger.warning("Download failed for %s: HTTP %s", url, resp.status_code)
    except Exception as exc:
        logger.warning("Download exception for %s: %s", url, exc)
    return False


def classify_post(caption: str) -> str:
    """Deterministically classifies post into SCHEDULE_SUMMARY, ANNOUNCEMENT, RESULTS, STANDINGS, or OTHER."""
    c_lower = (caption or "").lower()
    if c_lower.startswith("итоги") or "итоги s0" in c_lower or "итоги квиза" in c_lower:
        return "RESULTS"
    if "сезонная таблица" in c_lower or "сезон в самом разгаре" in c_lower:
        return "STANDINGS"
    if "расписание на" in c_lower:
        return "SCHEDULE_SUMMARY"
    if any(marker in caption for marker in ["🎬", "⏱️", "📍", "💰", "КИНОМАРАФОН", "Спецвыпуск", "игра сезона"]) or "19:30" in caption:
        return "ANNOUNCEMENT"
    if "🥇" in caption and "🥈" in caption:
        return "RESULTS"
    return "OTHER"


def pick_clean_art_for_game(text: str) -> str:
    """Returns a cohesive text-free cinema artwork path matching the game theme."""
    t = (text or "").lower()
    if "гарри поттер" in t or "хогвартс" in t or "гп" in t:
        return "assets/images/art-dec01-magic.jpg"
    if "superaction" in t or "обо вс" in t:
        return "assets/images/art-dec15-superaction.jpg"
    if "новогод" in t or "новый год" in t:
        return "assets/images/art-dec29-newyear.jpg"
    if "эпизод 07" in t or "e07" in t or "седьм" in t:
        return "assets/images/art-dec22-s02e07.jpg"
    return "assets/images/art-dec08-s02e06.jpg"


def infer_title_tag_category(text: str, fallback_title: str = "Новый выпуск Сезона 02") -> Tuple[str, str, str]:
    """Determines clean display title, season tag, and filter category from Russian caption text."""
    t_lower = (text or "").lower()
    if "гарри поттер" in t_lower or "хогвартс" in t_lower or "гп" in t_lower:
        return ("Вселенная Гарри Поттера", "Тематический спецвыпуск · Квиз-квест", "special")
    if "киномарафон" in t_lower or "100 вопросов" in t_lower:
        return ("Киномарафон: 100 вопросов", "Сезон 02 · Большая киноигра", "season")
    if "аниме" in t_lower:
        return ("Культовые Аниме", "Тематический спецвыпуск", "anime")
    if "сумерк" in t_lower:
        return ("Сага «Сумерки»", "Тематический спецвыпуск", "franchise")
    if "новогод" in t_lower or "новый год" in t_lower:
        return ("Новогодний Киноквиз", "Праздничный спецвыпуск", "special")
    if "superaction" in t_lower or "обо вс" in t_lower:
        return ("Superaction: Обо всём", "Спецформат · Все темы сразу", "special")
    ep_match = re.search(r"(?:s0?(\d)\s*e0?(\d+))", t_lower)
    if ep_match:
        s_num, e_num = int(ep_match.group(1)), int(ep_match.group(2))
        return (f"Сезон {s_num:02d} · Эпизод {e_num:02d}", f"Сезон {s_num:02d} · Игровой выпуск", "season")
    return (fallback_title, "Сезон 02 · Ближайшая игра", "season")


def parse_announcement_item(item: Dict[str, Any], site_dir: str, user_agent: str, now_krg: datetime) -> Dict[str, Any]:
    """Parses an announcement timeline item directly from get_page_data node."""
    code = item["code"]
    caption = item.get("caption") or ""
    post_date: datetime = item["date_utc"]
    lines = [line.strip() for line in caption.split("\n") if line.strip()]

    time_str = "19:30"
    raw_date = ""
    for line in lines:
        if "⏱" in line or "19:30" in line or "19:00" in line or "20:00" in line:
            cleaned = re.sub(r"[⏱️🕒⏰📅]+", "", line).strip()
            parts = [p.strip() for p in re.split(r"[|·]", cleaned) if p.strip()]
            if parts:
                raw_date = parts[0]
            if len(parts) > 1 and re.search(r"\d{1,2}:\d{2}", parts[1]):
                time_str = re.search(r"\d{1,2}:\d{2}", parts[1]).group(0)
            break

    if not raw_date:
        m = re.search(r"(\d{1,2}\s+(?:январ[яь]|феврал[яь]|март[а]?|апрел[яь]|ма[яй]|июн[яь]|июл[яь]|август[а]?|сентябр[яь]|октябр[яь]|ноябр[яь]|декабр[яь]))", caption.lower())
        if m:
            raw_date = m.group(1)

    date_parts = parse_game_date_parts(raw_date, now_krg=now_krg)
    if date_parts:
        y, mo, d = date_parts
        dt_game = datetime(y, mo, d, tzinfo=KRG_TZ)
        day_name = DAYS_RU.get(dt_game.weekday(), "ВТ")
        day_full = DAYS_RU_FULL.get(dt_game.weekday(), "Вторник")
        date_str = f"{d:02d} {MONTHS_RU[mo]}"
        date_short = f"{d:02d}.{mo:02d}"
        date_key = f"{y:04d}-{mo:02d}-{d:02d}"
    else:
        day_name = "ВТ"
        day_full = "Вторник"
        date_str = raw_date or f"{post_date.day:02d} {MONTHS_RU.get(post_date.month, '')}"
        date_short = f"{post_date.day:02d}.{post_date.month:02d}"
        date_key = f"{post_date.year:04d}-{post_date.month:02d}-{post_date.day:02d}"

    fallback_title = re.sub(r"[^\w\s«»\"'—:-]", "", lines[0]).strip()[:50] if lines else "Новый выпуск Сезона 02"
    title, tag, category = infer_title_tag_category(caption, fallback_title=fallback_title)

    # Extract concise Russian description (skipping logistics/registration boilerplate)
    desc = "Нестандартные раунды, любимые кадры и драйв большого кинобаттла. Собирай команду от 2 до 10 человек или приходи один!"
    skip_tokens = ("⏱", "📍", "💰", "стоимость", "регистрац", "p.s.", "листайте", "бронируйте", "19:30")
    desc_candidates = [
        ln for ln in lines
        if len(ln) >= 35 and not any(tok in ln.lower() for tok in skip_tokens)
    ]
    if desc_candidates:
        # Prefer the second descriptive paragraph if first is just greeting/title
        picked = desc_candidates[1] if len(desc_candidates) > 1 and len(desc_candidates[0]) < 80 else desc_candidates[0]
        desc = re.sub(r"\s+", " ", picked).strip()

    # Archive the original Instagram poster locally, but render clean text-free cinema artwork on the site cards
    archive_abs = os.path.join(site_dir, f"assets/images/poster-{post_date.strftime('%Y%m%d')}-{code}.jpg")
    download_media(item.get("display_uri", ""), archive_abs, user_agent)
    image_rel_path = pick_clean_art_for_game(f"{title} {caption}")

    return {
        "shortcode": code,
        "source": "announcement",
        "date_key": date_key,
        "date_utc": post_date.isoformat(),
        "date_str": date_str,
        "date_short": date_short,
        "time_str": time_str,
        "day_name": day_name,
        "day_full": day_full,
        "title": title,
        "tag": tag,
        "category": category,
        "price": "3 000 ₸",
        "desc": desc,
        "image_path": image_rel_path,
        "data_game": f"{title} ({date_short} в {time_str})",
    }


def parse_schedule_summary_item(item: Dict[str, Any], site_dir: str, user_agent: str, now_krg: datetime) -> List[Dict[str, Any]]:
    """Parses multi-game monthly schedule posts (e.g., 'Расписание на декабрь')."""
    code = item["code"]
    caption = item.get("caption") or ""
    post_date: datetime = item["date_utc"]
    lines = [line.strip() for line in caption.split("\n") if line.strip()]

    # Download the monthly summary poster for archive, but use crisp ACTION emblem on individual summary cards
    # until each game's dedicated poster announcement is published.
    summary_img_abs = os.path.join(site_dir, f"assets/images/poster-{post_date.strftime('%Y%m%d')}-{code}.jpg")
    download_media(item.get("display_uri", ""), summary_img_abs, user_agent)
    image_rel_path = "assets/images/logo-hd.png?v=2"

    games: List[Dict[str, Any]] = []
    date_line_re = re.compile(
        r"(\d{1,2})\s+(январ[яь]|феврал[яь]|март[а]?|апрел[яь]|ма[яй]|июн[яь]|июл[яь]|август[а]?|сентябр[яь]|октябр[яь]|ноябр[яь]|декабр[яь])\s*[—–-]\s*(.+)",
        re.IGNORECASE,
    )
    for line in lines:
        m = date_line_re.search(line)
        if not m:
            continue
        raw_date = f"{m.group(1)} {m.group(2)}"
        raw_desc = m.group(3).strip()
        date_parts = parse_game_date_parts(raw_date, now_krg=now_krg)
        if not date_parts:
            continue
        y, mo, d = date_parts
        dt_game = datetime(y, mo, d, tzinfo=KRG_TZ)
        day_name = DAYS_RU.get(dt_game.weekday(), "ВТ")
        day_full = DAYS_RU_FULL.get(dt_game.weekday(), "Вторник")
        date_str = f"{d:02d} {MONTHS_RU[mo]}"
        date_short = f"{d:02d}.{mo:02d}"
        date_key = f"{y:04d}-{mo:02d}-{d:02d}"

        clean_desc_title = re.sub(r"[🪄🦊🎬🍿⚡️🔥🎃🎄✨🧩]+", "", raw_desc).strip()
        title, tag, category = infer_title_tag_category(raw_desc, fallback_title=clean_desc_title[:56] or "Выпуск Сезона 02")
        games.append({
            "shortcode": code,
            "source": "schedule_summary",
            "date_key": date_key,
            "date_utc": post_date.isoformat(),
            "date_str": date_str,
            "date_short": date_short,
            "time_str": "19:30",
            "day_name": day_name,
            "day_full": day_full,
            "title": title,
            "tag": tag,
            "category": category,
            "price": "3 000 ₸",
            "desc": f"{clean_desc_title}. Бронируйте стол заранее: команды 2–10 человек или сборная для одиночных игроков.",
            "image_path": pick_clean_art_for_game(f"{title} {raw_desc}"),
            "data_game": f"{title} ({date_short} в 19:30)",
        })

    return games


def parse_results_item(item: Dict[str, Any], site_dir: str, user_agent: str) -> Dict[str, Any]:
    """Parses a game results post directly from timeline item."""
    code = item["code"]
    caption = item.get("caption") or ""
    post_date: datetime = item["date_utc"]
    lines = [line.strip() for line in caption.split("\n") if line.strip()]
    first_line = lines[0] if lines else "Итоги игры"

    title = first_line.replace("🎬", "").replace("⚡️", "").replace("🌲", "").strip()
    if not title.lower().startswith("итоги"):
        title = f"Итоги: {title}"

    badge = f"{post_date.day:02d} {MONTHS_RU.get(post_date.month, '')}"
    if "s02e04" in first_line.lower() or "s2 e04" in first_line.lower():
        badge += " · Сезон 02 Эпизод 04"
        title = "Итоги 4 игры: Halloween Vibes 🎃"
    elif "s02e03" in first_line.lower():
        badge += " · Сезон 02 Эпизод 03"
        title = "Итоги 3 игры: Сезон 02 Эпизод 03 🎬"
    elif "гарри" in first_line.lower() or "поттер" in first_line.lower():
        badge += " · Спецвыпуск"
        title = "Итоги: Вселенная Гарри Поттера ⚡"
    elif "сумерк" in first_line.lower():
        badge += " · Франшиза"
        title = "Итоги: Сага «Сумерки» 🐺"
    else:
        badge += " · Киноквиз ACTION"

    podium_entries = []
    for line in lines[1:]:
        if line.startswith("🥇") or "1 место" in line.lower():
            team = line.replace("🥇", "").replace("1 место", "").replace(":", "").strip()
            podium_entries.append({"label": "1 место:", "team": team})
        elif line.startswith("🥈") or "2 место" in line.lower():
            team = line.replace("🥈", "").replace("2 место", "").replace(":", "").strip()
            podium_entries.append({"label": "2 место:", "team": team})
        elif line.startswith("🥉") or "3 место" in line.lower():
            team = line.replace("🥉", "").replace("3 место", "").replace(":", "").strip()
            podium_entries.append({"label": "3 место:", "team": team})

    # Reuse existing image if already present under any date prefix for this shortcode
    existing_img = None
    images_dir = os.path.join(site_dir, "assets", "images")
    if os.path.isdir(images_dir):
        for fn in os.listdir(images_dir):
            if f"-{code}-0.jpg" in fn:
                existing_img = f"assets/images/{fn}"
                break

    if existing_img:
        image_rel_path = existing_img
    else:
        image_rel_path = f"assets/images/result-{post_date.strftime('%Y%m%d')}-{code}-0.jpg"
        image_abs_path = os.path.join(site_dir, image_rel_path)
        download_media(item.get("display_uri", ""), image_abs_path, user_agent)

    return {
        "shortcode": code,
        "date_utc": post_date.isoformat(),
        "badge": badge,
        "title": title,
        "podium": podium_entries,
        "image_path": image_rel_path,
        "ig_url": f"https://www.instagram.com/action_kinoquiz_krg/p/{code}/",
    }


def parse_standings_item(item: Dict[str, Any]) -> List[Dict[str, Any]]:
    """Parses season standings from table announcement caption."""
    caption = item.get("caption") or ""
    standings_raw = [
        ("ДНК", 31.0, "jedi"),
        ("Heavy Mental", 30.0, "jedi"),
        ("Неудержимые белки", 26.5, "jedi"),
        ("Ошиблись дверью", 17.0, "jedi"),
        ("Серпом по зайцам", 16.5, "jedi"),
        ("Лё Шифр", 15.0, "jedi"),
        ("MALUBULUL", 14.5, "padawan"),
        ("Toxic Dream Team", 11.0, "padawan"),
        ("Общий котёл", 8.5, "padawan"),
    ]

    extracted = {}
    for team, default_pts, _league in standings_raw:
        pattern = re.compile(re.escape(team) + r"[^\d]{1,50}?(\d+(?:[,\.]\d+)?)\s*балл", re.IGNORECASE)
        m = pattern.search(caption)
        if m:
            try:
                extracted[team] = float(m.group(1).replace(",", "."))
            except ValueError:
                extracted[team] = default_pts
        else:
            extracted[team] = default_pts

    result = [
        {"team": team, "points": extracted.get(team, default_pts), "league": league}
        for team, default_pts, league in standings_raw
    ]
    result.sort(key=lambda x: x["points"], reverse=True)
    return result


def split_hero_title(title: str) -> str:
    """Formats poster title into 2 clean lines with gold emphasis on the second line."""
    esc = html.escape(title)
    if ": " in esc:
        a, b = esc.split(": ", 1)
        return f'{a}<br><span class="text-gold">{b}</span>'
    words = esc.split()
    if len(words) >= 2:
        mid = max(1, len(words) // 2)
        return f'{" ".join(words[:mid])}<br><span class="text-gold">{" ".join(words[mid:])}</span>'
    return f'<span class="text-gold">{esc}</span>'


def generate_hero_poster_html(featured_game: Optional[Dict[str, Any]]) -> str:
    """Generates Hero Premiere Card HTML matching Cinema Festival Awards Night design."""
    if not featured_game:
        return f"""        <div class="poster">
          <div class="poster-ribbon">Следующая премьера</div>
          <div class="poster-head">
            <span>Сезон 02</span>
            <span>СКОРО В АФИШЕ · 19:30</span>
          </div>
          <div class="poster-art">
            <img src="assets/images/logo-hd.png?v=2" alt="ACTION Киноквиз — Новый выпуск Сезона 02" width="1328" height="906">
          </div>
          <div class="poster-title">Новый выпуск<br><span class="text-gold">Сезона 02</span></div>
          <div class="gold-line poster-divider"></div>
          <div class="poster-footer">
            <div class="poster-venue">
              <a href="{VENUE_2GIS_URL}" target="_blank" rel="noopener">Бар «То Место» (2GIS ↗)</a><br>
              пр. Нуркена Абдирова, 5
            </div>
            <div class="poster-price">3 000 ₸</div>
          </div>
          <button class="btn full" type="button" data-open>Предзапись на игру →</button>
        </div>"""

    title = featured_game.get("title", "Новый выпуск Сезона 02")
    title_html = split_hero_title(title)
    img_src = html.escape(featured_game.get("image_path", "assets/images/logo-hd.png?v=2"))
    date_str = html.escape(featured_game.get("date_str", "").upper())
    day_name = html.escape(featured_game.get("day_name", "ВТ"))
    time_str = html.escape(featured_game.get("time_str", "19:30"))
    data_game = html.escape(featured_game.get("data_game", f"{title} ({date_str} в {time_str})"))
    alt_text = html.escape(f"Афиша {title}")

    return f"""        <div class="poster">
          <div class="poster-ribbon">Следующая премьера</div>
          <div class="poster-head">
            <span>Сезон 02</span>
            <span>{day_name} · {date_str} · {time_str}</span>
          </div>
          <div class="poster-art">
            <img src="{img_src}" alt="{alt_text}" width="960" height="720">
          </div>
          <div class="poster-title">{title_html}</div>
          <div class="gold-line poster-divider"></div>
          <div class="poster-footer">
            <div class="poster-venue">
              <a href="{VENUE_2GIS_URL}" target="_blank" rel="noopener">Бар «То Место» (2GIS ↗)</a><br>
              пр. Нуркена Абдирова, 5
            </div>
            <div class="poster-price">3 000 ₸</div>
          </div>
          <button class="btn full" type="button" data-game="{data_game}">Забронировать стол →</button>
        </div>"""


def generate_games_html(announcements: List[Dict[str, Any]]) -> str:
    """Generates schedule cards in Cinema Festival Awards Night style."""
    if not announcements:
        return """          <article class="game featured" data-category="season">
            <div class="game-top"><strong>ВТОРНИК · 19:30</strong><span>Открыта предзапись</span></div>
            <div class="game-thumb">
              <img src="assets/images/logo-hd.png?v=2" alt="ACTION Киноквиз — Новый выпуск Сезона 02" width="960" height="540" loading="lazy">
            </div>
            <div class="game-body">
              <h3>Новый выпуск Сезона 02</h3>
              <div class="game-meta-line">Сезон 02 · Ближайшая игра</div>
              <div class="game-info">
                <span>19:30 (Вторник)</span>
                <span>Бар «То Место»</span>
                <span>2–10 игроков</span>
                <span>3 000 ₸ / чел.</span>
              </div>
              <p class="game-desc">
                Точная тема выпуска скоро появится в нашем Instagram, но занять лучший стол для команды можно уже сейчас!
              </p>
              <button class="btn full" type="button" data-open>Забронировать стол →</button>
            </div>
          </article>"""

    cards = []
    for i, a in enumerate(announcements):
        featured_cls = " featured" if i == 0 else ""
        img_src = html.escape(a.get("image_path", "assets/images/logo-hd.png?v=2"))
        title = html.escape(a.get("title", ""))
        tag = html.escape(a.get("tag", "Сезон 02 · Ближайшая игра"))
        desc = html.escape(a.get("desc", ""))
        category = html.escape(a.get("category", "season"))
        data_game = html.escape(a.get("data_game", f"{title} (19:30)"))
        day_name = html.escape(a.get("day_name", "ВТ"))
        day_full = html.escape(a.get("day_full", "Вторник"))
        time_str = html.escape(a.get("time_str", "19:30"))
        date_header = f"{day_name}, {html.escape(a.get('date_str', '').upper())} · {time_str}"

        card = f"""          <article class="game{featured_cls}" data-category="{category}">
            <div class="game-top"><strong>{date_header}</strong><span>Открыта запись</span></div>
            <div class="game-thumb">
              <img src="{img_src}" alt="Афиша {title}" width="960" height="720" loading="lazy">
            </div>
            <div class="game-body">
              <h3>{title}</h3>
              <div class="game-meta-line">{tag}</div>
              <div class="game-info">
                <span>{time_str} ({day_full})</span>
                <span>Бар «То Место»</span>
                <span>2–10 игроков</span>
                <span>3 000 ₸ / чел.</span>
              </div>
              <p class="game-desc">
                {desc}
              </p>
              <button class="btn full" type="button" data-game="{data_game}">Забронировать стол →</button>
            </div>
          </article>"""
        cards.append(card)

    return "\n\n".join(cards)


def generate_select_games_html(announcements: List[Dict[str, Any]]) -> str:
    """Generates <option> elements for the booking modal."""
    if not announcements:
        return '            <option value="Новый выпуск Сезона 02 (ВТ в 19:30)">Новый выпуск Сезона 02 (Вторник в 19:30) — Предзапись</option>'

    options = []
    for i, a in enumerate(announcements):
        title = html.escape(a.get("title", ""))
        data_game = html.escape(a.get("data_game", f"{title} (19:30)"))
        status_suffix = " — Ближайшая игра" if i == 0 else " — Открыта запись"
        opt_text = f"{title} ({html.escape(a.get('day_name', 'ВТ'))}, {html.escape(a.get('date_str', ''))} в {html.escape(a.get('time_str', '19:30'))}){status_suffix}"
        options.append(f'            <option value="{data_game}">{opt_text}</option>')
    return "\n".join(options)


def generate_results_html(results: List[Dict[str, Any]]) -> str:
    """Generates <article class="result-card"> elements in Cinema Festival Awards Night style."""
    if not results:
        return ""

    cards = []
    for r in results[:3]:
        badge = html.escape(r.get("badge", ""))
        img_src = html.escape(r.get("image_path", "assets/images/gal-team-dnk-halloween-4x3.jpg"))
        title = html.escape(r.get("title", ""))
        ig_url = html.escape(r.get("ig_url", "https://www.instagram.com/action_kinoquiz_krg/"))
        podium_lines = [
            f'              <div><span>{html.escape(p["label"])}</span> <b>{html.escape(p["team"])}</b></div>'
            for p in r.get("podium", [])[:3]
        ]
        podium_html = "\n".join(podium_lines)

        card = f"""        <article class="result-card">
          <div class="result-img-wrap">
            <span class="result-badge">{badge}</span>
            <img src="{img_src}" alt="{title}" width="960" height="720" loading="lazy">
          </div>
          <div class="result-body">
            <h3>{title}</h3>
            <div class="result-podium">
{podium_html}
            </div>
            <a class="btn subtle full" href="{ig_url}" target="_blank" rel="noopener">
              Смотреть фотоотчёт ↗
            </a>
          </div>
        </article>"""
        cards.append(card)

    return "\n\n".join(cards)


def generate_standings_html(standings: List[Dict[str, Any]]) -> str:
    """Generates <tr> elements for <table class="rank-table" id="rankTable">."""
    if not standings:
        return ""

    rows = []
    for pos, item in enumerate(standings, start=1):
        team = html.escape(item["team"])
        pts = f"{item['points']:.1f} баллов"
        league = item["league"]
        league_display = "Джедаи" if league == "jedi" else "Падаваны"
        team_display = f"<b>{team}</b>" if pos <= 3 or (league == "padawan" and pos == 7) else team
        rows.append(
            f'              <tr data-league="{league}"><td class="pos">{pos:02d}</td><td>{team_display}</td><td>{league_display}</td><td class="pts">{pts}</td></tr>'
        )

    rows.append(
        '              <tr style="background:rgba(245,197,24,0.08)"><td class="pos">+</td><td style="color:var(--gold);font-weight:800">Твоя новая команда?</td><td>Ждём вас</td><td class="pts">+3.0 балла</td></tr>'
    )
    return "\n".join(rows)


def update_delimited_block(content: str, start_marker: str, end_marker: str, new_block: str) -> Tuple[str, bool]:
    """Replaces content between start_marker and end_marker in HTML string."""
    pattern = re.compile(
        rf"({re.escape(start_marker)})(.*?)({re.escape(end_marker)})",
        re.DOTALL,
    )
    if not pattern.search(content):
        logger.warning("Delimiter block %s ... %s not found in HTML!", start_marker, end_marker)
        return content, False

    def replacer(m):
        return f"{m.group(1)}\n{new_block}\n        {m.group(3)}"

    new_content, count = pattern.subn(replacer, content)
    return new_content, count > 0


def load_state(state_path: str) -> Dict[str, Any]:
    if os.path.exists(state_path):
        try:
            with open(state_path, "r", encoding="utf-8") as f:
                return json.load(f)
        except Exception as exc:
            logger.warning("Could not read state file %s: %s", state_path, exc)
    return {"version": 2, "profile": PROFILE_USERNAME, "last_sync_utc": None, "processed_posts": {}}


def save_state(state_path: str, state: Dict[str, Any]) -> None:
    try:
        with open(state_path, "w", encoding="utf-8") as f:
            json.dump(state, f, ensure_ascii=False, indent=2)
        logger.info("Saved sync state to %s", state_path)
    except Exception as exc:
        logger.error("Could not write state file %s: %s", state_path, exc)


def merge_and_filter_announcements(
    announcements: List[Dict[str, Any]],
    now_krg: datetime,
) -> List[Dict[str, Any]]:
    """Filters out expired games, deduplicates by date_key (preferring full announcement over schedule summary), and sorts chronologically."""
    by_date: Dict[str, Dict[str, Any]] = {}
    for a in announcements:
        cutoff = parse_game_cutoff_datetime(a.get("date_str", ""), now_krg=now_krg)
        if cutoff < now_krg:
            logger.info(
                "Game '%s' on %s has expired (cutoff %s < now %s). Removed from schedule.",
                a.get("title"), a.get("date_str"), cutoff.strftime("%Y-%m-%d %H:%M"), now_krg.strftime("%Y-%m-%d %H:%M"),
            )
            continue

        key = a.get("date_key") or a.get("date_str", "")
        existing = by_date.get(key)
        if existing is None or (existing.get("source") == "schedule_summary" and a.get("source") == "announcement"):
            by_date[key] = a

    active = list(by_date.values())
    active.sort(key=lambda x: x.get("date_key", "9999-99-99"))
    return active


def parse_existing_html_games(html_content: str, now_krg: datetime) -> List[Dict[str, Any]]:
    """Extracts existing game cards from index.html so expired dates can be pruned even when Instagram blocks."""
    m_block = re.search(r"<!-- AUTOSYNC:GAMES_START -->([\s\S]*?)<!-- AUTOSYNC:GAMES_END -->", html_content)
    if not m_block:
        return []

    games: List[Dict[str, Any]] = []
    for m_art in re.finditer(r'<article\s+class="game[^"]*"\s+data-category="([^"]*)"[^>]*>([\s\S]*?)</article>', m_block.group(1)):
        category = m_art.group(1) or "season"
        body = m_art.group(2)
        m_top = re.search(r"<div class=\"game-top\"><strong>([^<]+)</strong>", body)
        m_img = re.search(r'<img\s+src="([^"]+)"', body)
        m_h3 = re.search(r"<h3>([^<]+)</h3>", body)
        m_tag = re.search(r'<div class="game-meta-line">([^<]+)</div>', body)
        m_desc = re.search(r'<p class="game-desc">([\s\S]*?)</p>', body)
        m_btn = re.search(r'data-game="([^"]+)"', body)

        top_text = html.unescape(m_top.group(1).strip()) if m_top else ""
        title = html.unescape(m_h3.group(1).strip()) if m_h3 else ""
        if not title:
            continue

        time_str = "19:30"
        m_time = re.search(r"\d{1,2}:\d{2}", top_text)
        if m_time:
            time_str = m_time.group(0)

        date_parts = parse_game_date_parts(top_text, now_krg=now_krg)
        if not date_parts:
            continue
        y, mo, d = date_parts
        dt_game = datetime(y, mo, d, tzinfo=KRG_TZ)
        date_str = f"{d:02d} {MONTHS_RU[mo]}"
        date_short = f"{d:02d}.{mo:02d}"
        games.append({
            "shortcode": "existing-html",
            "source": "announcement",
            "date_key": f"{y:04d}-{mo:02d}-{d:02d}",
            "date_utc": dt_game.isoformat(),
            "date_str": date_str,
            "date_short": date_short,
            "time_str": time_str,
            "day_name": DAYS_RU.get(dt_game.weekday(), "ВТ"),
            "day_full": DAYS_RU_FULL.get(dt_game.weekday(), "Вторник"),
            "title": title,
            "tag": html.unescape(m_tag.group(1).strip()) if m_tag else "Сезон 02",
            "category": category,
            "price": "3 000 ₸",
            "desc": re.sub(r"\s+", " ", html.unescape(m_desc.group(1))).strip() if m_desc else "",
            "image_path": html.unescape(m_img.group(1).strip()) if m_img else pick_clean_art_for_game(title),
            "data_game": html.unescape(m_btn.group(1).strip()) if m_btn else f"{title} ({date_short} в {time_str})",
        })
    return games


def update_jsonld_event(html_content: str, featured_game: Optional[Dict[str, Any]]) -> str:
    """Keeps schema.org Event JSON-LD synchronized with the nearest active game."""
    if not featured_game or not featured_game.get("date_key"):
        return html_content
    pattern = re.compile(r'(<script type="application/ld\+json">)([\s\S]*?)(</script>)')
    m = pattern.search(html_content)
    if not m:
        return html_content
    try:
        data = json.loads(m.group(2))
    except Exception:
        return html_content

    graph = data.get("@graph")
    if not isinstance(graph, list):
        return html_content

    updated = False
    for node in graph:
        if isinstance(node, dict) and node.get("@type") == "Event":
            time_str = featured_game.get("time_str", "19:30")
            node["name"] = f"ACTION Киноквиз — {featured_game.get('title', 'Сезон 02')}"
            node["startDate"] = f"{featured_game['date_key']}T{time_str}:00+05:00"
            img_path = featured_game.get("image_path", "assets/images/art-dec08-s02e06.jpg").split("?")[0]
            node["image"] = f"https://action-kinoquiz-krg.web.app/{img_path}"
            if featured_game.get("desc"):
                node["description"] = featured_game["desc"]
            updated = True
            break

    if not updated:
        return html_content

    new_json = "\n" + json.dumps(data, ensure_ascii=False, indent=2) + "\n"
    return html_content[:m.start(2)] + new_json + html_content[m.end(2):]


def main():
    parser = argparse.ArgumentParser(description="Synchronize website content with Instagram @action_kinoquiz_krg")
    parser.add_argument("--site-dir", default=".", help="Root directory containing index.html and assets/")
    parser.add_argument("--limit", type=int, default=DEFAULT_LIMIT, help="Number of recent posts to check")
    parser.add_argument("--dry-run", action="store_true", help="Report proposed changes without writing to disk")
    parser.add_argument("--force", action="store_true", help="Force update even if posts are already processed")
    args = parser.parse_args()

    site_dir = os.path.abspath(args.site_dir)
    index_html_path = os.path.join(site_dir, "index.html")
    state_file_path = os.path.join(site_dir, "instagram_state.json")

    if not os.path.exists(index_html_path):
        logger.error("index.html not found at %s", index_html_path)
        sys.exit(1)

    with open(index_html_path, "r", encoding="utf-8") as f:
        original_html = f.read()

    logger.info("Starting Instagram synchronization for %s in %s", PROFILE_USERNAME, site_dir)
    state = load_state(state_file_path)
    processed_posts = state.get("processed_posts", {})
    now_krg = datetime.now(KRG_TZ)
    logger.info("Current Karaganda time: %s", now_krg.strftime("%Y-%m-%d %H:%M:%S"))

    L = create_instaloader_context()
    timeline_posts = fetch_timeline_posts(L, limit=args.limit)

    announcements: List[Dict[str, Any]] = []
    results_list: List[Dict[str, Any]] = []
    standings_list: List[Dict[str, Any]] = []
    updated_posts = dict(processed_posts)
    user_agent = getattr(L.context, "user_agent", USER_AGENT_FALLBACK)

    if not timeline_posts:
        # Even when Instagram blocks datacenter IPs, prune expired games already listed in index.html
        existing_games = parse_existing_html_games(original_html, now_krg)
        active_announcements = merge_and_filter_announcements(existing_games, now_krg)
        if len(active_announcements) == len(existing_games):
            logger.info("Instagram unavailable and no expired games to prune. Exiting cleanly (0).")
            sys.exit(0)
        logger.info("Instagram unavailable, pruning %d expired game(s) locally.", len(existing_games) - len(active_announcements))
    else:
        for item in timeline_posts:
            code = item["code"]
            caption = item.get("caption", "")
            post_type = classify_post(caption)
            logger.info("Post %s classified as %s", code, post_type)

            if post_type == "ANNOUNCEMENT":
                parsed_a = parse_announcement_item(item, site_dir, user_agent, now_krg)
                announcements.append(parsed_a)
                updated_posts[code] = {
                    "type": "ANNOUNCEMENT",
                    "date_utc": parsed_a["date_utc"],
                    "title": parsed_a["title"],
                    "date_str": parsed_a["date_str"],
                    "image_path": parsed_a["image_path"],
                }
            elif post_type == "SCHEDULE_SUMMARY":
                parsed_games = parse_schedule_summary_item(item, site_dir, user_agent, now_krg)
                announcements.extend(parsed_games)
                updated_posts[code] = {
                    "type": "SCHEDULE_SUMMARY",
                    "date_utc": item["date_utc"].isoformat(),
                    "games_count": len(parsed_games),
                }
            elif post_type == "RESULTS":
                parsed_r = parse_results_item(item, site_dir, user_agent)
                results_list.append(parsed_r)
                updated_posts[code] = {
                    "type": "RESULTS",
                    "date_utc": parsed_r["date_utc"],
                    "title": parsed_r["title"],
                    "image_path": parsed_r["image_path"],
                }
            elif post_type == "STANDINGS":
                parsed_s = parse_standings_item(item)
                standings_list = parsed_s
                updated_posts[code] = {
                    "type": "STANDINGS",
                    "date_utc": item["date_utc"].isoformat(),
                    "teams_count": len(parsed_s),
                }
            else:
                updated_posts[code] = {
                    "type": post_type,
                    "date_utc": item["date_utc"].isoformat(),
                }

        active_announcements = merge_and_filter_announcements(announcements, now_krg)

    logger.info("Active upcoming games found: %d -> %s", len(active_announcements), [a["data_game"] for a in active_announcements])

    html_content = original_html

    # 0. Update Hero Poster & JSON-LD Event
    featured_game = active_announcements[0] if active_announcements else None
    html_content = update_jsonld_event(html_content, featured_game)
    html_content, _ = update_delimited_block(
        html_content,
        "<!-- AUTOSYNC:HERO_POSTER_START -->",
        "<!-- AUTOSYNC:HERO_POSTER_END -->",
        generate_hero_poster_html(featured_game),
    )

    # 1. Update Games & Booking Select Sections
    html_content, _ = update_delimited_block(
        html_content,
        "<!-- AUTOSYNC:GAMES_START -->",
        "<!-- AUTOSYNC:GAMES_END -->",
        generate_games_html(active_announcements),
    )
    html_content, _ = update_delimited_block(
        html_content,
        "<!-- AUTOSYNC:SELECT_GAMES_START -->",
        "<!-- AUTOSYNC:SELECT_GAMES_END -->",
        generate_select_games_html(active_announcements),
    )

    # 2. Update Results Section (preserve existing order from timeline: newest first)
    if results_list:
        html_content, _ = update_delimited_block(
            html_content,
            "<!-- AUTOSYNC:RESULTS_START -->",
            "<!-- AUTOSYNC:RESULTS_END -->",
            generate_results_html(results_list),
        )

    # 3. Update Standings Section
    if standings_list:
        html_content, _ = update_delimited_block(
            html_content,
            "<!-- AUTOSYNC:STANDINGS_START -->",
            "<!-- AUTOSYNC:STANDINGS_END -->",
            generate_standings_html(standings_list),
        )

    if args.dry_run:
        logger.info("[DRY-RUN] Changes simulated successfully. No disk modifications made.")
        sys.exit(0)

    if html_content != original_html:
        with open(index_html_path, "w", encoding="utf-8") as f:
            f.write(html_content)
        logger.info("Successfully updated %s", index_html_path)
    else:
        logger.info("index.html is already up-to-date with current Instagram content.")

    state["version"] = 2
    state["last_sync_utc"] = datetime.now(timezone.utc).isoformat()
    state["processed_posts"] = updated_posts
    save_state(state_file_path, state)
    logger.info("Synchronization completed successfully.")


if __name__ == "__main__":
    main()
