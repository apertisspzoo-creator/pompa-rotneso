// Serwer odczytu na żywo pompy Rotenso (Cloudflare Worker).
// Na każde wywołanie z panelu: wysyła do pompy TO SAMO zapytanie o status
// co aplikacja Smart Life (sys_sta_cmd = 02 + sesja + 08 00 00), czeka na
// odpowiedź, dekoduje bloki mod_stat_data_* i zwraca JSON w formacie panelu.
//
// ZAPIS (POST /zapis, od 20.12.2026 za zgodą właściciela): zmienia WYŁĄCZNIE
// 3 pozycje grupy parametrów 00 - zadaną CO, zadaną CWU i tryb CO
// (krzywa #9 albo ręcznie). Format polecenia skopiowany z poleceń aplikacji
// Smart Life z 18.12.2026 (param_cmd: 01 + sesja + 04 00 00 GG PP WW WW),
// sprawdzony na odczytach przed i po zapisie. Wymaga PIN-u (sekret PANEL_PIN,
// min. 8 znaków), sprawdza zakresy i numer pozycji w odpowiedzi pompy przed
// wysłaniem, zapisuje najwyżej raz na minutę. Ochron, rozmrażania, sprężarki
// i innych parametrów nie zmienia.
//
// Zmienne (Settings -> Variables and Secrets):
//   TUYA_ACCESS_ID, TUYA_ACCESS_SECRET  - sekrety (wpisuje właściciel)
//   TUYA_DEVICE_ID                      - numer pompy
//   ALLOWED_ORIGIN                      - https://apertisspzoo-creator.github.io
//   PANEL_PIN                           - sekret: PIN do zmiany parametrów (min. 8 znaków,
//                                         wpisuje właściciel; bez niego zapis jest wyłączony)
//   GH_TOKEN                            - sekret: token GitHub tylko do repo pompa-rotneso,
//                                         uprawnienie Actions: Read and write (wpisuje właściciel)
//
// Harmonogram (Settings -> Trigger Events -> Cron Triggers): */15 * * * *
// Co 15 minut Worker uruchamia w GitHub workflow loggera (logger.yml), bo
// harmonogram GitHub Actions bywa opóźniany i pomijany. Worker sam nie pyta
// wtedy pompy o nic - tylko prosi GitHub o uruchomienie loggera.

const GH_REPO = "apertisspzoo-creator/pompa-rotneso";
const GH_WORKFLOW = "logger.yml";
const HOST = "https://openapi.tuyaeu.com";   // Central Europe Data Center
const RAW_LEN = 244;
const CACHE_SECONDS = 20;

const te = new TextEncoder();
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

async function sha256Hex(s) {
  return hex(await crypto.subtle.digest("SHA-256", te.encode(s)));
}

async function hmacUpperHex(secret, msg) {
  const key = await crypto.subtle.importKey("raw", te.encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, te.encode(msg))).toUpperCase();
}

// Podpis zgodny z biblioteką tinytuya (algorytm Tuya po 30.06.2021)
export async function signRequest({ id, secret, token, t, method, path, query, body }) {
  let signPath = path;
  let url = HOST + path;
  if (query) {
    const keys = Object.keys(query).sort();
    signPath += "?" + keys.map((k) => `${k}=${query[k]}`).join("&");
    url += "?" + keys.map((k) => `${k}=${encodeURIComponent(query[k])}`).join("&");
  }
  const bodyStr = body ? JSON.stringify(body) : "";
  const headers = {};
  let hdrSig = "";
  if (method === "POST") {
    headers["Content-type"] = "application/json";
    headers["Signature-Headers"] = "Content-type";
    hdrSig = "Content-type:application/json\n";
  }
  const stringToSign = `${method}\n${await sha256Hex(bodyStr)}\n${hdrSig}\n${signPath}`;
  const payload = id + (token || "") + t + stringToSign;
  headers.client_id = id;
  headers.sign = await hmacUpperHex(secret, payload);
  headers.t = t;
  headers.sign_method = "HMAC-SHA256";
  if (token) headers.access_token = token;
  return { url, headers, bodyStr };
}

async function tuya(env, method, path, { token = null, query = null, body = null } = {}) {
  const { url, headers, bodyStr } = await signRequest({
    id: env.TUYA_ACCESS_ID, secret: env.TUYA_ACCESS_SECRET, token,
    t: Date.now().toString(), method, path, query, body,
  });
  const r = await fetch(url, { method, headers, body: method === "POST" ? bodyStr : undefined });
  return r.json();
}

// ------------------------------------------------------------------ dekodowanie
const UNITS = { 0x01: "°C", 0x03: "A", 0x05: "bar", 0x08: "rps", 0x09: "rpm", 0x10: "step", 0x11: "V" };

function b64ToBytes(s) {
  if (typeof s !== "string" || !s) return new Uint8Array(0);
  try {
    const bin = atob(s);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch { return new Uint8Array(0); }
}
const u16 = (b, i) => (b[i] << 8) | b[i + 1];
const s16 = (b, i) => { const v = u16(b, i); return v & 0x8000 ? v - 0x10000 : v; };
function utf16(b, i, len) {
  let s = "";
  for (let k = i; k + 1 < i + len && k + 1 < b.length; k += 2) s += String.fromCharCode(u16(b, k));
  return s;
}
const sessOf = (b) => (b.length > 4 && b[0] === 2) ? hex(b.slice(1, 4)) : null;

function decodeValue(t0, t1, b, i, strings) {
  if (t0 === 0xff && t1 === 0xfe) { const sid = u16(b, i); return strings[sid] ?? `#${sid}`; }
  if (t0 <= 4) { const n = s16(b, i); return t0 ? Number((n / 10 ** t0).toFixed(t0)) : n; }
  return null;
}

function parseBlock(b) {
  if (b.length < 9 || b[0] !== 2) return null;
  const blk = { session: sessOf(b), b4: b[4], chunk: b[5], kind: b[6], entries: [] };
  let i = 9;
  const k = blk.kind;
  if (k === 0x0c) {
    while (i + 4 <= b.length && !(b[i] === 0xff && b[i + 1] === 0xff)) { blk.entries.push({ t0: b[i], t1: b[i + 1], vi: i + 2 }); i += 4; }
  } else if (k === 0x0b) {
    while (i + 6 <= b.length && !(b[i] === 0xff && b[i + 1] === 0xff)) {
      const ln = u16(b, i + 4);
      blk.entries.push({ t0: b[i], t1: b[i + 1], vi: i + 2, label: utf16(b, i + 6, ln).trim() });
      i += 6 + ln;
    }
  } else if (k === 0x0d || k === 0x06) {
    while (i + 4 <= b.length) {
      const id = u16(b, i), ln = u16(b, i + 2);
      if (id === 0 && ln === 0) break;
      blk.entries.push({ id, text: utf16(b, i + 4, ln).trim() });
      i += 4 + ln;
    }
  } else if (k === 0x07) {
    while (i + 8 <= b.length) {
      const pid = u16(b, i);
      if (pid === 0 || pid === 0xffff) break;
      blk.entries.push({ pid, t0: b[i + 4], t1: b[i + 5], vi: i + 6 });
      i += 8;
    }
  }
  blk.bytes = b;
  return blk;
}

function summarize(blocks) {
  const strings = {}, mlabels = {};
  for (const x of blocks) {
    if (x.kind === 0x0d) for (const e of x.entries) strings[e.id] = e.text;
    if (x.kind === 0x06) for (const e of x.entries) mlabels[e.id] = e.text;
  }
  const params = [];
  const titled = blocks.filter((x) => x.kind === 0x0b).sort((a, c) => a.b4 - c.b4 || a.chunk - c.chunk);
  for (const x of titled) for (const e of x.entries)
    params.push({ label: e.label, value: decodeValue(e.t0, e.t1, x.bytes, e.vi, strings), unit: UNITS[e.t1] || "", module: false });
  const flat = blocks.filter((x) => x.kind === 0x0c).sort((a, c) => a.chunk - c.chunk).flatMap((x) => x.entries.map((e) => [x, e]));
  if (flat.length && flat.length === params.length)
    flat.forEach(([x, e], n) => { params[n].value = decodeValue(e.t0, e.t1, x.bytes, e.vi, strings); });
  for (const x of blocks) if (x.kind === 0x07) for (const e of x.entries) {
    const lbl = mlabels[e.pid];
    if (lbl) params.push({ label: lbl, value: decodeValue(e.t0, e.t1, x.bytes, e.vi, strings), unit: UNITS[e.t1] || "", module: true });
  }
  return params;
}

const MAP = [
  ["TR ", "TR"], ["TA'", "TA_SYS"], ["TA ", "TA"], ["T5 ", "T5"], ["TWout2", "TWOUT2"],
  ["TWW1", "TWW1"], ["TWwy1", "TWwy1"], ["TWwy2", "TWwy2"], ["PUMPf.SET", "PUMP_RPM"],
  ["PUMPf.CUR", "FLOW"], ["PUMPf.PWM.OUT", "PWM"], ["PUMPf.PWM.IN", "PWM_IN"],
  ["Kod błędu PUMPf.ERR", "PUMP_ERR"], ["EEVm.CUR", "EEV"], ["Temp. lameli TF", "TF"],
  ["TD ", "TD"], ["TS ", "TS"], ["TCS", "TCS"], ["Ciśnienie tłoczenia PRSd", "PRSd"],
  ["WSSW.EEVm", "WSSW"], ["SHPV.EEVm", "SHPV"], ["temp. TAFD", "TAFD"], ["COMPf.SET", "COMP_SET"],
  ["COMPf.CUR", "COMP"], ["INVT.Vout", "INVT_V"], ["INVT.I prąd wyjściowy", "INVT_I"],
  ["Temp.T.PRZECH", "TPRZECH"], ["INVT.INFO", "INVT_INFO"], ["INVT.I w prądzie", "INVT_I_IN"],
  ["INVT. Moc wyjściowa", "INVT_KW"], ["FAN1.SET", "FAN_SET"], ["FAN1.CUR", "FAN"],
  ["Wyjście S3V1", "S3V1"], ["Wyjście S3V2", "S3V2"], ["Wyjście S3V3", "S3V3"],
];
const KEYS = ["TA", "TR", "T5", "TWwy1", "TWwy2", "TWW1", "FLOW", "PUMP_RPM", "PWM", "COMP",
  "FAN", "TD", "TS", "TCS", "TF", "PRSd", "EEV", "SHPV", "TPRZECH", "INVT_KW", "INVT_I", "INVT_V",
  "INVT_INFO", "PUMP_ERR", "S3V1", "S3V2", "S3V3", "TA_SYS", "TWOUT2", "PWM_IN", "WSSW", "TAFD",
  "COMP_SET", "INVT_I_IN", "FAN_SET"];

function toValues(params) {
  const v = Object.fromEntries(KEYS.map((k) => [k, null]));
  for (const p of params) {
    const m = MAP.find(([pre]) => p.label.startsWith(pre));
    if (!m) continue;
    v[m[1]] = m[1].startsWith("S3V") ? String(p.value).toUpperCase() === "ON" : p.value;
  }
  if (v.TA === null && v.TA_SYS !== null) v.TA = v.TA_SYS;
  return v;
}

const LOG_PAGES = 8;   // maks. stron logów (po 100 wpisów)
const LOG_HOURS = 12;  // jak daleko wstecz szukać danych modułu
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function readStatus(env, token) {
  const r = await tuya(env, "GET", `/v1.0/iot-03/devices/${env.TUYA_DEVICE_ID}/status`, { token });
  const dp = {};
  for (const it of (r && r.result) || []) dp[it.code] = it.value;
  return dp;
}

async function liveReading(env) {
  const tok = await tuya(env, "GET", "/v1.0/token", { query: { grant_type: 1 } });
  if (!tok || !tok.success) throw new Error("Tuya token: " + (tok && tok.msg));
  const token = tok.result.access_token;

  // 1. zapytanie o status systemu - identyczne jak w aplikacji
  const sess = crypto.getRandomValues(new Uint8Array(3));
  const payload = new Uint8Array(RAW_LEN);
  payload.set([0x02, ...sess, 0x08, 0x00, 0x00]);
  const value = btoa(String.fromCharCode(...payload));
  const cmd = await tuya(env, "POST", `/v1.0/iot-03/devices/${env.TUYA_DEVICE_ID}/commands`,
    { token, body: { commands: [{ code: "sys_sta_cmd", value }] } });
  const mySess = hex(sess);

  // 2. czekaj na odpowiedź (co 1,5 s, maks. ok. 15 s)
  let dp = {}, got = false;
  for (let n = 0; n < 10; n++) {
    await sleep(1500);
    dp = await readStatus(env, token);
    const blocks = Object.entries(dp).filter(([c]) => c.startsWith("mod_stat")).map(([, v]) => b64ToBytes(v));
    const mine = blocks.filter((b) => sessOf(b) === mySess);
    if (mine.length >= 4) { got = true; break; }
  }

  // 3. bloki z bieżącego stanu
  const now = Date.now();
  const bySess = {};
  const add = (b, t) => {
    const blk = parseBlock(b);
    if (!blk) return;
    const key = `${blk.b4}/${blk.chunk}/${blk.kind}`;
    const s = (bySess[blk.session] ||= {});
    if (!s[key] || s[key].t <= t) s[key] = { t, blk };
  };
  for (const [c, v] of Object.entries(dp)) if (c.startsWith("mod_stat")) add(b64ToBytes(v), now);

  // 4. dane modułu (z ostatniego otwarcia zakładki „00#moduł” w aplikacji) - z logów, 12 h.
  //    Logi idą od najnowszych, po 100 wpisów na stronę; każde zapytanie o status dokłada
  //    kilkanaście wpisów, więc przewijamy strony, aż trafimy na bloki modułu (+1 strona zapasu).
  try {
    const codes = Array.from({ length: 16 }, (_, i) => `mod_stat_data_${String(i).padStart(2, "0")}`).join(",");
    let rowKey = null, extra = -1;
    for (let page = 0; page < LOG_PAGES; page++) {
      const query = { codes, end_time: now, query_type: 1, size: 100, start_time: now - LOG_HOURS * 3600 * 1000, type: 7 };
      if (rowKey) query.start_row_key = rowKey;
      const logs = await tuya(env, "GET", `/v1.0/devices/${env.TUYA_DEVICE_ID}/logs`, { token, query });
      const res = (logs && logs.result) || {};
      let found = false;
      for (const e of (res.logs || [])) {
        const b = b64ToBytes(e.value);
        if (b.length > 6 && (b[6] === 0x06 || b[6] === 0x07)) { add(b, e.event_time || 0); found = true; }
      }
      if (found && extra < 0) extra = 1;
      else if (extra > 0) extra--;
      if (extra === 0 || !res.has_next || !res.next_row_key || res.next_row_key === rowKey) break;
      rowKey = res.next_row_key;
    }
  } catch { /* dane modułu opcjonalne */ }

  // 4b. zadana CWU z DP dhw_func_cmd (bajty 2-3 = temperatura) - tylko odczyt stanu i logów z 7 dni.
  //     temp_set (50) nie jest zadaną CWU z wyświetlacza.
  let setCwu = null, setCwuTime = null;
  const funcTemp = (b) => {
    if (!b || b.length < 4) return null;
    const v = (b[2] << 8) | b[3];
    return v >= 20 && v <= 75 ? v : null;
  };
  if (dp.dhw_func_cmd) { setCwu = funcTemp(b64ToBytes(dp.dhw_func_cmd)); if (setCwu !== null) setCwuTime = iso(now); }
  if (setCwu === null) {
    try {
      let best = null;
      for (const type of [7, 5]) {
        const query = { codes: "dhw_func_cmd", end_time: now, query_type: 1, size: 20, start_time: now - 7 * 86400 * 1000, type };
        const logs = await tuya(env, "GET", `/v1.0/devices/${env.TUYA_DEVICE_ID}/logs`, { token, query });
        for (const e of ((logs && logs.result && logs.result.logs) || [])) {
          const v = funcTemp(b64ToBytes(e.value));
          if (v !== null && (!best || (e.event_time || 0) > best.t)) best = { t: e.event_time || 0, v };
        }
      }
      if (best) { setCwu = best.v; setCwuTime = iso(best.t); }
    } catch { /* zadana CWU opcjonalna */ }
  }

  // 4c. bieżący stan obszaru 1 i CWU z zone1_func_info / dhw_func_info (tylko odczyt stanu).
  //     Zadana w bajtach 14-15, włączenie w bajcie 5.
  const funcInfo = (v) => {
    const b = v ? b64ToBytes(v) : null;
    if (!b || b.length < 30 || b[0] !== 1 || b[1] !== 1 || b[2] !== 1 || b[8] !== 2 || b[9] !== 1 || b[10] !== 2) return null;
    const set = (b[14] << 8) | b[15];
    // krzywa: maks. = min. = zadana (zmiana zablokowana); ręcznie: zakres do ustawienia
    const mode = b[16] === b[18] && b[17] === b[19] ? "krzywa" : "reczny";
    return set >= 15 && set <= 80 ? { on: !!b[5], set, mode } : null;
  };
  const zone1Info = funcInfo(dp.zone1_func_info);
  const dhwInfo = funcInfo(dp.dhw_func_info);
  let setCwuSrc = setCwu !== null ? "dhw_func_cmd" : null;
  if (dhwInfo) { setCwu = dhwInfo.set; setCwuSrc = "dhw_func_info"; setCwuTime = iso(now); }

  // 5. złożenie wyniku: najpierw moja sesja, potem najnowsze
  const order = Object.keys(bySess).sort((a, c) =>
    (a === mySess ? -1 : c === mySess ? 1 : 0) ||
    Math.max(...Object.values(bySess[c]).map((x) => x.t)) - Math.max(...Object.values(bySess[a]).map((x) => x.t)));
  const merged = new Map();
  for (const s of order) {
    const items = Object.values(bySess[s]);
    const t = Math.max(...items.map((x) => x.t));
    for (const p of summarize(items.map((x) => x.blk)))
      if (!merged.has(p.label)) merged.set(p.label, { ...p, t, session: s });
  }
  const params = [...merged.values()];
  const grp = (mod) => {
    const ps = params.filter((p) => p.module === mod);
    if (!ps.length) return { time: null, fresh: false };
    return { time: iso(Math.max(...ps.map((p) => p.t))), fresh: ps.some((p) => p.session === mySess) };
  };
  const groups = { system: grp(false), module: grp(true) };
  return {
    source: "live",
    timestamp: iso(now),
    data_time: groups.system.time || groups.module.time,
    fresh: got,
    groups,
    ...toValues(params),
    SET_CWU: setCwu,
    SET_CWU_SRC: setCwuSrc,
    SET_CO: zone1Info ? zone1Info.set : null,
    SET_CO_SRC: zone1Info ? "zone1_func_info" : null,
    ZONE1_ON: zone1Info ? zone1Info.on : null,
    ZONE1_MODE: zone1Info ? zone1Info.mode : null,
    SET_CWU_TIME: setCwuTime,
    switch: dp.switch ?? null,
    mode: dp.mode ?? null,
    params: params.map(({ label, value, unit, module }) => ({ label, value, unit, module })),
    command_ok: !!(cmd && cmd.success),
  };
}

// =============================================================== zapis parametrów
// Tylko grupa 00 i tylko te 3 pozycje. Numer pozycji = kolejność w grupie,
// pid = identyfikator pozycji z odpowiedzi pompy (sprawdzany przed zapisem).
const PARAM_GROUP = 0x00;
const WRITABLE = {
  co:   { idx: 0x02, pid: 0x019d, nazwa: "Zadana temp. grzania (CO)", min: 25, max: 45, jedn: "°C" },
  cwu:  { idx: 0x03, pid: 0x019e, nazwa: "Zadana temp. CWU", min: 30, max: 55, jedn: "°C" },
  // tylko dwie wartości, obie wysłane kiedyś przez aplikację: 0 = WYŁ. (ręcznie), 17 = KRZYWA#9
  tryb: { idx: 0x1a, pid: 0x01b5, nazwa: "Tryb CO (krzywa strefy 1)", opcje: { 0: "Ręcznie (krzywa WYŁ.)", 17: "KRZYWA#9" } },
};
const WRITE_LOCK_S = 60;          // najwyżej jeden zapis na minutę
const PIN_MAX_FAILS = 5;          // po 5 błędnych PIN-ach zapis zablokowany na 15 min
const PIN_FAIL_WINDOW_S = 900;

function buildParamPayload(sess, bytes) {
  const p = new Uint8Array(RAW_LEN);
  p.set([0x01, ...sess, ...bytes]);
  return p;
}

// Odczyt grupy 00: dokładnie to, co aplikacja i logger (01 + sesja + 03).
function readPayload(sess) {
  const p = buildParamPayload(sess, [0x03]);
  if (p[0] !== 0x01 || p[4] !== 0x03 || p.slice(5).some((x) => x !== 0)) throw new Error("zły odczyt");
  return p;
}

// Zapis jednej pozycji grupy 00: 01 + sesja + 04 00 00 00 PP WW WW (jak aplikacja 18.12).
function writePayload(sess, key, raw) {
  const w = WRITABLE[key];
  if (!w) throw new Error("niedozwolony parametr");
  if (!Number.isInteger(raw) || raw < 0 || raw > 100) throw new Error("niedozwolona wartość");
  const p = buildParamPayload(sess, [0x04, 0x00, 0x00, PARAM_GROUP, w.idx, (raw >> 8) & 0xff, raw & 0xff]);
  const allowedIdx = Object.values(WRITABLE).map((x) => x.idx);
  if (p.length !== RAW_LEN || p[0] !== 0x01 || p[4] !== 0x04 || p[5] !== 0 || p[6] !== 0 ||
      p[7] !== PARAM_GROUP || !allowedIdx.includes(p[8]) || p.slice(11).some((x) => x !== 0))
    throw new Error("polecenie zapisu nie przeszło kontroli");
  return p;
}

const toB64 = (p) => btoa(String.fromCharCode(...p));

// Wysyła odczyt grupy 00 i zbiera wartości (rodzaj 05) z bieżącego stanu, a w razie
// potrzeby z logów. Zwraca listę { pid, flag, type, raw, max, min } w kolejności pozycji.
async function readGroup00(env, token) {
  const sess = crypto.getRandomValues(new Uint8Array(3));
  const mySess = hex(sess);
  const t0 = Date.now();
  const cmd = await tuya(env, "POST", `/v1.0/iot-03/devices/${env.TUYA_DEVICE_ID}/commands`,
    { token, body: { commands: [{ code: "param_cmd", value: toB64(readPayload(sess)) }] } });
  if (!cmd || !cmd.success) throw new Error("pompa nie przyjęła odczytu: " + (cmd && cmd.msg));
  const chunks = {};
  let total = null;
  const take = (b) => {
    if (b.length < 9 || b[0] !== 0x01 || hex(b.slice(1, 4)) !== mySess) return;
    if (b[6] !== 0x05 || b[7] !== PARAM_GROUP) return;
    const full = new Uint8Array(RAW_LEN); full.set(b.slice(0, RAW_LEN));
    chunks[b[5]] = full; total = b[4];
  };
  const done = () => total !== null && Array.from({ length: total }, (_, i) => i).every((i) => chunks[i]);
  for (let n = 0; n < 12 && !done(); n++) {
    await sleep(2000);
    const dp = await readStatus(env, token);
    for (const [c, v] of Object.entries(dp)) if (c.startsWith("mod_stat")) take(b64ToBytes(v));
  }
  const codes = Array.from({ length: 16 }, (_, i) => `mod_stat_data_${String(i).padStart(2, "0")}`).join(",");
  for (let n = 0; n < 2 && !done(); n++) {
    await sleep(4000);
    const logs = await tuya(env, "GET", `/v1.0/devices/${env.TUYA_DEVICE_ID}/logs`,
      { token, query: { codes, end_time: Date.now(), query_type: 1, size: 100, start_time: t0 - 5000, type: 7 } });
    for (const e of ((logs && logs.result && logs.result.logs) || [])) take(b64ToBytes(e.value));
  }
  if (!done()) throw new Error("pompa nie odesłała wartości grupy (spróbuj za chwilę)");
  const vals = [];
  for (let c = 0; c < total; c++) {
    const b = chunks[c];
    for (let i = 9; i + 10 <= b.length; i += 10) {
      const pid = u16(b, i);
      if (pid === 0) break;
      vals.push({ pid, flag: b[i + 2], type: b[i + 3], raw: s16(b, i + 4), max: s16(b, i + 6), min: s16(b, i + 8) });
    }
  }
  return vals;
}

async function cacheGetNum(key) {
  const r = await caches.default.match(key);
  return r ? Number(await r.text()) || 0 : 0;
}
async function cachePutNum(key, n, ttl) {
  await caches.default.put(key, new Response(String(n), { headers: { "Cache-Control": `max-age=${ttl}` } }));
}

async function pinOk(env, pin) {
  const a = await sha256Hex(String(pin || ""));
  const b = await sha256Hex(String(env.PANEL_PIN));
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

const describe = (w, raw) => w.opcje ? (w.opcje[raw] ?? `#${raw}`) : `${raw} ${w.jedn}`;

async function handleWrite(request, env) {
  if (!env.PANEL_PIN || String(env.PANEL_PIN).length < 8)
    return [503, { error: "Zapis wyłączony: brak sekretu PANEL_PIN (min. 8 znaków) w Cloudflare." }];
  let body;
  try { body = await request.json(); } catch { return [400, { error: "zły format zapytania" }]; }
  const failKey = new Request("https://pompa-rotenso.internal/pin-fail");
  const lockKey = new Request("https://pompa-rotenso.internal/write-lock");
  const fails = await cacheGetNum(failKey);
  if (fails >= PIN_MAX_FAILS) return [429, { error: "Za dużo błędnych PIN-ów. Spróbuj za 15 minut." }];
  if (!(await pinOk(env, body.pin))) {
    await cachePutNum(failKey, fails + 1, PIN_FAIL_WINDOW_S);
    await sleep(1500);
    return [403, { error: "Błędny PIN." }];
  }
  const key = String(body.param || "");
  const w = WRITABLE[key];
  const value = Number(body.value);
  if (!w) return [400, { error: "Ten parametr nie może być zmieniany z panelu." }];
  if (!Number.isInteger(value)) return [400, { error: "Wartość musi być liczbą całkowitą." }];
  if (w.opcje ? !(value in w.opcje) : (value < w.min || value > w.max))
    return [400, { error: w.opcje ? "Niedozwolona opcja." : `Dozwolony zakres w panelu: ${w.min}-${w.max} ${w.jedn}.` }];
  if (await cacheGetNum(lockKey)) return [429, { error: "Poprzednia zmiana była przed chwilą. Poczekaj minutę." }];

  const tok = await tuya(env, "GET", "/v1.0/token", { query: { grant_type: 1 } });
  if (!tok || !tok.success) return [502, { error: "Tuya token: " + (tok && tok.msg) }];
  const token = tok.result.access_token;

  // 1. świeży odczyt z pompy i kontrola, że pozycja jest tą, którą myślimy
  const before = await readGroup00(env, token);
  const cur = before[w.idx];
  if (!cur || cur.pid !== w.pid)
    return [409, { error: "Pozycja w pompie nie zgadza się z oczekiwaną - zapis wstrzymany." }];
  if (!w.opcje && (value < cur.min || value > cur.max))
    return [400, { error: `Pompa dopuszcza ${cur.min}-${cur.max} ${w.jedn}.` }];
  if (key === "co") {
    const tryb = before[WRITABLE.tryb.idx];
    if (!tryb || tryb.pid !== WRITABLE.tryb.pid || tryb.raw !== 0)
      return [409, { error: "Zadaną CO można zmienić tylko w trybie ręcznym (na krzywej pompa liczy ją sama)." }];
  }
  const res = { parametr: w.nazwa, przed: describe(w, cur.raw) };
  if (cur.raw === value) return [200, { ok: true, zmiana: false, ...res, po: res.przed }];

  // 2. zapis (jedno polecenie) i blokada na minutę
  await cachePutNum(lockKey, 1, WRITE_LOCK_S);
  const sess = crypto.getRandomValues(new Uint8Array(3));
  const p = writePayload(sess, key, value);
  const cmd = await tuya(env, "POST", `/v1.0/iot-03/devices/${env.TUYA_DEVICE_ID}/commands`,
    { token, body: { commands: [{ code: "param_cmd", value: toB64(p) }] } });
  res.wyslano = hex(p.slice(0, 11)).replace(/(..)(?=.)/g, "$1 ") + " … (244 B)";
  if (!cmd || !cmd.success) return [502, { error: "Chmura nie przyjęła polecenia: " + (cmd && cmd.msg), ...res }];

  // 3. odczyt kontrolny
  await sleep(3000);
  try {
    const after = await readGroup00(env, token);
    const now = after[w.idx];
    res.po = now ? describe(w, now.raw) : "?";
    return [200, { ok: !!now && now.raw === value, zmiana: true, ...res }];
  } catch (e) {
    return [200, { ok: false, zmiana: true, ...res, po: "brak odczytu kontrolnego: " + (e.message || e) }];
  }
}

function cors(env, origin) {
  const allowed = env.ALLOWED_ORIGIN || "https://apertisspzoo-creator.github.io";
  return {
    "Access-Control-Allow-Origin": origin === allowed ? allowed : "null",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "content-type",
    "Vary": "Origin",
  };
}

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get("Origin") || "";
    const allowed = env.ALLOWED_ORIGIN || "https://apertisspzoo-creator.github.io";
    if (request.method === "OPTIONS") return new Response(null, { headers: cors(env, origin) });
    if (origin !== allowed)
      return new Response(JSON.stringify({ error: "forbidden" }), { status: 403, headers: { "content-type": "application/json" } });

    // zmiana parametru (PIN, tylko 3 pozycje grupy 00)
    if (request.method === "POST" && new URL(request.url).pathname === "/zapis") {
      try {
        const [status, data] = await handleWrite(request, env);
        return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", ...cors(env, origin) } });
      } catch (e) {
        return new Response(JSON.stringify({ error: String(e && e.message || e) }),
          { status: 502, headers: { "content-type": "application/json", ...cors(env, origin) } });
      }
    }
    if (request.method !== "GET")
      return new Response(JSON.stringify({ error: "method" }), { status: 405, headers: { "content-type": "application/json", ...cors(env, origin) } });

    // pamięć podręczna 20 s - kilka otwarć panelu naraz nie zasypuje pompy zapytaniami
    const cache = caches.default;
    const cacheKey = new Request(new URL("/live", request.url).toString());
    const hit = await cache.match(cacheKey);
    if (hit) {
      const r = new Response(hit.body, hit);
      for (const [k, v] of Object.entries(cors(env, origin))) r.headers.set(k, v);
      return r;
    }
    try {
      const data = await liveReading(env);
      const body = JSON.stringify(data);
      ctx.waitUntil(cache.put(cacheKey, new Response(body, {
        headers: { "content-type": "application/json", "Cache-Control": `max-age=${CACHE_SECONDS}` },
      })));
      return new Response(body, { headers: { "content-type": "application/json; charset=utf-8", ...cors(env, origin) } });
    } catch (e) {
      return new Response(JSON.stringify({ error: String(e && e.message || e) }),
        { status: 502, headers: { "content-type": "application/json", ...cors(env, origin) } });
    }
  },

  // Wywoływane przez Cron Trigger co 15 minut: uruchamia logger w GitHub Actions.
  async scheduled(controller, env, ctx) {
    if (!env.GH_TOKEN) { console.log("Brak sekretu GH_TOKEN - logger nie uruchomiony"); return; }
    const r = await fetch(`https://api.github.com/repos/${GH_REPO}/actions/workflows/${GH_WORKFLOW}/dispatches`, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${env.GH_TOKEN}`,
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "pompa-rotenso-cron",
        "content-type": "application/json",
      },
      body: JSON.stringify({ ref: "main" }),
    });
    if (r.status !== 204 && r.status !== 200) {
      const txt = await r.text();
      console.log(`GitHub odrzucił uruchomienie loggera: ${r.status} ${txt.slice(0, 300)}`);
      throw new Error(`workflow_dispatch ${r.status}`);
    }
    console.log("Logger uruchomiony w GitHub Actions");
  },
};
