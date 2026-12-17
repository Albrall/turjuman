# -*- coding: utf-8 -*-
"""Kodi subtitle-service adapter for the existing Tarjuman worker."""

import json
import os
import re
import secrets
import sys
import time
import urllib.parse

import xbmc
import xbmcaddon
import xbmcgui
import xbmcplugin
import xbmcvfs

_ADDON = xbmcaddon.Addon()
_ADDON_ID = _ADDON.getAddonInfo("id")
_ICON = _ADDON.getAddonInfo("icon")
_ROOT = os.path.join(xbmcvfs.translatePath(_ADDON.getAddonInfo("profile")), "pending")
sys.path.insert(0, os.path.join(xbmcvfs.translatePath(_ADDON.getAddonInfo("path")), "resources", "lib"))

from tarjuman_client import (  # noqa: E402
    IMDB_ID,
    TarjumanError,
    cache_path,
    catalog_candidates,
    is_our_track_url,
    make_subtitles_url,
    normalize_addon_url,
    parse_subtitle_list,
    request_bytes,
    vtt_to_srt,
)


_EPISODE = re.compile(r"(?:s(\d{1,2})[ ._-]?e(\d{1,3})|(\d{1,2})x(\d{1,3}))(?![0-9])", re.I)


def _label(name):
    try:
        return str(xbmc.getInfoLabel("VideoPlayer." + name) or "").strip()
    except Exception:
        return ""


def _tag_value(tag, method):
    try:
        getter = getattr(tag, method, None)
        value = getter() if getter else ""
        return str(value or "").strip()
    except Exception:
        return ""


def _parse_int(value):
    try:
        number = int(str(value).strip())
        return number if number >= 0 else None
    except (TypeError, ValueError):
        return None


def _current_video():
    try:
        player = xbmc.Player()
        tag = player.getVideoInfoTag()
    except Exception:
        player, tag = None, None

    try:
        playing_file = str(player.getPlayingFile() or "") if player else ""
    except Exception:
        playing_file = ""

    imdb = ""
    if tag:
        try:
            get_unique = getattr(tag, "getUniqueID", None)
            if get_unique:
                imdb = str(get_unique("imdb") or "").strip()
        except Exception:
            pass
        imdb = imdb or _tag_value(tag, "getIMDBNumber")

    # The explicit unique ID is preferred: some Kodi scrapers put a TMDB number in IMDBNumber.
    imdb = imdb if IMDB_ID.fullmatch(imdb) else ""
    if not imdb:
        imdb = _label("UniqueID(imdb)")
    if not IMDB_ID.fullmatch(imdb):
        imdb = _label("IMDBNumber")
    if not IMDB_ID.fullmatch(imdb):
        imdb = ""

    tvshow = _label("TVShowTitle") or _tag_value(tag, "getTVShowTitle")
    title = (_label("OriginalTitle") or _tag_value(tag, "getOriginalTitle") or
             _label("MovieTitle") or _label("Title") or _tag_value(tag, "getTitle"))
    year = _parse_int(_label("Year") or _tag_value(tag, "getYear"))
    season = _parse_int(_label("Season") or _tag_value(tag, "getSeason"))
    episode = _parse_int(_label("Episode") or _tag_value(tag, "getEpisode"))

    if not playing_file and tag:
        playing_file = _tag_value(tag, "getFilenameAndPath") or _tag_value(tag, "getFile")
    if not playing_file:
        try:
            playing_file = str(xbmc.Player().getPlayingFile() or "")
        except Exception:
            pass
    filename = _filename(playing_file)

    # POV can play a stream whose filename still carries SxxExx even when Kodi's labels are empty.
    if season is None or episode is None:
        match = _EPISODE.search(filename)
        if match:
            season = season if season is not None else int(match.group(1) or match.group(3))
            episode = episode if episode is not None else int(match.group(2) or match.group(4))

    is_series = bool(tvshow) or season is not None or episode is not None
    return {
        "imdb": imdb,
        "title": title,
        "tvshow": tvshow,
        "year": year,
        "season": season,
        "episode": episode,
        "filename": filename,
        "is_series": is_series,
        "tvshow_dbid": _label("TvShowDBID"),
    }


def _filename(path):
    path = str(path or "").strip()
    if not path:
        return ""
    # URLs may contain a query; use only the release filename, never the full stream URL.
    try:
        parsed = urllib.parse.urlsplit(path)
        path = parsed.path or path
    except Exception:
        pass
    name = os.path.basename(path.replace("\\", "/").rstrip("/"))
    return urllib.parse.unquote(name).strip()[:255]


def _show_imdb_from_library(dbid):
    if not str(dbid or "").isdigit():
        return ""
    payload = {
        "jsonrpc": "2.0", "id": 1, "method": "VideoLibrary.GetTVShowDetails",
        "params": {"tvshowid": int(dbid), "properties": ["uniqueid"]},
    }
    try:
        response = json.loads(xbmc.executeJSONRPC(json.dumps(payload)))
        details = (response.get("result") or {}).get("tvshowdetails") or {}
        unique = details.get("uniqueid") or {}
        imdb = str(unique.get("imdb") or "").strip()
        return imdb if IMDB_ID.fullmatch(imdb) else ""
    except Exception:
        return ""


def _choose_id(video, media_type):
    if media_type == "series":
        # A library episode's own IMDb may identify the episode, not its parent show.
        show_imdb = _show_imdb_from_library(video.get("tvshow_dbid"))
        if show_imdb:
            return show_imdb
        titles = [video.get("tvshow"), video.get("title")]
    else:
        if video.get("imdb"):
            return video["imdb"]
        titles = [video.get("title"), video.get("filename")]

    candidates = catalog_candidates(media_type, titles, None if media_type == "series" else video.get("year"))
    if not candidates:
        # A non-library POV item may expose its show's IMDb on the playing item itself.
        if media_type == "series" and video.get("imdb"):
            return video["imdb"]
        raise TarjumanError("ما قدرت أحدد الفيلم أو المسلسل من معلومات Kodi؛ تأكد من العنوان أو معرّف IMDb")

    exact = [entry for entry in candidates if entry.get("exact")]
    if len(exact) == 1:
        return exact[0]["id"]
    choices = exact or candidates
    labels = ["{}{}".format(entry["name"], " ({})".format(entry["year"]) if entry.get("year") else "") for entry in choices]
    selected = xbmcgui.Dialog().select("اختر العمل المطابق", labels)
    if selected < 0 or selected >= len(choices):
        raise TarjumanError("أُلغِي اختيار عنوان الفيديو")
    return choices[selected]["id"]


def _notify(message, error=False):
    try:
        icon = getattr(xbmcgui, "ICON_ERROR", _ICON) if error else _ICON
        xbmcgui.Dialog().notification("ترجمان", str(message)[:220], icon, 7000, False)
    except Exception:
        try:
            xbmc.log("Tarjuman Kodi: subtitle service could not complete the request", xbmc.LOGWARNING)
        except Exception:
            pass


def _profile_dir():
    xbmcvfs.mkdirs(_ROOT)
    # Clean up abandoned search results; each pending link contains a short-lived worker URL.
    cutoff = time.time() - 3600
    try:
        for name in os.listdir(_ROOT):
            if re.fullmatch(r"[a-f0-9]{32}\.json", name):
                path = os.path.join(_ROOT, name)
                if os.path.getmtime(path) < cutoff:
                    os.remove(path)
    except OSError:
        pass
    return _ROOT


def _store_track(track_url):
    token = secrets.token_hex(16)
    path = os.path.join(_profile_dir(), token + ".json")
    temporary = path + ".tmp"
    with open(temporary, "w", encoding="utf-8") as handle:
        json.dump({"url": track_url}, handle)
    try:
        os.chmod(temporary, 0o600)
    except OSError:
        pass
    os.replace(temporary, path)
    return token


def _take_track(token):
    if not re.fullmatch(r"[a-f0-9]{32}", str(token or "")):
        raise TarjumanError("رابط تنزيل الترجمة غير صالح")
    path = os.path.join(_profile_dir(), token + ".json")
    try:
        with open(path, "r", encoding="utf-8") as handle:
            data = json.load(handle)
        os.remove(path)
        url = data.get("url", "") if isinstance(data, dict) else ""
        if not isinstance(url, str):
            url = ""
        return url
    except (OSError, ValueError):
        raise TarjumanError("انتهت صلاحية نتيجة البحث؛ ابحث عن الترجمة من جديد")


def _search():
    try:
        base = normalize_addon_url(_ADDON.getSetting("tarjuman_url"))
        video = _current_video()
        if video["is_series"]:
            if video["season"] is None or video["episode"] is None:
                raise TarjumanError("Kodi لم يمرّر رقم الموسم والحلقة؛ تأكد من معلومات الحلقة في POV")
            media_type = "series"
        else:
            media_type = "movie"

        imdb = _choose_id(video, media_type)
        search_url = make_subtitles_url(base, media_type, imdb, video["season"], video["episode"], video["filename"])
        rows = parse_subtitle_list(request_bytes(search_url, timeout=30))
        handle = int(sys.argv[1])
        for row in rows:
            if not is_our_track_url(base, row["url"]):
                continue
            token = _store_track(row["url"])
            plugin_url = "plugin://{}/?{}".format(_ADDON_ID, urllib.parse.urlencode({"action": "download", "token": token}))
            item = xbmcgui.ListItem(label="العربية", label2=row["label"])
            item.setProperty("sync", "false")
            item.setProperty("hearing_imp", "false")
            xbmcplugin.addDirectoryItem(handle=handle, url=plugin_url, listitem=item, isFolder=False)
        xbmcplugin.endOfDirectory(handle, succeeded=True, updateListing=False, cacheToDisc=False)
        if not rows:
            _notify("ما لقيت ترجمة لهذا العنوان من المصادر المتاحة")
    except TarjumanError as error:
        _notify(str(error), True)
        try:
            xbmcplugin.endOfDirectory(int(sys.argv[1]), succeeded=False, cacheToDisc=False)
        except Exception:
            pass
    except Exception:
        # Do not log URLs: a saved short URL is a bearer secret.
        try:
            xbmc.log("Tarjuman Kodi: subtitle search failed (details omitted)", xbmc.LOGERROR)
        except Exception:
            pass
        _notify("تعذّر البحث. تحقق من رابط ترجمان واتصال Kodi بالإنترنت", True)
        try:
            xbmcplugin.endOfDirectory(int(sys.argv[1]), succeeded=False, cacheToDisc=False)
        except Exception:
            pass


def _download(token):
    try:
        base = normalize_addon_url(_ADDON.getSetting("tarjuman_url"))
        track_url = _take_track(token)
        if not is_our_track_url(base, track_url):
            raise TarjumanError("رابط الترجمة لا يطابق خادم ترجمان المحفوظ")
        # The worker can hold this request while it translates; its keep-alive trickle
        # keeps Kodi's HTTPS read alive until the configured wait period has elapsed.
        subtitle = vtt_to_srt(request_bytes(track_url, timeout=180))
        output = cache_path(_profile_dir(), track_url)
        with open(output, "wb") as handle:
            handle.write(subtitle.encode("utf-8"))
        directory_handle = int(sys.argv[1])
        item = xbmcgui.ListItem(label=output)
        xbmcplugin.addDirectoryItem(
            handle=directory_handle, url=output, listitem=item, isFolder=False
        )
        xbmcplugin.endOfDirectory(
            directory_handle, succeeded=True, updateListing=False, cacheToDisc=False
        )
        # Kodi consumes the directory item above; the script's return value is ignored.
        return []
    except TarjumanError as error:
        _notify(str(error), True)
    except Exception:
        try:
            xbmc.log("Tarjuman Kodi: subtitle download failed (details omitted)", xbmc.LOGERROR)
        except Exception:
            pass
        _notify("تعذّر تنزيل الترجمة؛ أعد البحث أو تحقق من إعدادات ترجمان", True)
    try:
        xbmcplugin.endOfDirectory(int(sys.argv[1]), succeeded=False, cacheToDisc=False)
    except Exception:
        pass
    return []


def _params():
    try:
        return dict(urllib.parse.parse_qsl(str(sys.argv[2] or "").lstrip("?"), keep_blank_values=True))
    except Exception:
        return {}


def run(argv=None):
    global sys
    if argv is not None:
        sys.argv = argv
    params = _params()
    if params.get("action") == "download":
        return _download(params.get("token", ""))
    _search()
    return []


if __name__ == "__main__":
    run()
