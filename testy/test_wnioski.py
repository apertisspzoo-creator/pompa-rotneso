"""Testy wniosków: prawdziwa próbka 22-25.12.2026 i dane sztuczne dla części uczącej się."""
import json
import os
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone

KATALOG = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(KATALOG))
import wnioski as W  # noqa: E402

with open(os.path.join(KATALOG, "dane", "historia_2026-12-22_25.json"), encoding="utf-8") as f:
    PROBKA = json.load(f)
TRZY_DOBY = [w for w in PROBKA if "2026-12-21T23:00" <= w["ts"] < "2026-12-24T23:00"]


def wiersz(t, i=0, **zmiany):
    w = {"ts": t.strftime("%Y-%m-%dT%H:%M:%SZ"), "TA": 3.0, "TF": -1.0, "COMP": 50.0, "FAN": 600, "INVT_KW": 1.5,
         "INVT_I": 7.0 + (i % 7) / 10, "INVT_V": 230, "TD": 60, "TS": 1, "EEV": 100, "FLOW": 1600, "TWwy1": 30.0,
         "TWwy2": 30.0, "TWW1": 27.0, "TWOUT2": 25, "T5": 45.0, "S3V1": True, "INVT_INFO": 0, "PUMP_ERR": 0,
         "SET_CO": 31.0, "SET_CWU": 46.0, "TRYB_CO": "reczny", "MOD_OK": True, "ROZMRAZANIE": False}
    w.update(zmiany)
    return w


def ciag(n, **zmiany):
    t0 = datetime(2026, 12, 1, tzinfo=timezone.utc)
    return [wiersz(t0 + timedelta(minutes=15 * i), i, **zmiany) for i in range(n)]


def cecha(ta, co, **zmiany):
    c = {"h_pewne": 24.0, "ta_sr": ta, "co_kwh": co, "cwu_kwh": 8.0, "starty": 10, "dogrzania": 8,
         "set_co": 31.0, "set_cwu": 46.0, "tryb": "reczny", "stygniecie": 0.5, "pobor_k": 10}
    c.update(zmiany)
    return c


class Probka(unittest.TestCase):
    def setUp(self):
        self.w, self.c = W.policz(TRZY_DOBY)

    def test_zgodne_z_niezalezna_analiza(self):
        wsk = {x["id"]: x for x in self.w["wskazniki"]}
        self.assertAlmostEqual(wsk["starty"]["wartosc"], 10.2, delta=0.3)
        self.assertEqual(wsk["bieg"]["wartosc"], 60)
        self.assertEqual(wsk["dogrzania"]["ocena"], "zle")
        self.assertEqual(wsk["przeplyw"]["ocena"], "dobrze")
        self.assertEqual(self.c["2026-12-23"]["rozmrazania"], 2)
        self.assertAlmostEqual(self.c["2026-12-23"]["co_kwh"], 10.26, places=2)
        self.assertAlmostEqual(self.c["2026-12-24"]["cwu_kwh"], 12.46, places=2)
        self.assertEqual(self.w["propozycja"], "dogrzania")

    def test_uczenie_czeka_na_dane(self):
        n = self.w["nauka"]
        for k in ("sygnatura", "pasmo", "szron", "woda", "mapa"):
            self.assertFalse(n[k]["gotowe"], k)

    def test_plik_maly_i_bez_godzin_poboru(self):
        self.assertLessEqual(len(W._tekst(W.przytnij(self.w)).encode()), W.LIMIT_BAJTOW)
        self.assertNotIn("pobory", json.dumps(self.c))


class Pliki(unittest.TestCase):
    def test_powtorne_uruchomienie_nie_dubluje(self):
        with tempfile.TemporaryDirectory() as d:
            W.aktualizuj(PROBKA, katalog=d)
            a = open(os.path.join(d, "zdarzenia.jsonl")).read()
            W.aktualizuj(PROBKA, katalog=d)
            self.assertEqual(a, open(os.path.join(d, "zdarzenia.jsonl")).read())
            self.assertEqual(a.count('"rozmrazanie"'), 4)
            json.load(open(os.path.join(d, "wnioski.json")))
            pelne = json.load(open(os.path.join(d, "cechy.json")))["dni"]["2026-12-23"]
            # historia ucięta w środku dnia nie psuje zapamiętanej doby
            W.aktualizuj([w for w in PROBKA if w["ts"] > "2026-12-23T12"], katalog=d)
            self.assertEqual(pelne, json.load(open(os.path.join(d, "cechy.json")))["dni"]["2026-12-23"])


class Zdarzenia(unittest.TestCase):
    def typy(self, h):
        return [z["typ"] for z in W.policz_zdarzenia(W._pewne(h))]

    def test_grzalka_dopiero_w_dwoch_odczytach(self):
        h = ciag(10); h[4]["TWwy2"] = 32
        self.assertNotIn("grzalka", self.typy(h))
        h[5]["TWwy2"] = h[6]["TWwy2"] = 32
        self.assertEqual(self.typy(h).count("grzalka"), 1)

    def test_grzalka_nie_z_rozmrazania(self):
        h = ciag(6)
        for w in h[2:4]:
            w.update(TWwy1=20.0, TWwy2=28.0, FAN=0, ROZMRAZANIE=True)
        self.assertEqual(self.typy(h), ["rozmrazanie"])

    def test_usterka_i_zmiana_nastawy(self):
        h = ciag(10); h[5]["INVT_INFO"] = 12
        for w in h[8:]:
            w["SET_CO"] = 29.0
        self.assertEqual(self.typy(h), ["usterka", "zmiana_nastawy"])
        self.assertEqual(W.policz(h)[0]["poziom"], "alarm")

    def test_trwajaca_usterka_nie_znika_i_nie_dostaje_nowego_poczatku(self):
        h = ciag(500)                      # ponad 5 dób
        for w in h[20:]:
            w["PUMP_ERR"] = 5
        w = W.policz(h)[0]["wnioski"][0]
        self.assertEqual((w["id"], w["poziom"]), ("usterka", "alarm"))
        self.assertIn("pompa obiegowa, kod 5", w["dowod"])
        self.assertIn("Pierwszy raz: 01.12 06:00", w["dowod"])
        self.assertEqual(self.typy(h[30:]), [])      # ucięta historia
        self.assertEqual(W.policz(h[30:])[0]["wnioski"][0]["id"], "usterka")

    def test_uciecie_w_trakcie_rozmrazania_i_grzalki(self):
        h = ciag(6)
        h[0].update(TWwy1=20.0, TWW1=24.0, FAN=0, ROZMRAZANIE=True)
        self.assertEqual(self.typy(h), [])
        h = ciag(6)
        for w in h:
            w["TWwy2"] = 32.0
        self.assertEqual(self.typy(h), [])
        self.assertIn("grzalka", [w["id"] for w in W.policz(h)[0]["wnioski"]])

    def test_krzywa_nie_udaje_zmiany_nastawy(self):
        h = ciag(12)
        for i, w in enumerate(h):
            if i >= 4:
                w.update(TRYB_CO="krzywa", SET_CO=28.0 + i % 3)
            if i >= 9:
                w.update(TRYB_CO="reczny", SET_CO=33.0 if i < 11 else 34.0)
        zd = [(z["pole"], z["na"]) for z in W.policz_zdarzenia(W._pewne(h))]
        self.assertEqual(zd, [("TRYB_CO", "krzywa"), ("TRYB_CO", "reczny"), ("SET_CO", 34.0)])

    def test_przerwa(self):
        h = ciag(4) + [wiersz(datetime(2026, 12, 1, 4, tzinfo=timezone.utc))]
        self.assertEqual(self.typy(h), ["przerwa_danych"])


class Nauka(unittest.TestCase):
    def test_sygnatura(self):
        c = {f"2026-12-{d:02d}": cecha(ta, 20 - 1.5 * ta) for d, ta in enumerate(range(-3, 9), 1)}
        s = W.ucz_sygnatury(c, "2026-12-20")
        self.assertTrue(s["gotowe"])
        self.assertAlmostEqual(s["kwh_na_k"], 1.5, places=2)
        self.assertAlmostEqual(s["bylo"], s["oczekiwane"], places=1)

    def test_skutek_zmiany_tylko_w_podobnej_pogodzie(self):
        zd = [{"ts": "2026-12-10T10:00:00Z", "typ": "zmiana_nastawy", "pole": "SET_CO", "z": 31.0, "na": 29.0}]
        c = {f"2026-12-{d:02d}": cecha(3, 12) for d in range(5, 10)}
        c.update({f"2026-12-{d:02d}": cecha(3.5, 10, set_co=29.0) for d in range(11, 16)})
        w = W.ucz_skutkow(c, zd, "2026-12-16")["wyniki"]
        self.assertEqual((w[0]["kwh"], w[0]["pary"]), (-2.0, 5))
        for d in range(11, 16):
            c[f"2026-12-{d:02d}"]["ta_sr"] = 9
        self.assertEqual(W.ucz_skutkow(c, zd, "2026-12-16")["wyniki"], [])
        n = {"skutki": {"wyniki": w}}
        tekst = W.zbuduj_wnioski([], {}, 72, 72, n, [], datetime(2026, 12, 16, tzinfo=timezone.utc))[0]
        self.assertIn("-2,0 kWh", tekst["dowod"])

    def test_skutek_nie_moze_byc_skutkiem_pogody(self):
        zd = [{"ts": "2026-12-10T10:00:00Z", "typ": "zmiana_nastawy", "pole": "SET_CO", "z": 31.0, "na": 29.0}]
        zuzycie = lambda ta: 20 - 1.5 * ta          # sama pogoda, nastawa nic nie zmienia
        c = {f"2026-12-{d:02d}": cecha(3, zuzycie(3)) for d in range(5, 10)}
        c.update({f"2026-12-{d:02d}": cecha(4.8, zuzycie(4.8), set_co=29.0) for d in range(11, 16)})
        bez = W.ucz_skutkow(c, zd, "2026-12-16")["wyniki"][0]
        self.assertFalse(bez["zgodne"])
        z = W.ucz_skutkow(c, zd, "2026-12-16", {"gotowe": True, "kwh_na_k": 1.5})["wyniki"][0]
        self.assertAlmostEqual(z["kwh"], 0, places=1)

    def test_brak_przeplywu_nie_obniza_sprawnosci(self):
        h = ciag(200)
        pelna = W.policz(h)[0]["energia"]["sprawnosc_co"]
        for w in h[::2]:
            w["FLOW"] = None
        self.assertAlmostEqual(W.policz(h)[0]["energia"]["sprawnosc_co"], pelna, places=2)
        for i, w in enumerate(h):                    # ciepła woda bez ciepła: bez słowa None w tekście
            w.update(FLOW=None, S3V1=i % 4 != 0)
        self.assertNotIn("None", json.dumps(W.policz(h)[0]["wnioski"]))

    def test_pasmo(self):
        h = ciag(200)
        for i, w in enumerate(h):
            on = i % 10 < 4
            w.update(COMP=50.0 if on else 0.0, TWOUT2=33.0 if i % 10 == 3 else 24.0)
        p = W.ucz_pasma(W._pewne(h))
        self.assertTrue(p["gotowe"])
        self.assertEqual((p["start"], p["stop"]), (-7.0, 2.0))


class Odpornosc(unittest.TestCase):
    def test_braki_w_danych(self):
        self.assertIsNone(W.policz([])[0])
        w, _ = W.policz([{"ts": "2026-12-25T10:00:00Z"}])
        self.assertEqual(w["wnioski"][-1]["id"], "dane_malo")
        h = ciag(300)
        for i, x in enumerate(h):
            x[("TA", "T5", "FLOW", "TWW1", "SET_CO", "S3V1", "INVT_KW")[i % 7]] = None
        w, _ = W.policz(h)
        self.assertNotIn("bledy", w)


if __name__ == "__main__":
    unittest.main()
