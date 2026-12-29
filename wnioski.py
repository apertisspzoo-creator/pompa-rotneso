"""Wnioski z pracy pompy liczone w kodzie, bez modelu językowego.

Wołane z loggera zaraz po sumach dziennych. Czyta zapisaną historię i zapisuje:
  data/cechy.json       - jeden wpis na dobę (pamięć systemu, z niej się uczy)
  data/zdarzenia.jsonl  - dziennik: rozmrażania, zmiany nastaw, przerwy w danych, usterki, grzałki
  data/wnioski.json     - mały plik (do 8 kB) dla karty w panelu i dla zadań zaplanowanych

Moduł niczego nie wysyła do pompy i nie zmienia nastaw. Podaje dowód i zalecenie,
a decyzję podejmuje właściciel. Brak danych daje null, nigdy wartość zmyśloną.
Czasy startów i biegów mają dokładność odstępu między odczytami (10-15 minut).
"""
import json
import os
import statistics as st
from datetime import datetime, timedelta, timezone

import historia as H
from historia import czas, liczba

PLIK_CECH = "data/cechy.json"
PLIK_ZDARZEN = "data/zdarzenia.jsonl"
PLIK_WNIOSKOW = "data/wnioski.json"
LIMIT_BAJTOW = 8000

OKNO_H = 72                 # wskaźniki liczymy z ostatnich 3 dób
OKNO_ROZM_H = 168           # rozmrażanie i sprawność: jedno trafione lub pominięte w 3 dobach zmienia wynik o kilka %
MIN_OKNO_H = 24             # tyle godzin pewnych danych trzeba, żeby w ogóle oceniać
PELNA_DOBA_H = 22           # doba z krótszym pokryciem nie wchodzi do nauki
KROK_MAX_H = 0.5            # przerwa w zapisie liczy się najwyżej jako 30 minut
LUKA_MIN = 45               # dłuższa przerwa między odczytami to zdarzenie
GRZALKA_K = 1.0             # woda za grzałką cieplejsza o tyle; poza rozmrażaniem szum czujników to najwyżej 0,3 K
TBH_K_H = (2.0, 10.0)       # wzrost temperatury zasobnika (K/h) możliwy dla grzałki 3 kW; szybszy to mieszanie wody
TBH_ODCZYTY = 3             # tyle takich wzrostów z rzędu bez pompy ciepła oznacza pracę grzałki
KWH_NA_K = 0.349            # 300 l wody × 1,163 Wh; szacunek, bo czujnik mierzy w jednym miejscu
NIE_RUSZA_K = -7.5          # pompa rusza 7 K poniżej nastawy (17-27.12.2026), więc niżej nie powinna stać...
NIE_RUSZA_MIN = 45          # ...przez tyle minut
KROTKI_BIEG_MIN = 20        # przy zapisie co 15 minut: bieg widoczny w jednym odczycie
POBOR_SKOK_K = 2.0          # taki spadek między odczytami w ostatniej godzinie: dogrzanie wywołał pobór wody
SZRON_START_K = 6.5         # hipoteza z czterech rozmrażań 23-25.12.2026
SZRON_MIN_N = 8             # od tylu rozmrażań system liczy własny próg
POBOR_K_H = 2.4             # szybszy spadek temperatury zasobnika uznajemy za pobór wody
# Pierwsze pełne doby kolejnych okresów porównawczych ciepłej wody. Dób z różnych okresów nie uśredniamy
# ani nie porównujemy ze sobą. Nowy okres: dopisz datę na końcu (sama data, bez powodu: repozytorium jest publiczne).
OKRESY_WODY = ("2026-12-30",)
OCENA = "ocena inżynierska"


def okres_wody(dzien):
    """Pierwsza doba okresu, do którego należy dzień (RRRR-MM-DD); "" = przed pierwszą datą."""
    return max((o for o in OKRESY_WODY if o <= dzien), default="")


def _pewne(history):
    """Wiersze z czasem i krokiem; 'pewny' = aktualne dane sprężarki."""
    wyn, poprz = [], None
    for w in H.porzadkuj(history):
        t = czas(w)
        krok = (t - czas(poprz)).total_seconds() / 3600 if poprz else 0.25
        pewny = liczba(w.get("COMP")) and not H.stary_modul(w, poprz)
        rozm = w.get("ROZMRAZANIE")
        if rozm is None and pewny:
            rozm = H.rozmrazanie(w)
        wyn.append({"w": w, "t": t, "pl": t.astimezone(H.STREFA), "krok": min(krok, KROK_MAX_H),
                    "odstep": krok, "pewny": pewny, "pracuje": pewny and w["COMP"] > 0.1,
                    "rozm": bool(rozm) and pewny})
        poprz = w
    return wyn


def _biegi(wiersze):
    """Starty i zakończone biegi sprężarki. Przerwa w danych zeruje stan (niczego nie zgadujemy)."""
    starty, biegi, poczatek, poprz = [], [], None, None
    for r in wiersze:
        if not r["pewny"] or r["odstep"] > LUKA_MIN / 60:
            poprz, poczatek = (r if r["pewny"] else None), None
            continue
        if poprz is not None:
            if r["pracuje"] and not poprz["pracuje"]:
                starty.append(r)
                poczatek = r
            elif not r["pracuje"] and poprz["pracuje"]:
                if poczatek is not None:
                    biegi.append((poczatek, r, (r["t"] - poczatek["t"]).total_seconds() / 60))
                poczatek = None
        poprz = r
    return starty, biegi


def _dogrzania(wiersze):
    """Początki grzania ciepłej wody. Rozmrażanie nie rozpoczyna ani nie kończy dogrzania."""
    ile, poprz = [], None
    for r in wiersze:
        if r["rozm"]:
            continue
        if not r["pewny"] or r["odstep"] > LUKA_MIN / 60:
            poprz = (r["pracuje"] and r["w"].get("S3V1") is False) if r["pewny"] else None
            continue
        teraz = r["pracuje"] and r["w"].get("S3V1") is False
        if teraz and poprz is False:
            ile.append(r)
        poprz = teraz
    return ile


def _cieplo_kw(w):
    """Ciepło oddane wodzie. Przy rozmrażaniu jest ujemne: pompa zabiera je z powrotem i to też się liczy."""
    if not all(liczba(w.get(k)) for k in ("FLOW", "TWwy1", "TWW1")):
        return None
    return w["FLOW"] * 1.163 * (w["TWwy1"] - w["TWW1"]) / 1000


def _energia(wiersze):
    """Prąd i ciepło (kWh) osobno dla podłogówki i ciepłej wody, tylko pewne odczyty.

    *_cieplo i *_spr_kwh (prąd do wskaźnika sprawności) liczymy razem, tylko z odczytów,
    które mają i moc, i ciepło. Brak przepływu nie może udawać zerowego ciepła."""
    e = {k: 0.0 for k in ("co_kwh", "co_cieplo", "co_spr_kwh", "cwu_kwh", "cwu_cieplo", "cwu_spr_kwh",
                          "postoj_kwh", "h_pewne", "h_pracy", "h_rozm")}
    for r in wiersze:
        if not r["pewny"]:
            continue
        w, k = r["w"], r["krok"]
        e["h_pewne"] += k
        moc = w["INVT_KW"] if liczba(w.get("INVT_KW")) else 0
        if not r["pracuje"]:
            e["postoj_kwh"] += (moc + 0.05) * k
            continue
        e["h_pracy"] += k
        if r["rozm"]:
            e["h_rozm"] += k
        obieg = "cwu" if w.get("S3V1") is False else "co"
        e[obieg + "_kwh"] += (moc + 0.18) * k
        cieplo = _cieplo_kw(w)
        if cieplo is not None and liczba(w.get("INVT_KW")):
            e[obieg + "_cieplo"] += cieplo * k
            e[obieg + "_spr_kwh"] += (moc + 0.18) * k
    return e


def _iloraz(a, b, miejsca=2):
    return round(a / b, miejsca) if b and b > 0.05 else None


def _stygniecie_noca(wiersze):
    """K/h w najdłuższym spokojnym odcinku nocy 0:00-6:00 (co najmniej 2 h, bez grzania i poboru)."""
    noce = {}
    for r in wiersze:
        if r["pl"].hour < 6:
            noce.setdefault(r["pl"].date(), []).append(r)
    wynik = {}
    for dzien, lista in noce.items():
        najl, cur = [], []
        for r in lista:
            t5 = r["w"].get("T5")
            spokoj = liczba(t5) and r["w"].get("S3V1") is True and r["odstep"] <= LUKA_MIN / 60
            if spokoj and (not cur or -0.6 < t5 - cur[-1]["w"]["T5"] < 0.3):
                cur.append(r)
            else:
                najl = max(najl, cur, key=len)
                cur = [r] if spokoj else []
        najl = max(najl, cur, key=len)
        if len(najl) < 2:
            continue
        h = (najl[-1]["t"] - najl[0]["t"]).total_seconds() / 3600
        if h >= 2:
            wynik[dzien.isoformat()] = round((najl[0]["w"]["T5"] - najl[-1]["w"]["T5"]) / h, 2)
    return wynik


def _pobor_wody(wiersze):
    """Suma spadków temperatury zasobnika (K) szybszych niż samo stygnięcie.

    Godzin poboru celowo nie zapisujemy: repozytorium jest publiczne, a z godzin widać rytm domu.
    """
    suma, poprz = 0.0, None
    for r in wiersze:
        if (poprz and 0.05 < r["odstep"] <= LUKA_MIN / 60
                and all(liczba(x["w"].get("T5")) and x["w"].get("S3V1") is True for x in (poprz, r))):
            d = poprz["w"]["T5"] - r["w"]["T5"]
            if d / r["odstep"] >= POBOR_K_H:
                suma += d
        poprz = r
    return round(suma, 1)


def _przyczyny(wiersze, starty, biegi, dogrz):
    """Skąd biorą się starty i dogrzania: same liczby, bez godzin (repozytorium jest publiczne)."""
    miejsce = {id(r): i for i, r in enumerate(wiersze)}
    po_poborze = przelaczenia = 0
    for r in dogrz:
        i = miejsce[id(r)]
        przelaczenia += i > 0 and wiersze[i - 1]["pracuje"]
        while i > 0 and r["t"] - wiersze[i - 1]["t"] <= timedelta(minutes=65):
            a, b = wiersze[i - 1], wiersze[i]
            if (liczba(a["w"].get("T5")) and liczba(b["w"].get("T5")) and a["w"].get("S3V1") is True
                    and a["w"]["T5"] - b["w"]["T5"] >= POBOR_SKOK_K):
                po_poborze += 1
                break
            i -= 1
    cwu = sum(r["w"].get("S3V1") is False for r in starty)
    krotkie = [b for b in biegi if b[2] < KROTKI_BIEG_MIN]
    return {"starty_co": len(starty) - cwu, "starty_cwu": cwu, "przelaczenia": przelaczenia,
            "biegi": len(biegi), "krotkie": len(krotkie),
            "krotkie_cwu": sum(b[0]["w"].get("S3V1") is False for b in krotkie),
            "dogrzania": len(dogrz), "po_poborze": po_poborze}


def _nastawa_dnia(wiersze, pole):
    """Wartość nastawy, jeśli przez cały dzień była jedna; inaczej None."""
    v = {r["w"].get(pole) for r in wiersze if r["w"].get(pole) is not None}
    return v.pop() if len(v) == 1 else None


# ------------------------------------------------------------------ cechy dobowe
def policz_cechy(wiersze):
    dni = {}
    for r in wiersze:
        dni.setdefault(r["pl"].strftime("%Y-%m-%d"), []).append(r)
    starty = [r["pl"].strftime("%Y-%m-%d") for r in _biegi(wiersze)[0]]
    dogrz = [r["pl"].strftime("%Y-%m-%d") for r in _dogrzania(wiersze)]
    noce = _stygniecie_noca(wiersze)
    wynik = {}
    for dzien, lista in dni.items():
        ta = [(r["w"].get("TA_SYS") if liczba(r["w"].get("TA_SYS")) else r["w"].get("TA"), r["krok"])
              for r in lista]
        ta = [(v, k) for v, k in ta if liczba(v)]
        rh = [r["w"]["RH_ZEW"] for r in lista if liczba(r["w"].get("RH_ZEW"))]
        waga = sum(k for _, k in ta)
        c = {k: round(v, 2) for k, v in _energia(lista).items()}
        c.update({
            "ta_sr": round(sum(v * k for v, k in ta) / waga, 1) if waga else None,
            "rh_sr": round(st.mean(rh)) if rh else None,
            "starty": starty.count(dzien), "dogrzania": dogrz.count(dzien),
            "rozmrazania": sum(r["rozm"] for r in lista),
            "stygniecie": noce.get(dzien), "pobor_k": _pobor_wody(lista),
            "set_co": _nastawa_dnia(lista, "SET_CO"), "set_cwu": _nastawa_dnia(lista, "SET_CWU"),
            "tryb": _nastawa_dnia(lista, "TRYB_CO"),
        })
        wynik[dzien] = c
    return wynik


def _czytaj_json(plik, domyslnie):
    if not os.path.exists(plik):
        return domyslnie
    try:
        with open(plik, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception as e:
        print(f"wnioski: {plik} nieczytelny ({e})")
        return domyslnie


def polacz_cechy(stare, nowe):
    """Dzień obcięty przez przewijanie historii nie nadpisuje wcześniejszego, pełniejszego zapisu."""
    dni = dict(stare)
    for dzien, c in nowe.items():
        if dzien not in dni or c["h_pewne"] >= dni[dzien].get("h_pewne", 0) - 0.01:
            dni[dzien] = c
    return dict(sorted(dni.items()))


# --------------------------------------------------------------------- zdarzenia
def _kody_bledu(w):
    """(kod falownika, kod pompy obiegowej) albo None, gdy pompa nie zgłasza błędu."""
    info, err = w.get("INVT_INFO"), w.get("PUMP_ERR")
    stan = (info if liczba(info) and info not in (0, 7) else None, err or None)
    return stan if stan != (None, None) else None


def _grzalka_k(r):
    """O ile woda za grzałką jest cieplejsza, gdy wskazuje to na jej pracę; inaczej None."""
    w = r["w"]
    if r["rozm"] or not all(liczba(w.get(k)) for k in ("TWwy1", "TWwy2")):
        return None
    d = w["TWwy2"] - w["TWwy1"]
    return round(d, 1) if d > GRZALKA_K else None


def _grzalka_zasobnika(wiersze):
    """Okresy, w których zasobnik szybko się nagrzewał, choć pompa ciepła grzała podłogę albo stała.

    Zwraca (zakończone, trwający albo None). Koniec okresu jest jego kluczem w dzienniku,
    więc historia ucięta w środku nie dopisze go drugi raz."""
    gotowe, cur, poprz = [], [], None
    for r in wiersze:
        rosnie = (poprz and 0.05 < r["odstep"] <= LUKA_MIN / 60
                  and all(liczba(x["w"].get("T5")) and x["w"].get("S3V1") is True for x in (poprz, r))
                  and TBH_K_H[0] <= (r["w"]["T5"] - poprz["w"]["T5"]) / r["odstep"] <= TBH_K_H[1])
        if rosnie:
            cur = cur + [r] if cur else [poprz, r]
        else:
            gotowe, cur = gotowe + [cur], []
        poprz = r
    opis = lambda l: {"ts": l[-1]["w"]["ts"], "od": l[0]["w"]["T5"], "do": l[-1]["w"]["T5"]}
    dosc = lambda l: len(l) > TBH_ODCZYTY
    return [opis(l) for l in gotowe if dosc(l)], opis(cur) if dosc(cur) else None


def _nie_rusza(wiersze, prog):
    """Od ilu minut sprężarka stoi, choć woda jest dużo chłodniejsza niż przy zwykłym starcie; None = w porządku."""
    ost, od = wiersze[-1], None
    for r in reversed(wiersze):
        w = r["w"]
        if (not r["pewny"] or r["pracuje"] or w.get("S3V1") is not True or w.get("CO_ON") is False
                or not liczba(w.get("TWwy1")) or not liczba(w.get("SET_CO")) or w["TWwy1"] - w["SET_CO"] > prog):
            break
        od = r
        if r["odstep"] > LUKA_MIN / 60:
            break
    minuty = round((ost["t"] - od["t"]).total_seconds() / 60) if od else 0
    if minuty < NIE_RUSZA_MIN:
        return None
    return {"minuty": minuty, "woda": ost["w"]["TWwy1"], "nastawa": ost["w"]["SET_CO"]}


def stan_teraz(wiersze, pasmo=None):
    """Usterka, grzałki i brak startu, które trwają w ostatnim odczycie (niezależnie od dziennika)."""
    pewne = [r for r in wiersze if r["pewny"]]
    if not pewne:
        return {}
    prog = min(NIE_RUSZA_K, pasmo["start"] - 0.5) if (pasmo or {}).get("gotowe") else NIE_RUSZA_K
    return {"ts": pewne[-1]["w"]["ts"], "usterka": _kody_bledu(pewne[-1]["w"]), "grzalka": _grzalka_k(pewne[-1]),
            "grzalka_cwu": _grzalka_zasobnika(wiersze)[1], "nie_rusza": _nie_rusza(wiersze, prog)}


def policz_zdarzenia(wiersze):
    """Zdarzenia z historii. Pierwszy pewny odczyt tylko ustala stan: historia jest przewijana,
    więc trwająca usterka albo rozmrażanie nie może przy każdym ucięciu dostać nowego początku."""
    zd, poprz, nastawy, usterka, grz_poprz = [], None, {}, None, False

    def dodaj(r, typ, **pola):
        zd.append({"ts": r["w"]["ts"], "typ": typ, **pola})

    poprz_pewny = None
    rozm_poprz = False
    for r in wiersze:
        w = r["w"]
        if poprz and r["odstep"] > LUKA_MIN / 60:
            dodaj(r, "przerwa_danych", minuty=round(r["odstep"] * 60))
        # w trybie krzywej pompa sama przesuwa zadaną CO, więc to nie jest zmiana nastawy
        krzywa = "krzywa" in (nastawy.get("TRYB_CO"), w.get("TRYB_CO"))
        for pole in ("SET_CO", "SET_CWU", "TRYB_CO"):
            v = w.get(pole)
            if v is None:
                continue
            if pole in nastawy and nastawy[pole] != v and not (pole == "SET_CO" and krzywa):
                dodaj(r, "zmiana_nastawy", pole=pole, z=nastawy[pole], na=v)
            nastawy[pole] = v
        if r["pewny"] and poprz_pewny is None:
            usterka, rozm_poprz = _kody_bledu(w), r["rozm"]
            grz_poprz = _grzalka_k(r) is not None
            poprz_pewny = r
        elif r["pewny"]:
            if r["rozm"] and not rozm_poprz:
                roznica = None
                p = poprz_pewny
                if p and p["pracuje"] and (r["t"] - p["t"]).total_seconds() <= 1200 \
                        and liczba(p["w"].get("TA")) and liczba(p["w"].get("TF")):
                    roznica = round(p["w"]["TA"] - p["w"]["TF"], 1)
                dodaj(r, "rozmrazanie", ta=w.get("TA"), roznica_przed=roznica, rh=w.get("RH_ZEW"))
            rozm_poprz = r["rozm"]
            stan = _kody_bledu(w)
            if stan and stan != usterka:
                dodaj(r, "usterka", falownik=stan[0], pompa_obiegowa=stan[1])
            usterka = stan
            grz = _grzalka_k(r)
            if grz and not grz_poprz:
                dodaj(r, "grzalka", roznica=grz)
            grz_poprz = grz is not None
            poprz_pewny = r
        poprz = r
    zd += [{"ts": g["ts"], "typ": "grzalka_cwu", "od": g["od"], "do": g["do"]} for g in _grzalka_zasobnika(wiersze)[0]]
    return sorted(zd, key=lambda z: czas(z["ts"]))


def dopisz_zdarzenia(nowe, plik):
    """Dopisuje tylko zdarzenia, których jeszcze nie ma. Zwraca pełną listę."""
    lista = []
    if os.path.exists(plik):
        with open(plik, "r", encoding="utf-8") as f:
            for linia in f:
                try:
                    lista.append(json.loads(linia))
                except ValueError:
                    continue
    klucz = lambda z: (z.get("ts"), z.get("typ"), z.get("pole"))
    znane = {klucz(z) for z in lista}
    dodane = [z for z in nowe if klucz(z) not in znane]
    if dodane:
        with open(plik, "a", encoding="utf-8") as f:
            for z in dodane:
                f.write(json.dumps(z, ensure_ascii=False, separators=(",", ":")) + "\n")
    return sorted(lista + dodane, key=lambda z: str(z.get("ts")))


# -------------------------------------------------------------------- wskaźniki
def _stopien(v, dobre, dopuszczalne):
    """dobre i dopuszczalne to przedziały (od, do); None = bez granicy."""
    if v is None:
        return "brak"
    w = lambda p: (p[0] is None or v >= p[0]) and (p[1] is None or v <= p[1])
    return "dobrze" if w(dobre) else "srednio" if w(dopuszczalne) else "zle"


def policz_wskazniki(okno, okno_rozm=None, okno_wody=None):
    """okno_wody: część okna z bieżącego okresu ciepłej wody; bez niej woda liczy się z całego okna."""
    woda = okno if okno_wody is None else okno_wody
    e, er, ew = _energia(okno), _energia(okno_rozm or okno), _energia(woda)
    h = e["h_pewne"]
    starty, biegi = _biegi(okno)
    dogrz = _dogrzania(woda)
    # krótkie dogrzania ciepłej wody mają własny wskaźnik, tu liczy się tylko taktowanie podłogówki
    na_co = [b[2] for b in biegi if b[0]["w"].get("S3V1") is True]
    skad = _przyczyny(okno, starty, biegi, _dogrzania(okno))
    if woda is not okno:
        z_wody = _przyczyny(woda, [], [], dogrz)
        skad.update({k: z_wody[k] for k in ("dogrzania", "po_poborze", "przelaczenia")})
    noce = list(_stygniecie_noca(okno).values())
    # pojedynczy niski odczyt bywa chwilą przełączania zaworu, dlatego liczy się dopiero para z rzędu
    przeplyw = [max(a["w"]["FLOW"], b["w"]["FLOW"]) for a, b in zip(okno, okno[1:])
                if all(r["pracuje"] and liczba(r["w"].get("FLOW")) for r in (a, b)) and b["odstep"] <= LUKA_MIN / 60]
    dt = [r["w"]["TWwy1"] - r["w"]["TWW1"] for r in okno
          if r["pracuje"] and not r["rozm"] and r["w"].get("S3V1") is True
          and liczba(r["w"].get("TWwy1")) and liczba(r["w"].get("TWW1"))]
    na_dobe = lambda n, g=h: round(n / g * 24, 1) if g >= MIN_OKNO_H else None
    lista = [
        ("starty", "Starty sprężarki na dobę", na_dobe(len(starty)), "", (None, 6), (None, 15),
         "do 6 / 6–15 / ponad 15", OCENA),
        ("bieg", "Typowy bieg na podłogówkę", round(st.median(na_co)) if len(na_co) >= 5 else None,
         "min", (40, None), (20, None), "od 40 / 20–40 / poniżej 20", OCENA),
        ("krotkie", "Biegi na podłogówkę krótsze niż 20 min",
         round(sum(m < KROTKI_BIEG_MIN for m in na_co) * 100 / len(na_co)) if len(na_co) >= 10 else None,
         "%", (None, 10), (None, 20), "do 10 / 10–20 / ponad 20", OCENA),
        ("dogrzania", "Dogrzania ciepłej wody na dobę", na_dobe(len(dogrz), ew["h_pewne"]), "", (None, 2),
         (None, 4), "do 2 / 2–4 / ponad 4", OCENA),
        ("stygniecie", "Nocne stygnięcie zasobnika", round(st.median(noce), 2) if noce else None, "K/h",
         (None, 0.35), (None, 0.6), "do 0,35 / 0,35–0,6 / ponad 0,6", OCENA),
        ("rozmrazanie", "Rozmrażanie w czasie pracy, 7 dób",
         round(er["h_rozm"] / er["h_pracy"] * 100, 1) if er["h_pracy"] >= 6 else None, "%",
         (None, 8), (None, 15), "do 8 / 8–15 / ponad 15", OCENA),
        ("przeplyw", "Najmniejszy przepływ w pracy", min(przeplyw) if len(przeplyw) >= 10 else None, "l/h",
         (1000, None), (852, None), "od 1000 / 852–1000 / poniżej 852", "852 l/h: karta Rotenso"),
        ("roznica", "Różnica temperatur wody, podłogówka", round(st.median(dt), 1) if len(dt) >= 10 else None,
         "K", (2, 5.5), (1.5, 6.5), "2–5,5 / 1,5–2 i 5,5–6,5 / poza 1,5–6,5",
         OCENA + " dla 8 kW i ok. 1600 l/h"),
    ]
    wsk = [{"id": i, "nazwa": n, "wartosc": v, "jedn": j, "ocena": _stopien(v, a, b), "progi": p, "zrodlo": z}
           for i, n, v, j, a, b, p, z in lista]
    prad = ew["co_kwh"] + ew["cwu_kwh"]
    energia = {
        "prad_co": round(e["co_kwh"], 1), "prad_cwu": round(e["cwu_kwh"], 1),
        "udzial_cwu": round(ew["cwu_kwh"] * 100 / prad) if prad > 0.05 else None,
        "sprawnosc_co": _iloraz(er["co_cieplo"], er["co_spr_kwh"]),
        "sprawnosc_cwu": _iloraz(er["cwu_cieplo"], er["cwu_spr_kwh"]),
        "sprawnosc": _iloraz(er["co_cieplo"] + er["cwu_cieplo"], er["co_spr_kwh"] + er["cwu_spr_kwh"]),
        "sprawnosc_h": OKNO_ROZM_H if okno_rozm else OKNO_H,
    }
    return wsk, energia, h, skad


# ------------------------------------------------------------------------- nauka
def _prosta(x, y):
    """Regresja liniowa: nachylenie, wyraz wolny, R2."""
    mx, my = st.mean(x), st.mean(y)
    sxx = sum((a - mx) ** 2 for a in x)
    if sxx == 0:
        return None
    b = sum((a - mx) * (c - my) for a, c in zip(x, y)) / sxx
    a0 = my - b * mx
    syy = sum((c - my) ** 2 for c in y)
    reszty = [c - (a0 + b * a) for a, c in zip(x, y)]
    return b, a0, (1 - sum(r * r for r in reszty) / syy) if syy else 0.0, reszty


def ucz_sygnatury(cechy, dzis, zdarzenia=()):
    """Dobowy prąd podłogówki względem temperatury zewnętrznej.

    Doba ze zmianą nastawy podłogówki i następna odpadają: jastrych oddaje jeszcze ciepło ze starej nastawy."""
    zmiany = {czas(z["ts"]).astimezone(H.STREFA).date() for z in zdarzenia
              if z["typ"] == "zmiana_nastawy" and z.get("pole") in ("SET_CO", "TRYB_CO")}
    zmiany = {(d + timedelta(days=n)).isoformat() for d in zmiany for n in (0, 1)}
    dni = [(d, c) for d, c in cechy.items() if d < dzis and d not in zmiany
           and c.get("h_pewne", 0) >= PELNA_DOBA_H and liczba(c.get("ta_sr"))]
    wyn = {"dni": len(dni), "potrzeba": 14, "gotowe": False}
    x = [c["ta_sr"] for _, c in dni]
    if len(dni) < 14:
        return wyn
    if max(x) - min(x) < 8:
        return {**wyn, "powod": "za mała rozpiętość temperatur (potrzeba 8 K)"}
    # najnowszą dobę porównujemy z modelem z dni wcześniejszych, inaczej sama by go poprawiała
    ucz, ost = dni[:-1], dni[-1]
    m = _prosta([c["ta_sr"] for _, c in ucz], [c["co_kwh"] for _, c in ucz])
    if m is None or m[2] < 0.7:
        return {**wyn, "powod": "zużycie słabo zależy od pogody w zebranych dniach"}
    b, a0, r2, reszty = m
    oczek = a0 + b * ost[1]["ta_sr"]
    return {**wyn, "gotowe": True, "kwh_na_k": round(-b, 2), "kwh_przy_0": round(a0, 1), "r2": round(r2, 2),
            "rozrzut": round(st.pstdev(reszty), 2), "doba": ost[0], "ta": ost[1]["ta_sr"], "bylo": round(ost[1]["co_kwh"], 1),
            "oczekiwane": round(oczek, 1), "zakres": [min(x[:-1]), max(x[:-1])]}


def ucz_pasma(wiersze):
    """Przy jakiej temperaturze wody podłogówka rusza i staje względem nastawy (z ostatnich 14 dni)."""
    od = wiersze[-1]["t"] - timedelta(days=14)
    swieze = [r for r in wiersze if r["t"] >= od]
    start, stop = [], []
    for a, b, _ in _biegi(swieze)[1]:
        for r, cel in ((a, start), (b, stop)):
            i = swieze.index(r)
            p = swieze[i - 1]["w"]      # ostatni odczyt przed zmianą stanu
            if (p.get("S3V1") is True and r["w"].get("S3V1") is True and liczba(p.get("TWOUT2"))
                    and liczba(p.get("SET_CO")) and p.get("SET_CO") == r["w"].get("SET_CO")):
                cel.append(p["TWOUT2"] - p["SET_CO"])
    n = min(len(start), len(stop))
    wyn = {"biegi": n, "potrzeba": 10, "gotowe": n >= 10}
    if n >= 10:
        wyn.update(start=round(st.median(start), 1), stop=round(st.median(stop), 1))
    return wyn


def ucz_szronu(zdarzenia, wiersze):
    """Własny próg szronu: różnica powietrze minus parownik tuż przed rozmrażaniem."""
    przed = sorted(z["roznica_przed"] for z in zdarzenia
                   if z["typ"] == "rozmrazanie" and liczba(z.get("roznica_przed")))
    wyn = {"rozmrazania": len(przed), "potrzeba": SZRON_MIN_N, "gotowe": len(przed) >= SZRON_MIN_N,
           "prog": SZRON_START_K}
    if przed:
        wyn["widziane"] = [przed[0], przed[-1]]
    if wyn["gotowe"]:
        wyn["prog"] = round(min(9.0, max(5.0, przed[len(przed) // 10])), 1)
    ost = wiersze[-1]
    if ost["pracuje"] and not ost["rozm"] and liczba(ost["w"].get("TA")) and liczba(ost["w"].get("TF")):
        wyn["teraz"] = round(ost["w"]["TA"] - ost["w"]["TF"], 1)
    return wyn


def ucz_wody(cechy, dzis):
    """Średnie dobowe ciepłej wody, tylko z bieżącego okresu porównawczego."""
    od = okres_wody(dzis)
    dni = [c for d, c in cechy.items() if od <= d < dzis and c.get("h_pewne", 0) >= PELNA_DOBA_H]
    wyn = {"dni": len(dni), "potrzeba": 7, "gotowe": len(dni) >= 7, "od": od or None}
    if wyn["gotowe"]:
        ost = dni[-28:]
        wyn["dogrzania"] = round(st.mean(c["dogrzania"] for c in ost), 1)
        wyn["pobor_k"] = round(st.mean(c.get("pobor_k", 0) for c in ost), 1)
        noce = [c["stygniecie"] for c in ost if liczba(c.get("stygniecie"))]
        wyn["stygniecie"] = round(st.median(noce), 2) if noce else None
    return wyn


ETYKIETY = {"SET_CO": "nastawa wody podłogówki", "SET_CWU": "nastawa ciepłej wody", "TRYB_CO": "tryb podłogówki"}


def ucz_skutkow(cechy, zdarzenia, dzis, sygnatura=None):
    """Porównanie 3-7 dób przed i po zmianie nastawy, w parach o podobnej pogodzie (do 2 K).

    Dzień zmiany i następny pomijamy, bo jastrych i zasobnik dochodzą jeszcze do nowej temperatury.

    Prąd podłogówki poprawiamy o resztę różnicy temperatur według sygnatury domu. Dopóki jej nie ma,
    a doby po zmianie są średnio o ponad 0,5 K cieplejsze lub zimniejsze, wynik jest niejednoznaczny.
    Obie doby pary muszą być z tego samego okresu ciepłej wody, bo woda zmienia też liczbę startów."""
    na_k = sygnatura["kwh_na_k"] if (sygnatura or {}).get("gotowe") else None
    wyniki, czekaja = [], 0
    pola = {"SET_CO": "set_co", "SET_CWU": "set_cwu", "TRYB_CO": "tryb"}
    zmiany = [z for z in zdarzenia if z["typ"] == "zmiana_nastawy" and z.get("pole") in pola]
    for z in zmiany[-10:]:
        d0 = czas(z["ts"]).astimezone(H.STREFA).date()

        def dni(znak, wartosc):
            """Kolejne doby od zmiany, dopóki nastawa się nie zmieni."""
            lista = []
            for n in range(1, 8) if znak < 0 else range(2, 9):
                d = (d0 + timedelta(days=znak * n)).isoformat()
                c = cechy.get(d)
                if d >= dzis or c is None or c.get(pola[z["pole"]]) != wartosc:
                    break
                if c.get("h_pewne", 0) >= PELNA_DOBA_H and liczba(c.get("ta_sr")):
                    lista.append((okres_wody(d), c))
            return lista
        przed, po = dni(-1, z["z"]), dni(1, z["na"])
        # zadana CO w trybie krzywej zmienia się sama, więc nie musi być równa
        bez_co = z["pole"] == "TRYB_CO" or any(c.get("tryb") == "krzywa" for _, c in przed + po)
        inne = [p for k, p in pola.items() if k != z["pole"] and not (p == "set_co" and bez_co)]
        pary, wolne = [], list(przed)
        for okres, c in po:
            kand = [(o, p) for o, p in wolne if o == okres and abs(p["ta_sr"] - c["ta_sr"]) <= 2
                    and all(p.get(k) is not None and p.get(k) == c.get(k) for k in inne)]
            if kand:
                naj = min(kand, key=lambda x: abs(x[1]["ta_sr"] - c["ta_sr"]))
                wolne.remove(naj)
                pary.append((naj[1], c))
        if len(pary) < 3:
            if (datetime.fromisoformat(dzis).date() - d0).days <= 9:
                czekaja += 1
            continue
        pole = "cwu_kwh" if z["pole"] == "SET_CWU" else "co_kwh"
        licznik = "dogrzania" if z["pole"] == "SET_CWU" else "starty"
        d_ta = [c["ta_sr"] - p["ta_sr"] for p, c in pary]
        roznice = [c[pole] - p[pole] for p, c in pary]
        zgodne = True
        if pole == "co_kwh":
            if na_k is not None:
                roznice = [r + na_k * d for r, d in zip(roznice, d_ta)]
            else:
                zgodne = abs(st.mean(d_ta)) <= 0.5
        wyniki.append({
            "ts": z["ts"], "co": ETYKIETY[z["pole"]], "z": z["z"], "na": z["na"], "pary": len(pary),
            "kwh": round(st.mean(roznice), 1), "d_ta": round(st.mean(d_ta), 1),
            "licznik": licznik, "sztuk": round(st.mean(c[licznik] - p[licznik] for p, c in pary), 1),
            "zgodne": zgodne and len({r > 0 for r in roznice}) == 1})
    return {"wyniki": wyniki[-2:], "czekaja": czekaja}


def ucz_mapy(wiersze, cechy):
    """Sprawność według pogody i temperatury wody; dopiero po 10 pełnych dobach."""
    pelne = sum(c.get("h_pewne", 0) >= PELNA_DOBA_H for c in cechy.values())
    wyn = {"dni": pelne, "potrzeba": 10, "gotowe": pelne >= 10}
    if not wyn["gotowe"]:
        return wyn
    pola = {}
    for r in wiersze:
        w = r["w"]
        c = _cieplo_kw(w)
        if not r["pracuje"] or r["rozm"] or c is None or not liczba(w.get("TA")) or not liczba(w.get("INVT_KW")):
            continue
        k = ("cwu" if w.get("S3V1") is False else "co", int(w["TA"] // 5 * 5), int(w["TWwy1"] // 5 * 5))
        s = pola.setdefault(k, [0, 0.0, 0.0])
        s[0] += 1
        s[1] += c * r["krok"]
        s[2] += (w["INVT_KW"] + 0.18) * r["krok"]
    dobre = sorted(((k, s) for k, s in pola.items() if s[0] >= 20), key=lambda x: -x[1][0])[:12]
    wyn["pola"] = [{"obieg": k[0], "ta_od": k[1], "woda_od": k[2], "n": s[0], "sprawnosc": _iloraz(s[1], s[2])}
                   for k, s in dobre]
    return wyn


# ----------------------------------------------------------------------- wnioski
def _pl(v):
    return str(v).replace(".", ",")


def _dt(ts):
    return czas(ts).astimezone(H.STREFA).strftime("%d.%m %H:%M")


ZALECENIA = {   # (tytuł, zalecenie) dla wskaźników, które nie są dobre
    "starty": ("Sprężarka często startuje",
               "Nic nie zmieniaj, jeśli typowy bieg trwa ponad 40 minut. Pompa ma większą moc minimalną, niż odbiera "
               "dom, a zwężenie pasma pracy tylko zwiększyłoby liczbę startów."),
    "bieg": ("Biegi sprężarki są krótkie",
             "Sprawdź, czy wszystkie obiegi podłogówki są otwarte. O zmianę histerezy zapytaj instalatora."),
    "krotkie": ("Część biegów trwa krócej niż 20 minut",
                "Obserwuj. Jeśli udział rośnie, sprawdź, czy wszystkie obiegi podłogówki są otwarte."),
    "dogrzania": ("Ciepła woda jest często dogrzewana", ""),            # zalecenie zależy od przyczyny
    "stygniecie": ("Zasobnik ciepłej wody szybko stygnie",
                   "Sprawdź izolację króćców i rur przy zasobniku oraz zawór zwrotny cyrkulacji."),
    "rozmrazanie": ("Dużo czasu idzie na rozmrażanie",
                    "Sprawdź, czy liście albo śnieg nie zasłaniają lameli i wlotu powietrza. Lodu nie skrob i nie "
                    "polewaj wrzątkiem, nie używaj też myjki ciśnieniowej."),
    "przeplyw": ("Mały przepływ wody",
                 "Sprawdź filtr siatkowy i ciśnienie w instalacji. Poniżej 852 l/h wezwij instalatora."),
    "roznica": ("Różnica temperatur wody poza zakresem",
                "Obserwuj. Za duża różnica to zwykle spadek przepływu: sprawdź filtr siatkowy."),
}
# czujnik zasobnika: 1/4 wysokości od dołu, ok. 10 cm nad wlotem zimnej wody (Przemek, 27.12.2026)
DOGRZANIA_POBOR = ("To skutek miejsca czujnika, a nie usterka: siedzi na 1/4 wysokości zasobnika, tuż nad wlotem zimnej "
                   "wody, więc chłodzi go już mniejszy pobór, choć wyżej woda jest jeszcze ciepła. Nic nie musisz "
                   "zmieniać. Jeśli chcesz rzadszych dogrzań, podnieś „Różnica na powrocie CWU” do 8 °C (27.12.2026 "
                   "było 5 °C) i oceń po tygodniu. Zapas ciepłej wody będzie wtedy mniejszy.")
DOGRZANIA_STYGNIECIE = ("Skróć pracę pompy cyrkulacyjnej do okien w porach mycia i oceń wynik po 3 dobach. "
                        "Co najmniej raz dziennie niech gorąca woda przepłynie przez całą pętlę.")
KOLEJNOSC = ["usterka", "nie_rusza", "dane", "przeplyw", "grzalka", "bieg", "dogrzania", "grzalka_cwu", "krotkie",
             "stygniecie", "rozmrazanie", "sygnatura", "skutek", "roznica", "starty", "szron"]
POZIOMY = {"alarm": 0, "uwaga": 1, "info": 2, "ok": 3}


def zbuduj_wnioski(wskazniki, energia, h_pewne, h_okna, nauka, zdarzenia, teraz, stan=None, skad=None):
    wn = []

    def dodaj(id_, poziom, tytul, dowod, zalecenie, pewnosc, zrodlo):
        wn.append({"id": id_, "poziom": poziom, "tytul": tytul, "dowod": dowod,
                   "zalecenie": zalecenie, "pewnosc": pewnosc, "zrodlo": zrodlo})

    od = teraz - timedelta(hours=OKNO_H)
    swieze = [z for z in zdarzenia if czas(z["ts"]) and czas(z["ts"]) >= od]
    typ = lambda t: [z for z in swieze if z["typ"] == t]

    stan = stan or {}
    trwa = stan.get("usterka")
    ost_ust = next((z for z in reversed(zdarzenia) if z["typ"] == "usterka"), None)
    if trwa or typ("usterka"):
        para = trwa or (ost_ust.get("falownik"), ost_ust.get("pompa_obiegowa"))
        kody = " i ".join(f"{n} {k}" for n, k in zip(("falownik, kod", "pompa obiegowa, kod"), para) if k is not None)
        if not trwa:
            dowod = f"{_dt(ost_ust['ts'])}: {kody}. W ostatnim odczycie kodu już nie było."
        else:
            dowod = f"Kod widoczny w odczycie z {_dt(stan['ts'])}: {kody}."
            if ost_ust and (ost_ust.get("falownik"), ost_ust.get("pompa_obiegowa")) == trwa:
                dowod += f" Pierwszy raz: {_dt(ost_ust['ts'])}."
        dodaj("usterka", "alarm", "Pompa zgłasza kod błędu" if trwa else "Pompa zgłosiła kod błędu", dowod,
              "Odczytaj błąd na wyświetlaczu hydroboxu HES80X13i i zadzwoń do serwisu.", "średnia",
              "kody INVT.INFO i PUMPf.ERR z pompy")
    nr = stan.get("nie_rusza")
    if nr:
        dodaj("nie_rusza", "alarm", "Pompa nie rusza, choć woda jest chłodna",
              f"Od {nr['minuty']} minut sprężarka stoi, a woda ma {_pl(nr['woda'])} °C przy nastawie "
              f"{_pl(nr['nastawa'])} °C. Zwykle pompa rusza około 7 K poniżej nastawy.",
              "Sprawdź na wyświetlaczu hydroboxu HES80X13i, czy nie ma błędu albo wyłączonego grzania. "
              "Jeśli nie ruszy w ciągu godziny, zadzwoń do serwisu.", "średnia", "własne pasmo pracy + " + OCENA)
    przerwy = typ("przerwa_danych")
    pokrycie = h_pewne / h_okna if h_okna else 0
    if przerwy or pokrycie < 0.8:
        dowod = f"Pewne dane sprężarki: {round(pokrycie * 100)} % ostatnich {round(h_okna)} godzin."
        if przerwy:
            z = max(przerwy, key=lambda z: z["minuty"])
            dowod += f" Przerwy w zapisie: {len(przerwy)}, najdłuższa {z['minuty']} min, do {_dt(z['ts'])}."
        dodaj("dane", "uwaga", "Brakuje części danych", dowod,
              "Traktuj wskaźniki ostrożnie. Jeśli przerwy wracają, sprawdź logger i limit Tuya.", "wysoka", OCENA)
    grz = typ("grzalka")
    if stan.get("grzalka"):
        grz = [{"ts": stan["ts"], "roznica": stan["grzalka"]}]
    if grz:
        dodaj("grzalka", "uwaga", "Prawdopodobnie pracowała grzałka w hydroboksie",
              f"Woda za grzałką była cieplejsza o {_pl(grz[-1]['roznica'])} K, ostatnio {_dt(grz[-1]['ts'])}.",
              "Sprawdź na wyświetlaczu, czy grzałka miała powód, na przykład mróz poniżej progu.", "średnia", OCENA)
    tbh = typ("grzalka_cwu") + ([stan["grzalka_cwu"]] if stan.get("grzalka_cwu") else [])
    if tbh:
        kwh, spr = sum(g["do"] - g["od"] for g in tbh) * KWH_NA_K, energia["sprawnosc_cwu"]
        dodaj("grzalka_cwu", "info", "Zasobnik grzała grzałka 3 kW, a nie pompa ciepła",
              f"Woda w zasobniku nagrzała się z {_pl(tbh[-1]['od'])} do {_pl(tbh[-1]['do'])} °C bez pompy ciepła, "
              f"ostatnio {_dt(tbh[-1]['ts'])}. Razem to co najmniej {_pl(round(kwh, 1))} kWh prądu"
              + (f", a pompa ciepła wzięłaby około {_pl(round(kwh / spr, 1))} kWh." if spr and spr > 1 else "."),
              # 17-27.12.2026: zasobnik przybywał 15,6 K/h z pompy ciepła (25 dogrzań) i 5 K/h z grzałki
              "Jeśli włączyłeś ją celowo, na przykład przed kilkoma kąpielami z rzędu, nic nie rób. Następnym razem "
              "szybciej i taniej zrobi to pompa ciepła: godzinę wcześniej podnieś zadaną ciepłej wody o 7 °C (pompa "
              "rusza 5 °C poniżej zadanej), a potem ją przywróć. Jeśli grzałki nie włączałeś, sprawdź, co ją uruchamia: "
              "hydrobox HES80X13i czy switchBox. Grzałki włączonej przez hydrobox nie wyłączaj automatem.", "średnia",
              "wzrost 2–10 K/h w trzech odczytach z rzędu")

    pewnosc = "wysoka" if h_pewne >= 60 else "średnia"
    if h_pewne < MIN_OKNO_H:
        dodaj("dane_malo", "info", "Za mało danych do oceny",
              f"Mam {round(h_pewne)} godzin pewnych danych, potrzebuję {MIN_OKNO_H}.",
              "Nic nie rób, ocena pojawi się sama.", "wysoka", OCENA)
    else:
        for w in wskazniki:
            if w["ocena"] not in ("srednio", "zle"):
                continue
            tytul, zal = ZALECENIA[w["id"]]
            p = skad or {}
            poziom = "info" if w["ocena"] == "srednio" else "alarm" if w["id"] == "przeplyw" else "uwaga"
            dowod = f"{w['nazwa']}: {_pl(w['wartosc'])} {w['jedn']}".strip() + f" (progi {w['progi']})."
            if w["id"] == "dogrzania" and energia["udzial_cwu"] is not None:
                dowod += f" Ciepła woda bierze {energia['udzial_cwu']} % prądu sprężarki"
                if energia["sprawnosc_cwu"] is not None and energia["sprawnosc_co"] is not None:
                    dowod += (f", wskaźnik sprawności z 7 dób {_pl(energia['sprawnosc_cwu'])} "
                              f"wobec {_pl(energia['sprawnosc_co'])} podłogówki")
                dowod += "."
                if p.get("dogrzania"):
                    dowod += f" Po poborze wody: {p['po_poborze']} z {p['dogrzania']} dogrzań, reszta po stygnięciu."
                if p.get("po_poborze", 0) * 2 >= p.get("dogrzania", 0) > 0:
                    zal, poziom = DOGRZANIA_POBOR, "info"       # czujnika nie da się łatwo przenieść, to nie usterka
                else:
                    zal = DOGRZANIA_STYGNIECIE
            if w["id"] == "starty" and p.get("biegi"):
                dowod += f" W tym oknie {p['starty_co']} razy na podłogę i {p['starty_cwu']} razy na ciepłą wodę."
            if w["id"] == "stygniecie":
                dowod += " To górne oszacowanie: mały nocny pobór też obniża temperaturę."
            dodaj(w["id"], poziom, tytul, dowod, zal,
                  "średnia" if w["id"] == "stygniecie" else pewnosc, w["zrodlo"])

    s = nauka.get("sygnatura") or {}
    if s.get("gotowe"):
        roznica = s["bylo"] - s["oczekiwane"]
        # poza zakresem nauki model liniowy zawodzi: na mrozie prąd rośnie szybciej, bo spada sprawność
        znane = s["zakres"][0] - 2 <= s["ta"] <= s["zakres"][1] + 2
        if znane and abs(roznica) > max(2 * s["rozrzut"], 0.25 * abs(s["oczekiwane"]), 1):
            wiecej = roznica > 0
            dodaj("sygnatura", "uwaga" if wiecej else "info",
                  f"Podłogówka zużyła {'więcej' if wiecej else 'mniej'} prądu, niż wynika z pogody",
                  f"Doba {s['doba']}: {_pl(s['bylo'])} kWh, z pogody wynikało {_pl(s['oczekiwane'])} kWh.",
                  "Sprawdź, czy tego dnia zmieniła się nastawa, było długie wietrzenie albo dogrzewanie kominkiem.",
                  "średnia", f"własny model z {s['dni'] - 1} dób, R² {_pl(s['r2'])}")
    for w in (nauka.get("skutki") or {}).get("wyniki", [])[-1:]:
        jedn = "" if isinstance(w["na"], str) else " °C"
        slowo = "dogrzań" if w["licznik"] == "dogrzania" else "startów"
        dodaj("skutek", "info", f"Skutek zmiany: {w['co']} {w['z']} → {w['na']}{jedn}",
              f"Średnio {_pl(format(w['kwh'], '+.1f'))} kWh i {_pl(format(w['sztuk'], '+.1f'))} {slowo} na dobę, "
              f"par podobnych dób: {w['pary']}.",
              ("Zmiana się opłaca, zostaw ją, jeśli w domu jest wygodnie." if w["kwh"] < 0 and w["zgodne"]
               else "Zmiana nie daje oszczędności, rozważ powrót." if w["kwh"] > 0 and w["zgodne"]
               else "Wynik niejednoznaczny, poczekaj na więcej dób."),
              "średnia" if w["zgodne"] else "niska", "porównanie dób różniących się najwyżej o 2 K")
    f = nauka.get("szron") or {}
    if f.get("teraz") is not None and f["teraz"] >= f["prog"]:
        dodaj("szron", "info", "Parownik się szroni, zbliża się rozmrażanie",
              f"Powietrze jest cieplejsze od lameli o {_pl(f['teraz'])} K, próg {_pl(f['prog'])} K.",
              "Nic nie rób, to normalna praca zimą.", "średnia" if f["gotowe"] else "niska",
              "własny próg z rozmrażań" if f["gotowe"] else f"hipoteza, {f['rozmrazania']} z {f['potrzeba']} rozmrażań")

    kol = lambda w: (POZIOMY[w["poziom"]], KOLEJNOSC.index(w["id"]) if w["id"] in KOLEJNOSC else 99)
    return sorted(wn, key=kol)


def policz(history, cechy_stare=None, plik_zdarzen=None):
    """Zwraca (wnioski, cechy). Bez pliku zdarzeń liczy tylko z historii (do testów)."""
    wiersze = _pewne(history)
    if not wiersze:
        return None, cechy_stare or {}
    teraz = wiersze[-1]["t"]
    dzis = wiersze[-1]["pl"].strftime("%Y-%m-%d")
    cechy = polacz_cechy(cechy_stare or {}, policz_cechy(wiersze))
    zd = policz_zdarzenia(wiersze)
    if plik_zdarzen:
        zd = dopisz_zdarzenia(zd, plik_zdarzen)
    okno = [r for r in wiersze if r["t"] > teraz - timedelta(hours=OKNO_H)]
    h_okna = min(OKNO_H, (teraz - wiersze[0]["t"]).total_seconds() / 3600)
    okno_rozm = [r for r in wiersze if r["t"] > teraz - timedelta(hours=OKNO_ROZM_H)]
    od_wody = okres_wody(dzis)
    okno_wody = [r for r in okno if r["pl"].strftime("%Y-%m-%d") >= od_wody]
    wsk, energia, h_pewne, skad = policz_wskazniki(okno, okno_rozm, okno_wody if len(okno_wody) < len(okno) else None)

    nauka, bledy = {}, []
    for nazwa, fn in (("sygnatura", lambda: ucz_sygnatury(cechy, dzis, zd)), ("pasmo", lambda: ucz_pasma(wiersze)),
                      ("szron", lambda: ucz_szronu(zd, wiersze)), ("woda", lambda: ucz_wody(cechy, dzis)),
                      ("skutki", lambda: ucz_skutkow(cechy, zd, dzis, nauka.get("sygnatura"))), ("mapa", lambda: ucz_mapy(wiersze, cechy))):
        try:
            nauka[nazwa] = fn()
        except Exception as e:      # jeden zepsuty rachunek nie zabiera pozostałych
            bledy.append(f"{nazwa}: {type(e).__name__}")
            print(f"wnioski: {nazwa}: {e!r}")
    lista = zbuduj_wnioski(wsk, energia, h_pewne, h_okna, nauka, zd, teraz,
                           stan_teraz(wiersze, nauka.get("pasmo")), skad)
    do_zrobienia = [w for w in lista if w["poziom"] in ("alarm", "uwaga")]
    ost = wiersze[-1]["w"]
    wynik = {
        "wersja": 1, "dane_do": ost["ts"], "woda_od": od_wody or None,
        "okno_h": round(h_okna), "pewne_h": round(h_pewne, 1),
        "poziom": lista[0]["poziom"] if lista else "ok",
        "propozycja": do_zrobienia[0]["id"] if do_zrobienia else None,
        "nastawy": {k: ost.get(p) for k, p in (("co", "SET_CO"), ("cwu", "SET_CWU"), ("tryb", "TRYB_CO"))},
        "pogoda": {"ta": ost.get("TA"), "rh": ost.get("RH_ZEW"), "rosa": ost.get("ROSA_ZEW")},
        "wnioski": lista, "wskazniki": wsk, "energia": energia, "skad": skad, "nauka": nauka,
        "doby": [{"d": d, "ta": c["ta_sr"], "co": c["co_kwh"], "cwu": c["cwu_kwh"], "starty": c["starty"],
                  "dogrzania": c["dogrzania"], "rozm": c["rozmrazania"], "h": round(c["h_pewne"], 1)}
                 for d, c in list(cechy.items())[-7:]],
        "zdarzenia": [z for z in zd if z["typ"] != "przerwa_danych"][-6:],
        "uwagi": "Szacunek z odczytów co 10–15 min, bez grzałek i licznika. Część rozmrażań i krótkich biegów "
                 "może być niezauważona, a prąd na postoju zaniżony.",
    }
    if bledy:
        wynik["bledy"] = bledy
    return wynik, cechy


def _tekst(wynik):
    return json.dumps(wynik, ensure_ascii=False, separators=(",", ":"))


def przytnij(wynik):
    """Pilnuje limitu 8 kB: odpadają kolejno mapa, starsze zdarzenia i starsze doby."""
    for krok in (lambda w: w["nauka"].get("mapa", {}).pop("pola", None),
                 lambda w: w.update(zdarzenia=w["zdarzenia"][-3:]),
                 lambda w: w.update(doby=w["doby"][-3:]),
                 lambda w: w.update(wnioski=w["wnioski"][:8])):
        if len(_tekst(wynik).encode("utf-8")) <= LIMIT_BAJTOW:
            break
        krok(wynik)
    return wynik


def aktualizuj(history, teraz_iso=None, katalog="data"):
    p = lambda n: os.path.join(katalog, os.path.basename(n))
    stare = _czytaj_json(p(PLIK_CECH), {}).get("dni") or {}
    wynik, cechy = policz(history, stare, p(PLIK_ZDARZEN))
    if wynik is None:
        return None
    wynik["aktualizacja"] = teraz_iso or datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    linie = ",\n".join(f"{json.dumps(d)}:{_tekst(c)}" for d, c in cechy.items())
    H._zapisz(p(PLIK_CECH), '{"opis":"Cechy dobowe do nauki, liczone w wnioski.py","dni":{\n' + linie + "\n}}\n")
    H._zapisz(p(PLIK_WNIOSKOW), _tekst(przytnij(wynik)) + "\n")
    return wynik


if __name__ == "__main__":
    with open("data/history.json", "r", encoding="utf-8") as f:
        print(json.dumps(policz(json.load(f))[0], ensure_ascii=False, indent=1))
