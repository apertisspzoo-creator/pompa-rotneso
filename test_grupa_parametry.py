"""
TEST RĘCZNY: jedno zapytanie o grupę "Parametry" (grupa 00), tylko odczyt.

Wysyła do pompy DOKŁADNIE to, co aplikacja Smart Life przy wejściu w
"ustawienia parametrów" (skopiowane z historii pompy z 18.12.2026, pole
param_cmd_hist w data/raw_debug.json):

    01 | 3 losowe bajty sesji | 03 | zera do 244 bajtów

Nic więcej nie wysyła. Kod 04 (zapis parametru) nie występuje w tym pliku.
Uruchamiany wyłącznie ręcznie (workflow "Test grupy Parametry").
W razie blokady statusu pompy pomaga restart jej zasilania.
"""
import os
import json
import time
import base64
import secrets
from datetime import datetime, timezone

import tinytuya

DEVICE_ID = os.environ["TUYA_DEVICE_ID"]
cloud = tinytuya.Cloud(apiRegion=os.environ.get("TUYA_REGION") or "eu",
                       apiKey=os.environ["TUYA_ACCESS_ID"],
                       apiSecret=os.environ["TUYA_ACCESS_SECRET"],
                       apiDeviceID=DEVICE_ID)

RAW_LEN = 244
sess = secrets.token_bytes(3)
payload = (bytes([0x01]) + sess + bytes([0x03])).ljust(RAW_LEN, b"\x00")
assert len(payload) == RAW_LEN and payload[0] == 0x01 and payload[4] == 0x03
assert payload[5:] == b"\x00" * (RAW_LEN - 5)          # nic poza kodem 03

t0 = int(time.time() * 1000)
out = {"timestamp": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
       "session": sess.hex(), "sent_hex": payload[:8].hex(" ") + " ... (244 bajty)",
       "errors": [], "blocks": []}
try:
    res = cloud.sendcommand(DEVICE_ID, {"commands": [
        {"code": "param_cmd", "value": base64.b64encode(payload).decode()}]})
    out["send_ok"] = bool(res and res.get("success"))
    if not out["send_ok"]:
        out["send_msg"] = str(res)[:300]
except Exception as e:  # noqa
    out["send_ok"] = False
    out["errors"].append(f"sendcommand: {e}")

if out["send_ok"]:
    time.sleep(45)                                     # pompa odpowiada ok. 20 s
    try:
        codes = ",".join(f"mod_stat_data_{i:02d}" for i in range(16))
        logs = cloud.getdevicelog(DEVICE_ID, start=t0 - 5000, evtype=7, size=100,
                                  params={"codes": codes})
        for e in ((logs or {}).get("result") or {}).get("logs") or []:
            try:
                b = base64.b64decode(e.get("value") or "")
            except Exception:  # noqa
                continue
            if len(b) > 4 and b[1:4] == sess:
                out["blocks"].append({"t": e.get("event_time", 0), "code": e.get("code"),
                                      "hex": b.rstrip(b"\x00").hex(" ")})
        out["blocks"].sort(key=lambda x: x["t"])
    except Exception as e:  # noqa
        out["errors"].append(f"getdevicelog: {e}")

os.makedirs("data", exist_ok=True)
with open("data/param_test.json", "w", encoding="utf-8") as f:
    json.dump(out, f, ensure_ascii=False, indent=1)
print(f"wysłano={out['send_ok']} sesja={out['session']} bloków odpowiedzi={len(out['blocks'])} "
      f"błędy={out['errors']}")
