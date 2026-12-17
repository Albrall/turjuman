import json
import os
import sys
import tempfile
import types
import unittest
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

ADDON_DIR = Path(__file__).resolve().parents[1] / "service.subtitles.tarjuman"


class KodiServiceFlowTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.items = []
        self.directories = []
        self.notifications = []
        self.calls = []
        self.current = {
            "VideoPlayer.UniqueID(imdb)": "tt0133093",
            "VideoPlayer.IMDBNumber": "",
            "VideoPlayer.OriginalTitle": "The Matrix",
            "VideoPlayer.MovieTitle": "The Matrix",
            "VideoPlayer.Title": "The Matrix",
            "VideoPlayer.Year": "1999",
            "VideoPlayer.TVShowTitle": "",
            "VideoPlayer.Season": "",
            "VideoPlayer.Episode": "",
            "VideoPlayer.TvShowDBID": "",
        }
        self.addon = _Addon(self.temp.name, str(ADDON_DIR))
        xbmc = types.ModuleType("xbmc")
        xbmc.Player = lambda: _Player(self.current)
        xbmc.getInfoLabel = lambda name: self.current.get(name, "")
        xbmc.LOGWARNING = 2
        xbmc.LOGERROR = 4
        xbmc.log = lambda *args: self.calls.append(("log", args))
        xbmc.executeJSONRPC = lambda payload: json.dumps({"result": {}})
        xbmcaddon = types.ModuleType("xbmcaddon")
        xbmcaddon.Addon = lambda: self.addon
        xbmcgui = types.ModuleType("xbmcgui")
        xbmcgui.ICON_ERROR = "error"
        xbmcgui.ListItem = lambda **kwargs: _ListItem(kwargs)
        xbmcgui.Dialog = lambda: _Dialog(self.notifications)
        xbmcplugin = types.ModuleType("xbmcplugin")
        xbmcplugin.addDirectoryItem = lambda **kwargs: self.items.append(kwargs)
        xbmcplugin.endOfDirectory = lambda *args, **kwargs: self.directories.append((args, kwargs))
        xbmcvfs = types.ModuleType("xbmcvfs")
        xbmcvfs.translatePath = lambda path: path
        xbmcvfs.mkdirs = lambda path: os.makedirs(path, exist_ok=True) is None
        self.old_modules = {name: sys.modules.get(name) for name in ("xbmc", "xbmcaddon", "xbmcgui", "xbmcplugin", "xbmcvfs")}
        sys.modules.update({"xbmc": xbmc, "xbmcaddon": xbmcaddon, "xbmcgui": xbmcgui, "xbmcplugin": xbmcplugin, "xbmcvfs": xbmcvfs})
        sys.path.insert(0, str(ADDON_DIR / "resources" / "lib"))
        import importlib.util
        spec = importlib.util.spec_from_file_location("tarjuman_kodi_service_test", str(ADDON_DIR / "service.py"))
        self.service = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.service)
        self.service.sys.argv = ["plugin://service.subtitles.tarjuman/", "1", ""]

    def tearDown(self):
        sys.path.remove(str(ADDON_DIR / "resources" / "lib"))
        for name, old in self.old_modules.items():
            if old is None:
                sys.modules.pop(name, None)
            else:
                sys.modules[name] = old
        self.temp.cleanup()

    def test_search_uses_saved_link_and_download_returns_a_local_srt_without_putting_secret_in_plugin_url(self):
        def fake_request(url, timeout=25):
            self.calls.append(url)
            if "/subtitles/" in url:
                return json.dumps({"subtitles": [{
                    "lang": "ara", "id": "AI · ready", "label": "AI · ready",
                    "url": "https://tarjuman.example/AbCdEfGhJkLmNoPqRsTuVw/t/opaque.vtt",
                }]}).encode("utf-8")
            return "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nمرحبا\n".encode("utf-8")
        self.service.request_bytes = fake_request
        self.service._search()
        self.assertEqual(len(self.items), 1, "calls={!r}; notifications={!r}".format(self.calls, self.notifications))
        plugin_url = self.items[0]["url"]
        self.assertNotIn("AbCdEf", plugin_url)
        self.assertNotIn("secret-key", plugin_url)
        query = parse_qs(urlsplit(plugin_url).query)
        token = query["token"][0]
        self.assertTrue(os.path.isfile(os.path.join(self.temp.name, "pending", token + ".json")))

        result = self.service._download(token)
        self.assertEqual(result, [], "Kodi reads the added directory item, not the Python return value")
        self.assertEqual(len(self.items), 2)
        downloaded = self.items[1]
        output = downloaded["url"]
        self.assertEqual(downloaded["handle"], 1)
        self.assertFalse(downloaded["isFolder"])
        self.assertEqual(downloaded["listitem"].values["label"], output)
        self.assertTrue(output.endswith(".srt"))
        with open(output, "r", encoding="utf-8") as subtitle:
            self.assertEqual(subtitle.read(), "1\n00:00:01,000 --> 00:00:02,000\nمرحبا\n")
        self.assertEqual(len(self.directories), 2)
        self.assertEqual(self.directories[-1][0][0], 1)
        self.assertTrue(self.directories[-1][1]["succeeded"])
        self.assertFalse(os.path.exists(os.path.join(self.temp.name, "pending", token + ".json")))
        self.assertFalse(self.notifications)

    def test_subtitle_search_marks_kodi_as_the_explicit_pick(self):
        self.service.request_bytes = lambda url, timeout=25: (self.calls.append(url) or b'{"subtitles": []}')
        self.service._search()
        self.assertIn("client=kodi", self.calls[0])
        self.assertIn("/subtitles/movie/tt0133093/", self.calls[0])


class _Addon:
    def __init__(self, profile, path):
        self.profile = profile
        self.path = path
    def getAddonInfo(self, name):
        return {"id": "service.subtitles.tarjuman", "icon": "", "profile": self.profile, "path": self.path}.get(name, "")
    def getSetting(self, name):
        return "stremio://tarjuman.example/AbCdEfGhJkLmNoPqRsTuVw/manifest.json" if name == "tarjuman_url" else ""


class _Player:
    def __init__(self, labels):
        self.labels = labels
    def getVideoInfoTag(self):
        return None
    def getPlayingFile(self):
        return "https://video.example/The.Matrix.1999.1080p.mkv"


class _ListItem:
    def __init__(self, values):
        self.values = values
        self.properties = {}
    def setProperty(self, key, value):
        self.properties[key] = value


class _Dialog:
    def __init__(self, notifications):
        self.notifications = notifications
    def notification(self, *args, **kwargs):
        self.notifications.append((args, kwargs))
    def select(self, heading, choices):
        return 0


if __name__ == "__main__":
    unittest.main()
