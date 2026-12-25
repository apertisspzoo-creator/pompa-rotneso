"""Sumy dzienne zużycia prądu: osobno ciepła woda (CWU) i podłogówka (CO).

Liczone z data/history.json tak samo jak karta „Koszt osobno” w panelu i zapisywane
w data/dzienne.json, żeby zestawienie dni i miesięcy nie znikało, gdy historia się przewinie.
Plik nic nie wysyła do pompy: tylko przelicza już zapisane odczyty.
"""
import json
import os
from datetime import datetime
from zoneinfo import ZoneInfo

STREFA = ZoneInfo("Europe/Warsaw")
PLIK = "data/dzienne.json"
KLUCZE_MODULU = ["COMP", "INVT_KW", "INVT_I", "INVT_V", "TD", "TS", "EEV", "FAN", "TWwy1", "TWW1"]
POLA = ["cwu_kwh", "cwu_h", "co_kwh", "co_h", "postoj_kwh", "postoj_h", "brak_kwh", "brak_h"]


def _czas(w):
    try:
        return datetime.fromisoformat(str(w["ts"]).replace("Z", "+00:00"))
    except Exception:
        return None


def _liczba(x):
    return isinstance(x, (int, float)) and not isinstance(x, bool)


def _stary_modul(w, poprz):
    """Dane sprężarki identyczne jak w poprzednim odczycie = stary odczyt modułu."""
    porownane = 0
    for k in KLUCZE_MODULU:
        if not _liczba(w.get(k)) or not _liczba(poprz.get(k)):
            continue
        if w[k] != poprz[k]:
            return False
        porownane += 1
    return porownane >= 5


def policz_dni(history):
    """Zwraca {RRRR-MM-DD (czas polski): sumy} dla wszystkich dni obecnych w historii."""
    wiersze = [(t, w) for t, w in ((_czas(w), w) for w in history) if t is not None]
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
        pracuje = _liczba(comp) and comp > 0.1
        moc = (w.get("INVT_KW") if _liczba(w.get("INVT_KW")) else 0) + (0.18 if pracuje else 0.05)
        if not _liczba(comp) or (i > 0 and _stary_modul(w, wiersze[i - 1][1])):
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
        if stare is None or _godziny(nowe) >= _godziny(stare) - 0.01:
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
