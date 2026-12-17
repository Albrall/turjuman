# -*- coding: utf-8 -*-
"""Client for Tarjuman's existing Stremio routes; Kodi keeps one saved URL, not separate keys."""

import hashlib
import json
import os
import re
import unicodedata
import urllib.error
import urllib.parse
import urllib.request

MAX_LINK_LENGTH = 12000
MAX_RESPONSE_BYTES = 12 * 1024 * 1024
CONFIG_SEGMENT = re.compile(r"^[A-Za-z0-9_-]{8,8000}$")
IMDB_ID = re.compile(r"^tt[0-9]{5,12}$", re.IGNORECASE)
TIME = re.compile(r"^(?:(\d{2,}):)?(\d{2}):(\d{2})\.(\d{3})$")


class TarjumanError(Exception):
    """A safe, user-facing error; never contains the configured URL or API key."""


def normalize_addon_url(value):
    """Return the configured worker base, ending in its encoded settings segment."""
    value = str(value or "").strip()
    if not value or len(value) > MAX_LINK_LENGTH:
        raise TarjumanError("ألصق رابط ترجمان المحفوظ في إعدادات الإضافة")
    try:
        parsed = urllib.parse.urlsplit(value)
    except Exception:
        raise TarjumanError("رابط ترجمان غير صالح")

    scheme = parsed.scheme.lower()
    if scheme == "stremio":
        scheme = "https"
    if scheme != "https" or not parsed.hostname or parsed.username or parsed.password:
        raise TarjumanError("استخدم رابط ترجمان HTTPS المحفوظ، أو رابط stremio:// الذي نسخته من Nuvio")
    if parsed.query or parsed.fragment:
        raise TarjumanError("الرابط لا ينبغي أن يحتوي استعلامًا أو جزءًا إضافيًا")

    path = parsed.path.rstrip("/")
    for suffix in ("/manifest.json", "/configure", "/edit"):
        if path.endswith(suffix):
            path = path[:-len(suffix)]
            break
    if not path:
        raise TarjumanError("الرابط لا يحتوي إعدادات ترجمان")
    segment = path.rsplit("/", 1)[-1]
    if not CONFIG_SEGMENT.fullmatch(segment):
        raise TarjumanError("الرابط يجب أن يكون رابط إضافة ترجمان محفوظًا، وينتهي بمعرّف الإعدادات")
    # Keep any reverse-proxy prefix the viewer pasted; never log this path because the segment is a secret.
    return urllib.parse.urlunsplit((scheme, parsed.netloc, path, "", ""))


def make_subtitles_url(base, media_type, imdb, season=None, episode=None, filename=""):
    """Build the existing /<settings>/subtitles/...json URL used by Stremio."""
    if media_type not in ("movie", "series"):
        raise TarjumanError("نوع الفيديو غير مدعوم")
    imdb = str(imdb or "").strip()
    if not IMDB_ID.fullmatch(imdb):
        raise TarjumanError("Kodi لم يمرّر معرّف IMDb صالحًا لهذا الفيديو")

    if media_type == "series":
        try:
            season, episode = int(season), int(episode)
        except (TypeError, ValueError):
            raise TarjumanError("Kodi لم يمرّر رقم الموسم والحلقة")
        if season < 0 or episode < 1 or season > 99 or episode > 999:
            raise TarjumanError("رقم الموسم أو الحلقة غير صالح")
        raw_id = "{}:{}:{}".format(imdb, season, episode)
    else:
        raw_id = imdb

    encoded_id = urllib.parse.quote(raw_id, safe=":")
    path = base.rstrip("/") + "/subtitles/{}/{}".format(media_type, encoded_id)
    filename = str(filename or "").strip()
    # This marker only changes the picked-twice safeguard: Kodi's subtitle dialog is already the viewer's explicit pick.
    extra = "client=kodi"
    if filename:
        # The existing Stremio route takes extra parameters as one path segment.
        extra += "&filename=" + urllib.parse.quote(filename, safe="")
    return path + "/" + extra + ".json"


def request_bytes(url, timeout=25):
    request = urllib.request.Request(url, headers={"User-Agent": "Tarjuman-Kodi/0.1.0", "Accept": "application/json, text/vtt, */*"})
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            body = response.read(MAX_RESPONSE_BYTES + 1)
            if len(body) > MAX_RESPONSE_BYTES:
                raise TarjumanError("ملف الترجمة أكبر من الحد المسموح")
            if response.status < 200 or response.status >= 300:
                raise TarjumanError("تعذّر الاتصال بخادم ترجمان")
            return body
    except TarjumanError:
        raise
    except (urllib.error.URLError, TimeoutError, OSError, ValueError):
        raise TarjumanError("تعذّر الاتصال بخادم ترجمان؛ تحقق من الشبكة والرابط")


def catalog_candidates(media_type, titles, year=None, fetch=None):
    """Resolve Kodi title metadata using Stremio's public catalog, with no account/key.

    Exact name/year matches win. Remaining candidates are returned for an explicit Kodi
    selection instead of guessing a remake or a similarly named series.
    """
    if media_type not in ("movie", "series"):
        return []
    fetch = fetch or request_bytes
    names = []
    for title in titles or []:
        title = " ".join(str(title or "").split()).strip()
        if title and title.casefold() not in [old.casefold() for old in names]:
            names.append(title[:200])
    gathered = {}
    for title in names[:3]:
        url = "https://v3-cinemeta.strem.io/catalog/{}/top/search={}.json".format(
            media_type, urllib.parse.quote(title, safe=""))
        try:
            payload = fetch(url, timeout=15)
            data = json.loads(payload.decode("utf-8-sig"))
        except TarjumanError:
            continue
        except (ValueError, UnicodeError, TypeError):
            continue
        metas = data.get("metas", []) if isinstance(data, dict) else []
        query_key = _title_key(title)
        for meta in metas if isinstance(metas, list) else []:
            if not isinstance(meta, dict):
                continue
            imdb = str(meta.get("id") or "")
            name = str(meta.get("name") or "").strip()
            if not IMDB_ID.fullmatch(imdb) or not name:
                continue
            meta_year = str(meta.get("year") or "")[:4]
            exact = _title_key(name) == query_key
            candidate = gathered.get(imdb, {"id": imdb, "name": name, "year": meta_year, "exact": exact})
            candidate["exact"] = candidate["exact"] or exact
            gathered[imdb] = candidate
        exact = [row for row in gathered.values() if row["exact"]]
        if exact:
            if year:
                matching_year = [row for row in exact if row["year"] == str(year)]
                if matching_year:
                    return matching_year
            return exact
    return list(gathered.values())[:20]


def _title_key(value):
    value = unicodedata.normalize("NFKD", str(value or "")).casefold()
    return "".join(char for char in value if char.isalnum())


def parse_subtitle_list(payload):
    try:
        data = json.loads(payload.decode("utf-8-sig") if isinstance(payload, bytes) else payload)
    except (ValueError, UnicodeError, TypeError):
        raise TarjumanError("خادم ترجمان أعاد استجابة غير مفهومة")
    entries = data.get("subtitles") if isinstance(data, dict) else None
    if not isinstance(entries, list):
        raise TarjumanError("استجابة ترجمان لا تحتوي قائمة الترجمات")
    results = []
    for item in entries:
        if not isinstance(item, dict) or item.get("lang") != "ara":
            continue
        url = item.get("url")
        if not isinstance(url, str) or not url.startswith("https://"):
            continue
        results.append({
            "label": str(item.get("label") or item.get("id") or "ترجمان عربي")[:180],
            "url": url,
        })
    return results


def is_our_track_url(base, url):
    """Never follow a subtitle URL away from the configured Tarjuman host."""
    try:
        expected = urllib.parse.urlsplit(base)
        actual = urllib.parse.urlsplit(url)
        expected_prefix = expected.path.rstrip("/") + "/"
        return (
            actual.scheme == "https"
            and actual.netloc.lower() == expected.netloc.lower()
            and actual.path.startswith(expected_prefix)
            and actual.username is None
            and actual.password is None
        )
    except Exception:
        return False


def _srt_time(value):
    match = TIME.match(value.strip())
    if not match:
        raise ValueError("invalid VTT timestamp")
    hours = int(match.group(1) or 0)
    minutes, seconds, millis = (int(match.group(i)) for i in (2, 3, 4))
    if minutes > 59 or seconds > 59:
        raise ValueError("invalid VTT timestamp")
    return "{:02d}:{:02d}:{:02d},{:03d}".format(hours, minutes, seconds, millis)


def vtt_to_srt(value):
    """Convert Tarjuman's WebVTT response to the local SRT Kodi expects."""
    if isinstance(value, bytes):
        value = value.decode("utf-8-sig", "replace")
    value = str(value or "").replace("\r\n", "\n").replace("\r", "\n").lstrip("\ufeff")
    blocks = re.split(r"\n\s*\n", value.strip())
    cues = []
    for block in blocks:
        lines = block.split("\n")
        if not lines or lines[0].strip().upper().startswith(("WEBVTT", "NOTE", "STYLE", "REGION")):
            continue
        timing_at = next((i for i, line in enumerate(lines) if "-->" in line), None)
        if timing_at is None:
            continue
        timing = lines[timing_at].split("-->", 1)
        if len(timing) != 2:
            continue
        try:
            start = _srt_time(timing[0].strip())
            end = _srt_time(timing[1].strip().split()[0])
        except (ValueError, IndexError):
            continue
        text = "\n".join(lines[timing_at + 1:]).strip()
        if text:
            cues.append((start, end, text))
    if not cues:
        raise TarjumanError("ما وصل ملف ترجمة صالح من ترجمان")
    return "\n\n".join("{}\n{} --> {}\n{}".format(index, start, end, text) for index, (start, end, text) in enumerate(cues, 1)) + "\n"


def cache_path(profile, track_url):
    """A stable, opaque filename inside Kodi's writable add-on profile."""
    digest = hashlib.sha256(track_url.encode("utf-8")).hexdigest()[:24]
    return os.path.join(profile, "{}.srt".format(digest))
