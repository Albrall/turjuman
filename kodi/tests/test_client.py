import json
import os
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1] / "service.subtitles.tarjuman" / "resources" / "lib"
sys.path.insert(0, str(ROOT))

from tarjuman_client import (  # noqa: E402
    TarjumanError,
    cache_path,
    catalog_candidates,
    is_our_track_url,
    make_subtitles_url,
    normalize_addon_url,
    parse_subtitle_list,
    vtt_to_srt,
)


class SavedLinkTests(unittest.TestCase):
    def test_short_https_and_nuvio_stremio_links_use_the_same_saved_config(self):
        expected = "https://tarjuman.example/AbCdEfGhJkLmNoPqRsTuVw"
        self.assertEqual(normalize_addon_url(expected + "/manifest.json"), expected)
        self.assertEqual(normalize_addon_url(expected + "/configure"), expected)
        self.assertEqual(normalize_addon_url("stremio://tarjuman.example/AbCdEfGhJkLmNoPqRsTuVw/manifest.json"), expected)

    def test_encoded_long_config_link_is_kept_as_one_path_segment(self):
        segment = "eyJiIjoiaHR0cHM6Ly9leGFtcGxlLmNvbSIsImsiOiJrZXkifQ"
        self.assertEqual(normalize_addon_url("https://tarjuman.example/" + segment + "/manifest.json"), "https://tarjuman.example/" + segment)

    def test_rejects_plain_http_queries_fragments_and_unconfigured_root(self):
        for url in (
            "http://tarjuman.example/AbCdEfGhJkLmNoPqRsTuVw/manifest.json",
            "https://tarjuman.example/AbCdEfGhJkLmNoPqRsTuVw/manifest.json?x=1",
            "https://tarjuman.example/AbCdEfGhJkLmNoPqRsTuVw/manifest.json#key",
            "https://tarjuman.example/manifest.json",
        ):
            with self.subTest(url=url):
                with self.assertRaises(TarjumanError):
                    normalize_addon_url(url)


class ExistingWorkerRouteTests(unittest.TestCase):
    def setUp(self):
        self.base = "https://tarjuman.example/AbCdEfGhJkLmNoPqRsTuVw"

    def test_movie_and_series_ids_match_the_existing_stremio_route(self):
        self.assertEqual(
            make_subtitles_url(self.base, "movie", "tt0133093"),
            self.base + "/subtitles/movie/tt0133093/client=kodi.json",
        )
        self.assertEqual(
            make_subtitles_url(self.base, "series", "tt0944947", 8, 6),
            self.base + "/subtitles/series/tt0944947:8:6/client=kodi.json",
        )

    def test_filename_is_encoded_as_stremio_extra_without_losing_unicode(self):
        url = make_subtitles_url(self.base, "movie", "tt0133093", filename="فيلم 2024.mkv")
        self.assertTrue(url.startswith(self.base + "/subtitles/movie/tt0133093/client=kodi&filename="))
        self.assertTrue(url.endswith(".json"))
        self.assertIn("%D9%81", url)

    def test_refuses_bad_ids_or_episode_numbers_instead_of_asking_for_wrong_content(self):
        with self.assertRaises(TarjumanError):
            make_subtitles_url(self.base, "movie", "12345")
        with self.assertRaises(TarjumanError):
            make_subtitles_url(self.base, "series", "tt0944947", 1, 0)

    def test_only_arabic_subtitle_results_are_returned_and_download_links_stay_on_worker(self):
        payload = json.dumps({"subtitles": [
            {"lang": "eng", "label": "English", "url": self.base + "/t/no.vtt"},
            {"lang": "ara", "label": "AI · Arabic", "url": self.base + "/t/opaque.vtt"},
            {"lang": "ara", "label": "bad host", "url": "https://evil.example/steal"},
        ]})
        rows = parse_subtitle_list(payload)
        self.assertEqual(len(rows), 2)
        self.assertTrue(is_our_track_url(self.base, rows[0]["url"]))
        self.assertFalse(is_our_track_url(self.base, rows[1]["url"]))
        self.assertFalse(is_our_track_url(self.base, "http://tarjuman.example/AbCdEfGhJkLmNoPqRsTuVw/t/no.vtt"))


class MetadataLookupTests(unittest.TestCase):
    def test_cinemeta_exact_title_and_year_are_preferred(self):
        calls = []
        def fake_fetch(url, timeout=15):
            calls.append(url)
            return json.dumps({"metas": [
                {"id": "tt0109830", "name": "Forrest Gump", "year": "1994"},
                {"id": "tt1234567", "name": "Forrest Gump", "year": "2024"},
                {"id": "tt1111111", "name": "Forrest Gump: The Musical", "year": "2024"},
            ]}).encode("utf-8")
        rows = catalog_candidates("movie", ["Forrest Gump"], 1994, fetch=fake_fetch)
        self.assertEqual([row["id"] for row in rows], ["tt0109830"])
        self.assertIn("search=Forrest%20Gump", calls[0])

    def test_ambiguous_exact_title_returns_choices_not_a_guess(self):
        def fake_fetch(url, timeout=15):
            return json.dumps({"metas": [
                {"id": "tt0109830", "name": "Forrest Gump", "year": "1994"},
                {"id": "tt1234567", "name": "Forrest Gump", "year": "2024"},
            ]}).encode("utf-8")
        rows = catalog_candidates("movie", ["Forrest Gump"], fetch=fake_fetch)
        self.assertEqual([row["id"] for row in rows], ["tt0109830", "tt1234567"])
        self.assertTrue(all(row["exact"] for row in rows))


class SubtitleFileTests(unittest.TestCase):
    def test_vtt_becomes_utf8_srt_and_keeps_cue_text_and_formatting(self):
        vtt = """WEBVTT

00:00:01.200 --> 00:00:03.450 line:0
مرحبا <i>يا صديقي</i>

cue-2
00:01:02.000 --> 00:01:04.000
نراك لاحقًا
"""
        self.assertEqual(vtt_to_srt(vtt), """1
00:00:01,200 --> 00:00:03,450
مرحبا <i>يا صديقي</i>

2
00:01:02,000 --> 00:01:04,000
نراك لاحقًا
""")

    def test_empty_or_unparseable_vtt_is_not_loaded_as_a_subtitle(self):
        with self.assertRaises(TarjumanError):
            vtt_to_srt("WEBVTT\n\nno cues")

    def test_cache_filename_is_opaque_and_stable(self):
        track = "https://tarjuman.example/secret/t/very-secret.vtt"
        path = cache_path("/tmp/tarjuman", track)
        self.assertEqual(path, cache_path("/tmp/tarjuman", track))
        self.assertNotIn("secret", os.path.basename(path))
        self.assertTrue(path.endswith(".srt"))


if __name__ == "__main__":
    unittest.main()
