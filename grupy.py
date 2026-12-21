"""
Odczyt grup parametrów pompy (tylko odczyt), po jednej grupie na przebieg loggera.

Do pompy idzie WYŁĄCZNIE zapytanie, które aplikacja Smart Life wysyła przy
otwieraniu grupy w "ustawieniach parametrów" (skopiowane z historii pompy
18-20.12.2026, DP param_cmd):

    01 | 3 losowe bajty sesji | 03 00 00 NN | zera do 244 bajtów

NN to numer grupy. Wysyłamy tylko grupy, których zapytanie widzieliśmy
w aplikacji: 00-05 i 07-0d. Grupa 06 jest w aplikacji ukryta (pompa na nią
nie odpowiada), dla 0e nie mamy zapytania z aplikacji.

Kod 04 (zapis parametru) NIE występuje w tym pliku i nie może się pojawić:
build_query() sprawdza każdy bajt przed wysłaniem.

Odpowiedź pompy (mod_stat_data_*, ta sama sesja):
    01 | sesja(3) | liczba części | nr części | rodzaj | grupa | liczba poz. | dane
    rodzaj 04 = opisy:   pid(2) dł(2) tekst UTF-16BE
    rodzaj 05 = wartości: pid(2) flaga(1) typ(1) wartość(2) maks(2) min(2)
Wynik trafia do data/grupy.json (panel, zakładka "Parametry").
"""
import os
import json
import time
import base64
import secrets
from datetime import datetime, timezone

RAW_LEN = 244
GROUPS = [0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0x0c, 0x0d]
OUT = "data/grupy.json"
NAPISY = os.path.join(os.path.dirname(os.path.abspath(__file__)), "grupy_napisy.json")
MIN_ODSTEP_S = 600          # nie częściej niż jedna grupa na 10 minut
UNITS = {0x01: "°C", 0x03: "A", 0x05: "bar", 0x08: "rps", 0x09: "rpm",
         0x0d: "h", 0x0e: "min", 0x10: "step", 0x11: "V"}


def build_query(sess, group):
    """Zapytanie o grupę - dokładnie jak aplikacja. Każdy bajt sprawdzony."""
    assert len(sess) == 3 and group in GROUPS
    p = (bytes([0x01]) + sess + bytes([0x03, 0x00, 0x00, group])).ljust(RAW_LEN, b"\x00")
    assert len(p) == RAW_LEN
    assert p[0] == 0x01 and p[4] == 0x03                 # 03 = otwórz grupę (odczyt)
    assert p[5] == 0x00 and p[6] == 0x00 and p[7] in GROUPS
    assert p[8:] == b"\x00" * (RAW_LEN - 8)              # nic więcej
    assert p[4] != 0x04                                  # 04 = zapis - nigdy
    return p


def load_napisy():
    try:
        with open(NAPISY, encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return {"tytuly": {}, "listy": {}}


def parse_chunks(chunks):
    """chunks: lista bajtów (jedna sesja). Zwraca (grupa, opisy, wartości, kompletne)."""
    parts = {}
    for b in chunks:
        b = b.ljust(RAW_LEN, b"\x00")
        if len(b) < 9 or b[0] != 0x01:
            continue
        parts[(b[6], b[5])] = b
    desc, vals, grp, total = {}, [], None, {}
    for (kind, idx), b in sorted(parts.items()):
        if kind not in (0x04, 0x05):
            continue
        grp, total[kind] = b[7], b[4]
        i = 9
        if kind == 0x04:
            while i + 4 <= len(b):
                pid = int.from_bytes(b[i:i + 2], "big")
                ln = int.from_bytes(b[i + 2:i + 4], "big")
                if pid == 0 or i + 4 + ln > len(b):
                    break
                desc[pid] = b[i + 4:i + 4 + ln].decode("utf-16-be", "replace")
                i += 4 + ln
        else:
            while i + 10 <= len(b):
                pid = int.from_bytes(b[i:i + 2], "big")
                if pid == 0:
                    break
                v, mx, mn = (int.from_bytes(b[i + 4 + 2 * j:i + 6 + 2 * j], "big", signed=True)
                             for j in range(3))
                vals.append({"pid": pid, "flag": b[i + 2], "type": b[i + 3],
                             "raw": v, "max": mx, "min": mn})
                i += 10
    have = {k: {idx for (kk, idx) in parts if kk == k} for k in (0x04, 0x05)}
    complete = all(k in total and have[k] == set(range(total[k])) for k in (0x04, 0x05))
    vals_ok = 0x05 in total and have[0x05] == set(range(total[0x05]))
    return grp, desc, vals, complete, vals_ok


def decode_group(desc, vals, napisy, old_labels=None):
    """Zamienia surowe wartości na listę pozycji do panelu."""
    old_labels = old_labels or {}
    listy = napisy.get("listy", {})
    items = []
    for e in vals:
        t, f, raw = e["type"], e["flag"], e["raw"]
        label = desc.get(e["pid"]) or old_labels.get(str(e["pid"])) or f"#{e['pid']:04x}"
        dec = f & 0x03
        unit = ""
        if t >= 0x20:
            lst = listy.get(f"{t - 0x20:02x}", [])
            value = lst[raw] if 0 <= raw < len(lst) else f"#{raw}"
            mn = mx = None
            opcje = lst
        else:
            k = 10 ** dec
            value = round(raw / k, dec) if dec else raw
            mn = round(e["min"] / k, dec) if dec else e["min"]
            mx = round(e["max"] / k, dec) if dec else e["max"]
            unit = UNITS.get(t, "")
            opcje = None
        it = {"pid": e["pid"], "nazwa": label, "wartosc": value, "jedn": unit,
              "min": mn, "max": mx, "raw": raw, "flaga": f, "typ": t,
              # surowy zakres z pompy (także dla list) i liczba miejsc po przecinku -
              # panel używa ich przy zmianie parametru, serwer i tak sprawdza je na świeżo
              "rmin": e["min"], "rmax": e["max"], "dec": dec if t < 0x20 else 0}
        if opcje:
            it["opcje"] = opcje
        if f & 0x04:
            it["niedostepny"] = True
        items.append(it)
    return items


def load_out():
    try:
        with open(OUT, encoding="utf-8") as f:
            d = json.load(f)
            if isinstance(d, dict) and isinstance(d.get("grupy"), dict):
                return d
    except Exception:
        pass
    return {"grupy": {}, "ostatnie_zapytanie": None}


def store(out, grp, desc, vals, napisy, ts_iso, complete):
    key = f"{grp:02x}"
    old = out["grupy"].get(key, {})
    old_labels = {str(i["pid"]): i["nazwa"] for i in old.get("pozycje", [])}
    out["grupy"][key] = {
        "tytul": napisy.get("tytuly", {}).get(key, f"Grupa {key}"),
        "czas": ts_iso,
        "kompletna": bool(complete),
        "pozycje": decode_group(desc, vals, napisy, old_labels),
    }


def pick_group(out):
    """Grupa, która najdawniej była odczytana (brak odczytu = najpierw)."""
    def age(g):
        return out["grupy"].get(f"{g:02x}", {}).get("czas") or ""
    return sorted(GROUPS, key=lambda g: (age(g), g))[0]


def run(cloud, device_id, log=print):
    """Wysyła jedno zapytanie o grupę, czeka na odpowiedź, zapisuje data/grupy.json."""
    out = load_out()
    last = out.get("ostatnie_zapytanie") or {}
    if last.get("t") and time.time() - last["t"] / 1000 < MIN_ODSTEP_S:
        log("grupy: pominięte, poprzednie zapytanie było niedawno")
        return None
    napisy = load_napisy()
    grp = pick_group(out)
    sess = secrets.token_bytes(3)
    payload = build_query(sess, grp)
    t0 = int(time.time() * 1000)
    out["ostatnie_zapytanie"] = {"t": t0, "grupa": f"{grp:02x}", "sesja": sess.hex(),
                                 "wyslano": payload[:8].hex(" ")}
    res = cloud.sendcommand(device_id, {"commands": [
        {"code": "param_cmd", "value": base64.b64encode(payload).decode()}]})
    ok = bool(res and res.get("success"))
    out["ostatnie_zapytanie"]["send_ok"] = ok
    result = None
    if ok:
        codes = ",".join(f"mod_stat_data_{i:02d}" for i in range(16))
        for wait in (30, 15, 15):
            time.sleep(wait)
            chunks, ev_t = [], 0
            logs = cloud.getdevicelog(device_id, start=t0 - 5000, evtype=7, size=100,
                                      params={"codes": codes})
            for e in ((logs or {}).get("result") or {}).get("logs") or []:
                try:
                    b = base64.b64decode(e.get("value") or "")
                except Exception:
                    continue
                if len(b) > 8 and b[1:4] == sess:
                    chunks.append(b)
                    ev_t = max(ev_t, int(e.get("event_time") or 0))
            g, desc, vals, complete, vals_ok = parse_chunks(chunks)
            if complete:
                break
        out["ostatnie_zapytanie"]["blokow"] = len(chunks)
        if vals and vals_ok and g == grp:
            ts = datetime.fromtimestamp((ev_t or t0) / 1000, timezone.utc)
            store(out, grp, desc, vals, napisy, ts.strftime("%Y-%m-%dT%H:%M:%SZ"), complete)
            result = f"{grp:02x}"
    else:
        out["ostatnie_zapytanie"]["send_msg"] = str(res)[:300]
    os.makedirs("data", exist_ok=True)
    with open(OUT, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, indent=1)
    log(f"grupy: grupa {grp:02x} sesja {sess.hex()} wysłano={ok} "
        f"bloków={out['ostatnie_zapytanie'].get('blokow', 0)} zapisano={result}")
    return result
