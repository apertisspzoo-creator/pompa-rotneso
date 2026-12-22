"""
Zapytanie o dane modułu pompy (zakładka "00#moduł" w aplikacji Smart Life).

Przy otwarciu tej zakładki aplikacja publikuje na DP mod_stat_data_00:

    02 | 3 losowe bajty sesji | 05 | same zera

Pompa odpowiada tą samą sesją: 1 blok rodzaju 0e, 8 bloków rodzaju 06 (opisy)
i 1 blok rodzaju 07 (28 wartości: sprężarka, przepływ, TD, falownik...).
Tak wyglądało to w historii pompy ok. 20 razy między 17 a 21.12.2026.

Bajtów NIE zgadujemy. Długość i treść zapytania bierzemy z polecenia wysłanego
przez aplikację, odczytanego z logów pompy w chmurze Tuya (7 dni wstecz).
Próbka trafia do data/modul.json i każde nasze zapytanie jest z nią porównywane
bajt po bajcie (różnić się może tylko sesja). Bez próbki z aplikacji nic nie
wysyłamy.

To zapytanie tylko czyta dane. Niczego w pompie nie zmienia.

Bezpiecznik:
- bez odpowiedzi na zwykłe zapytanie o status nie pytamy o moduł. Gdy status
  wróci, pytamy znowu od razu (pojedynczy brak odpowiedzi zdarza się i nic nie
  znaczy, a 6 h przerwy z 22.12.2026 zostawiło panel ze starymi danymi);
- jeżeli status zniknie po naszym zapytaniu 3 razy w ciągu doby, przerwa 6 h;
- jeżeli pompa 3 razy z rzędu nie odeśle wartości modułu, przerwa 1 h.
"""
import os
import json
import time
import base64
import secrets
from datetime import datetime, timezone

DP = "mod_stat_data_00"
PLIK = "data/modul.json"
PAUZA_S = 6 * 3600            # wstrzymanie, gdy status znika po zapytaniach o moduł
PAUZA_BRAKI_S = 3600          # wstrzymanie, gdy pompa nie odsyła wartości modułu
MAX_BEZ_STATUSU = 3           # tyle razy w ciągu doby status może zniknąć po zapytaniu
MAX_BRAKOW = 3                # tyle braków odpowiedzi z rzędu wstrzymuje zapytania
CZEKAJ_S = 26                 # ile czekać na wartości modułu
ODSTEP_STATUS_S = 20 * 60     # "poprzedni przebieg" przy ocenie braku statusu


def _b64(v):
    try:
        return base64.b64decode(v) if isinstance(v, str) and v else b""
    except Exception:
        return b""


def is_app_query(b):
    """Zapytanie aplikacji o moduł: 02 | sesja | 05 | same zera (dowolna długość 5..255)."""
    return 5 <= len(b) <= 255 and b[0] == 0x02 and b[4] == 0x05 and not any(b[5:])


def load():
    try:
        with open(PLIK, encoding="utf-8") as f:
            d = json.load(f)
            if isinstance(d, dict):
                d.setdefault("wzor", None)
                d.setdefault("stan", {})
                return d
    except Exception:
        pass
    return {"wzor": None, "stan": {}}


def save(d):
    os.makedirs("data", exist_ok=True)
    with open(PLIK, "w", encoding="utf-8") as f:
        json.dump(d, f, ensure_ascii=False, indent=1)


def find_template(cloud, device_id):
    """Szuka w logach pompy (7 dni) zapytania o moduł wysłanego przez aplikację.

    Zwraca (wzór albo None, lista znalezionych poleceń do diagnostyki).
    Nasze własne polecenia mają źródło "cloud2cloud" i są pomijane.
    """
    logs = cloud.getdevicelog(device_id, start=int((time.time() - 7 * 86400) * 1000),
                              evtype=5, size=300, params={"codes": DP})
    best, hist = None, []
    for e in ((logs or {}).get("result") or {}).get("logs") or []:
        if e.get("code") != DP:
            continue
        b = _b64(e.get("value"))
        t = int(e.get("event_time") or 0)
        src = str(e.get("event_from"))
        hist.append({"t": t, "from": src, "len": len(b),
                     "hex": b.rstrip(b"\x00").hex(" ")})
        if src == "cloud2cloud" or not is_app_query(b):
            continue
        if best is None or t > best["t"]:
            best = {"t": t, "od": src, "b64": e.get("value"), "dlugosc": len(b)}
    if not best:
        return None, hist
    wzor = {
        "dp": DP,
        "dlugosc": best["dlugosc"],
        "poczatek": "02 ss ss ss 05, dalej same zera",
        "zrodlo": {"t": best["t"], "od": best["od"], "b64": best["b64"],
                   "czas": datetime.fromtimestamp(best["t"] / 1000, timezone.utc)
                   .strftime("%Y-%m-%dT%H:%M:%SZ")},
        "uwaga": "Próbka zapytania aplikacji Smart Life z logów pompy. Nie edytować ręcznie.",
    }
    return wzor, hist


def build_query(sess, wzor):
    """Zapytanie o moduł - kopia próbki z aplikacji z nową sesją. Każdy bajt sprawdzony."""
    assert len(sess) == 3
    assert wzor and wzor.get("dp") == DP
    app = _b64(wzor["zrodlo"]["b64"])
    assert is_app_query(app) and len(app) == int(wzor["dlugosc"])
    p = (bytes([0x02]) + bytes(sess) + bytes([0x05])).ljust(len(app), b"\x00")
    assert len(p) == len(app)
    assert p[0] == app[0] and p[4:] == app[4:]       # różni się tylko sesja
    assert p[1:4] == bytes(sess)
    return p


def has_values(blocks, sess):
    """Czy wśród bloków jest blok wartości modułu (rodzaj 07) naszej sesji."""
    for b in blocks:
        if len(b) > 8 and b[0] == 0x02 and b[1:4] == bytes(sess) and b[6] == 0x07:
            return True
    return False


def labels_complete(blocks, sess):
    """Czy doszły wszystkie części opisów (rodzaj 06) naszej sesji."""
    got, total = set(), None
    for b in blocks:
        if len(b) > 8 and b[0] == 0x02 and b[1:4] == bytes(sess) and b[6] == 0x06:
            total = b[4]
            got.add(b[5])
    return total is not None and got == set(range(total))


POWOD_STARY = "brak odpowiedzi na status po zapytaniu o moduł"


def gate(stan, status_ok, now=None):
    """Decyzja, czy wolno teraz wysłać zapytanie o moduł. Zwraca (tak/nie, powód)."""
    now = now or time.time()
    if stan.get("powod") == POWOD_STARY:             # przerwa założona starą, za ostrą regułą
        stan.pop("wstrzymane_do", None)
        stan.pop("powod", None)
    if stan.get("wstrzymane_do", 0) > now:
        return False, "wstrzymane: " + str(stan.get("powod", ""))
    if not status_ok:
        last = stan.get("ostatnie_t", 0) / 1000
        if last and now - last < ODSTEP_STATUS_S:
            razy = [t for t in stan.get("bez_statusu", []) if now - t < 86400] + [int(now)]
            stan["bez_statusu"] = razy
            if len(razy) >= MAX_BEZ_STATUSU:
                stan["wstrzymane_do"] = int(now + PAUZA_S)
                stan["powod"] = f"{len(razy)} razy w ciągu doby brak statusu po zapytaniu o moduł"
                stan["bez_statusu"] = []
                return False, "wstrzymuję na 6 h: " + stan["powod"]
        return False, "pompa nie odpowiedziała na zapytanie o status"
    return True, ""


def run(cloud, device_id, status_ok, poll, log=print):
    """Wysyła zapytanie o moduł i czeka na wartości.

    poll() ma zwrócić listę surowych bloków (bytes) widzianych dotąd w stanie pompy;
    logger zbiera je przy okazji do własnej listy. Zwraca słownik z przebiegiem
    (do diagnostyki) - w nim "sesja" (hex), jeśli zapytanie wyszło.
    """
    d = load()
    stan = d["stan"]
    info = {"wyslano": False}
    try:
        if not d.get("wzor"):
            wzor, hist = find_template(cloud, device_id)
            info["historia_aplikacji"] = hist[-40:]
            if wzor:
                d["wzor"] = wzor
                log(f"moduł: próbka z aplikacji, długość {wzor['dlugosc']} B, "
                    f"z {wzor['zrodlo']['czas']}")
            else:
                info["powod"] = ("brak próbki zapytania aplikacji w logach z 7 dni - otwórz "
                                 "zakładkę 00#moduł w Smart Life na danych komórkowych")
                log("moduł: " + info["powod"])
                save(d)
                return info
        ok, why = gate(stan, status_ok)
        if not ok:
            info["powod"] = why
            log("moduł: pominięte, " + why)
            save(d)
            return info
        sess = secrets.token_bytes(3)
        payload = build_query(sess, d["wzor"])
        t0 = int(time.time() * 1000)
        res = cloud.sendcommand(device_id, {"commands": [
            {"code": DP, "value": base64.b64encode(payload).decode()}]})
        sent = bool(res and res.get("success"))
        info.update({"wyslano": sent, "sesja": sess.hex(), "t": t0,
                     "bajty": payload[:5].hex(" "), "dlugosc": len(payload)})
        if not sent:
            info["powod"] = str(res)[:300]
            save(d)
            return info
        stan["ostatnie_t"] = t0
        deadline = time.time() + CZEKAJ_S
        blocks = []
        while time.time() < deadline:
            time.sleep(2)
            blocks = poll()
            if has_values(blocks, sess) and labels_complete(blocks, sess):
                break
        got = has_values(blocks, sess)
        info["wartosci"] = got
        info["opisy"] = labels_complete(blocks, sess)
        if got:
            stan["braki"] = 0
            stan["ostatnia_odpowiedz_t"] = int(time.time() * 1000)
        else:
            stan["braki"] = int(stan.get("braki", 0)) + 1
            if stan["braki"] >= MAX_BRAKOW:
                stan["wstrzymane_do"] = int(time.time() + PAUZA_BRAKI_S)
                stan["powod"] = f"{stan['braki']} razy z rzędu brak wartości modułu"
                stan["braki"] = 0
        log(f"moduł: sesja {sess.hex()} wysłano={sent} wartości={got} opisy={info['opisy']}")
    except Exception as e:  # błąd modułu nie może zepsuć loggera
        info["blad"] = str(e)[:300]
        log(f"moduł: błąd {e}")
    save(d)
    return info
