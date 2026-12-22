#!/usr/bin/env python3
"""
Instagram & Local Schedule Synchronization Engine for Action Kinoquiz Karaganda.

Features:
- Multi-strategy Instagram fetching (web_profile_info API with session + anonymous fallback,
  then Instaloader page data with session + anonymous fallback).
- Throttled Telegram alerts when Instagram sync fails or INSTAGRAM_SESSIONID expires.
- Local schedule.json source of truth + CLI helpers (--local-only, --add-game, --remove-game, --list-games).
- Safe chronological merging (schedule.json > IG announcement > IG schedule summary > existing HTML)
  so future games are never accidentally dropped on partial Instagram responses.
- Dynamic schedule heading/subtitle/link updates, dynamic season/price/standings/results parsing,
  and structured active_games output in instagram_state.json for the WhatsApp bot.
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
import urllib.error
import urllib.parse
import urllib.request

try:
    import requests  # type: ignore
except ImportError:  # pragma: no cover - stdlib fallback for local-only environments
    requests = None

try:
    import instaloader  # type: ignore
except ImportError:  # pragma: no cover - optional when running local-only or unit tests
    instaloader = None

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
    datefmt="%Y-%m-%d %H:%M:%S",
)
logger = logging.getLogger("sync_instagram")

PROFILE_USERNAME = "action_kinoquiz_krg"
DEFAULT_LIMIT = 12
DEFAULT_SEASON = "Сезон 02"
DEFAULT_TIME = "19:30"
DEFAULT_PRICE = "3 000 ₸"
IG_WEB_APP_ID = "936619743392459"
ALERT_COOLDOWN_HOURS = 24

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

KNOWN_TEAMS_LEAGUE = {
    "днк": "jedi",
    "heavy mental": "jedi",
    "неудержимые белки": "jedi",
    "ошиблись дверью": "jedi",
    "серпом по зайцам": "jedi",
    "лё шифр": "jedi",
    "ле шифр": "jedi",
    "malubulul": "padawan",
    "toxic dream team": "padawan",
    "общий котёл": "padawan",
    "общий котел": "padawan",
}

SOURCE_PRIORITY = {
    "existing_html": 1,
    "schedule_summary": 2,
    "announcement": 3,
    "schedule_json": 4,
}


# ---------------------------------------------------------------------------
# Date, text & metadata helpers
# ---------------------------------------------------------------------------

def parse_game_date_parts(date_str: str, now_krg: Optional[datetime] = None) -> Optional[Tuple[int, int, int]]:
    """Parses ISO ('2027-01-12'), Russian ('01 декабря', '12 янв'), or numeric ('01.12', '12/01') -> (year, month, day)."""
    if not date_str:
        return None
    if now_krg is None:
        now_krg = datetime.now(KRG_TZ)

    text_clean = date_str.strip()

    # ISO YYYY-MM-DD
    m_iso = re.search(r"\b(\d{4})-(\d{2})-(\d{2})\b", text_clean)
    if m_iso:
        y, mo, d = int(m_iso.group(1)), int(m_iso.group(2)), int(m_iso.group(3))
        try:
            datetime(y, mo, d)
            return (y, mo, d)
        except ValueError:
            return None

    # Full DD.MM.YYYY
    m_full = re.search(r"\b(\d{1,2})[\./](\d{1,2})[\./](\d{4})\b", text_clean)
    if m_full:
        d, mo, y = int(m_full.group(1)), int(m_full.group(2)), int(m_full.group(3))
        try:
            datetime(y, mo, d)
            return (y, mo, d)
        except ValueError:
            return None

    text_lower = text_clean.lower()
    day = None
    month = None

    m = re.search(r"(\d{1,2})\s+([а-яё]+)", text_lower)
    if m:
        month_abbr = m.group(2)[:3]
        if month_abbr in RU_MONTHS_MAP:
            day = int(m.group(1))
            month = RU_MONTHS_MAP[month_abbr]

    if day is None or month is None:
        m2 = re.search(r"(?<!\d)(\d{1,2})[\./](\d{1,2})(?!\d)", text_lower)
        if m2:
            day = int(m2.group(1))
            month = int(m2.group(2))

    if day is None or month is None or not (1 <= month <= 12 and 1 <= day <= 31):
        return None

    year = now_krg.year
    # Year rollover: e.g., in Nov/Dec, a Jan/Feb game belongs to next year; in Jan/Feb, Nov/Dec belongs to previous year.
    if now_krg.month >= 11 and month <= 2:
        year += 1
    elif now_krg.month <= 2 and month >= 11:
        year -= 1

    try:
        datetime(year, month, day)
    except ValueError:
        return None
    return (year, month, day)


def parse_game_cutoff_datetime(
    date_str: str,
    now_krg: Optional[datetime] = None,
    date_key: Optional[str] = None,
) -> datetime:
    """Returns cutoff datetime (22:00 KRG time on game day) for expiration filtering."""
    parts = parse_game_date_parts(date_key, now_krg=now_krg) if date_key else None
    if not parts:
        parts = parse_game_date_parts(date_str, now_krg=now_krg)
    if not parts:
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


def extract_price(text: str, default: str = DEFAULT_PRICE) -> str:
    """Extracts ticket price from caption text (e.g. '3 500 ₸' or '3000 тг')."""
    if not text:
        return default
    m = re.search(r"(\d[\d\s]{2,6})\s*(?:₸|тг|тенге)", text, re.IGNORECASE)
    if m:
        digits = re.sub(r"\s+", "", m.group(1))
        if digits.isdigit() and 500 <= int(digits) <= 50000:
            val = int(digits)
            formatted = f"{val:,}".replace(",", " ")
            return f"{formatted} ₸"
    return default


def extract_season_label(text: str, default: str = DEFAULT_SEASON) -> str:
    """Extracts season label (e.g., 'Сезон 03') from text, falling back to default."""
    if not text:
        return default
    m = re.search(r"(?:сезон\s*0?(\d+)|s0?(\d+)\s*e0?\d+|(\d+)\s*-?\s*(?:го|й)?\s*сезон)", text, re.IGNORECASE)
    if m:
        num_str = next((g for g in m.groups() if g), None)
        if num_str and num_str.isdigit():
            return f"Сезон {int(num_str):02d}"
    return default


def pluralize_ru(count: int, one: str, few: str, many: str) -> str:
    """Russian pluralization helper."""
    n = abs(count) % 100
    if 11 <= n <= 19:
        return many
    rem = n % 10
    if rem == 1:
        return one
    if 2 <= rem <= 4:
        return few
    return many


# ---------------------------------------------------------------------------
# HTTP & Instagram multi-strategy fetching + Telegram failure alerts
# ---------------------------------------------------------------------------

def _http_get_json(url: str, headers: Dict[str, str], cookies: Optional[Dict[str, str]] = None, timeout: int = 15) -> Tuple[int, Optional[Dict[str, Any]], str]:
    """Performs HTTP GET returning (status_code, json_or_none, error_text)."""
    if requests is not None:
        try:
            resp = requests.get(url, headers=headers, cookies=cookies, timeout=timeout, allow_redirects=False)
            if resp.status_code in (301, 302, 303, 307, 308):
                loc = resp.headers.get("Location", "")
                return resp.status_code, None, f"Redirected ({resp.status_code}) to {loc}"
            parsed_json = None
            try:
                parsed_json = resp.json()
            except Exception:
                parsed_json = None
            if resp.status_code != 200:
                return resp.status_code, parsed_json if isinstance(parsed_json, dict) else None, f"HTTP {resp.status_code}"
            return 200, parsed_json if isinstance(parsed_json, dict) else None, ""
        except Exception as exc:
            return 0, None, str(exc)

    req_headers = dict(headers)
    if cookies:
        req_headers["Cookie"] = "; ".join(f"{k}={v}" for k, v in cookies.items() if v)
    req = urllib.request.Request(url, headers=req_headers)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            status = getattr(resp, "status", 200)
            body = resp.read().decode("utf-8", errors="replace")
            parsed_json = None
            try:
                parsed_json = json.loads(body)
            except Exception:
                parsed_json = None
            if status != 200:
                return status, parsed_json if isinstance(parsed_json, dict) else None, f"HTTP {status}"
            return 200, parsed_json if isinstance(parsed_json, dict) else None, ""
    except urllib.error.HTTPError as exc:
        parsed_json = None
        try:
            err_body = exc.read().decode("utf-8", errors="replace")
            parsed_json = json.loads(err_body)
        except Exception:
            parsed_json = None
        return exc.code, parsed_json if isinstance(parsed_json, dict) else None, f"HTTP {exc.code}"
    except Exception as exc:
        return 0, None, str(exc)


def _extract_slide_urls(node: Dict[str, Any], max_slides: int = 6) -> List[str]:
    """Extracts ordered unique image URLs from a single post or carousel node (web_profile_info & instaloader)."""
    urls: List[str] = []

    def _add(u: Optional[str]) -> None:
        if u and isinstance(u, str) and u not in urls:
            urls.append(u)

    # 1. GraphSidecar / web_profile_info format
    sidecar = (node.get("edge_sidecar_to_children") or {}).get("edges") or []
    for edge in sidecar:
        child = edge.get("node") if isinstance(edge, dict) else None
        if isinstance(child, dict):
            _add(child.get("display_url") or child.get("display_uri"))

    # 2. Polaris / Instagram mobile-web carousel_media format
    carousel = node.get("carousel_media") or []
    for media in carousel:
        if not isinstance(media, dict):
            continue
        candidates = (media.get("image_versions2") or {}).get("candidates") or []
        best_url = candidates[0].get("url") if candidates and isinstance(candidates[0], dict) else None
        _add(best_url or media.get("display_uri") or media.get("display_url"))

    # 3. Single post / cover fallback (including feed API image_versions2)
    single_candidates = (node.get("image_versions2") or {}).get("candidates") or []
    if single_candidates and isinstance(single_candidates[0], dict):
        _add(single_candidates[0].get("url"))
    _add(node.get("display_url") or node.get("display_uri"))
    return urls[:max_slides]


def _build_ig_cookies(session_id: Optional[str]) -> Optional[Dict[str, str]]:
    """Builds Instagram session cookies including ds_user_id extracted from sessionid."""
    if not session_id:
        return None
    cookies = {"sessionid": session_id}
    prefix = session_id.split("%3A", 1)[0].split(":", 1)[0].strip()
    if prefix.isdigit():
        cookies["ds_user_id"] = prefix
    return cookies


def _ig_web_headers() -> Dict[str, str]:
    return {
        "User-Agent": USER_AGENT_FALLBACK,
        "Accept": "*/*",
        "Accept-Language": "ru-RU,ru;q=0.9,en-US;q=0.8",
        "X-IG-App-ID": IG_WEB_APP_ID,
        "X-Requested-With": "XMLHttpRequest",
        "Referer": f"https://www.instagram.com/{PROFILE_USERNAME}/",
        "Origin": "https://www.instagram.com",
        "Sec-Fetch-Site": "same-origin",
        "Sec-Fetch-Mode": "cors",
        "Sec-Fetch-Dest": "empty",
    }


def _parse_iso_timestamp(ts_str: str) -> datetime:
    """Parses Meta Graph API ISO-8601 timestamps (e.g. '2026-12-16T18:00:00+0000' or '...Z')."""
    if not ts_str:
        return datetime.now(timezone.utc)
    norm = ts_str.strip()
    if norm.endswith("Z"):
        norm = norm[:-1] + "+00:00"
    elif re.search(r"[+-]\d{4}$", norm):
        norm = norm[:-2] + ":" + norm[-2:]
    try:
        dt = datetime.fromisoformat(norm)
        return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
    except ValueError:
        return datetime.now(timezone.utc)


def _extract_shortcode_from_permalink(permalink: str, fallback_id: str) -> str:
    """Extracts Instagram URL shortcode from permalink so records deduplicate with existing state."""
    if permalink:
        m = re.search(r"/(?:p|reel|tv)/([^/?#]+)/?", permalink)
        if m:
            return m.group(1)
    return str(fallback_id)


def _parse_graph_api_payload(payload: Dict[str, Any], limit: int) -> List[Dict[str, Any]]:
    """
    Normalizes Instagram Graph API /{user_id|me}/media response into timeline items.
    Handles IMAGE, VIDEO (uses thumbnail_url instead of MP4 media_url), and CAROUSEL_ALBUM children.
    """
    items = (payload or {}).get("data") or []
    posts: List[Dict[str, Any]] = []
    for idx, item in enumerate(items[:limit]):
        if not isinstance(item, dict):
            continue
        raw_id = str(item.get("id") or "").strip()
        permalink = str(item.get("permalink") or "").strip()
        code = _extract_shortcode_from_permalink(permalink, raw_id)
        if not code:
            continue

        media_type = str(item.get("media_type") or "IMAGE").upper()
        slide_urls: List[str] = []

        def _pick_img(obj: Dict[str, Any]) -> Optional[str]:
            mtype = str(obj.get("media_type") or "IMAGE").upper()
            if mtype == "VIDEO":
                return obj.get("thumbnail_url") or None
            return obj.get("media_url") or obj.get("thumbnail_url") or None

        if media_type == "CAROUSEL_ALBUM":
            children = (item.get("children") or {}).get("data") or []
            for ch in children:
                if isinstance(ch, dict):
                    u = _pick_img(ch)
                    if u and u not in slide_urls:
                        slide_urls.append(u)

        cover = _pick_img(item)
        if cover and cover not in slide_urls:
            slide_urls.insert(0, cover) if not slide_urls else slide_urls.append(cover)

        typename = (
            "GraphSidecar"
            if media_type == "CAROUSEL_ALBUM"
            else ("GraphVideo" if media_type == "VIDEO" else "GraphImage")
        )
        posts.append({
            "index": idx,
            "code": code,
            "typename": typename,
            "caption": str(item.get("caption") or ""),
            "accessibility_caption": "",
            "display_uri": slide_urls[0] if slide_urls else "",
            "slide_urls": slide_urls[:6],
            "date_utc": _parse_iso_timestamp(str(item.get("timestamp") or "")),
            "permalink": permalink or f"https://www.instagram.com/{PROFILE_USERNAME}/p/{code}/",
        })
    return posts


def _fetch_via_graph_api(
    limit: int,
    access_token: str,
    user_id: Optional[str] = None,
    api_version: str = "v22.0",
    graph_host: Optional[str] = None,
) -> Tuple[List[Dict[str, Any]], Dict[str, Any]]:
    """
    Fetches posts via the official Instagram Graph API.
    Supports both:
    - Instagram API with Instagram Login: graph.instagram.com/v22.0/me/media (IG... token)
    - Instagram API with Facebook Login / System User: graph.facebook.com/v22.0/{ig_user_id}/media (EAA... token)
    """
    token = (access_token or "").strip()
    if not token:
        return [], {"ok": False, "token_expired": False, "error": "Missing INSTAGRAM_ACCESS_TOKEN"}

    uid = (user_id or "").strip()
    host = (graph_host or "").strip()
    if not host:
        if token.startswith("EAA"):
            if not uid:
                return [], {
                    "ok": False,
                    "token_expired": False,
                    "error": "Facebook Graph token (EAA...) requires INSTAGRAM_USER_ID",
                }
            host = "graph.facebook.com"
        else:
            host = "graph.instagram.com"

    endpoint_user = uid if uid else "me"
    fields = "id,caption,media_type,media_url,thumbnail_url,permalink,timestamp,children{id,media_type,media_url,thumbnail_url}"
    qs = urllib.parse.urlencode({"fields": fields, "limit": str(limit)})
    url = f"https://{host}/{api_version}/{endpoint_user}/media?{qs}"

    headers = {
        "User-Agent": USER_AGENT_FALLBACK,
        "Accept": "application/json",
        "Authorization": f"Bearer {token}",
    }
    status, payload, err = _http_get_json(url, headers=headers, cookies=None, timeout=15)

    if status == 200 and isinstance(payload, dict) and "data" in payload:
        posts = _parse_graph_api_payload(payload, limit=limit)
        method_name = "graph_api_facebook" if "facebook" in host else "graph_api_instagram"
        if posts:
            return posts, {"ok": True, "method": method_name, "token_expired": False, "error": None}
        return [], {"ok": False, "method": method_name, "token_expired": False, "error": "Graph API returned empty media list"}

    err_obj = payload.get("error") if isinstance(payload, dict) and isinstance(payload.get("error"), dict) else {}
    err_code = err_obj.get("code")
    err_msg = err_obj.get("message") or err or f"HTTP {status}"
    token_expired = bool(err_code == 190 or status in (401, 403) or "expired" in str(err_msg).lower() or "invalid oauth" in str(err_msg).lower())
    detail = f"Graph API ({host}): {err_msg}" + (f" [code {err_code}]" if err_code else "")
    return [], {"ok": False, "token_expired": token_expired, "error": detail}


def refresh_instagram_token(access_token: str) -> Tuple[Optional[str], Optional[int], Optional[str]]:
    """Refreshes a 60-day Instagram Login long-lived token via graph.instagram.com/refresh_access_token."""
    token = (access_token or "").strip()
    if not token:
        return None, None, "INSTAGRAM_ACCESS_TOKEN is not set"
    url = "https://graph.instagram.com/refresh_access_token?grant_type=ig_refresh_token"
    headers = {
        "User-Agent": USER_AGENT_FALLBACK,
        "Accept": "application/json",
        "Authorization": f"Bearer {token}",
    }
    status, payload, err = _http_get_json(url, headers=headers, cookies=None, timeout=15)
    if status == 200 and isinstance(payload, dict) and payload.get("access_token"):
        return str(payload["access_token"]), int(payload.get("expires_in") or 0), None
    err_obj = payload.get("error") if isinstance(payload, dict) and isinstance(payload.get("error"), dict) else {}
    return None, None, str(err_obj.get("message") or err or f"HTTP {status}")


def _parse_web_profile_info_payload(payload: Dict[str, Any], limit: int) -> List[Dict[str, Any]]:
    """Extracts normalized timeline posts from Instagram web_profile_info JSON payload."""
    user = (payload or {}).get("data", {}).get("user") or {}
    media = user.get("edge_owner_to_timeline_media") or {}
    edges = media.get("edges") or []

    posts: List[Dict[str, Any]] = []
    for idx, edge in enumerate(edges[:limit]):
        node = edge.get("node") or {}
        code = node.get("shortcode") or node.get("code")
        if not code:
            continue

        caption_text = ""
        cap_edges = (node.get("edge_media_to_caption") or {}).get("edges") or []
        if cap_edges and isinstance(cap_edges[0], dict):
            caption_text = (cap_edges[0].get("node") or {}).get("text") or ""
        elif isinstance(node.get("caption"), dict):
            caption_text = node["caption"].get("text") or ""

        acc_caption = node.get("accessibility_caption") or ""
        taken_ts = node.get("taken_at_timestamp") or node.get("taken_at")
        if taken_ts:
            post_dt = datetime.fromtimestamp(int(taken_ts), tz=timezone.utc)
        else:
            post_dt = parse_accessibility_date(acc_caption)

        slide_urls = _extract_slide_urls(node)
        posts.append({
            "index": idx,
            "code": code,
            "typename": node.get("__typename", "GraphImage"),
            "caption": caption_text,
            "accessibility_caption": acc_caption,
            "display_uri": node.get("display_url") or node.get("display_uri") or (slide_urls[0] if slide_urls else ""),
            "slide_urls": slide_urls,
            "date_utc": post_dt,
        })
    return posts


def _fetch_via_web_profile_info(
    limit: int,
    session_id: Optional[str] = None,
    host: str = "www.instagram.com",
) -> Tuple[List[Dict[str, Any]], Dict[str, Any]]:
    """Fetches recent posts via Instagram's web_profile_info endpoint."""
    url = f"https://{host}/api/v1/users/web_profile_info/?username={PROFILE_USERNAME}"
    cookies = _build_ig_cookies(session_id)
    status, payload, err = _http_get_json(url, headers=_ig_web_headers(), cookies=cookies, timeout=15)

    if status == 200 and isinstance(payload, dict):
        posts = _parse_web_profile_info_payload(payload, limit=limit)
        if posts:
            return posts, {"ok": True, "session_expired": False, "error": None}
        return [], {"ok": False, "session_expired": False, "error": "Empty timeline in web_profile_info"}

    err_lower = (err or "").lower()
    session_expired = bool(
        session_id and (status in (301, 302, 401, 403) or "login" in err_lower or "checkpoint" in err_lower)
    )
    return [], {"ok": False, "session_expired": session_expired, "error": err or f"HTTP {status}"}


def create_instaloader_context(use_session: bool = True):
    """Initializes Instaloader with defensive settings and optional sessionid + ds_user_id."""
    if instaloader is None:
        return None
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
    session_id = os.environ.get("INSTAGRAM_SESSIONID") if use_session else None
    if session_id:
        logger.info("Using INSTAGRAM_SESSIONID from environment")
        for ck, cv in (_build_ig_cookies(session_id) or {}).items():
            L.context._session.cookies.set(ck, cv, domain=".instagram.com")
    return L


def _fetch_via_instaloader(L, limit: int) -> Tuple[List[Dict[str, Any]], Dict[str, Any]]:
    """Fetches recent timeline posts via Instaloader get_page_data."""
    if L is None:
        return [], {"ok": False, "session_expired": False, "error": "instaloader not installed"}
    try:
        page = L.context.get_page_data(f"{PROFILE_USERNAME}/")
    except Exception as exc:
        msg = str(exc)
        msg_lower = msg.lower()
        session_expired = any(tok in msg_lower for tok in ("login", "401", "checkpoint", "redirected"))
        return [], {"ok": False, "session_expired": session_expired, "error": msg}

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

        slide_urls = _extract_slide_urls(node)
        posts_data.append({
            "index": idx,
            "code": code,
            "typename": node.get("__typename", "GraphImage"),
            "caption": caption_text,
            "accessibility_caption": acc_caption,
            "display_uri": node.get("display_uri", "") or (slide_urls[0] if slide_urls else ""),
            "slide_urls": slide_urls,
            "date_utc": post_dt,
        })

    if not posts_data:
        return [], {"ok": False, "session_expired": False, "error": "Empty timeline in get_page_data"}
    return posts_data, {"ok": True, "session_expired": False, "error": None}


def fetch_timeline_posts(
    L=None,
    limit: int = DEFAULT_LIMIT,
    session_id: Optional[str] = None,
    access_token: Optional[str] = None,
    user_id: Optional[str] = None,
    graph_host: Optional[str] = None,
) -> Tuple[List[Dict[str, Any]], Dict[str, Any]]:
    """
    Multi-strategy Instagram timeline fetch:
    1. Official Instagram Graph API (INSTAGRAM_ACCESS_TOKEN — works reliably from GitHub Actions / any server IP)
    2. www.instagram.com/api/v1/users/web_profile_info/ with sessionid + ds_user_id
    3. www.instagram.com/api/v1/users/web_profile_info/ anonymous
    4. Instaloader get_page_data with sessionid + ds_user_id
    5. Instaloader get_page_data anonymous
    """
    if access_token is None:
        access_token = os.environ.get("INSTAGRAM_ACCESS_TOKEN") or ""
    access_token = access_token.strip() or None

    if user_id is None:
        user_id = os.environ.get("INSTAGRAM_USER_ID") or ""
    user_id = user_id.strip() or None

    if graph_host is None:
        graph_host = os.environ.get("INSTAGRAM_GRAPH_HOST") or ""
    graph_host = graph_host.strip() or None

    if session_id is None:
        session_id = os.environ.get("INSTAGRAM_SESSIONID") or ""
    session_id = session_id.strip() or None

    errors: List[str] = []
    saw_session_expired = False
    saw_token_expired = False

    # Strategy 1 (Primary): Official Instagram Graph API
    if access_token:
        posts, meta = _fetch_via_graph_api(
            limit=limit,
            access_token=access_token,
            user_id=user_id,
            graph_host=graph_host,
        )
        if posts:
            method = meta.get("method", "graph_api")
            logger.info("Retrieved %d posts via official %s for @%s", len(posts), method, PROFILE_USERNAME)
            return posts, {
                "ok": True,
                "method": method,
                "session_expired": False,
                "token_expired": False,
                "error": None,
            }
        if meta.get("token_expired"):
            saw_token_expired = True
            logger.warning("INSTAGRAM_ACCESS_TOKEN expired/invalid on Graph API: %s", meta.get("error"))
        if meta.get("error"):
            errors.append(meta["error"])

    # Strategy 2: www.instagram.com web_profile_info (authenticated)
    if session_id:
        posts, meta = _fetch_via_web_profile_info(limit=limit, session_id=session_id, host="www.instagram.com")
        if posts:
            logger.info("Retrieved %d posts via www web_profile_info (session) for @%s", len(posts), PROFILE_USERNAME)
            return posts, {
                "ok": True,
                "method": "web_profile_info_session",
                "session_expired": False,
                "token_expired": saw_token_expired,
                "error": None,
            }
        if meta.get("session_expired"):
            saw_session_expired = True
            logger.warning("INSTAGRAM_SESSIONID appears expired/invalid on web_profile_info: %s", meta.get("error"))
        if meta.get("error"):
            errors.append(f"web_profile_info(session): {meta['error']}")

    # Strategy 3: www.instagram.com web_profile_info (anonymous)
    posts, meta = _fetch_via_web_profile_info(limit=limit, session_id=None, host="www.instagram.com")
    if posts:
        logger.info("Retrieved %d posts via web_profile_info (anonymous) for @%s", len(posts), PROFILE_USERNAME)
        return posts, {
            "ok": True,
            "method": "web_profile_info_anon",
            "session_expired": saw_session_expired,
            "token_expired": saw_token_expired,
            "error": None,
        }
    if meta.get("error"):
        errors.append(f"web_profile_info(anon): {meta['error']}")

    # Strategy 4: Instaloader (using provided L or session context)
    if L is not None or (instaloader is not None and session_id):
        ctx = L if L is not None else create_instaloader_context(use_session=True)
        posts, meta = _fetch_via_instaloader(ctx, limit=limit)
        if posts:
            logger.info("Retrieved %d posts via instaloader for @%s", len(posts), PROFILE_USERNAME)
            return posts, {
                "ok": True,
                "method": "instaloader_session",
                "session_expired": False,
                "token_expired": saw_token_expired,
                "error": None,
            }
        if meta.get("session_expired") and session_id:
            saw_session_expired = True
        if meta.get("error"):
            errors.append(f"instaloader(session): {meta['error']}")

    # Strategy 5: Instaloader anonymous
    if instaloader is not None:
        anon_ctx = create_instaloader_context(use_session=False)
        posts, meta = _fetch_via_instaloader(anon_ctx, limit=limit)
        if posts:
            logger.info("Retrieved %d posts via instaloader (anonymous) for @%s", len(posts), PROFILE_USERNAME)
            return posts, {
                "ok": True,
                "method": "instaloader_anon",
                "session_expired": saw_session_expired,
                "token_expired": saw_token_expired,
                "error": None,
            }
        if meta.get("error"):
            errors.append(f"instaloader(anon): {meta['error']}")

    combined_error = "; ".join(errors) or "Instagram unavailable"
    logger.warning("All Instagram fetch strategies failed: %s", combined_error)
    return [], {
        "ok": False,
        "method": "failed",
        "session_expired": saw_session_expired,
        "token_expired": saw_token_expired,
        "error": combined_error,
    }


def send_telegram_alert(message_html: str) -> bool:
    """Sends an HTML alert message to Telegram if TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID are configured."""
    token = (os.environ.get("TELEGRAM_BOT_TOKEN") or "").strip()
    chat_id = (os.environ.get("TELEGRAM_CHAT_ID") or "").strip()
    if not token or not chat_id:
        return False

    url = f"https://api.telegram.org/bot{token}/sendMessage"
    payload = {
        "chat_id": chat_id,
        "parse_mode": "HTML",
        "disable_web_page_preview": True,
        "text": message_html,
    }
    try:
        if requests is not None:
            resp = requests.post(url, json=payload, timeout=10)
            return resp.status_code == 200
        data = json.dumps(payload).encode("utf-8")
        req = urllib.request.Request(url, data=data, headers={"Content-Type": "application/json"}, method="POST")
        with urllib.request.urlopen(req, timeout=10) as resp:
            return getattr(resp, "status", 200) == 200
    except Exception as exc:
        logger.warning("Failed to send Telegram alert: %s", exc)
        return False


def maybe_notify_sync_health(
    state: Dict[str, Any],
    fetch_meta: Dict[str, Any],
    now_utc: datetime,
    dry_run: bool = False,
) -> bool:
    """
    Tracks consecutive Instagram sync failures in state and sends a throttled Telegram alert
    (at most once per ALERT_COOLDOWN_HOURS) when Instagram fails or token/session expires.
    Returns True if an alert was sent.
    """
    if fetch_meta.get("method") == "skipped":
        return False

    alert_sent = False
    had_prior_alert = bool(state.get("last_ig_alert_utc"))

    if fetch_meta.get("ok") and not fetch_meta.get("session_expired") and not fetch_meta.get("token_expired"):
        if state.get("instagram_fetch_failures", 0) > 0 and had_prior_alert and not dry_run:
            send_telegram_alert(
                "✅ <b>Автосинхронизация Instagram восстановлена!</b>\n\n"
                f"Профиль @{PROFILE_USERNAME} снова успешно читается (метод: <code>{html.escape(str(fetch_meta.get('method')))}</code>)."
            )
            alert_sent = True
        state["instagram_fetch_failures"] = 0
        state["last_ig_error"] = None
        state["last_ig_alert_utc"] = None
        return alert_sent

    # Either total failure or expired token/session warning
    if not fetch_meta.get("ok"):
        state["instagram_fetch_failures"] = int(state.get("instagram_fetch_failures") or 0) + 1
        state["last_ig_error"] = fetch_meta.get("error")

    should_alert = False
    last_alert_raw = state.get("last_ig_alert_utc")
    if not last_alert_raw:
        should_alert = True
    else:
        try:
            last_dt = datetime.fromisoformat(last_alert_raw)
            if last_dt.tzinfo is None:
                last_dt = last_dt.replace(tzinfo=timezone.utc)
            if (now_utc - last_dt) >= timedelta(hours=ALERT_COOLDOWN_HOURS):
                should_alert = True
        except ValueError:
            should_alert = True

    if should_alert and not dry_run:
        if fetch_meta.get("token_expired"):
            err_snip = html.escape(str(fetch_meta.get("error") or "OAuth token expired")[:240])
            msg = (
                "⚠️ <b>Токен Instagram Graph API истёк</b>\n\n"
                f"Ошибка: <code>{err_snip}</code>\n\n"
                "💡 <b>Что делать:</b> обновите секрет <code>INSTAGRAM_ACCESS_TOKEN</code> в GitHub Actions Secrets "
                "(или используйте бессрочный System User токен Meta)."
            )
        elif fetch_meta.get("session_expired") and fetch_meta.get("ok"):
            msg = (
                "⚠️ <b>INSTAGRAM_SESSIONID протух</b>\n\n"
                f"Синхронизация с @{PROFILE_USERNAME} сработала через анонимный fallback, но cookie-сессия устарела.\n"
                "Рекомендуем настроить официальный <code>INSTAGRAM_ACCESS_TOKEN</code> (Instagram Graph API) в GitHub Secrets."
            )
        else:
            reason = (
                "сессия <code>INSTAGRAM_SESSIONID</code> истекла или заблокирована"
                if fetch_meta.get("session_expired")
                else "Instagram ограничил доступ с IP GitHub Actions"
            )
            err_snip = html.escape(str(fetch_meta.get("error") or "unknown")[:240])
            msg = (
                "🚨 <b>Автосинхронизация расписания с Instagram не работает</b>\n\n"
                f"Причина: {reason}.\n"
                f"Попыток подряд: <b>{state.get('instagram_fetch_failures', 1)}</b>\n"
                f"Ошибка: <code>{err_snip}</code>\n\n"
                "💡 <b>Что делать:</b> добавьте официальный <code>INSTAGRAM_ACCESS_TOKEN</code> (Instagram Graph API) "
                "в GitHub Secrets или обновите игры/фотоотчёты в <code>schedule.json</code>."
            )
        if send_telegram_alert(msg):
            state["last_ig_alert_utc"] = now_utc.isoformat()
            alert_sent = True

    return alert_sent


# ---------------------------------------------------------------------------
# Media & Post Classification / Parsing
# ---------------------------------------------------------------------------

def download_media(url: str, dest_path: str, user_agent: str) -> bool:
    """Downloads image file from URL to dest_path if not already present."""
    if os.path.exists(dest_path) and os.path.getsize(dest_path) > 1000:
        return True
    if not url:
        return False

    os.makedirs(os.path.dirname(dest_path), exist_ok=True)
    headers = {"User-Agent": user_agent or USER_AGENT_FALLBACK}
    try:
        if requests is not None:
            resp = requests.get(url, headers=headers, timeout=20)
            status = resp.status_code
            content = resp.content
        else:
            req = urllib.request.Request(url, headers=headers)
            with urllib.request.urlopen(req, timeout=20) as resp:
                status = getattr(resp, "status", 200)
                content = resp.read()
        if status == 200 and len(content) > 500:
            if content.startswith(b"\xff\xd8") or content.startswith(b"\x89PNG") or content.startswith(b"RIFF"):
                with open(dest_path, "wb") as f:
                    f.write(content)
                logger.info("Downloaded media to %s (%d bytes)", dest_path, len(content))
                return True
        logger.warning("Download failed for %s: HTTP %s", url, status)
    except Exception as exc:
        logger.warning("Download exception for %s: %s", url, exc)
    return False


def classify_post(caption: str) -> str:
    """Deterministically classifies post into SCHEDULE_SUMMARY, ANNOUNCEMENT, RESULTS, STANDINGS, or OTHER."""
    c_lower = (caption or "").lower()
    if c_lower.startswith("итоги") or "итоги s0" in c_lower or "итоги квиза" in c_lower or "итоги игр" in c_lower:
        return "RESULTS"
    if "сезонная таблица" in c_lower or "сезон в самом разгаре" in c_lower or "турнирная таблица" in c_lower:
        return "STANDINGS"
    if "расписание на" in c_lower or "афиша на" in c_lower or "расписание игр" in c_lower:
        return "SCHEDULE_SUMMARY"
    if any(marker in caption for marker in ["🎬", "⏱️", "📍", "💰", "КИНОМАРАФОН", "Спецвыпуск", "игра сезона"]) or "19:30" in caption:
        return "ANNOUNCEMENT"
    if "🥇" in caption and "🥈" in caption:
        return "RESULTS"
    return "OTHER"


def pick_curated_art_for_game(text: str) -> Optional[str]:
    """Returns a curated text-free artwork path if the game matches a known artwork, else None."""
    t = (text or "").lower()
    if "гарри поттер" in t or "хогвартс" in t or re.search(r"\bгп\b", t):
        return "assets/images/art-dec01-magic.jpg"
    if "superaction" in t or "обо вс" in t:
        return "assets/images/art-dec15-superaction.jpg"
    if "новогод" in t or "новый год" in t:
        return "assets/images/art-dec29-newyear.jpg"
    if re.search(r"(?:s0?2\s*e0?7|эпизод\s*0?7|седьм[а-я]+\s+игр)", t):
        return "assets/images/art-dec22-s02e07.jpg"
    if re.search(r"(?:s0?2\s*e0?6|эпизод\s*0?6|шест[а-я]+\s+игр)", t):
        return "assets/images/art-dec08-s02e06.jpg"
    return None


def pick_clean_art_for_game(text: str, downloaded_rel_path: Optional[str] = None, site_dir: Optional[str] = None) -> str:
    """
    Resolves card artwork:
    1. Curated local artwork if theme matches.
    2. Downloaded Instagram poster if available on disk.
    3. Brand emblem fallback (never mislabels unrelated future themes with December's S02E06 art).
    """
    curated = pick_curated_art_for_game(text)
    if curated:
        if not site_dir or os.path.exists(os.path.join(site_dir, curated)):
            return curated

    if downloaded_rel_path:
        if not site_dir or os.path.exists(os.path.join(site_dir, downloaded_rel_path)):
            return downloaded_rel_path

    return "assets/images/logo-hd.png?v=2"


def infer_title_tag_category(
    text: str,
    fallback_title: str = "Новый выпуск ACTION Киноквиз",
    default_season: str = DEFAULT_SEASON,
) -> Tuple[str, str, str]:
    """Determines clean display title, season tag, and filter category from Russian caption text."""
    t_lower = (text or "").lower()
    season_label = extract_season_label(text, default=default_season)

    if "гарри поттер" in t_lower or "хогвартс" in t_lower or re.search(r"\bгп\b", t_lower):
        return ("Вселенная Гарри Поттера", "Тематический спецвыпуск · Квиз-квест", "special")
    if "киномарафон" in t_lower or "100 вопросов" in t_lower:
        return ("Киномарафон: 100 вопросов", f"{season_label} · Большая киноигра", "season")
    if "аниме" in t_lower:
        return ("Культовые Аниме", "Тематический спецвыпуск", "anime")
    if "сумерк" in t_lower:
        return ("Сага «Сумерки»", "Тематический спецвыпуск", "franchise")
    if "новогод" in t_lower or "новый год" in t_lower:
        return ("Новогодний Киноквиз", "Праздничный спецвыпуск", "special")
    if "superaction" in t_lower or "обо вс" in t_lower:
        return ("Superaction: Обо всём", "Спецформат · Все темы сразу", "special")
    if "марвел" in t_lower or "marvel" in t_lower:
        return ("Вселенная Marvel", "Тематический спецвыпуск", "franchise")
    if "властелин колец" in t_lower or "средизем" in t_lower:
        return ("Властелин колец", "Тематический спецвыпуск", "franchise")
    if "сериал" in t_lower and "игр" not in t_lower[:20]:
        return (fallback_title or "Культовые сериалы", "Тематический спецвыпуск", "special")

    ep_match = re.search(r"(?:s0?(\d+)\s*e0?(\d+))", t_lower)
    if ep_match:
        s_num, e_num = int(ep_match.group(1)), int(ep_match.group(2))
        return (f"Сезон {s_num:02d} · Эпизод {e_num:02d}", f"Сезон {s_num:02d} · Игровой выпуск [S{s_num:02d} E{e_num:02d}]", "season")

    ep_ru_match = re.search(r"сезон\s*0?(\d+)[^\d]{1,12}эпизод\s*0?(\d+)", t_lower)
    if ep_ru_match:
        s_num, e_num = int(ep_ru_match.group(1)), int(ep_ru_match.group(2))
        return (f"Сезон {s_num:02d} · Эпизод {e_num:02d}", f"Сезон {s_num:02d} · Игровой выпуск [S{s_num:02d} E{e_num:02d}]", "season")

    if "спецвыпуск" in t_lower or "специгра" in t_lower or "тематическ" in t_lower:
        return (fallback_title, "Тематический спецвыпуск", "special")

    return (fallback_title, f"{season_label} · Ближайшая игра", "season")


def parse_announcement_item(
    item: Dict[str, Any],
    site_dir: str,
    user_agent: str,
    now_krg: datetime,
    default_season: str = DEFAULT_SEASON,
) -> Dict[str, Any]:
    """Parses an announcement timeline item directly from Instagram node."""
    code = item["code"]
    caption = item.get("caption") or ""
    post_date: datetime = item["date_utc"]
    lines = [line.strip() for line in caption.split("\n") if line.strip()]

    time_str = DEFAULT_TIME
    raw_date = ""
    for line in lines:
        if any(tok in line for tok in ("⏱", "📅", "🗓", "19:30", "19:00", "20:00", "18:30")):
            cleaned = re.sub(r"[⏱️🕒⏰📅🗓]+", "", line).strip()
            m_time = re.search(r"\b(\d{1,2}:\d{2})\b", cleaned)
            if m_time:
                time_str = m_time.group(1)
            parts = [p.strip() for p in re.split(r"[|·]", cleaned) if p.strip()]
            for part in parts:
                if parse_game_date_parts(part, now_krg=now_krg):
                    raw_date = part
                    break
            if raw_date:
                break

    if not raw_date:
        m = re.search(
            r"(\d{1,2}\s+(?:январ[яь]|феврал[яь]|март[а]?|апрел[яь]|ма[яй]|июн[яь]|июл[яь]|август[а]?|сентябр[яь]|октябр[яь]|ноябр[яь]|декабр[яь]))",
            caption.lower(),
        )
        if m:
            raw_date = m.group(1)
        else:
            m_num = re.search(r"\b(\d{1,2}\.\d{1,2}(?:\.\d{4})?)\b", caption)
            if m_num:
                raw_date = m_num.group(1)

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

    fallback_title = re.sub(r"[^\w\s«»\"'—:.-]", "", lines[0]).strip()[:56] if lines else f"Новый выпуск {default_season}"
    season_label = extract_season_label(caption, default=default_season)
    title, tag, category = infer_title_tag_category(caption, fallback_title=fallback_title, default_season=season_label)
    price = extract_price(caption, default=DEFAULT_PRICE)

    desc = "Нестандартные раунды, любимые кадры и драйв большого кинобаттла. Собирай команду от 2 до 10 человек или приходи один!"
    skip_tokens = ("⏱", "📍", "💰", "стоимость", "регистрац", "p.s.", "листайте", "бронируйте", "19:30", "19:00", "20:00")
    desc_candidates = [
        ln for ln in lines
        if len(ln) >= 35 and not any(tok in ln.lower() for tok in skip_tokens)
    ]
    if desc_candidates:
        picked = desc_candidates[1] if len(desc_candidates) > 1 and len(desc_candidates[0]) < 80 else desc_candidates[0]
        desc = re.sub(r"\s+", " ", picked).strip()

    curated_art = pick_curated_art_for_game(f"{title} {caption}")
    downloaded_rel = None
    if not curated_art and item.get("display_uri"):
        rel_path = f"assets/images/poster-{post_date.strftime('%Y%m%d')}-{code}.jpg"
        abs_path = os.path.join(site_dir, rel_path)
        if download_media(item.get("display_uri", ""), abs_path, user_agent):
            downloaded_rel = rel_path
    image_rel_path = pick_clean_art_for_game(f"{title} {caption}", downloaded_rel_path=downloaded_rel, site_dir=site_dir)

    return {
        "shortcode": code,
        "source": "announcement",
        "season": season_label,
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
        "price": price,
        "desc": desc,
        "image_path": image_rel_path,
        "data_game": f"{title} ({date_short} в {time_str})",
    }


def parse_schedule_summary_item(
    item: Dict[str, Any],
    site_dir: str,
    user_agent: str,
    now_krg: datetime,
    default_season: str = DEFAULT_SEASON,
) -> List[Dict[str, Any]]:
    """Parses multi-game monthly schedule posts (e.g., 'Расписание на январь')."""
    code = item["code"]
    caption = item.get("caption") or ""
    post_date: datetime = item["date_utc"]
    lines = [line.strip() for line in caption.split("\n") if line.strip()]
    season_label = extract_season_label(caption, default=default_season)
    default_price = extract_price(caption, default=DEFAULT_PRICE)

    games: List[Dict[str, Any]] = []
    date_line_re = re.compile(
        r"(?:(\d{1,2})\s+(январ[яь]|феврал[яь]|март[а]?|апрел[яь]|ма[яй]|июн[яь]|июл[яь]|август[а]?|сентябр[яь]|октябр[яь]|ноябр[яь]|декабр[яь])|(\d{1,2}[\./]\d{1,2}))(?:\s*\([^)]*\))?\s*[—–\-:]\s*(.+)",
        re.IGNORECASE,
    )
    for line in lines:
        m = date_line_re.search(line)
        if not m:
            continue
        raw_date = f"{m.group(1)} {m.group(2)}" if m.group(1) else m.group(3)
        raw_desc = m.group(4).strip()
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

        m_time = re.search(r"\b(\d{1,2}:\d{2})\b", raw_desc)
        time_str = m_time.group(1) if m_time else DEFAULT_TIME

        clean_desc_title = re.sub(r"[🪄🦊🎬🍿⚡️🔥🎃🎄✨🧩❄️⭐🎯🏆]+", "", raw_desc).strip()
        clean_desc_title = re.sub(r"\s*\(?\s*в?\s*\d{1,2}:\d{2}\s*\)?\s*$", "", clean_desc_title).strip()
        line_season = extract_season_label(raw_desc, default=season_label)
        title, tag, category = infer_title_tag_category(
            raw_desc,
            fallback_title=clean_desc_title[:56] or f"Выпуск {line_season}",
            default_season=line_season,
        )
        games.append({
            "shortcode": code,
            "source": "schedule_summary",
            "season": line_season,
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
            "price": extract_price(raw_desc, default=default_price),
            "desc": f"{clean_desc_title}. Бронируйте стол заранее: команды 2–10 человек или сборная для одиночных игроков.",
            "image_path": pick_clean_art_for_game(f"{title} {raw_desc}", site_dir=site_dir),
            "data_game": f"{title} ({date_short} в {time_str})",
        })

    return games


def parse_results_item(item: Dict[str, Any], site_dir: str, user_agent: str) -> Dict[str, Any]:
    """Parses a game results post dynamically for any season, episode, or theme."""
    code = item["code"]
    caption = item.get("caption") or ""
    post_date: datetime = item["date_utc"]
    lines = [line.strip() for line in caption.split("\n") if line.strip()]
    first_line = lines[0] if lines else "Итоги игры"
    fl_lower = first_line.lower()

    title = re.sub(r"[🎬⚡️🌲🔥✨]+", "", first_line).strip()
    if not title.lower().startswith("итоги"):
        title = f"Итоги: {title}"

    badge = f"{post_date.day:02d} {MONTHS_RU.get(post_date.month, '')}"
    ep_match = re.search(r"s0?(\d+)\s*e0?(\d+)", fl_lower)
    if ep_match:
        s_num, e_num = int(ep_match.group(1)), int(ep_match.group(2))
        badge += f" · Сезон {s_num:02d} Эпизод {e_num:02d}"
        if "halloween" in fl_lower:
            title = f"Итоги {e_num} игры: Halloween Vibes 🎃"
        elif f"эпизод {e_num:02d}" not in title.lower():
            title = f"Итоги {e_num} игры: Сезон {s_num:02d} Эпизод {e_num:02d} 🎬"
    elif "гарри" in fl_lower or "поттер" in fl_lower:
        badge += " · Спецвыпуск"
        title = "Итоги: Вселенная Гарри Поттера ⚡"
    elif "сумерк" in fl_lower:
        badge += " · Франшиза"
        title = "Итоги: Сага «Сумерки» 🐺"
    elif "новогод" in fl_lower:
        badge += " · Спецвыпуск"
        title = "Итоги: Новогодний Киноквиз 🎄"
    elif "superaction" in fl_lower or "обо вс" in fl_lower:
        badge += " · Спецформат"
        title = "Итоги: Superaction «Обо всём» 🔥"
    else:
        badge += " · Киноквиз ACTION"

    podium_entries = []
    for line in lines[1:]:
        if line.startswith("🥇") or re.search(r"\b1\s*место\b", line.lower()):
            team = re.sub(r"🥇|1\s*место", "", line, flags=re.IGNORECASE).replace(":", "").strip(" -—–")
            podium_entries.append({"label": "1 место:", "team": team})
        elif line.startswith("🥈") or re.search(r"\b2\s*место\b", line.lower()):
            team = re.sub(r"🥈|2\s*место", "", line, flags=re.IGNORECASE).replace(":", "").strip(" -—–")
            podium_entries.append({"label": "2 место:", "team": team})
        elif line.startswith("🥉") or re.search(r"\b3\s*место\b", line.lower()):
            team = re.sub(r"🥉|3\s*место", "", line, flags=re.IGNORECASE).replace(":", "").strip(" -—–")
            podium_entries.append({"label": "3 место:", "team": team})

    images_dir = os.path.join(site_dir, "assets", "images")
    raw_slides = [u for u in (item.get("slide_urls") or []) if u]
    if not raw_slides and item.get("display_uri"):
        raw_slides = [item["display_uri"]]

    downloaded_slides: List[str] = []
    # Reuse any already-saved slides for this shortcode (result-YYYYMMDD-code-{i}.jpg)
    for slide_idx in range(max(1, min(len(raw_slides), 4))):
        existing_slide = None
        if os.path.isdir(images_dir):
            suffix = f"-{code}-{slide_idx}.jpg"
            for fn in sorted(os.listdir(images_dir)):
                if suffix in fn:
                    existing_slide = f"assets/images/{fn}"
                    break
        if existing_slide:
            downloaded_slides.append(existing_slide)
        elif slide_idx < len(raw_slides):
            rel_path = f"assets/images/result-{post_date.strftime('%Y%m%d')}-{code}-{slide_idx}.jpg"
            abs_path = os.path.join(site_dir, rel_path)
            if download_media(raw_slides[slide_idx], abs_path, user_agent):
                downloaded_slides.append(rel_path)

    image_rel_path = downloaded_slides[0] if downloaded_slides else "assets/images/gal-team-dnk-halloween-4x3.jpg"
    hall_image = downloaded_slides[0] if downloaded_slides else image_rel_path

    if len(downloaded_slides) >= 4:
        podium_images = [downloaded_slides[1], downloaded_slides[2], downloaded_slides[3]]
    elif len(downloaded_slides) == 3:
        podium_images = [downloaded_slides[0], downloaded_slides[1], downloaded_slides[2]]
    elif len(downloaded_slides) == 2:
        podium_images = [downloaded_slides[1], downloaded_slides[0], downloaded_slides[1]]
    else:
        podium_images = [image_rel_path, image_rel_path, image_rel_path]

    return {
        "shortcode": code,
        "source": "instagram",
        "date_utc": post_date.isoformat(),
        "badge": badge,
        "title": title,
        "podium": podium_entries,
        "image_path": image_rel_path,
        "hall_image": hall_image,
        "podium_images": podium_images,
        "slides": downloaded_slides,
        "ig_url": f"https://www.instagram.com/{PROFILE_USERNAME}/p/{code}/",
    }


def parse_standings_item(item: Dict[str, Any]) -> List[Dict[str, Any]]:
    """
    Dynamically parses season standings from Instagram caption text.
    Supports any team names, league section headers ('Джедаи' / 'Падаваны'),
    numbered/bulleted lines, and decimal points with comma or dot.
    """
    caption = item.get("caption") or ""
    lines = [ln.strip() for ln in caption.split("\n") if ln.strip()]

    current_league: Optional[str] = None
    parsed: Dict[str, Dict[str, Any]] = {}

    entry_re = re.compile(
        r"^(?:[\d]{1,2}[\.\)]\s*|[🥇🥈🥉🏅⚔️🌟⭐•\-–—]+\s*)?"
        r"(.+?)"
        r"\s*(?:[—–\-:]|\()\s*"
        r"(\d+(?:[,\.]\d+)?)\s*(?:балл[а-я]*|б\.?)?\)?[\s\.]*$",
        re.IGNORECASE,
    )

    for line in lines:
        low = line.lower()
        if "джеда" in low and not re.search(r"\d+(?:[,\.]\d+)?\s*(?:балл|б\.)", low):
            current_league = "jedi"
            continue
        if "падаван" in low and not re.search(r"\d+(?:[,\.]\d+)?\s*(?:балл|б\.)", low):
            current_league = "padawan"
            continue

        m = entry_re.match(line)
        if not m:
            continue

        raw_team = re.sub(r"^[🥇🥈🥉🏅⚔️🌟⭐🔥✨\s]+", "", m.group(1)).strip(" «»\"'")
        if not raw_team or len(raw_team) < 2 or len(raw_team) > 60:
            continue
        if any(skip in raw_team.lower() for skip in ("сезон", "итого", "игра", "турнир", "место")):
            continue

        try:
            pts = float(m.group(2).replace(",", "."))
        except ValueError:
            continue

        league = current_league or KNOWN_TEAMS_LEAGUE.get(raw_team.lower())
        key = raw_team.lower()
        parsed[key] = {"team": raw_team, "points": pts, "league": league}

    if not parsed:
        # Secondary fallback: search for known teams mentioned inline with "N балл"
        for team_key, league in KNOWN_TEAMS_LEAGUE.items():
            pattern = re.compile(re.escape(team_key) + r"[^\d]{1,40}?(\d+(?:[,\.]\d+)?)\s*балл", re.IGNORECASE)
            m = pattern.search(caption)
            if m:
                try:
                    pts = float(m.group(1).replace(",", "."))
                    parsed[team_key] = {"team": team_key.title(), "points": pts, "league": league}
                except ValueError:
                    pass

    result = list(parsed.values())
    result.sort(key=lambda x: x["points"], reverse=True)

    # Assign default league if a standings post had no league headers
    for idx, entry in enumerate(result):
        if not entry.get("league"):
            entry["league"] = "jedi" if idx < max(1, (len(result) * 2) // 3) else "padawan"

    return result


# ---------------------------------------------------------------------------
# Local schedule.json source of truth
# ---------------------------------------------------------------------------

def load_local_schedule(schedule_path: str, now_krg: datetime) -> Tuple[List[Dict[str, Any]], Dict[str, Any]]:
    """
    Loads curated/manual games from schedule.json.
    Returns (normalized_games, meta_dict) where meta_dict may include hidden_dates, season, instagram_schedule_url.
    """
    meta: Dict[str, Any] = {
        "season": DEFAULT_SEASON,
        "default_time": DEFAULT_TIME,
        "default_price": DEFAULT_PRICE,
        "instagram_schedule_url": None,
        "hidden_dates": set(),
        "photo_reports": [],
        "exists": False,
    }
    if not os.path.exists(schedule_path):
        return [], meta

    try:
        with open(schedule_path, "r", encoding="utf-8") as f:
            raw = json.load(f)
    except Exception as exc:
        logger.warning("Could not read %s: %s", schedule_path, exc)
        return [], meta

    meta["exists"] = True
    meta["season"] = raw.get("season") or DEFAULT_SEASON
    meta["default_time"] = raw.get("default_time") or DEFAULT_TIME
    meta["default_price"] = raw.get("default_price") or DEFAULT_PRICE
    meta["instagram_schedule_url"] = raw.get("instagram_schedule_url") or None

    games: List[Dict[str, Any]] = []
    for entry in raw.get("games") or []:
        if not isinstance(entry, dict):
            continue
        raw_date = str(entry.get("date") or entry.get("date_key") or entry.get("date_str") or "").strip()
        date_parts = parse_game_date_parts(raw_date, now_krg=now_krg)
        if not date_parts:
            logger.warning("Skipping schedule.json entry with invalid date: %s", entry)
            continue

        y, mo, d = date_parts
        date_key = f"{y:04d}-{mo:02d}-{d:02d}"
        if entry.get("hidden") or entry.get("cancelled"):
            meta["hidden_dates"].add(date_key)
            continue

        dt_game = datetime(y, mo, d, tzinfo=KRG_TZ)
        day_name = DAYS_RU.get(dt_game.weekday(), "ВТ")
        day_full = DAYS_RU_FULL.get(dt_game.weekday(), "Вторник")
        date_str = f"{d:02d} {MONTHS_RU[mo]}"
        date_short = f"{d:02d}.{mo:02d}"
        time_str = str(entry.get("time") or meta["default_time"]).strip()
        title = str(entry.get("title") or "").strip()
        if not title:
            continue

        season_label = str(entry.get("season") or extract_season_label(title, default=meta["season"]))
        inferred_title, inferred_tag, inferred_cat = infer_title_tag_category(
            title,
            fallback_title=title,
            default_season=season_label,
        )
        tag = str(entry.get("tag") or inferred_tag).strip()
        category = str(entry.get("category") or inferred_cat).strip()
        price = str(entry.get("price") or meta["default_price"]).strip()
        desc = str(
            entry.get("desc")
            or "Нестандартные раунды, любимые кадры и драйв большого кинобаттла. Собирай команду от 2 до 10 человек или приходи один!"
        ).strip()
        image_path = str(entry.get("image") or pick_clean_art_for_game(title)).strip()

        games.append({
            "shortcode": "schedule-json",
            "source": "schedule_json",
            "season": season_label,
            "date_key": date_key,
            "date_utc": dt_game.isoformat(),
            "date_str": date_str,
            "date_short": date_short,
            "time_str": time_str,
            "day_name": day_name,
            "day_full": day_full,
            "title": title or inferred_title,
            "tag": tag,
            "category": category,
            "price": price,
            "desc": desc,
            "image_path": image_path,
            "data_game": str(entry.get("data_game") or f"{title} ({date_short} в {time_str})"),
        })

    photo_reports: List[Dict[str, Any]] = []
    for rep in raw.get("photo_reports") or []:
        if not isinstance(rep, dict) or not rep.get("title"):
            continue
        code = str(rep.get("shortcode") or "").strip()
        ig_url = str(rep.get("ig_url") or (f"https://www.instagram.com/{PROFILE_USERNAME}/p/{code}/" if code else f"https://www.instagram.com/{PROFILE_USERNAME}/")).strip()
        if not code:
            m_code = re.search(r"/p/([^/]+)/?", ig_url)
            code = m_code.group(1) if m_code else re.sub(r"[^a-zA-Z0-9_-]", "", str(rep.get("date") or rep["title"]))[:24]

        raw_podium = rep.get("podium") or []
        podium: List[Dict[str, str]] = []
        for idx, p in enumerate(raw_podium[:3], start=1):
            if isinstance(p, dict) and p.get("team"):
                podium.append({"label": str(p.get("label") or f"{idx} место:"), "team": str(p["team"]).strip()})
            elif isinstance(p, str) and p.strip():
                podium.append({"label": f"{idx} место:", "team": p.strip()})

        cover = str(rep.get("image") or rep.get("image_path") or "assets/images/gal-team-dnk-halloween-4x3.jpg").strip()
        hall_image = str(rep.get("hall_image") or cover).strip()
        raw_podium_imgs = [str(x).strip() for x in (rep.get("podium_images") or []) if str(x).strip()]
        podium_images = [
            raw_podium_imgs[i] if i < len(raw_podium_imgs) else (raw_podium_imgs[-1] if raw_podium_imgs else cover)
            for i in range(3)
        ]

        date_iso = str(rep.get("date_utc") or rep.get("date") or "").strip()
        if re.match(r"^\d{4}-\d{2}-\d{2}$", date_iso):
            date_iso = f"{date_iso}T21:00:00+00:00"

        photo_reports.append({
            "shortcode": code,
            "source": "schedule_json",
            "date_utc": date_iso or "2026-01-01T00:00:00+00:00",
            "badge": str(rep.get("badge") or "").strip(),
            "title": str(rep["title"]).strip(),
            "podium": podium,
            "image_path": cover,
            "hall_image": hall_image,
            "podium_images": podium_images,
            "editorial_label": str(rep.get("editorial_label") or "").strip(),
            "editorial_title": str(rep.get("editorial_title") or "").strip(),
            "editorial_alt": str(rep.get("editorial_alt") or "").strip(),
            "editorial_hall_url": str(rep.get("editorial_hall_url") or "").strip(),
            "editorial_hall_label": str(rep.get("editorial_hall_label") or "").strip(),
            "editorial_hall_title": str(rep.get("editorial_hall_title") or "").strip(),
            "podium_subtitles": list(rep.get("podium_subtitles") or []),
            "ig_url": ig_url,
            "pin_editorial": bool(rep.get("pin_editorial")),
        })

    meta["photo_reports"] = photo_reports
    return games, meta


def save_local_schedule(schedule_path: str, payload: Dict[str, Any]) -> None:
    with open(schedule_path, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=2)
        f.write("\n")
    logger.info("Saved local schedule to %s", schedule_path)


def upsert_schedule_json_game(
    schedule_path: str,
    date_str: str,
    title: str,
    now_krg: datetime,
    time_str: str = DEFAULT_TIME,
    tag: Optional[str] = None,
    category: Optional[str] = None,
    price: str = DEFAULT_PRICE,
    desc: Optional[str] = None,
    image: Optional[str] = None,
) -> Dict[str, Any]:
    """Adds or updates a game in schedule.json by normalized date."""
    parts = parse_game_date_parts(date_str, now_krg=now_krg)
    if not parts:
        raise ValueError(f"Не удалось распознать дату: {date_str!r}. Используйте формат YYYY-MM-DD (например, 2027-01-05).")
    y, mo, d = parts
    date_key = f"{y:04d}-{mo:02d}-{d:02d}"

    if os.path.exists(schedule_path):
        with open(schedule_path, "r", encoding="utf-8") as f:
            data = json.load(f)
    else:
        data = {
            "version": 1,
            "season": extract_season_label(title, default=DEFAULT_SEASON),
            "default_time": DEFAULT_TIME,
            "default_price": DEFAULT_PRICE,
            "instagram_schedule_url": f"https://www.instagram.com/{PROFILE_USERNAME}/",
            "games": [],
        }

    _, inferred_tag, inferred_cat = infer_title_tag_category(title, fallback_title=title, default_season=data.get("season", DEFAULT_SEASON))
    new_entry = {
        "date": date_key,
        "time": time_str or data.get("default_time", DEFAULT_TIME),
        "title": title.strip(),
        "tag": (tag or inferred_tag).strip(),
        "category": (category or inferred_cat).strip(),
        "price": (price or data.get("default_price", DEFAULT_PRICE)).strip(),
        "desc": (
            desc
            or "Нестандартные раунды, любимые кадры и драйв большого кинобаттла. Собирай команду от 2 до 10 человек или приходи один!"
        ).strip(),
        "image": (image or pick_clean_art_for_game(title)).strip(),
    }

    games = [g for g in (data.get("games") or []) if isinstance(g, dict) and g.get("date") != date_key]
    games.append(new_entry)
    games.sort(key=lambda g: str(g.get("date", "9999-99-99")))
    data["games"] = games
    save_local_schedule(schedule_path, data)
    return new_entry


def remove_schedule_json_game(schedule_path: str, date_str: str, now_krg: datetime) -> bool:
    """Marks a game date as hidden in schedule.json so it is removed from index.html and ignored on sync."""
    parts = parse_game_date_parts(date_str, now_krg=now_krg)
    if not parts:
        raise ValueError(f"Не удалось распознать дату: {date_str!r}.")
    date_key = f"{parts[0]:04d}-{parts[1]:02d}-{parts[2]:02d}"

    if os.path.exists(schedule_path):
        with open(schedule_path, "r", encoding="utf-8") as f:
            data = json.load(f)
    else:
        data = {
            "version": 1,
            "season": DEFAULT_SEASON,
            "default_time": DEFAULT_TIME,
            "default_price": DEFAULT_PRICE,
            "games": [],
        }

    games = [g for g in (data.get("games") or []) if not (isinstance(g, dict) and g.get("date") == date_key)]
    games.append({"date": date_key, "hidden": True})
    games.sort(key=lambda g: str(g.get("date", "9999-99-99")))
    data["games"] = games
    save_local_schedule(schedule_path, data)
    return True


def prune_schedule_json(schedule_path: str, now_krg: datetime) -> int:
    """Removes expired games from schedule.json. Returns count removed."""
    if not os.path.exists(schedule_path):
        return 0
    with open(schedule_path, "r", encoding="utf-8") as f:
        data = json.load(f)
    games = data.get("games") or []
    kept = []
    removed = 0
    for g in games:
        if not isinstance(g, dict):
            continue
        cutoff = parse_game_cutoff_datetime(str(g.get("date") or ""), now_krg=now_krg, date_key=g.get("date"))
        if cutoff < now_krg:
            removed += 1
        else:
            kept.append(g)
    if removed > 0:
        data["games"] = kept
        save_local_schedule(schedule_path, data)
    return removed


# ---------------------------------------------------------------------------
# HTML Generators & Updaters
# ---------------------------------------------------------------------------

def split_hero_title(title: str) -> str:
    """Formats poster title into 2 clean lines with gold emphasis on the second line."""
    esc = html.escape(title)
    if ": " in esc:
        a, b = esc.split(": ", 1)
        return f'{a}<br><span class="text-gold">{b}</span>'
    if " · " in esc:
        a, b = esc.split(" · ", 1)
        return f'{a}<br><span class="text-gold">· {b}</span>'
    words = esc.split()
    if len(words) >= 2:
        mid = max(1, len(words) // 2)
        return f'{" ".join(words[:mid])}<br><span class="text-gold">{" ".join(words[mid:])}</span>'
    return f'<span class="text-gold">{esc}</span>'


def generate_hero_poster_html(featured_game: Optional[Dict[str, Any]], default_season: str = DEFAULT_SEASON) -> str:
    """Generates Hero Premiere Card HTML matching Cinema Festival Awards Night design."""
    if not featured_game:
        season_esc = html.escape(default_season)
        return f"""        <div class="poster">
          <div class="poster-ribbon">Следующая премьера</div>
          <div class="poster-head">
            <span>{season_esc}</span>
            <span>СКОРО В АФИШЕ · 19:30</span>
          </div>
          <div class="poster-art">
            <img src="assets/images/logo-hd.png?v=2" alt="ACTION Киноквиз — Новый выпуск {season_esc}" width="1328" height="906">
          </div>
          <div class="poster-title">Новый выпуск<br><span class="text-gold">{season_esc}</span></div>
          <div class="gold-line poster-divider"></div>
          <div class="poster-footer">
            <div class="poster-venue">
              <a href="{VENUE_2GIS_URL}" target="_blank" rel="noopener">Бар «То Место» (2GIS ↗)</a><br>
              пр. Нуркена Абдирова, 5
            </div>
            <div class="poster-price">{DEFAULT_PRICE}</div>
          </div>
          <button class="btn full" type="button" data-open>Предзапись на игру →</button>
        </div>"""

    title = featured_game.get("title", f"Новый выпуск {default_season}")
    season = html.escape(featured_game.get("season") or extract_season_label(title, default=default_season))
    title_html = split_hero_title(title)
    img_src = html.escape(featured_game.get("image_path", "assets/images/logo-hd.png?v=2"))
    date_str = html.escape(featured_game.get("date_str", "").upper())
    day_name = html.escape(featured_game.get("day_name", "ВТ"))
    time_str = html.escape(featured_game.get("time_str", DEFAULT_TIME))
    price = html.escape(featured_game.get("price", DEFAULT_PRICE))
    data_game = html.escape(featured_game.get("data_game", f"{title} ({date_str} в {time_str})"))
    alt_text = html.escape(f"Афиша {title}")

    return f"""        <div class="poster">
          <div class="poster-ribbon">Следующая премьера</div>
          <div class="poster-head">
            <span>{season}</span>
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
            <div class="poster-price">{price}</div>
          </div>
          <button class="btn full" type="button" data-game="{data_game}">Забронировать стол →</button>
        </div>"""


def generate_schedule_head_html(announcements: List[Dict[str, Any]]) -> str:
    """Generates dynamic <h2> and subtitle <p> for #schedule matching active upcoming games."""
    if not announcements:
        return (
            "        <h2>Ближайшие игры</h2>\n"
            "        <p>Анонс новых премьер скоро появится в нашем Instagram — оставить предзапись для команды можно уже сейчас.</p>"
        )

    months: List[int] = []
    for a in announcements:
        dk = a.get("date_key", "")
        m = re.match(r"^\d{4}-(\d{2})-\d{2}$", dk)
        if m:
            mo = int(m.group(1))
            if mo not in months:
                months.append(mo)

    if len(months) == 1 and months[0] in MONTHS_RU:
        heading = f"Афиша {MONTHS_RU[months[0]]}"
    elif len(months) == 2 and all(mo in MONTHS_RU for mo in months):
        heading = f"Афиша {MONTHS_RU[months[0]]} и {MONTHS_RU[months[1]]}"
    else:
        heading = "Ближайшие игры"

    n = len(announcements)
    premiere_word = pluralize_ru(n, "ближайшая премьера", "ближайшие премьеры", "ближайших премьер")
    titles_preview = ", ".join(a.get("title", "") for a in announcements[:4] if a.get("title"))
    if n > 4:
        titles_preview += " и другие игры"

    subtitle = f"{n} {premiere_word}: {titles_preview}. Бронируй стол заранее!"
    return f"        <h2>{html.escape(heading)}</h2>\n        <p>{html.escape(subtitle)}</p>"


def generate_schedule_link_html(schedule_url: Optional[str]) -> str:
    """Generates the Instagram schedule CTA link in #schedule footer."""
    url = schedule_url or f"https://www.instagram.com/{PROFILE_USERNAME}/"
    return f'        <a class="btn outline" href="{html.escape(url)}" target="_blank" rel="noopener">Расписание в Instagram ↗</a>'


def generate_games_html(announcements: List[Dict[str, Any]], default_season: str = DEFAULT_SEASON) -> str:
    """Generates schedule cards in Cinema Festival Awards Night style."""
    if not announcements:
        season_esc = html.escape(default_season)
        return f"""          <article class="game featured" data-category="season">
            <div class="game-top"><strong>ВТОРНИК · 19:30</strong><span>Открыта предзапись</span></div>
            <div class="game-thumb">
              <img src="assets/images/logo-hd.png?v=2" alt="ACTION Киноквиз — Новый выпуск {season_esc}" width="960" height="540" loading="lazy">
            </div>
            <div class="game-body">
              <h3>Новый выпуск {season_esc}</h3>
              <div class="game-meta-line">{season_esc} · Ближайшая игра</div>
              <div class="game-info">
                <span>19:30 (Вторник)</span>
                <span>Бар «То Место»</span>
                <span>2–10 игроков</span>
                <span>{DEFAULT_PRICE} / чел.</span>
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
        tag = html.escape(a.get("tag", f"{default_season} · Ближайшая игра"))
        desc = html.escape(a.get("desc", ""))
        category = html.escape(a.get("category", "season"))
        price = html.escape(a.get("price", DEFAULT_PRICE))
        data_game = html.escape(a.get("data_game", f"{title} ({DEFAULT_TIME})"))
        day_name = html.escape(a.get("day_name", "ВТ"))
        day_full = html.escape(a.get("day_full", "Вторник"))
        time_str = html.escape(a.get("time_str", DEFAULT_TIME))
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
                <span>{price} / чел.</span>
              </div>
              <p class="game-desc">
                {desc}
              </p>
              <button class="btn full" type="button" data-game="{data_game}">Забронировать стол →</button>
            </div>
          </article>"""
        cards.append(card)

    return "\n\n".join(cards)


def generate_select_games_html(announcements: List[Dict[str, Any]], default_season: str = DEFAULT_SEASON) -> str:
    """Generates <option> elements for the booking modal."""
    if not announcements:
        season_esc = html.escape(default_season)
        return f'            <option value="Новый выпуск {season_esc} (ВТ в 19:30)">Новый выпуск {season_esc} (Вторник в 19:30) — Предзапись</option>'

    options = []
    for i, a in enumerate(announcements):
        title = html.escape(a.get("title", ""))
        data_game = html.escape(a.get("data_game", f"{title} ({DEFAULT_TIME})"))
        status_suffix = " — Ближайшая игра" if i == 0 else " — Открыта запись"
        opt_text = (
            f"{title} ({html.escape(a.get('day_name', 'ВТ'))}, "
            f"{html.escape(a.get('date_str', ''))} в {html.escape(a.get('time_str', DEFAULT_TIME))}){status_suffix}"
        )
        options.append(f'            <option value="{data_game}">{opt_text}</option>')
    return "\n".join(options)


def _short_game_label(title: str) -> str:
    """Strips leading 'Итоги ...:' prefix and trailing emojis to produce a concise game name."""
    cleaned = re.sub(r"^итоги(?:\s+\d+\s+игры)?\s*[:—–-]\s*", "", title or "", flags=re.IGNORECASE).strip()
    cleaned = re.sub(r"[\U00010000-\U0010ffff⚡✨🎬🎃🐺🎄🔥]+", "", cleaned).strip()
    return cleaned or "Киноквиза ACTION"


def generate_editorial_html(results: List[Dict[str, Any]]) -> str:
    """Generates the 2-frame Editorial Duo showcase from the latest photo report."""
    if not results:
        return ""

    latest = results[0]
    ig_url = html.escape(latest.get("ig_url") or f"https://www.instagram.com/{PROFILE_USERNAME}/")
    hall_url = html.escape(latest.get("editorial_hall_url") or f"https://www.instagram.com/{PROFILE_USERNAME}/")

    podium = latest.get("podium") or []
    winner_team = podium[0]["team"] if podium else ""
    podium_imgs = latest.get("podium_images") or []
    winner_img = html.escape(podium_imgs[0] if podium_imgs else latest.get("image_path", "assets/images/gal-team-dnk-halloween-4x3.jpg"))
    hall_img = html.escape(latest.get("hall_image") or latest.get("image_path", "assets/images/result-20261107-DfdGpDnHE5G-0.jpg"))

    badge = latest.get("badge", "")
    badge_suffix = badge.split("·", 1)[1].strip() if "·" in badge else (badge or "ACTION Киноквиз")
    # Convert "Сезон 02 Эпизод 04" -> "Сезон 02 · Эпизод 04" when not explicitly overridden
    default_label = re.sub(r"(Сезон\s+\d+)\s+(Эпизод\s+\d+)", r"\1 · \2", badge_suffix)
    ed_label = html.escape(latest.get("editorial_label") or default_label)

    short_game = _short_game_label(latest.get("title", ""))
    ed_title = html.escape(latest.get("editorial_title") or (f"Первое место — {winner_team}" if winner_team else latest.get("title", "Победители игры")))
    ed_alt = html.escape(latest.get("editorial_alt") or (f"Команда {winner_team} — победители {short_game}" if winner_team else latest.get("title", "Победители ACTION Киноквиз")))

    hall_label = html.escape(latest.get("editorial_hall_label") or "Бар «То Место» · Караганда")
    hall_title = html.escape(latest.get("editorial_hall_title") or "Живая атмосфера зала")

    return f"""        <a class="editorial-frame" href="{ig_url}" target="_blank" rel="noopener">
          <img src="{winner_img}" alt="{ed_alt}" width="960" height="720" loading="lazy">
          <div class="editorial-caption">
            <span>{ed_label}</span>
            <strong>{ed_title}</strong>
          </div>
        </a>
        <a class="editorial-frame" href="{hall_url}" target="_blank" rel="noopener">
          <img src="{hall_img}" alt="Игровой зал ACTION Киноквиз" width="960" height="720" loading="lazy">
          <div class="editorial-caption">
            <span>{hall_label}</span>
            <strong>{hall_title}</strong>
          </div>
        </a>"""


def generate_results_html(results: List[Dict[str, Any]]) -> str:
    """Generates <article class="result-card"> elements in Cinema Festival Awards Night style."""
    if not results:
        return ""

    cards = []
    for r in results[:3]:
        badge = html.escape(r.get("badge", ""))
        img_src = html.escape(r.get("image_path", "assets/images/gal-team-dnk-halloween-4x3.jpg"))
        title = html.escape(r.get("title", ""))
        ig_url = html.escape(r.get("ig_url", f"https://www.instagram.com/{PROFILE_USERNAME}/"))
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


def generate_gallery_html(results: List[Dict[str, Any]]) -> str:
    """Generates the 3 podium cards ('Призёры последней игры') from the latest photo report."""
    if not results:
        return ""

    latest = results[0]
    podium = latest.get("podium") or []
    if not podium:
        return ""

    ig_url = html.escape(latest.get("ig_url") or f"https://www.instagram.com/{PROFILE_USERNAME}/")
    podium_imgs = latest.get("podium_images") or []
    fallback_img = latest.get("image_path", "assets/images/gal-team-dnk-halloween-4x3.jpg")
    short_game = _short_game_label(latest.get("title", ""))
    custom_subtitles = latest.get("podium_subtitles") or []
    default_subtitles = [
        f"Победители {short_game}",
        "Серебряные призёры",
        "Бронзовые призёры",
    ]

    cards = []
    for idx, entry in enumerate(podium[:3]):
        place_num = idx + 1
        team = html.escape(entry.get("team", ""))
        bg_img = html.escape(podium_imgs[idx] if idx < len(podium_imgs) and podium_imgs[idx] else fallback_img)
        sub = html.escape(
            custom_subtitles[idx] if idx < len(custom_subtitles) and custom_subtitles[idx] else default_subtitles[idx]
        )
        cards.append(
            f"""        <a class="gal-card" href="{ig_url}" target="_blank" rel="noopener">
          <div class="gal-bg" style="background-image:url('{bg_img}')"></div>
          <h3>{place_num} место: {team}</h3>
          <span>{sub} ↗</span>
        </a>"""
        )

    return "\n\n".join(cards)


def parse_existing_html_results(html_content: str) -> List[Dict[str, Any]]:
    """Extracts existing result cards from index.html so partial Instagram fetches still render 3 cards."""
    m_block = re.search(r"<!-- AUTOSYNC:RESULTS_START -->([\s\S]*?)<!-- AUTOSYNC:RESULTS_END -->", html_content)
    if not m_block:
        return []

    items: List[Dict[str, Any]] = []
    for idx, m_art in enumerate(re.finditer(r'<article\s+class="result-card"[^>]*>([\s\S]*?)</article>', m_block.group(1))):
        body = m_art.group(1)
        m_badge = re.search(r'<span class="result-badge">([^<]+)</span>', body)
        m_img = re.search(r'<img\s+src="([^"]+)"', body)
        m_h3 = re.search(r"<h3>([^<]+)</h3>", body)
        m_href = re.search(r'href="([^"]+)"', body)
        if not m_h3:
            continue

        ig_url = html.unescape(m_href.group(1).strip()) if m_href else f"https://www.instagram.com/{PROFILE_USERNAME}/"
        m_code = re.search(r"/p/([^/]+)/?", ig_url)
        code = m_code.group(1) if m_code else f"html-result-{idx}"

        podium: List[Dict[str, str]] = []
        for mp in re.finditer(r"<div><span>([^<]+)</span>\s*<b>([^<]+)</b></div>", body):
            podium.append({
                "label": html.unescape(mp.group(1).strip()),
                "team": html.unescape(mp.group(2).strip()),
            })

        img_src = html.unescape(m_img.group(1).strip()) if m_img else "assets/images/gal-team-dnk-halloween-4x3.jpg"
        # Preserve relative ordering using synthetic descending fallback dates if no explicit date is known
        synth_date = f"2026-01-01T00:00:{59 - min(idx, 59):02d}+00:00"
        m_ymd = re.search(r"result-(\d{4})(\d{2})(\d{2})-", img_src)
        if m_ymd:
            synth_date = f"{m_ymd.group(1)}-{m_ymd.group(2)}-{m_ymd.group(3)}T20:00:{59 - min(idx, 59):02d}+00:00"

        items.append({
            "shortcode": code,
            "source": "existing_html",
            "date_utc": synth_date,
            "badge": html.unescape(m_badge.group(1).strip()) if m_badge else "",
            "title": html.unescape(m_h3.group(1).strip()),
            "podium": podium,
            "image_path": img_src,
            "hall_image": img_src,
            "podium_images": [img_src, img_src, img_src],
            "ig_url": ig_url,
        })
    return items


def merge_photo_reports(
    ig_results: List[Dict[str, Any]],
    local_reports: List[Dict[str, Any]],
    existing_html_results: List[Dict[str, Any]],
) -> List[Dict[str, Any]]:
    """
    Merges photo reports from Instagram, schedule.json, and existing HTML.
    - Same shortcode: schedule_json overrides instagram overrides existing_html.
    - Distinct posts: ordered newest-first by date_utc (pinned reports first if pin_editorial=True).
    """
    prio_map = {"existing_html": 1, "instagram": 2, "schedule_json": 3}
    by_key: Dict[str, Dict[str, Any]] = {}

    for group in (existing_html_results, ig_results, local_reports):
        for r in group:
            key = (r.get("shortcode") or r.get("ig_url") or r.get("title") or "").strip().lower()
            if not key:
                continue
            existing = by_key.get(key)
            if existing is None or prio_map.get(r.get("source", ""), 0) >= prio_map.get(existing.get("source", ""), 0):
                by_key[key] = r

    merged = list(by_key.values())
    merged.sort(key=lambda x: (1 if x.get("pin_editorial") else 0, str(x.get("date_utc", ""))), reverse=True)
    return merged


def generate_standings_html(standings: List[Dict[str, Any]]) -> str:
    """Generates <tr> elements for <table class="rank-table" id="rankTable">."""
    if not standings:
        return ""

    first_padawan_seen = False
    rows = []
    for pos, item in enumerate(standings, start=1):
        team = html.escape(item["team"])
        pts = f"{item['points']:.1f} баллов"
        league = item["league"]
        league_display = "Джедаи" if league == "jedi" else "Падаваны"
        is_top_padawan = league == "padawan" and not first_padawan_seen
        if is_top_padawan:
            first_padawan_seen = True
        team_display = f"<b>{team}</b>" if pos <= 3 or is_top_padawan else team
        rows.append(
            f'              <tr data-league="{league}"><td class="pos">{pos:02d}</td><td>{team_display}</td><td>{league_display}</td><td class="pts">{pts}</td></tr>'
        )

    rows.append(
        '              <tr style="background:rgba(245,197,24,0.08)"><td class="pos">+</td><td style="color:var(--gold);font-weight:800">Твоя новая команда?</td><td>Ждём вас</td><td class="pts">+3.0 балла</td></tr>'
    )
    return "\n".join(rows)


def build_active_games_payload(announcements: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """Builds the structured active_games list consumed directly by whatsapp-bot/src/games/gameLoader.js."""
    payload: List[Dict[str, Any]] = []
    for idx, a in enumerate(announcements, start=1):
        payload.append({
            "id": f"game-{idx}",
            "title": a.get("title", ""),
            "dateKey": a.get("date_key", ""),
            "dateStr": a.get("date_str", ""),
            "timeStr": a.get("time_str", DEFAULT_TIME),
            "dayName": a.get("day_name", "ВТ"),
            "price": a.get("price", DEFAULT_PRICE),
            "status": "Ближайшая игра" if idx == 1 else "Открыта запись",
            "desc": a.get("desc", ""),
            "imagePath": a.get("image_path", ""),
            "rawOptionValue": a.get("data_game", f"{a.get('title', '')} ({a.get('date_short', '')} в {a.get('time_str', DEFAULT_TIME)})"),
        })
    return payload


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
    return {"version": 3, "profile": PROFILE_USERNAME, "last_sync_utc": None, "processed_posts": {}, "active_games": []}


def save_state(state_path: str, state: Dict[str, Any]) -> None:
    try:
        with open(state_path, "w", encoding="utf-8") as f:
            json.dump(state, f, ensure_ascii=False, indent=2)
            f.write("\n")
        logger.info("Saved sync state to %s", state_path)
    except Exception as exc:
        logger.error("Could not write state file %s: %s", state_path, exc)


def merge_and_filter_announcements(
    announcements: List[Dict[str, Any]],
    now_krg: datetime,
    hidden_dates: Optional[set] = None,
) -> List[Dict[str, Any]]:
    """
    Filters out expired or hidden games, deduplicates by date_key using source priority
    (schedule_json > announcement > schedule_summary > existing_html), and sorts chronologically.
    """
    hidden = hidden_dates or set()
    by_date: Dict[str, Dict[str, Any]] = {}
    for a in announcements:
        date_key = a.get("date_key") or ""
        if date_key and date_key in hidden:
            logger.info("Game '%s' on %s hidden via schedule.json.", a.get("title"), date_key)
            continue

        cutoff = parse_game_cutoff_datetime(a.get("date_str", ""), now_krg=now_krg, date_key=date_key or None)
        if cutoff < now_krg:
            logger.info(
                "Game '%s' on %s has expired (cutoff %s < now %s). Removed from schedule.",
                a.get("title"), a.get("date_str"), cutoff.strftime("%Y-%m-%d %H:%M"), now_krg.strftime("%Y-%m-%d %H:%M"),
            )
            continue

        key = date_key or a.get("date_str", "")
        existing = by_date.get(key)
        if existing is None:
            by_date[key] = a
            continue

        new_prio = SOURCE_PRIORITY.get(a.get("source", ""), 0)
        old_prio = SOURCE_PRIORITY.get(existing.get("source", ""), 0)
        if new_prio > old_prio:
            by_date[key] = a

    active = list(by_date.values())
    active.sort(key=lambda x: x.get("date_key", "9999-99-99"))
    return active


def parse_existing_html_games(html_content: str, now_krg: datetime) -> List[Dict[str, Any]]:
    """Extracts existing game cards from index.html so future dates survive Instagram downtime or truncation."""
    m_block = re.search(r"<!-- AUTOSYNC:GAMES_START -->([\s\S]*?)<!-- AUTOSYNC:GAMES_END -->", html_content)
    if not m_block:
        return []

    games: List[Dict[str, Any]] = []
    for m_art in re.finditer(r'<article\s+class="game[^"]*"\s+data-category="([^"]*)"[^>]*>([\s\S]*?)</article>', m_block.group(1)):
        category = m_art.group(1) or "season"
        body = m_art.group(2)
        m_top = re.search(r'<div class="game-top"><strong>([^<]+)</strong>', body)
        m_img = re.search(r'<img\s+src="([^"]+)"', body)
        m_h3 = re.search(r"<h3>([^<]+)</h3>", body)
        m_tag = re.search(r'<div class="game-meta-line">([^<]+)</div>', body)
        m_desc = re.search(r'<p class="game-desc">([\s\S]*?)</p>', body)
        m_btn = re.search(r'data-game="([^"]+)"', body)
        m_price = re.search(r"<span>([^<]*(?:₸|тг)[^<]*)</span>", body, re.IGNORECASE)

        top_text = html.unescape(m_top.group(1).strip()) if m_top else ""
        title = html.unescape(m_h3.group(1).strip()) if m_h3 else ""
        if not title:
            continue

        time_str = DEFAULT_TIME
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
        price = extract_price(html.unescape(m_price.group(1))) if m_price else DEFAULT_PRICE
        tag_text = html.unescape(m_tag.group(1).strip()) if m_tag else DEFAULT_SEASON

        games.append({
            "shortcode": "existing-html",
            "source": "existing_html",
            "season": extract_season_label(f"{title} {tag_text}", default=DEFAULT_SEASON),
            "date_key": f"{y:04d}-{mo:02d}-{d:02d}",
            "date_utc": dt_game.isoformat(),
            "date_str": date_str,
            "date_short": date_short,
            "time_str": time_str,
            "day_name": DAYS_RU.get(dt_game.weekday(), "ВТ"),
            "day_full": DAYS_RU_FULL.get(dt_game.weekday(), "Вторник"),
            "title": title,
            "tag": tag_text,
            "category": category,
            "price": price,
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
            time_str = featured_game.get("time_str", DEFAULT_TIME)
            node["name"] = f"ACTION Киноквиз — {featured_game.get('title', DEFAULT_SEASON)}"
            node["startDate"] = f"{featured_game['date_key']}T{time_str}:00+05:00"
            img_path = featured_game.get("image_path", "assets/images/logo-hd.png").split("?")[0]
            node["image"] = f"https://action-kinoquiz-krg.web.app/{img_path}"
            if featured_game.get("desc"):
                node["description"] = featured_game["desc"]
            price_digits = re.sub(r"\D", "", featured_game.get("price", ""))
            if price_digits and isinstance(node.get("offers"), dict):
                node["offers"]["price"] = price_digits
            updated = True
            break

    if not updated:
        return html_content

    new_json = "\n" + json.dumps(data, ensure_ascii=False, indent=2) + "\n"
    return html_content[:m.start(2)] + new_json + html_content[m.end(2):]


# ---------------------------------------------------------------------------
# Core Synchronization Entrypoint
# ---------------------------------------------------------------------------

def run_sync(
    site_dir: str,
    limit: int = DEFAULT_LIMIT,
    dry_run: bool = False,
    local_only: bool = False,
    now_krg: Optional[datetime] = None,
    now_utc: Optional[datetime] = None,
    fetcher=None,
) -> Dict[str, Any]:
    """Runs full sync and returns summary dict (easy to test deterministically)."""
    site_dir = os.path.abspath(site_dir)
    index_html_path = os.path.join(site_dir, "index.html")
    state_file_path = os.path.join(site_dir, "instagram_state.json")
    schedule_file_path = os.path.join(site_dir, "schedule.json")

    if not os.path.exists(index_html_path):
        raise FileNotFoundError(f"index.html not found at {index_html_path}")

    with open(index_html_path, "r", encoding="utf-8") as f:
        original_html = f.read()

    now_krg = now_krg or datetime.now(KRG_TZ)
    now_utc = now_utc or datetime.now(timezone.utc)
    logger.info("Starting synchronization for %s in %s (KRG: %s)", PROFILE_USERNAME, site_dir, now_krg.strftime("%Y-%m-%d %H:%M:%S"))

    state = load_state(state_file_path)
    processed_posts = state.get("processed_posts", {})
    updated_posts = dict(processed_posts)

    # 1. Load local schedule.json & existing HTML games
    local_games, schedule_meta = load_local_schedule(schedule_file_path, now_krg)
    existing_html_games = parse_existing_html_games(original_html, now_krg)
    default_season = schedule_meta.get("season") or DEFAULT_SEASON

    # 2. Fetch Instagram posts (unless local_only)
    timeline_posts: List[Dict[str, Any]] = []
    fetch_meta: Dict[str, Any] = {"ok": True, "method": "skipped", "session_expired": False, "error": None}
    user_agent = USER_AGENT_FALLBACK

    if not local_only:
        if fetcher is not None:
            timeline_posts, fetch_meta = fetcher(limit=limit)
        else:
            timeline_posts, fetch_meta = fetch_timeline_posts(limit=limit)

    alert_sent = maybe_notify_sync_health(state, fetch_meta, now_utc=now_utc, dry_run=dry_run)

    ig_announcements: List[Dict[str, Any]] = []
    results_list: List[Dict[str, Any]] = []
    standings_list: List[Dict[str, Any]] = []
    latest_summary_url = schedule_meta.get("instagram_schedule_url") or state.get("latest_schedule_url")

    for item in timeline_posts:
        code = item["code"]
        caption = item.get("caption", "")
        post_type = classify_post(caption)
        logger.info("Post %s classified as %s", code, post_type)

        if post_type == "ANNOUNCEMENT":
            parsed_a = parse_announcement_item(item, site_dir, user_agent, now_krg, default_season=default_season)
            ig_announcements.append(parsed_a)
            updated_posts[code] = {
                "type": "ANNOUNCEMENT",
                "date_utc": parsed_a["date_utc"],
                "title": parsed_a["title"],
                "date_str": parsed_a["date_str"],
                "image_path": parsed_a["image_path"],
            }
        elif post_type == "SCHEDULE_SUMMARY":
            parsed_games = parse_schedule_summary_item(item, site_dir, user_agent, now_krg, default_season=default_season)
            ig_announcements.extend(parsed_games)
            if not latest_summary_url or parsed_games:
                latest_summary_url = f"https://www.instagram.com/{PROFILE_USERNAME}/p/{code}/"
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
            if parsed_s:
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

    # 3. Merge all sources safely (schedule.json > IG announcement > IG summary > existing HTML)
    combined_candidates = []
    combined_candidates.extend(existing_html_games)
    combined_candidates.extend(ig_announcements)
    combined_candidates.extend(local_games)

    active_announcements = merge_and_filter_announcements(
        combined_candidates,
        now_krg=now_krg,
        hidden_dates=schedule_meta.get("hidden_dates"),
    )
    logger.info(
        "Active upcoming games (%d): %s",
        len(active_announcements),
        [a["data_game"] for a in active_announcements],
    )

    html_content = original_html

    # Update Hero Poster & JSON-LD Event
    featured_game = active_announcements[0] if active_announcements else None
    html_content = update_jsonld_event(html_content, featured_game)
    html_content, _ = update_delimited_block(
        html_content,
        "<!-- AUTOSYNC:HERO_POSTER_START -->",
        "<!-- AUTOSYNC:HERO_POSTER_END -->",
        generate_hero_poster_html(featured_game, default_season=default_season),
    )

    # Update Schedule Header & Instagram Schedule Link (optional markers if present)
    if "<!-- AUTOSYNC:SCHEDULE_HEAD_START -->" in html_content:
        html_content, _ = update_delimited_block(
            html_content,
            "<!-- AUTOSYNC:SCHEDULE_HEAD_START -->",
            "<!-- AUTOSYNC:SCHEDULE_HEAD_END -->",
            generate_schedule_head_html(active_announcements),
        )
    if "<!-- AUTOSYNC:SCHEDULE_LINK_START -->" in html_content:
        html_content, _ = update_delimited_block(
            html_content,
            "<!-- AUTOSYNC:SCHEDULE_LINK_START -->",
            "<!-- AUTOSYNC:SCHEDULE_LINK_END -->",
            generate_schedule_link_html(latest_summary_url),
        )

    # Update Games & Booking Select Sections
    html_content, _ = update_delimited_block(
        html_content,
        "<!-- AUTOSYNC:GAMES_START -->",
        "<!-- AUTOSYNC:GAMES_END -->",
        generate_games_html(active_announcements, default_season=default_season),
    )
    html_content, _ = update_delimited_block(
        html_content,
        "<!-- AUTOSYNC:SELECT_GAMES_START -->",
        "<!-- AUTOSYNC:SELECT_GAMES_END -->",
        generate_select_games_html(active_announcements, default_season=default_season),
    )

    local_reports = schedule_meta.get("photo_reports") or []
    merged_results: List[Dict[str, Any]] = []
    if results_list or local_reports:
        existing_html_results = parse_existing_html_results(original_html)
        merged_results = merge_photo_reports(results_list, local_reports, existing_html_results)

    if merged_results:
        html_content, _ = update_delimited_block(
            html_content,
            "<!-- AUTOSYNC:RESULTS_START -->",
            "<!-- AUTOSYNC:RESULTS_END -->",
            generate_results_html(merged_results),
        )
        if "<!-- AUTOSYNC:EDITORIAL_START -->" in html_content:
            editorial_html = generate_editorial_html(merged_results)
            if editorial_html:
                html_content, _ = update_delimited_block(
                    html_content,
                    "<!-- AUTOSYNC:EDITORIAL_START -->",
                    "<!-- AUTOSYNC:EDITORIAL_END -->",
                    editorial_html,
                )
        if "<!-- AUTOSYNC:GALLERY_START -->" in html_content:
            gallery_html = generate_gallery_html(merged_results)
            if gallery_html:
                html_content, _ = update_delimited_block(
                    html_content,
                    "<!-- AUTOSYNC:GALLERY_START -->",
                    "<!-- AUTOSYNC:GALLERY_END -->",
                    gallery_html,
                )

    if standings_list:
        html_content, _ = update_delimited_block(
            html_content,
            "<!-- AUTOSYNC:STANDINGS_START -->",
            "<!-- AUTOSYNC:STANDINGS_END -->",
            generate_standings_html(standings_list),
        )

    html_changed = html_content != original_html
    active_games_payload = build_active_games_payload(active_announcements)
    prev_active_games = state.get("active_games")
    prev_schedule_url = state.get("latest_schedule_url")
    state_changed = (
        html_changed
        or prev_active_games != active_games_payload
        or updated_posts != processed_posts
        or (latest_summary_url and latest_summary_url != prev_schedule_url)
        or alert_sent
    )

    if not dry_run:
        if html_changed:
            with open(index_html_path, "w", encoding="utf-8") as f:
                f.write(html_content)
            logger.info("Successfully updated %s", index_html_path)
        else:
            logger.info("index.html is already up-to-date.")

        if state_changed:
            state["version"] = 3
            state["profile"] = PROFILE_USERNAME
            state["last_sync_utc"] = now_utc.isoformat()
            if latest_summary_url:
                state["latest_schedule_url"] = latest_summary_url
            state["active_games"] = active_games_payload
            state["processed_posts"] = updated_posts
            save_state(state_file_path, state)
    else:
        logger.info("[DRY-RUN] Changes simulated successfully. No disk modifications made.")

    return {
        "html_changed": html_changed,
        "active_games": active_games_payload,
        "fetch_meta": fetch_meta,
        "alert_sent": alert_sent,
        "results_count": len(merged_results) if merged_results else len(results_list),
        "standings_count": len(standings_list),
    }


def main():
    parser = argparse.ArgumentParser(description="Synchronize website schedule with Instagram and local schedule.json")
    parser.add_argument("--site-dir", default=".", help="Root directory containing index.html, schedule.json, and assets/")
    parser.add_argument("--limit", type=int, default=DEFAULT_LIMIT, help="Number of recent Instagram posts to check")
    parser.add_argument("--dry-run", action="store_true", help="Report proposed changes without writing to disk")
    parser.add_argument("--local-only", "--skip-instagram", dest="local_only", action="store_true", help="Sync only from schedule.json and existing HTML without calling Instagram")
    parser.add_argument("--force", action="store_true", help="Kept for CLI backward compatibility")
    parser.add_argument("--list-games", action="store_true", help="List currently active upcoming games and exit")
    parser.add_argument("--prune-schedule", action="store_true", help="Remove expired games from schedule.json before syncing")

    # Quick manual schedule editing flags
    parser.add_argument("--add-game", action="store_true", help="Add or update a game in schedule.json and sync")
    parser.add_argument("--remove-game", metavar="DATE", help="Remove a game by date (YYYY-MM-DD or DD.MM) from schedule.json")
    parser.add_argument("--date", help="Game date for --add-game (e.g. 2027-01-05 or '05 января')")
    parser.add_argument("--title", help="Game title for --add-game")
    parser.add_argument("--time", default=DEFAULT_TIME, help="Game time for --add-game (default: 19:30)")
    parser.add_argument("--tag", help="Subtitle/tag line for --add-game")
    parser.add_argument("--category", choices=["season", "special", "anime", "franchise"], help="Filter category for --add-game")
    parser.add_argument("--price", default=DEFAULT_PRICE, help="Ticket price for --add-game (default: '3 000 ₸')")
    parser.add_argument("--desc", help="Game description for --add-game")
    parser.add_argument("--image", help="Relative image path for --add-game (e.g. assets/images/poster.jpg)")

    args = parser.parse_args()
    site_dir = os.path.abspath(args.site_dir)
    schedule_path = os.path.join(site_dir, "schedule.json")
    now_krg = datetime.now(KRG_TZ)

    if args.list_games:
        index_html_path = os.path.join(site_dir, "index.html")
        with open(index_html_path, "r", encoding="utf-8") as f:
            existing = parse_existing_html_games(f.read(), now_krg)
        local_games, meta = load_local_schedule(schedule_path, now_krg)
        active = merge_and_filter_announcements(existing + local_games, now_krg, hidden_dates=meta.get("hidden_dates"))
        if not active:
            print("Активных предстоящих игр нет.")
        else:
            for idx, g in enumerate(active, start=1):
                print(f"{idx}. [{g['date_key']}] {g['day_name']}, {g['date_str']} {g['time_str']} — {g['title']} ({g['price']}) [{g['source']}]")
        sys.exit(0)

    if args.add_game:
        if not args.date or not args.title:
            parser.error("--add-game требует аргументы --date и --title")
        entry = upsert_schedule_json_game(
            schedule_path=schedule_path,
            date_str=args.date,
            title=args.title,
            now_krg=now_krg,
            time_str=args.time,
            tag=args.tag,
            category=args.category,
            price=args.price,
            desc=args.desc,
            image=args.image,
        )
        logger.info("Upserted game in schedule.json: %s — %s", entry["date"], entry["title"])
        args.local_only = True

    if args.remove_game:
        removed = remove_schedule_json_game(schedule_path, args.remove_game, now_krg)
        logger.info("Removed game %s from schedule.json: %s", args.remove_game, removed)
        args.local_only = True

    if args.prune_schedule:
        pruned = prune_schedule_json(schedule_path, now_krg)
        logger.info("Pruned %d expired game(s) from schedule.json", pruned)

    try:
        run_sync(
            site_dir=site_dir,
            limit=args.limit,
            dry_run=args.dry_run,
            local_only=args.local_only,
            now_krg=now_krg,
        )
    except FileNotFoundError as exc:
        logger.error("%s", exc)
        sys.exit(1)

    logger.info("Synchronization completed successfully.")


if __name__ == "__main__":
    main()
