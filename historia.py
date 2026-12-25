"""Fundament danych: porządek w historii odczytów, znacznik rozmrażania i archiwum miesięczne.

Moduł tylko przelicza i zapisuje odczyty, które logger już ma. Niczego nie wysyła do pompy.
Jedyne połączenie na zewnątrz to pogoda z Open-Meteo (wilgotność i punkt rosy), i tylko wtedy,
gdy właściciel poda położenie w sekretach POGODA_LAT i POGODA_LON.

Pola dopisywane do wiersza historii:
  SET_CO, SET_CWU  - nastawy z pompy (woda podłogówki, ciepła woda), °C
  TRYB_CO          - "krzywa" albo "reczny"
  CO_ON            - czy obieg podłogówki jest włączony
  MOD_OK           - czy dane sprężarki są z tego samego czasu co status (nie starsze niż 10 min)
  ROZMRAZANIE      - odczyt zrobiony w trakcie rozmrażania (true/false; brak danych = null)
  RH_ZEW, ROSA_ZEW - wilgotność (%) i punkt rosy (°C) na zewnątrz z Open-Meteo, może być null
"""
import csv
import json
import os
import urllib.request
from datetime import datetime, timezone
from zoneinfo import ZoneInfo

STREFA = ZoneInfo("Europe/Warsaw")
MAX_WIERSZY = 4320                  # 45 dni przy zapisie co 15 minut, 30 dni przy zapisie co 10
MODUL_MAX_S = 600                   # starsze dane sprężarki nie opisują chwili odczytu
KATALOG_ARCHIWUM = "data/archiwum"
KLUCZE_MODULU = ["COMP", "INVT_KW", "INVT_I", "INVT_V", "TD", "TS", "EEV", "FAN", "TWwy1", "TWW1"]
POLA_DODATKOWE = ["SET_CO", "SET_CWU", "TRYB_CO", "CO_ON", "MOD_OK", "ROZMRAZANIE",
                  "RH_ZEW", "ROSA_ZEW"]


def czas(w):
    """Czas odczytu jako datetime ze strefą albo None."""
    try:
        t = datetime.fromisoformat(str((w["ts"] if isinstance(w, dict) else w)).replace("Z", "+00:00"))
    except Exception:
        return None
    return t if t.tzinfo else None


def liczba(x):
    return isinstance(x, (int, float)) and not isinstance(x, bool)


def _pelnosc(w):
    return sum(1 for v in w.values() if v is not None)


def porzadkuj(history):
    """Wiersze rosnąco według czasu, po jednym na chwilę (zostaje pełniejszy, przy remisie pierwszy, jak w archiwum)."""
    wg_czasu = {}
    for w in history:
        t = czas(w) if isinstance(w, dict) and "ts" in w else None
        if t is None:
            continue
        stary = wg_czasu.get(t)
        if stary is None or _pelnosc(w) > _pelnosc(stary):
            wg_czasu[t] = w
    return [wg_czasu[t] for t in sorted(wg_czasu)]


def stary_modul(w, poprz):
    """Czy dane sprężarki w wierszu są nieaktualne.

    Nowe wiersze mają MOD_OK z czasu danych. Starsze rozpoznajemy po tym, że wszystkie
    wartości modułu są identyczne jak w poprzednim odczycie (zamrożona kopia)."""
    if isinstance(w.get("MOD_OK"), bool):
        return not w["MOD_OK"]
    if poprz is None:
        return False
    porownane = 0
    for k in KLUCZE_MODULU:
        if not liczba(w.get(k)) or not liczba(poprz.get(k)):
            continue
        if w[k] != poprz[k]:
            return False
        porownane += 1
    return porownane >= 5


def modul_ok(czas_odczytu, czas_modulu):
    """True, gdy dane sprężarki są z chwili odczytu (różnica do 10 minut)."""
    a, b = czas(czas_odczytu or ""), czas(czas_modulu or "")
    if a is None or b is None:
        return False
    return abs((a - b).total_seconds()) <= MODUL_MAX_S


def rozmrazanie(w):
    """Ślad rozmrażania: sprężarka pracuje, wentylator stoi, a woda wychodzi chłodniejsza, niż wraca.

    Taki obraz mają wszystkie cztery rozmrażania złapane 23-25.12.2026 (zawór EEV był wtedy
    otwarty na 408 kroków). Odczyt jest co 10-15 minut, więc część rozmrażań przechodzi niezauważona."""
    if not all(liczba(w.get(k)) for k in ("COMP", "FAN", "TWwy1", "TWW1")):
        return None
    return w["COMP"] > 0.1 and w["FAN"] < 1 and w["TWwy1"] < w["TWW1"]


def uzupelnij_znaczniki(history):
    """Dopisuje ROZMRAZANIE tam, gdzie go jeszcze nie ma. Stare dane sprężarki dają null."""
    poprz = None
    for w in history:
        if "ROZMRAZANIE" not in w:
            w["ROZMRAZANIE"] = None if stary_modul(w, poprz) else rozmrazanie(w)
        poprz = w
    return history


def nowy_wiersz(ts, entry, klucze, pogoda=None):
    """Wiersz historii z odczytu loggera: dotychczasowe pola i pola dodatkowe."""
    grupy = entry.get("groups") or {}
    w = {"ts": ts, "fresh": entry.get("fresh"), **{k: entry.get(k) for k in klucze}}
    w["SET_CO"] = entry.get("SET_CO")
    w["SET_CWU"] = entry.get("SET_CWU")
    w["TRYB_CO"] = entry.get("ZONE1_MODE")
    w["CO_ON"] = entry.get("ZONE1_ON")
    w["MOD_OK"] = modul_ok(ts, (grupy.get("module") or {}).get("time"))
    w["ROZMRAZANIE"] = rozmrazanie(w) if w["MOD_OK"] else None
    w["RH_ZEW"] = (pogoda or {}).get("RH_ZEW")
    w["ROSA_ZEW"] = (pogoda or {}).get("ROSA_ZEW")
    return w


def pobierz_pogode(env=os.environ, otworz=urllib.request.urlopen):
    """Bieżąca wilgotność i punkt rosy z Open-Meteo (dane CC BY 4.0). Bez położenia zwraca {}.

    Położenie domu nie może trafić do publicznego repozytorium ani do logów, dlatego jest
    w sekretach GitHub, a błąd wypisujemy bez adresu zapytania."""
    try:
        lat = float(str(env.get("POGODA_LAT") or "").replace(",", "."))
        lon = float(str(env.get("POGODA_LON") or "").replace(",", "."))
    except ValueError:
        return {}
    if not (-90 <= lat <= 90 and -180 <= lon <= 180):
        return {}
    url = (f"https://api.open-meteo.com/v1/forecast?latitude={lat}&longitude={lon}"
           "&current=relative_humidity_2m,dew_point_2m&timezone=UTC")
    try:
        with otworz(url, timeout=10) as r:
            teraz = (json.loads(r.read().decode("utf-8")) or {}).get("current") or {}
    except Exception as e:
        print(f"pogoda: brak odpowiedzi ({type(e).__name__})")
        return {}
    rh, rosa = teraz.get("relative_humidity_2m"), teraz.get("dew_point_2m")
    return {"RH_ZEW": rh if liczba(rh) and 0 <= rh <= 100 else None,
            "ROSA_ZEW": rosa if liczba(rosa) and -60 <= rosa <= 40 else None}


def _zapisz(plik, tekst, newline=None):
    """Zapis przez plik tymczasowy: przerwany przebieg nie zostawia uciętego pliku."""
    tmp = plik + ".tmp"
    with open(tmp, "w", encoding="utf-8", newline=newline) as f:
        f.write(tekst)
    os.replace(tmp, plik)


def zapisz_historie(history, plik):
    """Jeden odczyt w jednej linii: plik jest mniejszy, a zmiana w repozytorium krótsza."""
    linie = ",\n".join(json.dumps(w, ensure_ascii=False, separators=(",", ":")) for w in history)
    _zapisz(plik, "[\n" + linie + "\n]\n")


def archiwizuj(history, pola, katalog=KATALOG_ARCHIWUM):
    """Dopisuje odczyty do data/archiwum/RRRR-MM.csv (miesiąc według czasu polskiego).

    Zapisanych wierszy nigdy nie usuwa ani nie zmienia. Uszkodzony plik jednego miesiąca nie
    zatrzymuje pozostałych. Zwraca liczbę dopisanych."""
    miesiace = {}
    for w in history:
        miesiace.setdefault(czas(w).astimezone(STREFA).strftime("%Y-%m"), []).append(w)
    dopisane = 0
    for miesiac, wiersze in miesiace.items():
        try:
            dopisane += _archiwizuj_miesiac(wiersze, pola, katalog, os.path.join(katalog, miesiac + ".csv"))
        except Exception as e:
            print(f"archiwum {miesiac}: nie zapisano ({e!r})")
    return dopisane


def _archiwizuj_miesiac(wiersze, pola, katalog, plik):
    stare, naglowek = [], []
    if os.path.exists(plik):
        with open(plik, "r", encoding="utf-8", newline="") as f:
            czytnik = csv.DictReader(f)
            stare, naglowek = list(czytnik), list(czytnik.fieldnames or [])
    znane = {r.get("ts") for r in stare}
    nowe = [w for w in wiersze if w["ts"] not in znane]
    if not nowe:
        return 0
    kolumny = naglowek + [p for p in pola if p not in naglowek]
    razem = stare + [{k: ("" if w.get(k) is None else w.get(k)) for k in kolumny} for w in nowe]
    # uszkodzona linia (bez czytelnego czasu) zostaje na końcu pliku
    razem.sort(key=lambda r: (czas(r) is None, czas(r) or datetime.max.replace(tzinfo=timezone.utc)))
    os.makedirs(katalog, exist_ok=True)
    tmp = plik + ".tmp"
    with open(tmp, "w", encoding="utf-8", newline="") as f:
        pisarz = csv.DictWriter(f, fieldnames=kolumny, extrasaction="ignore", restval="",
                                lineterminator="\n")
        pisarz.writeheader()
        pisarz.writerows(razem)
    os.replace(tmp, plik)
    return len(nowe)
