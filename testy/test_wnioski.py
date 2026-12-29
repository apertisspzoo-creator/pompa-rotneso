"""Testy wniosków: prawdziwa próbka 22-25.12.2026 i dane sztuczne dla części uczącej się."""
import json
import os
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from unittest import mock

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
        self.assertEqual(wsk["bieg"]["wartosc"], 68)     # tylko biegi zaczęte na podłogówkę
        self.assertEqual(wsk["dogrzania"]["ocena"], "zle")
        self.assertEqual(wsk["przeplyw"]["ocena"], "dobrze")
        self.assertEqual(self.c["2026-12-23"]["rozmrazania"], 2)
        self.assertAlmostEqual(self.c["2026-12-23"]["co_kwh"], 10.26, places=2)
        self.assertAlmostEqual(self.c["2026-12-24"]["cwu_kwh"], 12.46, places=2)
        self.assertIsNone(self.w["propozycja"])          # dogrzania po poborze to skutek miejsca czujnika, nie zadanie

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

    def test_grzalka_od_pierwszego_odczytu(self):
        h = ciag(10); h[4]["TWwy2"] = 30.3               # szum czujników
        self.assertNotIn("grzalka", self.typy(h))
        h[5]["TWwy2"] = 33.2
        self.assertEqual(self.typy(h).count("grzalka"), 1)
        h[6]["TWwy2"] = h[7]["TWwy2"] = 33.2             # ten sam okres pracy
        self.assertEqual(self.typy(h).count("grzalka"), 1)

    def test_grzalka_zasobnika(self):
        def z_t5(*t5, **zmiany):
            h = ciag(len(t5), COMP=0.0, INVT_KW=0.0, **zmiany)
            for w, v in zip(h, t5):
                w["T5"] = v
            return h
        # przebieg z 26.12.2026: odbicie po poborze (43,1 → 49,4 → 52,8) nie należy do grzałki
        h = z_t5(47.5, 43.1, 49.4, 52.8, 54.9, 56.1, 57.3, 58.4, 57.4)
        zd = [z for z in W.policz_zdarzenia(W._pewne(h)) if z["typ"] == "grzalka_cwu"]
        self.assertEqual([(z["od"], z["do"], z["ts"]) for z in zd], [(52.8, 58.4, h[7]["ts"])])
        # ucięta historia daje ten sam klucz, trwające grzanie czeka na koniec
        self.assertEqual(W.policz_zdarzenia(W._pewne(h[4:]))[-1]["ts"], h[7]["ts"])
        self.assertEqual(self.typy(h[:7]), [])
        w = {x["id"]: x for x in W.policz(h[:7])[0]["wnioski"]}["grzalka_cwu"]
        self.assertIn("z 52,8 do 57,3 °C", w["dowod"])
        self.assertEqual(w["poziom"], "info")        # bywa włączana celowo, to nie usterka
        # pompa ciepła grzejąca wodę, odbicie i powolny wzrost to nie grzałka
        for x in (z_t5(41, 43, 45, 47, 48, S3V1=False), z_t5(41.3, 47.2, 47.3, 47.2), z_t5(45, 45.3, 45.6, 45.9, 46.2)):
            self.assertNotIn("grzalka_cwu", self.typy(x))

    def test_pompa_nie_rusza(self):
        def ids(h):
            return [w["id"] for w in W.policz(h)[0]["wnioski"]]
        def postoj(woda, n=4, **zmiany):
            h = ciag(12)
            for w in h[-n:]:
                w.update(COMP=0.0, INVT_KW=0.0, TWwy1=woda, TWW1=woda, **zmiany)
            return h
        self.assertIn("nie_rusza", ids(postoj(22.9)))                   # 8,1 K poniżej nastawy przez 45 minut
        self.assertEqual(W.policz(postoj(22.9))[0]["poziom"], "alarm")
        for h in (postoj(24.0), postoj(22.9, 3), postoj(22.9, S3V1=False), postoj(22.9, CO_ON=False),
                  postoj(22.9, MOD_OK=False), ciag(12, TWwy1=22.9)):
            self.assertNotIn("nie_rusza", ids(h))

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
        c = {f"2026-12-{d:02d}": cecha(ta, 20 - 1.5 * ta) for d, ta in enumerate(range(-6, 9), 1)}
        s = W.ucz_sygnatury(c, "2026-12-20")
        self.assertTrue(s["gotowe"])
        self.assertAlmostEqual(s["kwh_na_k"], 1.5, places=2)
        self.assertAlmostEqual(s["bylo"], s["oczekiwane"], places=1)
        # doba ze zmianą nastawy i następna nie uczą modelu
        zd = [{"ts": "2026-12-05T10:00:00Z", "typ": "zmiana_nastawy", "pole": "SET_CO", "z": 31, "na": 29},
              {"ts": "2026-12-09T10:00:00Z", "typ": "zmiana_nastawy", "pole": "SET_CWU", "z": 47, "na": 46}]
        self.assertEqual(W.ucz_sygnatury(c, "2026-12-20", zd)["dni"], 13)
        self.assertIn("8 K", W.ucz_sygnatury({d: {**x, "ta_sr": x["ta_sr"] / 2} for d, x in c.items()}, "2026-12-20")["powod"])

    def test_sygnatura_nie_ocenia_mrozu_spoza_nauki(self):
        dni = {f"2026-12-{d:02d}": cecha(ta, 20 - 1.5 * ta) for d, ta in enumerate(range(-4, 11), 1)}
        ids = lambda ta: [w["id"] for w in W.zbuduj_wnioski([], {}, 72, 72, {"sygnatura": W.ucz_sygnatury(
            {**dni, "2026-12-16": cecha(ta, 45)}, "2026-12-20")}, [], datetime(2026, 12, 17, tzinfo=timezone.utc))]
        self.assertEqual(ids(-5), ["sygnatura"])     # 45 kWh zamiast 27,5 w znanej pogodzie
        self.assertEqual(ids(-12), [])               # takiego mrozu model jeszcze nie widział

    def test_skutek_zmiany_tylko_w_podobnej_pogodzie(self):
        zd = [{"ts": "2026-12-10T10:00:00Z", "typ": "zmiana_nastawy", "pole": "SET_CO", "z": 31.0, "na": 29.0}]
        c = {f"2026-12-{d:02d}": cecha(3, 12) for d in range(5, 10)}
        c.update({f"2026-12-{d:02d}": cecha(3.5, 10, set_co=29.0) for d in range(11, 16)})
        w = W.ucz_skutkow(c, zd, "2026-12-16")["wyniki"]
        self.assertEqual((w[0]["kwh"], w[0]["pary"]), (-2.0, 4))     # doba po zmianie odpada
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

    def test_rozmrazanie_odejmuje_cieplo(self):
        h = ciag(200)
        pelna = W.policz(h)[0]["energia"]["sprawnosc_co"]
        for w in h[5::20]:
            w.update(TWwy1=22.0, TWwy2=22.0, TWW1=27.0, FAN=0, ROZMRAZANIE=True)
        # 5 % czasu przy −5 K zamiast +3 K: ciepło mniejsze o 0,05 × 8 / 3
        self.assertAlmostEqual(W.policz(h)[0]["energia"]["sprawnosc_co"], pelna * (1 - 0.05 * 8 / 3), delta=0.05)

    def test_woda_uczy_sie_tylko_z_biezacego_okresu(self):
        c = {f"2026-12-{d:02d}": cecha(3, 10, dogrzania=8 if d < 10 else 3) for d in range(1, 20)}
        with mock.patch.object(W, "OKRESY_WODY", ("2026-12-10",)):
            self.assertEqual(W.ucz_wody(c, "2026-12-09")["dogrzania"], 8)       # przed datą: jak dotąd
            w = W.ucz_wody(c, "2026-12-12")
            self.assertEqual((w["dni"], w["gotowe"], w["od"]), (2, False, "2026-12-10"))
            self.assertEqual(W.ucz_wody(c, "2026-12-17")["dogrzania"], 3)       # bez starych ośmiu

    def test_skutek_nie_laczy_dob_z_roznych_okresow_wody(self):
        c = {f"2026-12-{d:02d}": cecha(3, 10, cwu_kwh=12.0 if d < 8 else 6.0, set_cwu=46.0 if d < 8 else 44.0)
             for d in range(1, 16)}
        zd = [{"ts": "2026-12-08T10:00:00Z", "typ": "zmiana_nastawy", "pole": "SET_CWU", "z": 46.0, "na": 44.0}]
        with mock.patch.object(W, "OKRESY_WODY", ()):
            self.assertEqual(len(W.ucz_skutkow(c, zd, "2026-12-16")["wyniki"]), 1)
        with mock.patch.object(W, "OKRESY_WODY", ("2026-12-09",)):
            self.assertEqual(W.ucz_skutkow(c, zd, "2026-12-16")["wyniki"], [])

    def test_wskaznik_dogrzan_od_poczatku_okresu(self):
        ids = lambda w: {x["id"]: x["wartosc"] for x in w["wskazniki"]}
        with mock.patch.object(W, "OKRESY_WODY", ()):
            calosc = W.policz(TRZY_DOBY)[0]
        with mock.patch.object(W, "OKRESY_WODY", ("2026-12-24",)):      # ostatnia z trzech dób
            ostatnia = W.policz(TRZY_DOBY)[0]
        with mock.patch.object(W, "OKRESY_WODY", ("2026-12-24",)):      # dopiero 12 godzin nowego okresu
            krotko = W.policz([w for w in TRZY_DOBY if w["ts"] < "2026-12-24T11:00"])[0]
        self.assertEqual(ostatnia["skad"]["dogrzania"], 10)              # tyle ma doba 24.12 w cechach
        self.assertLess(ostatnia["skad"]["dogrzania"], calosc["skad"]["dogrzania"])
        self.assertIsNone(ids(krotko)["dogrzania"])
        self.assertNotIn("dogrzania", [x["id"] for x in krotko["wnioski"]])
        for i in ("starty", "bieg", "przeplyw", "rozmrazanie"):         # reszta nadal z całego okna
            self.assertEqual(ids(ostatnia)[i], ids(calosc)[i])
        self.assertEqual((calosc["woda_od"], ostatnia["woda_od"]), (None, "2026-12-24"))

    def test_przyczyny_dogrzan(self):
        def h(pobor):
            h = ciag(120)
            for i, w in enumerate(h):
                n = i % 12
                w.update(COMP=0.0, INVT_KW=0.0, T5=44.0 - 0.2 * n)
                if pobor and n >= 9:
                    w["T5"] = 38.0
                if n == 10:
                    w.update(COMP=60.0, INVT_KW=2.0, S3V1=False, TWwy1=50.0, TWwy2=50.0, TWW1=46.0)
            return h
        for pobor, tekst, poziom in ((True, "na 1/4 wysokości", "info"), (False, "pompy cyrkulacyjnej", "uwaga")):
            w = W.policz(h(pobor))[0]
            self.assertEqual((w["skad"]["dogrzania"], w["skad"]["po_poborze"]), (10, 10 if pobor else 0))
            self.assertEqual((w["skad"]["krotkie"], w["skad"]["krotkie_cwu"], w["skad"]["starty_co"]), (10, 10, 0))
            wn = {x["id"]: x for x in w["wnioski"]}
            self.assertIn(tekst, wn["dogrzania"]["zalecenie"])
            self.assertEqual(wn["dogrzania"]["poziom"], poziom)
            self.assertNotIn("krotkie", wn)          # krótkie dogrzania to nie taktowanie podłogówki

    def test_przeplyw_liczy_dopiero_pare_odczytow(self):
        h = ciag(100); h[50]["FLOW"] = 700
        f = lambda: next(x for x in W.policz(h)[0]["wskazniki"] if x["id"] == "przeplyw")
        self.assertEqual((f()["wartosc"], f()["ocena"]), (1600, "dobrze"))
        h[51]["FLOW"] = 800
        self.assertEqual((f()["wartosc"], f()["ocena"]), (800, "zle"))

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
