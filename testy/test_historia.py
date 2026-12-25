"""Testy fundamentu danych. Uruchom z katalogu repozytorium: python -m unittest discover -s testy"""
import copy
import csv
import io
import json
import os
import sys
import tempfile
import unittest
from unittest import mock

KATALOG = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(KATALOG))
import historia  # noqa: E402
import koszty_dzienne  # noqa: E402


def probka():
    with open(os.path.join(KATALOG, "dane", "historia_2026-12-22_25.json"), encoding="utf-8") as f:
        return json.load(f)


ROZMR = {"COMP": 69.9, "FAN": 0, "TWwy1": 18.0, "TWW1": 24.9}


class Porzadek(unittest.TestCase):
    def test_sortuje_i_usuwa_powtorzenia(self):
        h = [{"ts": "2026-12-22T12:00:43Z", "TA": 1}, {"ts": "2026-12-22T12:00:42Z", "TA": 2},
             {"ts": "2026-12-22T12:00:43Z", "TA": None}, {"bez": "czasu"}, {"ts": "zły"}]
        self.assertEqual([(w["ts"][-3:], w["TA"]) for w in historia.porzadkuj(h)], [("42Z", 2), ("43Z", 1)])

    def test_przy_remisie_zostaje_pierwszy(self):
        t = "2026-12-22T12:00:43Z"
        self.assertEqual(historia.porzadkuj([{"ts": t, "TA": 1}, {"ts": t, "TA": 2}])[0]["TA"], 1)
        self.assertEqual(historia.porzadkuj([{"ts": t, "TA": 1}, {"ts": t, "TA": 2, "TF": 3}])[0]["TA"], 2)

    def test_dzien_nie_ma_wiecej_niz_24_godziny(self):
        d = koszty_dzienne.policz_dni(probka())["2026-12-22"]
        self.assertLessEqual(koszty_dzienne._godziny(d), 24.01)

    def test_sumy_dni_zgodne_z_analiza(self):
        dni = koszty_dzienne.policz_dni(probka())
        for dzien, co, cwu in (("2026-12-22", 9.03, 6.51), ("2026-12-23", 10.26, 10.20), ("2026-12-24", 9.71, 12.46)):
            self.assertAlmostEqual(dni[dzien]["co_kwh"], co, delta=0.02)
            self.assertAlmostEqual(dni[dzien]["cwu_kwh"], cwu, delta=0.02)

    def test_bledny_dzien_jest_poprawiany_a_pelny_zostaje(self):
        with tempfile.TemporaryDirectory() as k:
            plik = os.path.join(k, "d.json")
            pusty = {p: 0.0 for p in koszty_dzienne.POLA}
            with open(plik, "w") as f:
                json.dump({"dni": {"2026-12-22": {**pusty, "brak_h": 24.256},
                                   "2026-12-25": {**pusty, "co_h": 24.0}}}, f)
            dni = koszty_dzienne.aktualizuj(probka(), plik)["dni"]
        self.assertLess(koszty_dzienne._godziny(dni["2026-12-22"]), 24.05)
        self.assertEqual(dni["2026-12-25"]["co_h"], 24.0)   # historia ma tylko część dnia

    def test_dlugosc_dnia_przy_zmianie_czasu(self):
        self.assertEqual([koszty_dzienne._dlugosc_dnia(d) for d in ("2026-03-29", "2026-10-25", "2026-12-22")], [23, 25, 24])


class Znaczniki(unittest.TestCase):
    def test_cztery_znane_rozmrazania(self):
        h = historia.uzupelnij_znaczniki(historia.porzadkuj(probka()))
        self.assertEqual([w["ts"][5:16] for w in h if w["ROZMRAZANIE"]],
                         ["12-23T04:00", "12-23T07:15", "12-24T01:30", "12-24T23:00"])

    def test_rozmrazanie_wymaga_danych(self):
        self.assertTrue(historia.rozmrazanie(ROZMR))
        self.assertFalse(historia.rozmrazanie({**ROZMR, "FAN": 600}))
        self.assertFalse(historia.rozmrazanie({**ROZMR, "COMP": 0.0}))
        self.assertIsNone(historia.rozmrazanie({**ROZMR, "FAN": None}))

    def test_stary_modul(self):
        a = probka()[-1]
        self.assertTrue(historia.stary_modul(dict(a), a))
        self.assertFalse(historia.stary_modul({**a, "MOD_OK": True}, a))
        self.assertTrue(historia.stary_modul({**a, "TD": 1, "MOD_OK": False}, a))

    def test_nowy_wiersz(self):
        e = {**ROZMR, "fresh": True, "SET_CO": 29, "SET_CWU": 46, "ZONE1_MODE": "reczny", "ZONE1_ON": True,
             "groups": {"module": {"time": "2026-12-25T10:45:41Z", "fresh": True}}}
        w = historia.nowy_wiersz("2026-12-25T10:45:30Z", e, list(ROZMR), {"RH_ZEW": 91, "ROSA_ZEW": 2.1})
        self.assertEqual([w[k] for k in historia.POLA_DODATKOWE], [29, 46, "reczny", True, True, True, 91, 2.1])
        e["groups"]["module"]["time"] = "2026-12-25T10:30:41Z"
        w = historia.nowy_wiersz("2026-12-25T10:45:30Z", e, list(ROZMR))
        self.assertEqual((w["MOD_OK"], w["ROZMRAZANIE"], w["RH_ZEW"]), (False, None, None))


class Archiwum(unittest.TestCase):
    def test_miesiace_bez_powtorzen_i_z_nowa_kolumna(self):
        h = [{"ts": "2026-12-31T22:59:00Z", "TA": 1, "S3V1": True}, {"ts": "2026-12-31T23:00:00Z", "TA": 2, "S3V1": None}]
        with tempfile.TemporaryDirectory() as k:
            self.assertEqual(historia.archiwizuj(h, ["ts", "TA", "S3V1"], k), 2)
            self.assertEqual(sorted(os.listdir(k)), ["2026-12.csv", "2027-01.csv"])   # czas polski
            self.assertEqual(historia.archiwizuj(h, ["ts", "TA", "S3V1"], k), 0)
            h2 = [{"ts": "2026-12-31T22:44:00Z", "TA": 0, "RH_ZEW": 90}, {**h[0], "TA": 99}]
            self.assertEqual(historia.archiwizuj(h2, ["ts", "TA", "S3V1", "RH_ZEW"], k), 1)
            with open(os.path.join(k, "2026-12.csv"), encoding="utf-8") as f:
                w = list(csv.DictReader(f))
        self.assertEqual([(r["ts"][11:16], r["TA"], r["RH_ZEW"]) for r in w], [("22:44", "0", "90"), ("22:59", "1", "")])

    def test_uszkodzona_linia_i_plik_nie_blokuja(self):
        with tempfile.TemporaryDirectory() as k:
            plik = os.path.join(k, "2026-12.csv")
            with open(plik, "w", encoding="utf-8") as f:
                f.write("ts,TA\n2026-12-01T10:00:00Z,1\nurwane\n")
            with open(os.path.join(k, "2026-11.csv"), "wb") as f:
                f.write(b"\xff\xfe\x00")
            h = [{"ts": "2026-11-05T10:00:00Z", "TA": 5}, {"ts": "2026-12-02T10:00:00Z", "TA": 2}]
            with mock.patch("sys.stdout", new=io.StringIO()) as wyj:
                self.assertEqual(historia.archiwizuj(h, ["ts", "TA"], k), 1)
            self.assertIn("2026-11", wyj.getvalue())
            with open(plik, encoding="utf-8") as f:
                self.assertEqual([w["ts"][:10] for w in csv.DictReader(f)], ["2026-12-01", "2026-12-02", "urwane"])

    def test_zapis_historii_w_linii(self):
        with tempfile.TemporaryDirectory() as k:
            plik = os.path.join(k, "h.json")
            h = probka()
            historia.zapisz_historie(h, plik)
            with open(plik, encoding="utf-8") as f:
                tekst = f.read()
            self.assertEqual(json.loads(tekst), h)
            self.assertEqual(tekst.count("\n"), len(h) + 2)


class Pogoda(unittest.TestCase):
    ENV = {"POGODA_LAT": "52,0", "POGODA_LON": "19.0"}

    def odp(self, tresc):
        return lambda url, timeout: io.BytesIO(json.dumps(tresc).encode())

    def test_bez_polozenia_nie_pyta(self):
        otworz = mock.Mock()
        for env in ({}, {"POGODA_LAT": "", "POGODA_LON": ""}, {"POGODA_LAT": "abc", "POGODA_LON": "19"}, {"POGODA_LAT": "nan", "POGODA_LON": "1"}):
            self.assertEqual(historia.pobierz_pogode(env, otworz), {})
        otworz.assert_not_called()

    def test_wartosci_i_bledy(self):
        self.assertEqual(historia.pobierz_pogode(self.ENV, self.odp({"current": {"relative_humidity_2m": 93, "dew_point_2m": 1.4}})),
                         {"RH_ZEW": 93, "ROSA_ZEW": 1.4})
        self.assertEqual(historia.pobierz_pogode(self.ENV, self.odp({"current": {"relative_humidity_2m": 930}})),
                         {"RH_ZEW": None, "ROSA_ZEW": None})
        with mock.patch("sys.stdout", new=io.StringIO()) as wyj:
            self.assertEqual(historia.pobierz_pogode(self.ENV, mock.Mock(side_effect=OSError("52.0"))), {})
        self.assertNotIn("52", wyj.getvalue())   # położenie nie trafia do publicznego logu


if __name__ == "__main__":
    unittest.main()
