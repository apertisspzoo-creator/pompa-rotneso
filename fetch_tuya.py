"""
Odczyt pompy Rotenso (Tuya, tryb DP Instruction).

1. Wysyła do pompy zapytanie o status (DP sys_sta_cmd) - to samo, które wysyła
   aplikacja Smart Life na ekranie "Zapytanie o status".
2. Jeśli pompa odpowiedziała, wysyła zapytanie o dane modułu (DP mod_stat_data_00)
   - to samo, które aplikacja wysyła przy otwarciu zakładki "00#moduł" (modul.py),
   a potem jedno zapytanie o grupę parametrów (grupy.py).
   Skrypt NIGDY nie wysyła poleceń zmieniających ustawienia.
3. Zbiera bloki mod_stat_data_* (z bieżącego stanu przy każdym sprawdzeniu
   i z logów urządzenia), dekoduje je i zapisuje:
   data/latest.json, data/history.json, data/history.csv, data/raw_debug.json
"""
import os
import json
import csv
import time
import base64
import secrets
from datetime import datetime, timezone

import tinytuya

REGION = os.environ.get("TUYA_REGION") or "eu"
ACCESS_ID = os.environ["TUYA_ACCESS_ID"]
ACCESS_SECRET = os.environ["TUYA_ACCESS_SECRET"]
DEVICE_ID = os.environ["TUYA_DEVICE_ID"]

QUERY_DP = "sys_sta_cmd"          # "System status transmission command"
QUERIES = [(0x08, 0x00, 0x00)]     # status systemu - to samo zapytanie co aplikacja
# Dane modułu (TWW1, TD, sprężarka, falownik...) pompa wysyła po zapytaniu, które
# aplikacja wysyła przy otwarciu zakładki "00#moduł". Od 21.12.2026 logger wysyła
# to samo zapytanie sam (modul.py), więc dane modułu są świeże przy każdym zapisie (co 10-15 minut).
RAW_LEN = 244                     # długość bloków raw tej pompy
WAIT_S = 30                       # ile czekać na odpowiedź pompy (s)

os.makedirs("data", exist_ok=True)
now = datetime.now(timezone.utc)
now_iso = now.strftime("%Y-%m-%dT%H:%M:%SZ")
debug = {"timestamp": now_iso, "query": [], "errors": []}

cloud = tinytuya.Cloud(apiRegion=REGION, apiKey=ACCESS_ID,
                       apiSecret=ACCESS_SECRET, apiDeviceID=DEVICE_ID)

# Licznik wywołań API Tuya w tym przebiegu (plan próbny ma miesięczny limit).
api_calls = {"n": 0}
try:
    _tuya_orig = cloud._tuyaplatform

    def _tuya_counted(*a, **kw):
        api_calls["n"] += 1
        return _tuya_orig(*a, **kw)

    cloud._tuyaplatform = _tuya_counted
except Exception:  # noqa - licznik jest tylko pomocniczy
    pass

# Diagnostyka (historie poleceń i raportów z dziennika Tuya) nie zmienia odczytów pompy,
# a kosztuje ok. 20 wywołań API. Dlatego czytamy ją najwyżej raz na 6 godzin; w pozostałych
# przebiegach zostaje poprzednia. Wymuszenie: zmienna LOGGER_DIAG=1.
DIAG_ODSTEP_S = 6 * 3600 - 300
DIAG_KEYS = ("publish_3h", "func_hist", "zone1_info_hist", "other_24h", "param_cmd_hist")
prev_debug = {}
try:
    with open("data/raw_debug.json", "r", encoding="utf-8") as f:
        prev_debug = json.load(f)
except Exception:
    prev_debug = {}
_diag_t = prev_debug.get("diag_t") or 0
DIAG = (os.environ.get("LOGGER_DIAG") == "1"
        or not all(k in prev_debug for k in DIAG_KEYS)
        or time.time() - _diag_t >= DIAG_ODSTEP_S)
debug["diag"] = DIAG
debug["diag_t"] = int(time.time()) if DIAG else _diag_t


def diag_log(*a, **kw):
    """getdevicelog tylko w przebiegu z diagnostyką; inaczej nic nie pobiera."""
    return cloud.getdevicelog(*a, **kw) if DIAG else None



# ---------------------------------------------------------------- dekodowanie
def b64(v):
    try:
        return base64.b64decode(v) if isinstance(v, str) and v else b""
    except Exception:
        return b""


def utf16(b):
    try:
        return b.decode("utf-16-be")
    except Exception:
        return b.hex()


UNITS = {0x01: "°C", 0x03: "A", 0x05: "bar", 0x08: "rps", 0x09: "rpm",
         0x10: "step", 0x11: "V"}


def decode_value(tag, val, strings):
    """tag = (miejsca po przecinku, kod jednostki); ff fe = odwołanie do tekstu (ON/OFF)."""
    if tag == b"\xff\xfe":
        sid = int.from_bytes(val, "big")
        return strings.get(sid, f"#{sid}")
    if tag[0] <= 4:
        n = int.from_bytes(val, "big", signed=True)
        dec = tag[0]
        return round(n / (10 ** dec), dec) if dec else n
    return "raw:" + (tag + val).hex()


def parse_block(b):
    """Blok odpowiedzi: 02 | sesja(3) | b4 | część | typ | b7 | liczba | dane..."""
    if len(b) < 9 or b[0] != 0x02:
        return None
    blk = {"session": b[1:4].hex(), "b4": b[4], "chunk": b[5], "kind": b[6],
           "b7": b[7], "count": b[8], "entries": []}
    i, kind = 9, b[6]
    try:
        if kind == 0x0C:                       # same wartości
            while i + 4 <= len(b) and b[i:i + 2] != b"\xff\xff":
                blk["entries"].append({"tag": b[i:i + 2], "val": b[i + 2:i + 4]})
                i += 4
        elif kind == 0x0B:                     # wartość + opis
            while i + 6 <= len(b) and b[i:i + 2] != b"\xff\xff":
                ln = int.from_bytes(b[i + 4:i + 6], "big")
                blk["entries"].append({"tag": b[i:i + 2], "val": b[i + 2:i + 4],
                                       "label": utf16(b[i + 6:i + 6 + ln])})
                i += 6 + ln
        elif kind == 0x06:                     # opisy parametrów modułu (id, tekst)
            while i + 4 <= len(b):
                pid = int.from_bytes(b[i:i + 2], "big")
                ln = int.from_bytes(b[i + 2:i + 4], "big")
                if pid == 0 and ln == 0:
                    break
                blk["entries"].append({"pid": pid, "label": utf16(b[i + 4:i + 4 + ln])})
                i += 4 + ln
        elif kind == 0x07:                     # wartości modułu (id, 0000, typ, wartość)
            while i + 8 <= len(b):
                pid = int.from_bytes(b[i:i + 2], "big")
                if pid in (0, 0xFFFF):
                    break
                blk["entries"].append({"pid": pid, "tag": b[i + 4:i + 6], "val": b[i + 6:i + 8]})
                i += 8
        elif kind == 0x0D:                     # tabela tekstów
            while i + 4 <= len(b):
                sid = int.from_bytes(b[i:i + 2], "big")
                ln = int.from_bytes(b[i + 2:i + 4], "big")
                if sid == 0 and ln == 0:
                    break
                blk["entries"].append({"sid": sid, "text": utf16(b[i + 4:i + 4 + ln])})
                i += 4 + ln
        else:
            blk["hex"] = b.rstrip(b"\x00").hex(" ")
    except Exception as e:  # noqa
        blk["error"] = str(e)
        blk["hex"] = b.rstrip(b"\x00").hex(" ")
    return blk


GLOBAL_STRINGS = {}


def summarize(blocks):
    """Łączy bloki jednej sesji w listę (opis, wartość)."""
    strings = dict(GLOBAL_STRINGS)
    for blk in blocks:
        if blk["kind"] == 0x0D:
            for e in blk["entries"]:
                strings[e["sid"]] = e["text"]
    params = []
    titled = [x for x in blocks if x["kind"] == 0x0B]
    values = [x for x in blocks if x["kind"] == 0x0C]
    for group in (titled,):
        for blk in sorted(group, key=lambda x: (x["b4"], x["chunk"])):
            for e in blk["entries"]:
                params.append({"label": e["label"].strip(),
                               "value": decode_value(e["tag"], e["val"], strings),
                               "tag": e["tag"].hex()})
    # moduł: opisy (0x06) + wartości (0x07) po id parametru
    mlabels = {}
    for blk in blocks:
        if blk["kind"] == 0x06:
            for e in blk["entries"]:
                mlabels[e["pid"]] = e["label"].strip()
    for blk in blocks:
        if blk["kind"] == 0x07:
            for e in blk["entries"]:
                lbl = mlabels.get(e["pid"])
                if lbl:
                    params.append({"label": lbl, "value": decode_value(e["tag"], e["val"], strings),
                                   "unit": UNITS.get(e["tag"][1], ""),
                                   "tag": e["tag"].hex(), "pid": e["pid"]})
    # bloki "same wartości" - dopasowanie po kolejności do opisów
    if values and params:
        flat = [e for blk in sorted(values, key=lambda x: (x["b4"], x["chunk"]))
                for e in blk["entries"]]
        sysp = [p for p in params if "pid" not in p]
        if len(flat) == len(sysp):
            for p, e in zip(sysp, flat):
                p["value"] = decode_value(e["tag"], e["val"], strings)
    return params


# ------------------------------------------------------------ zapytanie o status
sessions = []
for q in QUERIES:
    page = "%02x %02x %02x" % q
    sess = secrets.token_bytes(3)
    payload = bytes([0x02]) + sess + bytes(q)
    payload = payload.ljust(RAW_LEN, b"\x00")
    cmd = {"commands": [{"code": QUERY_DP,
                         "value": base64.b64encode(payload).decode()}]}
    try:
        res = cloud.sendcommand(DEVICE_ID, cmd)
        ok = bool(res and res.get("success"))
        debug["query"].append({"page": page, "session": sess.hex(), "ok": ok,
                               "msg": None if ok else (res or {}).get("Payload") or res})
        if ok:
            sessions.append(sess.hex())
    except Exception as e:  # noqa
        debug["errors"].append(f"sendcommand page {page}: {e}")
    time.sleep(2)

seen_blocks = {}   # (kod DP, wartość base64) -> czas pierwszego zobaczenia (ms)


def read_status():
    """Bieżący stan pompy. Bloki mod_stat/sys_stat są przy okazji zapamiętywane, bo
    pompa ma na nie tylko 6 miejsc i kolejna odpowiedź nadpisuje poprzednią."""
    r = cloud.getstatus(DEVICE_ID)
    lst = r.get("result", []) if isinstance(r, dict) else []
    dpv = {it["code"]: it.get("value") for it in lst if "code" in it}
    t = int(time.time() * 1000)
    for code, v in dpv.items():
        if code.startswith(("mod_stat", "sys_stat")) and isinstance(v, str) and v:
            seen_blocks.setdefault((code, v), t)
    return r, dpv


def has_session(dpv, sess_list):
    for code, v in dpv.items():
        if code.startswith("mod_stat"):
            b = b64(v)
            if len(b) > 4 and b[0] == 2 and b[1:4].hex() in sess_list:
                return True
    return False


# czekaj na odpowiedź pompy (sprawdzanie co 3 s, maks. WAIT_S); jeśli brak - ponów raz
raw, dp = read_status()
for attempt in range(2):
    deadline = time.time() + WAIT_S
    while time.time() < deadline and not has_session(dp, sessions):
        time.sleep(3)
        raw, dp = read_status()
    if has_session(dp, sessions) or attempt == 1 or not sessions:
        break
    sess = secrets.token_bytes(3)
    payload = (bytes([0x02]) + sess + bytes(QUERIES[0])).ljust(RAW_LEN, b"\x00")
    try:
        res = cloud.sendcommand(DEVICE_ID, {"commands": [{"code": QUERY_DP,
                                "value": base64.b64encode(payload).decode()}]})
        if res and res.get("success"):
            sessions.append(sess.hex())
            debug["query"].append({"page": "retry", "session": sess.hex(), "ok": True})
    except Exception as e:  # noqa
        debug["errors"].append(f"retry: {e}")
time.sleep(4)   # pozostałe bloki odpowiedzi
raw, dp = read_status()
debug["got_response"] = has_session(dp, sessions)

# ---------------------------------------------------- dane modułu (tylko odczyt)
# To samo zapytanie, które aplikacja wysyła przy otwarciu zakładki "00#moduł".
# Tylko gdy pompa odpowiedziała na status; szczegóły i bezpiecznik w modul.py.
try:
    import modul

    def _poll_blocks():
        global raw, dp
        raw, dp = read_status()
        return [b64(v) for (_c, v) in seen_blocks]

    debug["modul"] = modul.run(cloud, DEVICE_ID, bool(debug["got_response"]), _poll_blocks)
    if debug["modul"].get("wyslano") and debug["modul"].get("sesja"):
        sessions.append(debug["modul"]["sesja"])
except Exception as e:  # błąd modułu nie może zepsuć loggera
    debug["errors"].append(f"modul: {e}")

collected = []   # (czas_ms, kod, bajty)
for (code, v), t in seen_blocks.items():
    collected.append((t, code, b64(v)))

try:
    # okno 45 min: chmura oddaje 100 wpisów na jedno wywołanie API, a przebieg daje ok. 30 wpisów.
    # Dłuższe okno (było 2 h) kosztowało 3 wywołania zamiast 1 i nie zmieniało odczytów.
    start = int((time.time() - 45 * 60) * 1000)
    codes = ",".join(f"mod_stat_data_{i:02d}" for i in range(16))
    logs = cloud.getdevicelog(DEVICE_ID, start=start, evtype=7, size=600,
                              params={"codes": codes})
    entries = ((logs or {}).get("result") or {}).get("logs") or []
    debug["log_count"] = len(entries)
    log_view = []
    for e in entries:
        code, val, t = e.get("code", ""), e.get("value"), e.get("event_time", 0)
        b = b64(val)
        log_view.append({"t": t, "type": e.get("event_id"), "code": code,
                         "hex": b.rstrip(b"\x00").hex(" ")})
        if code.startswith(("mod_stat", "sys_stat")):
            collected.append((t, code, b))
    debug["log"] = sorted(log_view, key=lambda x: x["t"])
except Exception as e:  # noqa
    debug["errors"].append(f"getdevicelog: {e}")

# historia poleceń (tylko publish) z 3 godzin - diagnostyka formatu zapytań aplikacji
try:
    pub = diag_log(DEVICE_ID, start=int((time.time() - 3 * 3600) * 1000), evtype=5, size=100)
    pl = ((pub or {}).get("result") or {}).get("logs") or []
    debug["publish_3h"] = sorted([{"t": e.get("event_time", 0), "code": e.get("code"),
                                   "from": e.get("event_from"),
                                   "hex": b64(e.get("value")).rstrip(b"\x00").hex(" ")[:200]}
                                  for e in pl], key=lambda x: x["t"])
except Exception as e:  # noqa
    debug["errors"].append(f"publish log: {e}")

# zadana CWU z DP dhw_func_cmd (bajty 2-3 = temperatura). Tylko odczyt: stan urządzenia
# i jego logi z 7 dni. temp_set (50) nie jest zadaną CWU z wyświetlacza.
def func_temp(b):
    if len(b) >= 4:
        v = int.from_bytes(b[2:4], "big")
        if 20 <= v <= 75:
            return v
    return None


func_dp = {}   # kod -> (czas_ms, bajty, źródło)
# stan w chmurze bywa samymi zerami (19.12.2026) - wtedy go pomijamy i bierzemy logi
for code in ("dhw_func_cmd", "zone1_func_cmd"):
    b = b64(dp.get(code)).rstrip(b"\x00")
    if b:
        func_dp[code] = (int(now.timestamp() * 1000), b, "status")
func_hist = []   # wszystkie wpisy z logów - do rozpoznania bajtu trybu obszaru 1
try:
    for ev in (7, 5):
        fl = diag_log(DEVICE_ID, start=int((time.time() - 7 * 86400) * 1000),
                                evtype=ev, size=100,
                                params={"codes": "dhw_func_cmd,zone1_func_cmd"})
        for e in ((fl or {}).get("result") or {}).get("logs") or []:
            code, t, b = e.get("code"), e.get("event_time", 0), b64(e.get("value")).rstrip(b"\x00")
            if code in ("dhw_func_cmd", "zone1_func_cmd") and b:
                func_hist.append({"t": t, "ev": ev, "from": e.get("event_from"), "code": code,
                                  "hex": b.hex(" ")})
                if code not in func_dp or (func_dp[code][2] != "status" and t > func_dp[code][0]):
                    func_dp[code] = (t, b, f"log{ev}")
except Exception as e:  # noqa
    debug["errors"].append(f"func log: {e}")
if not DIAG:
    # bez diagnostyki: ostatnie znane polecenia z poprzedniego przebiegu (stan z chmury ma pierwszeństwo)
    for code, v in (prev_debug.get("func_dp") or {}).items():
        try:
            if code not in func_dp and v.get("src") != "status":
                func_dp[code] = (v["t"], bytes.fromhex(v["hex"].replace(" ", "")), v["src"])
        except Exception:  # noqa
            pass
debug["func_dp"] = {k: {"t": t, "hex": b.hex(" "), "src": src} for k, (t, b, src) in func_dp.items()}
debug["func_hist"] = sorted(func_hist, key=lambda x: x["t"])[-60:]

zone1_set, zone1_raw, zone1_time = None, None, None
if "zone1_func_cmd" in func_dp:
    t, b, _ = func_dp["zone1_func_cmd"]
    zone1_set, zone1_raw = func_temp(b), b.hex(" ")
    zone1_time = datetime.fromtimestamp(t / 1000, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

# zone1_func_info / dhw_func_info: bieżący stan obszaru raportowany przez pompę (tylko odczyt).
# Rekord 1: włączony (bajt 5); rekord 2 od bajtu 8: zadana (14-15), maks. (16-17), min. (18-19);
# rekord 3 od bajtu 22: temperatura bieżąca w 0,1 °C (28-29).
def parse_func_info(v):
    b = b64(v)
    if len(b) < 30 or b[0:3] != b"\x01\x01\x01" or b[8:11] != b"\x02\x01\x02" or b[22:25] != b"\x04\x01\x03":
        return None
    st = int.from_bytes(b[14:16], "big")
    if not 15 <= st <= 80:
        return None
    return {"on": bool(b[5]), "set": st, "max": int.from_bytes(b[16:18], "big"),
            "min": int.from_bytes(b[18:20], "big"), "cur": int.from_bytes(b[28:30], "big") / 10,
            "head": b[8:14].hex(" "),
            # krzywa: pompa blokuje zmianę zadanej (maks. = min. = zadana, w Smart Life szare +/-);
            # ręcznie: zakres do ustawienia (np. 25-65). Potwierdzone na logach 13-19.12.2026.
            "mode": "krzywa" if b[16:18] == b[18:20] else "reczny"}


zone1_info = parse_func_info(dp.get("zone1_func_info"))
dhw_info = parse_func_info(dp.get("dhw_func_info"))
debug["func_info"] = {"zone1": zone1_info, "dhw": dhw_info}

# historia zone1_func_info z 7 dni (różne warianty) - do rozpoznania znacznika krzywa / ręcznie
try:
    variants = {}
    for day in range(7):
        end = int((time.time() - day * 86400) * 1000)
        hl = diag_log(DEVICE_ID, start=end - 86400 * 1000, end=end, evtype=7, size=100,
                                max_fetches=1, params={"codes": "zone1_func_info"})
        for e in ((hl or {}).get("result") or {}).get("logs") or []:
            if e.get("code") != "zone1_func_info":
                continue
            b, t = b64(e.get("value")), e.get("event_time", 0)
            key = (b[:28] + b[30:66]).hex(" ")    # bez temperatury bieżącej
            v = variants.setdefault(key, {"first": t, "last": t, "n": 0})
            v["first"], v["last"], v["n"] = min(v["first"], t), max(v["last"], t), v["n"] + 1
    debug["zone1_info_hist"] = sorted(({"hex": k, **v} for k, v in variants.items()),
                                      key=lambda x: x["first"])
except Exception as e:  # noqa
    debug["errors"].append(f"zone1 info hist: {e}")

set_cwu, set_cwu_time = None, None
if "dhw_func_cmd" in func_dp:
    t, b, _ = func_dp["dhw_func_cmd"]
    set_cwu = func_temp(b)
    if set_cwu is not None:
        set_cwu_time = datetime.fromtimestamp(t / 1000, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

# diagnostyka (tylko odczyt): wszystkie kody DP ze stanu urządzenia oraz raporty i polecenia
# z 24 h inne niż status - do znalezienia pola z trybem obszaru 1 (krzywa / ręcznie)
def dp_short(v):
    if isinstance(v, str):
        b = b64(v).rstrip(b"\x00")
        return {"hex": b.hex(" ")[:240]} if b else {"str": v[:60]}
    return v


debug["all_dp"] = {k: dp_short(v) for k, v in dp.items() if not k.startswith("mod_stat_data")}
try:
    other = []
    for ev in (7, 5):
        ol = diag_log(DEVICE_ID, start=int((time.time() - 24 * 3600) * 1000),
                                evtype=ev, size=500)
        for e in ((ol or {}).get("result") or {}).get("logs") or []:
            code = e.get("code") or ""
            if code.startswith("mod_stat_data") or code == "sys_sta_cmd":
                continue
            other.append({"t": e.get("event_time", 0), "ev": ev, "from": e.get("event_from"),
                          "code": code, "val": dp_short(e.get("value"))})
    debug["other_24h"] = sorted(other, key=lambda x: x["t"])[-80:]
except Exception as e:  # noqa
    debug["errors"].append(f"other log: {e}")

# historia poleceń param_cmd wysłanych przez aplikację Smart Life (7 dni), bajt w bajt:
# pełna wartość base64 i długość, bez obcinania zer. TYLKO ODCZYT logów - skrypt
# nie wysyła param_cmd. Służy do skopiowania zapytań, którymi aplikacja otwiera grupy.
try:
    pl, seen_pc = [], set()
    # dwa okna: 7 dni (chmura oddaje wtedy najstarsze 100 wpisów) i ostatnie 6 godzin,
    # żeby nie zgubić świeżych zapytań z aplikacji
    for hours in (7 * 24, 6):
        ph = diag_log(DEVICE_ID, start=int((time.time() - hours * 3600) * 1000),
                                evtype=5, size=300, params={"codes": "param_cmd"})
        for e in ((ph or {}).get("result") or {}).get("logs") or []:
            key = (e.get("event_time"), e.get("value"))
            if key not in seen_pc:
                seen_pc.add(key)
                pl.append(e)
    debug["param_cmd_hist"] = sorted([{"t": e.get("event_time", 0), "from": e.get("event_from"),
                                       "code": e.get("code"), "b64": e.get("value"),
                                       "len": len(b64(e.get("value")))}
                                      for e in pl if e.get("code") == "param_cmd"],
                                     key=lambda x: x["t"])
except Exception as e:  # noqa
    debug["errors"].append(f"param_cmd log: {e}")

by_session = {}
for t, code, b in collected:
    blk = parse_block(b)
    if not blk:
        continue
    key = (blk["session"], blk["b4"], blk["chunk"], blk["kind"])
    cur = by_session.setdefault(blk["session"], {})
    if key not in cur or cur[key][0] <= t:
        cur[key] = (t, code, blk)

for _s, _d in by_session.items():
    for _k, (_t, _c, _blk) in _d.items():
        if _blk["kind"] == 0x0D:
            for _e in _blk["entries"]:
                GLOBAL_STRINGS.setdefault(_e["sid"], _e["text"])

debug["sessions_seen"] = {s: [f"{k[1]}/{k[2]}/0x{k[3]:02x}@{v[1]}" for k, v in d.items()]
                          for s, d in by_session.items()}

# preferuj nasze sesje, potem najnowsze
params, data_time, used = [], None, []
ordered = sessions + sorted(
    [s for s in by_session if s not in sessions],
    key=lambda s: max(v[0] for v in by_session[s].values()), reverse=True)
merged = {}
for s in ordered:
    if s not in by_session:
        continue
    blocks = [v[2] for v in by_session[s].values()]
    ps = summarize(blocks)
    if not ps:
        continue
    used.append(s)
    t = max(v[0] for v in by_session[s].values())
    for p in ps:
        if p["label"] not in merged:
            merged[p["label"]] = dict(p, session=s, t=t)
params = list(merged.values())
if params:
    data_time = datetime.fromtimestamp(max(p["t"] for p in params) / 1000,
                                       timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
debug["used_sessions"] = used
debug["fresh"] = any(p["session"] in sessions for p in params)

# ------------------------------------------------------ mapowanie na interfejs
MAP = [
    ("TR ", "TR"), ("TA'", "TA_SYS"), ("TA ", "TA"), ("T5 ", "T5"),
    ("TWout2", "TWOUT2"), ("TWW1", "TWW1"), ("TWwy1", "TWwy1"), ("TWwy2", "TWwy2"),
    ("PUMPf.SET", "PUMP_RPM"), ("PUMPf.CUR", "FLOW"), ("PUMPf.PWM.OUT", "PWM"),
    ("PUMPf.PWM.IN", "PWM_IN"), ("Kod błędu PUMPf.ERR", "PUMP_ERR"),
    ("EEVm.CUR", "EEV"), ("Temp. lameli TF", "TF"), ("TD ", "TD"), ("TS ", "TS"),
    ("TCS", "TCS"), ("Ciśnienie tłoczenia PRSd", "PRSd"), ("WSSW.EEVm", "WSSW"),
    ("SHPV.EEVm", "SHPV"), ("temp. TAFD", "TAFD"), ("COMPf.SET", "COMP_SET"),
    ("COMPf.CUR", "COMP"), ("INVT.Vout", "INVT_V"), ("INVT.I prąd wyjściowy", "INVT_I"),
    ("Temp.T.PRZECH", "TPRZECH"), ("INVT.INFO", "INVT_INFO"),
    ("INVT.I w prądzie", "INVT_I_IN"), ("INVT. Moc wyjściowa", "INVT_KW"),
    ("FAN1.SET", "FAN_SET"), ("FAN1.CUR", "FAN"),
    ("Wyjście S3V1", "S3V1"), ("Wyjście S3V2", "S3V2"), ("Wyjście S3V3", "S3V3"),
]
KEYS = ["TA", "TR", "T5", "TWwy1", "TWwy2", "TWW1", "FLOW", "PUMP_RPM", "PWM", "COMP",
        "FAN", "TD", "TS", "TCS", "TF", "PRSd", "EEV", "SHPV", "TPRZECH", "INVT_KW",
        "INVT_I", "INVT_V", "INVT_INFO", "PUMP_ERR", "S3V1", "S3V2", "S3V3",
        "TA_SYS", "TWOUT2", "PWM_IN", "WSSW", "TAFD", "COMP_SET", "INVT_I_IN", "FAN_SET"]

vals = {k: None for k in KEYS}
for p in params:
    for prefix, key in MAP:
        if p["label"].startswith(prefix):
            v = p["value"]
            if key.startswith("S3V"):
                v = (str(v).upper() == "ON")
            vals[key] = v
            break
if vals["TA"] is None and vals["TA_SYS"] is not None:
    vals["TA"] = vals["TA_SYS"]

# jeśli w tym przebiegu brak danych modułu - zostaw ostatnie znane (z ich czasem)
MODULE_KEYS = ["TWwy1", "TWwy2", "TWW1", "FLOW", "PUMP_RPM", "PWM", "COMP", "FAN", "TD",
               "TS", "TCS", "TF", "PRSd", "EEV", "SHPV", "TPRZECH", "INVT_KW", "INVT_I",
               "INVT_V", "INVT_INFO", "PUMP_ERR", "PWM_IN", "WSSW", "TAFD", "COMP_SET",
               "INVT_I_IN", "FAN_SET"]
prev = {}
if os.path.exists("data/latest.json"):
    try:
        with open("data/latest.json", "r", encoding="utf-8") as f:
            prev = json.load(f)
    except Exception:
        prev = {}


def group_info(ps):
    if not ps:
        return {"time": None, "fresh": False}
    t = max(p["t"] for p in ps)
    return {"time": datetime.fromtimestamp(t / 1000, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "fresh": any(p["session"] in sessions for p in ps)}


groups = {"system": group_info([p for p in params if "pid" not in p]),
          "module": group_info([p for p in params if "pid" in p])}
if groups["module"]["time"] is None and (prev.get("groups") or {}).get("module", {}).get("time"):
    for k in MODULE_KEYS:
        if vals.get(k) is None and prev.get(k) is not None:
            vals[k] = prev[k]
    groups["module"] = {"time": prev["groups"]["module"]["time"], "fresh": False}
    params += [dict(p, t=0, session="prev") for p in prev.get("params", [])
               if p.get("label") not in {x["label"] for x in params} and "unit" in p and p.get("module")]
debug["groups"] = groups

set_cwu_src = "dhw_func_cmd" if set_cwu is not None else None
if dhw_info:      # stan z pompy jest pewniejszy niż historia poleceń
    set_cwu, set_cwu_src, set_cwu_time = dhw_info["set"], "dhw_func_info", now_iso
elif set_cwu is None and prev.get("SET_CWU_SRC") in ("dhw_func_cmd", "dhw_func_info"):
    set_cwu, set_cwu_src, set_cwu_time = prev.get("SET_CWU"), prev.get("SET_CWU_SRC"), prev.get("SET_CWU_TIME")

entry = {
    "timestamp": now_iso,          # kiedy działał automat
    "groups": groups,              # czas i świeżość danych systemu i modułu
    "data_time": data_time,        # kiedy pompa wysłała dane
    "fresh": debug["fresh"],       # czy to odpowiedź na zapytanie z tego przebiegu
    # ostatni odczyt, na który pompa naprawdę odpowiedziała; po nim strażnik poznaje przerwę
    "fresh_time": data_time if debug["fresh"] else (
        prev.get("fresh_time") or (prev.get("data_time") if prev.get("fresh") else None)),
    **vals,
    "SET_CWU": set_cwu,
    "SET_CWU_SRC": set_cwu_src,
    "SET_CWU_TIME": set_cwu_time,
    "SET_CO": zone1_info["set"] if zone1_info else None,   # zadana obszaru 1 z pompy
    "SET_CO_SRC": "zone1_func_info" if zone1_info else None,
    "ZONE1_ON": zone1_info["on"] if zone1_info else None,
    "ZONE1_MODE": zone1_info["mode"] if zone1_info else None,   # "krzywa" albo "reczny"
    "ZONE1_HEAD": zone1_info["head"] if zone1_info else None,
    "ZONE1_SET": zone1_set,        # zadana obszaru 1 z zone1_func_cmd (bajty 2-3)
    "ZONE1_RAW": zone1_raw,        # surowe bajty - znaczenie trybu jeszcze niepotwierdzone
    "ZONE1_TIME": zone1_time,
    "switch": dp.get("switch"),
    "mode": dp.get("mode"),
    "params": [{"label": p["label"], "value": p["value"], "unit": p.get("unit", ""),
                "module": ("pid" in p) or bool(p.get("module"))}
               for p in params],
}
with open("data/latest.json", "w", encoding="utf-8") as f:
    json.dump(entry, f, ensure_ascii=False, indent=2)

# ------------------------------------------------------------------- historia
# Porządek, znacznik rozmrażania i archiwum liczy historia.py (bez zapytań do pompy).
import historia

hist_path = "data/history.json"
history = []
if os.path.exists(hist_path):
    try:
        with open(hist_path, "r", encoding="utf-8") as f:
            history = json.load(f)
    except Exception as e:
        # nie nadpisujemy uszkodzonego pliku pustą historią: odkładamy go obok
        print(f"Historia: plik nieczytelny ({e}), odkładam kopię")
        os.replace(hist_path, "data/history_uszkodzona.json")
        history = []
if params:
    history.append(historia.nowy_wiersz(data_time or now_iso, entry, KEYS,
                                        historia.pobierz_pogode()))
# stare wpisy bez czasu odpadają, reszta rosnąco według czasu i bez powtórzeń
history = historia.uzupelnij_znaczniki(historia.porzadkuj(history))
pola_historii = ["ts", "fresh"] + KEYS + historia.POLA_DODATKOWE
try:    # archiwum przed przycięciem historii, żeby żaden odczyt nie przepadł
    historia.archiwizuj(history, pola_historii)
except Exception as e:
    print(f"Archiwum: nie udało się zapisać ({e})")
history = history[-historia.MAX_WIERSZY:]
historia.zapisz_historie(history, hist_path)

with open("data/history.csv", "w", newline="", encoding="utf-8") as f:
    w = csv.DictWriter(f, fieldnames=pola_historii, extrasaction="ignore")
    w.writeheader()
    for row in history:
        w.writerow(row)

# ------------------------------------------- sumy dzienne (CWU i podłogówka osobno)
# Tylko przeliczenie zapisanej historii do data/dzienne.json; błąd nie zatrzymuje loggera.
try:
    import koszty_dzienne
    koszty_dzienne.aktualizuj(history, teraz_iso=now_iso)
except Exception as e:
    print(f"Sumy dzienne: nie udało się zapisać ({e})")

# ---------------------------------------------- wnioski i zalecenia (bez modelu językowego)
# Przeliczenie historii do data/wnioski.json, data/cechy.json i data/zdarzenia.jsonl.
try:
    import wnioski
    wnioski.aktualizuj(history, teraz_iso=now_iso)
except Exception as e:
    print(f"Wnioski: nie udało się policzyć ({e!r})")

# ------------------------------------------------------------------ diagnostyka
debug["basic_dp"] = {k: dp.get(k) for k in ("switch", "temp_set", "temp_current", "mode")}
debug["params"] = params
for s, d in by_session.items():
    for k, (t, code, blk) in d.items():
        for e in blk.get("entries", []):
            for kk in ("tag", "val"):
                if isinstance(e.get(kk), bytes):
                    e[kk] = e[kk].hex()
if not DIAG:
    for _k in DIAG_KEYS:
        debug[_k] = prev_debug.get(_k)
debug["api_calls"] = api_calls["n"]
with open("data/raw_debug.json", "w", encoding="utf-8") as f:
    json.dump(debug, f, ensure_ascii=False, indent=1, default=str)

print(f"{now_iso}: zapytania OK={sessions}, parametrów={len(params)}, "
      f"świeże={debug['fresh']}, błędy={debug['errors']}")

# ------------------------------------------------------- grupy parametrów (odczyt)
# Jedna grupa parametrów na przebieg, po kolei (najdawniej odczytana pierwsza).
# Tylko zapytanie z aplikacji Smart Life (03 00 00 NN), bez zapisu - patrz grupy.py.
# Wysyłane tylko wtedy, gdy pompa odpowiedziała na zapytanie o status.
if debug.get("got_response"):
    try:
        import grupy
        grupy.run(cloud, DEVICE_ID)
    except Exception as e:  # błąd grup nie może zepsuć loggera
        print(f"grupy: błąd {e}")
else:
    print("grupy: pominięte, pompa nie odpowiedziała na zapytanie o status")
