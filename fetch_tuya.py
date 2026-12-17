import os
import json
import csv
from datetime import datetime, timezone
import tinytuya

REGION = os.environ.get("TUYA_REGION", "eu")
ACCESS_ID = os.environ["TUYA_ACCESS_ID"]
ACCESS_SECRET = os.environ["TUYA_ACCESS_SECRET"]
DEVICE_ID = os.environ["TUYA_DEVICE_ID"]

os.makedirs("data", exist_ok=True)

cloud = tinytuya.Cloud(
    apiRegion=REGION,
    apiKey=ACCESS_ID,
    apiSecret=ACCESS_SECRET,
    apiDeviceID=DEVICE_ID,
)

raw = cloud.getstatus(DEVICE_ID)
now_iso = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

with open("data/raw_debug.json", "w", encoding="utf-8") as f:
    json.dump({"timestamp": now_iso, "raw": raw}, f, ensure_ascii=False, indent=2)

status_list = raw.get("result", []) if isinstance(raw, dict) else []
dp = {item["code"]: item["value"] for item in status_list if "code" in item}

def pick(*keys, scale=1.0, default=None):
    for k in keys:
        if k in dp and dp[k] is not None:
            try:
                return round(float(dp[k]) * scale, 2)
            except (ValueError, TypeError):
                return dp[k]
    return default

entry = {
    "timestamp": now_iso,
    "ta": pick("temp_ambient", "ta", "TA", "outside_temp"),
    "twwy1": pick("temp_out", "twwy1", "TWwy1", "water_out_temp"),
    "tww1": pick("temp_in", "tww1", "TWW1", "water_in_temp"),
    "t5": pick("temp_dhw", "t5", "T5", "dhw_temp"),
    "td": pick("temp_discharge", "td", "TD"),
    "rps": pick("comp_freq", "comp_cur", "COMPf_CUR"),
    "power_kw": pick("invt_power", "power", "cur_power"),
    "flow_lh": pick("pump_flow", "flow", "PUMPf_CUR"),
    "invt_info": pick("invt_info", "INVT_INFO", default=0),
    "raw_dp": dp,
}

with open("data/latest.json", "w", encoding="utf-8") as f:
    json.dump(entry, f, ensure_ascii=False, indent=2)

history_path = "data/history.json"
history = []
if os.path.exists(history_path):
    try:
        with open(history_path, "r", encoding="utf-8") as f:
            history = json.load(f)
    except Exception:
        history = []

history.append({k: v for k, v in entry.items() if k != "raw_dp"})
history = history[-2880:]

with open(history_path, "w", encoding="utf-8") as f:
    json.dump(history, f, ensure_ascii=False, indent=2)

csv_fields = ["timestamp", "ta", "twwy1", "tww1", "t5", "td", "rps", "power_kw", "flow_lh", "invt_info"]
with open("data/history.csv", "w", newline="", encoding="utf-8") as f:
    writer = csv.DictWriter(f, fieldnames=csv_fields)
    writer.writeheader()
    for row in history:
        writer.writerow({k: row.get(k, "") for k in csv_fields})

print(f"Zapisano odczyt z {now_iso}. Liczba parametrów DP: {len(dp)}")