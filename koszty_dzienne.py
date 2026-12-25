"""Sumy dzienne zużycia prądu: osobno ciepła woda (CWU) i podłogówka (CO).

Liczone z data/history.json tak samo jak karta „Koszt osobno” w panelu i zapisywane
w data/dzienne.json, żeby zestawienie dni i miesięcy nie znikało, gdy historia się przewinie.
Plik nic nie wysyła do pompy: tylko przelicza już zapisane odczyty.
"""
import json
import os
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

from historia import STREFA, czas, liczba, porzadkuj, stary_modul

PLIK = "data/dzienne.json"
POLA = ["cwu_kwh", "cwu_h", "co_kwh", "co_h", "postoj_kwh", "postoj_h", "brak_kwh", "brak_h"]


def policz_dni(history):
    """Zwraca {RRRR-MM-DD (czas polski): sumy} dla wszystkich dni obecnych w historii."""
    wiersze = [(czas(w), w) for w in porzadkuj(history)]
    dni = {}
    for i, (t, w) in enumerate(wiersze):
        if i > 0:
            krok = (t - wiersze[i - 1][0]).total_seconds() / 3600
        elif len(wiersze) > 1:
            krok = (wiersze[1][0] - t).total_seconds() / 3600
        else:
            krok = 0.25
        if krok <= 0:
            krok = 0.25
        krok = min(krok, 0.5)   # przerwa w zapisie liczy się najwyżej jako 30 min

        comp = w.get("COMP")
        pracuje = liczba(comp) and comp > 0.1
        moc = (w.get("INVT_KW") if liczba(w.get("INVT_KW")) else 0) + (0.18 if pracuje else 0.05)
        if not liczba(comp) or stary_modul(w, wiersze[i - 1][1] if i else None):
            kosz = "brak"
        elif not pracuje:
            kosz = "postoj"
        elif w.get("S3V1") is False:
            kosz = "cwu"
        else:
            kosz = "co"
        d = dni.setdefault(t.astimezone(STREFA).strftime("%Y-%m-%d"), {p: 0.0 for p in POLA})
        d[kosz + "_kwh"] += moc * krok
        d[kosz + "_h"] += krok
    return {dzien: {p: round(v, 3) for p, v in d.items()} for dzien, d in dni.items()}


def _godziny(d):
    return sum(d.get(p, 0) for p in ("cwu_h", "co_h", "postoj_h", "brak_h"))


def _dlugosc_dnia(dzien):
    """Ile godzin ma dzień w Polsce (23, 24 albo 25 przy zmianie czasu)."""
    d = datetime.strptime(dzien, "%Y-%m-%d")
    a, b = d.replace(tzinfo=STREFA), (d + timedelta(days=1)).replace(tzinfo=STREFA)
    return (b.timestamp() - a.timestamp()) / 3600


def aktualizuj(history, plik=PLIK, teraz_iso=None):
    """Dopisuje i odświeża dni w pliku. Dzień zapisany wcześniej zostaje,
    gdy historia obejmuje go już tylko w części (ma mniej godzin niż zapisany)."""
    zapis = {"dni": {}}
    if os.path.exists(plik):
        try:
            with open(plik, "r", encoding="utf-8") as f:
                zapis = json.load(f)
        except Exception:
            zapis = {"dni": {}}
    dni = zapis.get("dni") or {}
    for dzien, nowe in policz_dni(history).items():
        stare = dni.get(dzien)
        # zapis dłuższy niż sama doba to skutek dawnego błędu kolejności wierszy: do poprawy
        bledny = stare is not None and _godziny(stare) > _dlugosc_dnia(dzien) + 0.1
        if stare is None or bledny or _godziny(nowe) >= _godziny(stare) - 0.01:
            dni[dzien] = nowe
    wynik = {
        "opis": "Szacunek: moc sprężarki z falownika + 0,18 kW osprzętu (postój 0,05 kW), bez grzałek. "
                "Dni według czasu polskiego. brak_* = odczyty bez pewnych danych sprężarki.",
        "aktualizacja": teraz_iso,
        "dni": dict(sorted(dni.items())),
    }
    with open(plik, "w", encoding="utf-8") as f:
        json.dump(wynik, f, ensure_ascii=False, indent=1)
    return wynik


if __name__ == "__main__":
    with open("data/history.json", "r", encoding="utf-8") as f:
        h = json.load(f)
    w = aktualizuj(h, teraz_iso=datetime.now(ZoneInfo("UTC")).strftime("%Y-%m-%dT%H:%M:%SZ"))
    for dzien, d in w["dni"].items():
        print(dzien, d)
