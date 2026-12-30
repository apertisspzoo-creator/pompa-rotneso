// Serwer odczytu na żywo pompy Rotenso (Cloudflare Worker).
//
// ODCZYT (GET /): wysyła do pompy TE SAME zapytania co aplikacja Smart Life:
//   1. status systemu:  sys_sta_cmd      = 02 + sesja + 08 00 00
//   2. dane modułu:     mod_stat_data_00 = 02 + sesja + 05      (zakładka „00#moduł”)
// czeka na odpowiedź, dekoduje bloki mod_stat_data_* i zwraca JSON w formacie panelu.
// Zapytanie o moduł jest kopią próbki z aplikacji zapisanej przez logger w
// data/modul.json (długość i treść z logów pompy); bez próbki nie jest wysyłane.
//
// ZAPIS (POST /zapis, za zgodą właściciela z 20 i 21.12.2026): zmienia JEDNĄ pozycję
// jednej grupy parametrów. Format polecenia skopiowany z poleceń aplikacji Smart Life
// z 18.12.2026 (param_cmd: 01 + sesja + 04 00 00 GG PP WW WW; GG = grupa, PP = numer
// pozycji, WW = wartość), sprawdzony na odczytach przed i po zapisie dla grup 00 i 0c.
// Przed każdym zapisem serwer czyta grupę z pompy na świeżo i sprawdza: PIN,
// czy pozycja jest na liście 60 dozwolonych i ma oczekiwany identyfikator, zakres
// min-max podany przez pompę. Wartości ujemnych nie wysyła (aplikacja nigdy takiej
// nie wysłała, więc zapis bajtów nie jest potwierdzony). Najwyżej jeden zapis na 20 s.
// Pozycje, które wolno zmienić: lista POZYCJE_ZAPIS; zmienna ZAPIS_GRUPY może ją tylko zawęzić.
//
// PIN (POST /pin): PIN startowy to sekret PANEL_PIN. Po podpięciu pamięci KV
// (powiązanie PANEL_KV) PIN można zmienić z panelu - wymaga obecnego PIN-u, a serwer
// trzyma tylko jego skrót (PBKDF2). Dopóki z KV obowiązuje PIN startowy, serwer nie
// przyjmuje zmian parametrów: najpierw trzeba ustawić własny PIN. Zapomniany PIN: usuń w Cloudflare wpis „pin”
// w pamięci KV - wtedy znów obowiązuje sekret PANEL_PIN.
//
// Zmienne (Settings -> Variables and Secrets):
//   TUYA_ACCESS_ID, TUYA_ACCESS_SECRET  - sekrety (wpisuje właściciel)
//   TUYA_DEVICE_ID                      - numer pompy
//   ALLOWED_ORIGIN                      - https://apertisspzoo-creator.github.io
//   PANEL_PIN                           - sekret: PIN startowy do zmiany parametrów (min. 8 znaków,
//                                         wpisuje właściciel; bez niego i bez PIN-u w KV zapis jest wyłączony)
//   ZAPIS_GRUPY                         - opcjonalnie: zostawia do zapisu tylko podane grupy, np. 00,01,0c
//                                         (nie odblokuje pozycji spoza listy POZYCJE_ZAPIS)
//   GH_TOKEN                            - sekret: token GitHub tylko do repo pompa-rotneso,
//                                         uprawnienie Actions: Read and write (wpisuje właściciel)
//   TELEGRAM_TOKEN, TELEGRAM_CHAT       - opcjonalnie: sekrety bota Telegram dla strażnika danych
//                                         (wpisuje właściciel; bez nich strażnik milczy)
//   LIMIT_NA_ZYWO                       - opcjonalnie: ile wywołań Tuya na dobę mogą zużyć odczyty
//                                         na żywo z panelu (domyślnie 300)
//   CZUJNIKI_KLUCZ                      - sekret: klucz, którym sterownik czujników podpisuje swoje
//                                         odczyty (min. 24 znaki, wpisuje właściciel; ten sam klucz jest
//                                         w pliku sekretów sterownika; bez niego odczyty są odrzucane)
//   TUYA_CYRK_ID                        - opcjonalnie: numer gniazdka pompy cyrkulacyjnej w projekcie Tuya
//                                         (bez niego sterowanie cyrkulacją jest wyłączone)
// Powiązania (Settings -> Bindings):
//   PANEL_KV                            - pamięć KV: skrót PIN-u, dzienny licznik, stan strażnika,
//                                         harmonogram i stan cyrkulacji
//   PANEL_DB                            - baza D1: licznik błędnych PIN-ów (tabelę pin_proby serwer zakłada sam).
//                                         Bez niej licznik jest tylko w pamięci jednej kopii serwera i w KV,
//                                         a adres /zapis-info podaje licznik_pin: "pamiec" zamiast "baza".
//                                         Druga kopia stanu cyrkulacji (tabela cyrk_stan, też zakładana sama):
//                                         bez niej awaria zapisu w KV cofa serwer do stanu sprzed zmiany,
//                                         a adres /zapis-info podaje cyrk_stan: "kv" zamiast "baza".
//
// Harmonogram (Settings -> Trigger Events -> Cron Triggers): */15 * * * *
// Co 15 minut Worker uruchamia w GitHub workflow loggera (logger.yml), bo
// harmonogram GitHub Actions bywa opóźniany i pomijany. Worker sam nie pyta
// wtedy pompy o nic - tylko prosi GitHub o uruchomienie loggera.
//
// STRAŻNIK (ten sam harmonogram): sprawdza wiek ostatniego zapisu. Po 60 minutach bez
// nowych danych wysyła jedną wiadomość na Telegram, przypomnienie co 24 godziny i
// wiadomość, gdy dane wrócą. Niczego nie wysyła do pompy.
//
// CYRKULACJA (GET i POST /cyrkulacja): włącza i wyłącza gniazdko pompy cyrkulacyjnej ciepłej wody.
// To osobne urządzenie, do pompy ciepła nic stąd nie idzie. Zmiany wymagają PIN-u panelu. Po podaniu PIN-u
// telefon albo komputer może dostać własny klucz, którym włącza i wyłącza cyrkulację bez PIN-u (i nic więcej).
// Zmiana PIN-u unieważnia wszystkie klucze.
// Harmonogram wykonuje drugi Cron Trigger: */5 * * * * (bez niego działa tylko ręczne przełączanie).
// Gdy serwer nie może zapisać stanu (ani w KV, ani w bazie), zegar przełącza tylko na granicach planu,
// a zmiana potwierdzona przez gniazdko wraca do panelu z dopiskiem niezapisany: true.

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
  if (env.licznikTuya) env.licznikTuya.n++;   // odczyt na żywo liczy swoje wywołania (dzienny limit)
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

function summarize(blocks, extraLabels = {}) {
  const strings = {}, mlabels = { ...extraLabels };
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
const toB64 = (p) => btoa(String.fromCharCode(...p));

async function readStatus(env, token) {
  const r = await tuya(env, "GET", `/v1.0/iot-03/devices/${env.TUYA_DEVICE_ID}/status`, { token });
  const dp = {};
  for (const it of (r && r.result) || []) dp[it.code] = it.value;
  return dp;
}

// ---------------------------------------------------------------- dane modułu
// Zapytanie z zakładki „00#moduł” aplikacji: DP mod_stat_data_00, 02 + sesja + 05 + zera.
// Próbkę (z logów pompy) zapisuje logger w data/modul.json w repozytorium.
const MOD_DP = "mod_stat_data_00";
const MOD_CFG_URL = `https://raw.githubusercontent.com/${GH_REPO}/main/data/modul.json`;
const MOD_CFG_CACHE_S = 600;

const isAppModuleQuery = (b) =>
  b.length >= 5 && b.length <= 255 && b[0] === 0x02 && b[4] === 0x05 && !b.slice(5).some((x) => x !== 0);

// Kopia próbki z aplikacji z nową sesją; każdy bajt poza sesją musi się zgadzać z próbką.
export function modulePayload(sess, cfg) {
  const w = cfg && cfg.wzor;
  if (!w || w.dp !== MOD_DP || !w.zrodlo) throw new Error("brak próbki zapytania o moduł");
  const app = b64ToBytes(w.zrodlo.b64);
  if (!isAppModuleQuery(app) || app.length !== Number(w.dlugosc))
    throw new Error("próbka zapytania o moduł nie przeszła kontroli");
  const p = new Uint8Array(app.length);
  p.set([0x02, ...sess, 0x05]);
  for (let i = 0; i < p.length; i++)
    if ((i < 1 || i > 3) && p[i] !== app[i]) throw new Error("zapytanie o moduł różni się od próbki z aplikacji");
  return p;
}

async function moduleCfg() {
  const key = new Request("https://pompa-rotenso.internal/modul-cfg");
  const hit = await caches.default.match(key);
  if (hit) { try { return await hit.json(); } catch { return null; } }
  let cfg = null;
  try {
    const r = await fetch(MOD_CFG_URL, { headers: { "User-Agent": "pompa-rotenso-worker" } });
    if (r.ok) cfg = await r.json();
  } catch { /* brak pliku = brak zapytania o moduł */ }
  await caches.default.put(key, new Response(JSON.stringify(cfg),
    { headers: { "Cache-Control": `max-age=${cfg ? MOD_CFG_CACHE_S : 60}` } }));
  return cfg;
}

async function liveReading(env) {
  const tok = await tuya(env, "GET", "/v1.0/token", { query: { grant_type: 1 } });
  if (!tok || !tok.success) throw new Error("Tuya token: " + (tok && tok.msg));
  const token = tok.result.access_token;

  // bloki odpowiedzi: pompa ma na nie 6 miejsc, więc zbieramy je przy każdym sprawdzeniu stanu
  const bySess = {};
  const klucz = (blk) => `${blk.b4}/${blk.chunk}/${blk.kind}`;
  const add = (b, t) => {
    const blk = parseBlock(b);
    if (!blk) return;
    const s = (bySess[blk.session] ||= {});
    if (!s[klucz(blk)] || s[klucz(blk)].t <= t) s[klucz(blk)] = { t, blk };
  };
  const kinds = (sessHex) => Object.values(bySess[sessHex] || {}).map((x) => x.blk);
  // Stan z chmury nie podaje czasu wartości. Czas „teraz” dostają więc tylko odpowiedzi na moje
  // zapytania (sesja wysłana przed chwilą); bloki z dawnych sesji mają czas nieznany (0),
  // dopóki nie poda go historia urządzenia (krok 4).
  const mojeSesje = [];
  const bezCzasu = (b) => {
    const blk = parseBlock(b);
    const x = blk && bySess[blk.session] && bySess[blk.session][klucz(blk)];
    return !!x && x.t === 0;
  };
  let dp = {};
  const poll = async () => {
    dp = await readStatus(env, token);
    const t = Date.now();
    for (const [c, v] of Object.entries(dp)) if (c.startsWith("mod_stat")) {
      const b = b64ToBytes(v);
      add(b, mojeSesje.includes(sessOf(b)) ? t : 0);
    }
  };

  // 1. zapytanie o status systemu - identyczne jak w aplikacji
  const sess = crypto.getRandomValues(new Uint8Array(3));
  const payload = new Uint8Array(RAW_LEN);
  payload.set([0x02, ...sess, 0x08, 0x00, 0x00]);
  const cmd = await tuya(env, "POST", `/v1.0/iot-03/devices/${env.TUYA_DEVICE_ID}/commands`,
    { token, body: { commands: [{ code: "sys_sta_cmd", value: toB64(payload) }] } });
  const mySess = hex(sess);
  mojeSesje.push(mySess);

  // 2. czekaj na odpowiedź (co 1,5 s, maks. ok. 15 s)
  let got = false;
  for (let n = 0; n < 10; n++) {
    await sleep(1500);
    await poll();
    if (kinds(mySess).length >= 4) { got = true; break; }
  }

  // 3. zapytanie o dane modułu - to samo, co aplikacja przy otwarciu zakładki „00#moduł”.
  //    Tylko gdy pompa odpowiedziała na status, jest próbka z aplikacji i logger nie wstrzymał zapytań.
  const modul = { wyslano: false, odpowiedz: false };
  let modSess = null;
  try {
    const cfg = await moduleCfg();
    const pauza = cfg && cfg.stan && Number(cfg.stan.wstrzymane_do) * 1000 > Date.now();
    if (!got) modul.powod = "pompa nie odpowiedziała na status";
    else if (!cfg || !cfg.wzor) modul.powod = "brak próbki zapytania aplikacji (zapisuje ją logger)";
    else if (pauza) modul.powod = "zapytania o moduł wstrzymane przez logger";
    else {
      const ms = crypto.getRandomValues(new Uint8Array(3));
      const mp = modulePayload(ms, cfg);
      const mc = await tuya(env, "POST", `/v1.0/iot-03/devices/${env.TUYA_DEVICE_ID}/commands`,
        { token, body: { commands: [{ code: MOD_DP, value: toB64(mp) }] } });
      modul.wyslano = !!(mc && mc.success);
      if (modul.wyslano) {
        modSess = hex(ms);
        mojeSesje.push(modSess);
        // odpowiedź: blok 0e, 8 bloków opisów (06) i blok wartości (07) - ok. 8 s
        for (let n = 0; n < 12; n++) {
          await sleep(1500);
          await poll();
          const ks = kinds(modSess);
          const lab = ks.filter((x) => x.kind === 0x06);
          const labOk = lab.length > 0 && lab.length >= lab[0].b4;
          if (ks.some((x) => x.kind === 0x07) && labOk) break;
        }
        modul.odpowiedz = kinds(modSess).some((x) => x.kind === 0x07);
      } else modul.powod = "chmura nie przyjęła zapytania: " + (mc && mc.msg);
    }
  } catch (e) { modul.powod = String(e && e.message || e); }

  const now = Date.now();

  // 4. gdy brak świeżych danych modułu - ostatnie z logów (12 h), jak dotąd.
  //    Logi idą od najnowszych, po 100 wpisów na stronę; przewijamy strony, aż trafimy
  //    na bloki modułu (+1 strona zapasu). Przy okazji logi podają godzinę zapamiętanych
  //    bloków statusu, których czasu stan z chmury nie zna.
  if (!modul.odpowiedz) try {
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
        else if (e.event_time && bezCzasu(b)) add(b, e.event_time);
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
  if (dp.dhw_func_cmd) { setCwu = funcTemp(b64ToBytes(dp.dhw_func_cmd)); if (setCwu !== null) setCwuTime = iso(now); }
  if (setCwu === null && !dhwInfo) {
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
  let setCwuSrc = setCwu !== null ? "dhw_func_cmd" : null;
  if (dhwInfo) { setCwu = dhwInfo.set; setCwuSrc = "dhw_func_info"; setCwuTime = iso(now); }

  // 5. złożenie wyniku: najpierw moje sesje, potem najnowsze.
  //    Opisy parametrów modułu są stałe, więc bierzemy je ze wszystkich sesji.
  const mine = [mySess, modSess].filter(Boolean);
  const rank = (s) => { const i = mine.indexOf(s); return i < 0 ? mine.length : i; };
  const newest = (s) => Math.max(...Object.values(bySess[s]).map((x) => x.t));
  const order = Object.keys(bySess).sort((a, c) => rank(a) - rank(c) || newest(c) - newest(a));
  const allLabels = {};
  for (const s of order) for (const x of Object.values(bySess[s]))
    if (x.blk.kind === 0x06) for (const e of x.blk.entries) allLabels[e.id] ??= e.text;
  const merged = new Map();
  for (const s of order) {
    const items = Object.values(bySess[s]);
    const t = newest(s);
    for (const p of summarize(items.map((x) => x.blk), allLabels))
      if (!merged.has(p.label)) merged.set(p.label, { ...p, t, session: s });
  }
  const params = [...merged.values()];
  const grp = (mod) => {
    const ps = params.filter((p) => p.module === mod);
    if (!ps.length) return { time: null, fresh: false };
    const t = Math.max(...ps.map((p) => p.t));
    return { time: t ? iso(t) : null, fresh: ps.some((p) => mine.includes(p.session)) };
  };
  const groups = { system: grp(false), module: grp(true) };
  return {
    source: "live",
    timestamp: iso(now),                    // kiedy pytano
    data_time: groups.system.time || groups.module.time,   // z kiedy są wartości; null = nie wiadomo
    fresh: got,
    fresh_time: groups.system.time,         // ostatnia potwierdzona odpowiedź pompy; null = nie wiadomo
    groups,
    modul,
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
// Grupy, które aplikacja otwierała zapytaniem 03 00 00 NN (tylko te umiemy odczytać
// przed zapisem). Grupa 06 jest w aplikacji ukryta, dla 0e nie mamy zapytania.
const GRUPY_ODCZYT = [0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0x0c, 0x0d];
// Pozycje, które wolno zmienić: 60 nazwanych, niefabrycznych (decyzja właściciela z 26.12.2026,
// zawęża 342 pozycje z 22.12.2026). Grupa -> { numer pozycji: identyfikator }. Wszystko, czego
// tu nie ma, jest tylko do odczytu. Reguła wyboru i jej kontrola: testy/zapis.test.mjs.
const POZYCJE_ZAPIS = {
  "00": {   // Parametry
    1: 412,     // Zadana temp. chłodzenia
    2: 413,     // Zadana temp. grzania
    3: 414,     // Zadana temp. CWU
    4: 415,     // Zadana temp. pokojowa chłod.
    5: 416,     // Zadana temp. pokojowa ogrz.
    8: 419,     // Zadana temp. grzania s 2
    9: 420,     // Zadana temp. pok. ogrz. s 2
    10: 421,    // Tryb zasilania
    12: 423,    // Dezynfekcja
    13: 424,    // Temp. dezynfekcji
    14: 425,    // Max. cykl dezynfekcji
    15: 426,    // Czas wysokiej temp. dezynf.
    25: 436,    // Krzywa chłod. strefy 1
    26: 437,    // Krzywa ogrz. strefy 1
    27: 438,    // Krzywa chłod. strefy 2
    28: 439,    // Krzywa ogrz. strefy 2
    29: 440,    // Krzywa#9_TA_C1
    30: 441,    // Krzywa#9_TA_C2
    31: 442,    // Krzywa#9_TWout2_C1
    32: 443,    // Krzywa#9_TWout2_C2
    33: 444,    // Krzywa#9_TA_H1
    34: 445,    // Krzywa#9_TA_H2
    35: 446,    // Krzywa#9_TWout2_H1
    36: 447,    // Krzywa#9_TWout2_H2
    37: 448,    // 00#Ustawienia modułu
  },
  "01": {   // Parametry systemu
    6: 465,     // Wyłącznik pamięci zasilania
    7: 466,     // Aut. start poł. przych.
    16: 475,    // Funkcja CWU
    17: 476,    // Różnica na powrocie CWU
    20: 479,    // Tryb chłodzenia
    21: 480,    // Tryb grzania
    26: 485,    // Priorytet CWU
    27: 486,    // Grzałka TBH
    28: 487,    // Dolny powrót do pompy
    33: 492,    // Termostat
    34: 493,    // Sterownik przewodowy
  },
  "0a": {   // Wejście i czujniki
    19: 910,    // Czujnik temp. TFLin
    20: 911,    // Czujnik temp. TWout3
    32: 923,    // Czujnik temp. Tbt1
    33: 924,    // Czujnik temp. Tbt2
  },
  "0c": {   // Kontrola energii
    1: 988,     // dT_WŁ_CHŁOD.
    2: 989,     // dT_WYŁ_CHŁOD.
    3: 990,     // dT_WŁ_OGRZ.
    4: 991,     // dT_WYŁ_OGRZ.
    5: 992,     // Różnica temp. pokojowej
    21: 1008,   // Grzałka IBH
    25: 1012,   // Stopień grzałki IBH
    27: 1014,   // Temp. TA uruch. grzałki IBH
    30: 1017,   // Temp. TA uruch. grzałki TBH
    35: 1022,   // Maks. czas podgrz. CWU
    36: 1023,   // Limit priorytetu CWU
  },
  "0d": {   // Ustawienia inż.
    0: 1035,    // Ster. pompą wody PUMPf
    2: 1037,    // Docelowa pręd. pompy wody
    4: 1039,    // Docelowy przepł. pompy wody
    11: 1046,   // dT wody ogrz. podł.
    12: 1047,   // dT powietrza ogrz. podł.
    17: 1052,   // Odbiornik chło. strefy 1
    18: 1053,   // Odbiornik ogrz. strefy 1
    39: 1074,   // Ilość jedn. w kaskadzie
    40: 1075,   // Nr jedn. MASTER w kaskadzie
  },
};
// Dodatkowe, węższe granice panelu dla dwóch nastaw (decyzja z 20.12.2026).
const LIMITY_PANELU = {
  "00/2": { pid: 0x019d, min: 25, max: 45 },   // Zadana temp. grzania (CO)
  "00/3": { pid: 0x019e, min: 30, max: 55 },   // Zadana temp. CWU
};
const TRYB_CO = { idx: 0x1a, pid: 0x01b5 };    // Krzywa ogrz. strefy 1: 0 = WYŁ. (ręcznie)
// Zgodność ze starszym panelem (3 nastawy po nazwie).
const STARE_NAZWY = { co: { idx: 0x02, pid: 0x019d }, cwu: { idx: 0x03, pid: 0x019e }, tryb: { idx: 0x1a, pid: 0x01b5 } };
const WRITE_LOCK_S = 20;          // najwyżej jeden zapis na 20 s
const PIN_MAX_FAILS = 5;          // po 5 błędnych PIN-ach zapis zablokowany na 15 min
const PIN_FAIL_WINDOW_S = 900;
const PIN_MIN = 8, PIN_MAX = 64;
const PBKDF2_ITER = 100000;       // najwyższa liczba powtórzeń, jaką dopuszcza Cloudflare

const hex2 = (n) => n.toString(16).padStart(2, "0");

// Grupy z pozycjami do zmiany. Zmienna ZAPIS_GRUPY może ten zbiór tylko zmniejszyć.
export function writableGroups(env) {
  const wszystkie = Object.keys(POZYCJE_ZAPIS).sort();
  if (typeof env.ZAPIS_GRUPY !== "string" || !env.ZAPIS_GRUPY.trim()) return wszystkie;
  const wybrane = env.ZAPIS_GRUPY.split(",").map((g) => g.trim().toLowerCase());
  return wszystkie.filter((k) => wybrane.includes(k));
}
// Identyfikator pozycji, którą wolno zmienić, albo undefined.
const pozycjaDoZapisu = (grp, idx) => (POZYCJE_ZAPIS[hex2(grp)] || {})[idx];

function buildParamPayload(sess, bytes) {
  const p = new Uint8Array(RAW_LEN);
  p.set([0x01, ...sess, ...bytes]);
  return p;
}

// Odczyt grupy: dokładnie to, co aplikacja i logger (01 + sesja + 03 00 00 NN).
export function readPayload(sess, grp) {
  if (!GRUPY_ODCZYT.includes(grp)) throw new Error("tej grupy nie umiemy odczytać");
  const p = buildParamPayload(sess, [0x03, 0x00, 0x00, grp]);
  if (p.length !== RAW_LEN || p[0] !== 0x01 || p[4] !== 0x03 || p[5] !== 0 || p[6] !== 0 || p[7] !== grp ||
      p.slice(8).some((x) => x !== 0)) throw new Error("zły odczyt");
  return p;
}

// Zapis jednej pozycji: 01 + sesja + 04 00 00 GG PP WW WW (jak aplikacja 18.12.2026).
// Tylko pozycje z listy POZYCJE_ZAPIS w odblokowanych grupach i tylko wartości nieujemne.
export function writePayload(sess, grp, idx, raw, allowed) {
  if (!allowed.includes(hex2(grp)) || !GRUPY_ODCZYT.includes(grp)) throw new Error("grupa zablokowana do zapisu");
  if (!Number.isInteger(idx) || idx < 0 || idx > 0x7f) throw new Error("zły numer pozycji");
  if (!pozycjaDoZapisu(grp, idx)) throw new Error("pozycja zablokowana do zapisu");
  if (!Number.isInteger(raw) || raw < 0 || raw > 0x7fff) throw new Error("niedozwolona wartość");
  const p = buildParamPayload(sess, [0x04, 0x00, 0x00, grp, idx, (raw >> 8) & 0xff, raw & 0xff]);
  if (p.length !== RAW_LEN || p[0] !== 0x01 || p[4] !== 0x04 || p[5] !== 0 || p[6] !== 0 ||
      p[7] !== grp || p[8] !== idx || ((p[9] << 8) | p[10]) !== raw || p.slice(11).some((x) => x !== 0))
    throw new Error("polecenie zapisu nie przeszło kontroli");
  return p;
}

// Wysyła odczyt grupy i zbiera wartości (rodzaj 05) z bieżącego stanu, a w razie potrzeby
// z logów. Zwraca { vals: [{ pid, flag, type, raw, max, min }] w kolejności pozycji, names: { pid: opis } }.
async function readGroup(env, token, grp) {
  const sess = crypto.getRandomValues(new Uint8Array(3));
  const mySess = hex(sess);
  const t0 = Date.now();
  const cmd = await tuya(env, "POST", `/v1.0/iot-03/devices/${env.TUYA_DEVICE_ID}/commands`,
    { token, body: { commands: [{ code: "param_cmd", value: toB64(readPayload(sess, grp)) }] } });
  if (!cmd || !cmd.success) throw new Error("pompa nie przyjęła odczytu: " + (cmd && cmd.msg));
  const chunks = {}, names = {};
  let total = null;
  const take = (b) => {
    if (b.length < 9 || b[0] !== 0x01 || hex(b.slice(1, 4)) !== mySess || b[7] !== grp) return;
    if (b[6] === 0x04) {            // opisy: pid(2) dł(2) tekst UTF-16BE
      for (let i = 9; i + 4 <= b.length;) {
        const pid = u16(b, i), ln = u16(b, i + 2);
        if (pid === 0 || i + 4 + ln > b.length) break;
        names[pid] = utf16(b, i + 4, ln).trim();
        i += 4 + ln;
      }
      return;
    }
    if (b[6] !== 0x05) return;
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
  return { vals, names };
}

// ------------------------------------------------------------ pamięć liczników
// Z pamięcią KV (PANEL_KV) liczniki są trwałe; bez niej zostaje pamięć podręczna Workera.
async function numGet(env, name) {
  if (env.PANEL_KV) return Number(await env.PANEL_KV.get("licznik:" + name)) || 0;
  const r = await caches.default.match(new Request("https://pompa-rotenso.internal/" + name));
  return r ? Number(await r.text()) || 0 : 0;
}
async function numPut(env, name, n, ttl) {
  if (env.PANEL_KV) { await env.PANEL_KV.put("licznik:" + name, String(n), { expirationTtl: Math.max(60, ttl) }); return; }
  await caches.default.put(new Request("https://pompa-rotenso.internal/" + name),
    new Response(String(n), { headers: { "Cache-Control": `max-age=${ttl}` } }));
}
// blokada zapisu jest krótka (20 s), a KV przyjmuje najmniej 60 s - zawsze pamięć podręczna
async function lockGet() {
  const r = await caches.default.match(new Request("https://pompa-rotenso.internal/write-lock"));
  return !!r;
}
async function lockPut() {
  await caches.default.put(new Request("https://pompa-rotenso.internal/write-lock"),
    new Response("1", { headers: { "Cache-Control": `max-age=${WRITE_LOCK_S}` } }));
}

// ------------------------------------------------------------------------ PIN
function sameText(a, b) {
  let diff = a.length ^ b.length;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i % (b.length || 1));
  return diff === 0;
}
async function pbkdf2Hex(pin, saltHex, iter) {
  const salt = new Uint8Array(saltHex.match(/../g).map((h) => parseInt(h, 16)));
  const key = await crypto.subtle.importKey("raw", te.encode(pin), "PBKDF2", false, ["deriveBits"]);
  return hex(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: iter }, key, 256));
}
// Skąd bierze się obowiązujący PIN: "panel" (skrót w KV), "sekret" (PANEL_PIN) albo brak.
async function pinSource(env) {
  if (env.PANEL_KV) {
    let rec = null;
    try { rec = await env.PANEL_KV.get("pin", "json"); } catch { rec = null; }
    if (rec && /^[0-9a-f]{64}$/.test(rec.hash || "") && /^[0-9a-f]{32}$/.test(rec.salt || "") && rec.iter > 0)
      return { src: "panel", rec };
  }
  if (env.PANEL_PIN && String(env.PANEL_PIN).length >= PIN_MIN) return { src: "sekret" };
  return { src: null };
}
async function pinOk(env, ps, pin) {
  const given = String(pin ?? "");
  if (ps.src === "panel") return sameText(await pbkdf2Hex(given, ps.rec.salt, ps.rec.iter), ps.rec.hash);
  if (ps.src === "sekret") return sameText(await sha256Hex(given), await sha256Hex(String(env.PANEL_PIN)));
  return false;
}
// ------------------------------------------------------- licznik błędnych PIN-ów
// Każda próba najpierw zajmuje miejsce w liczniku, a dopiero potem PIN jest sprawdzany; po dobrym
// PIN-ie miejsce wraca. Dzięki temu próby wysłane naraz nie widzą tego samego, starego stanu.
// Pamięć KV nie liczy niepodzielnie, więc licznik leży w bazie D1 (powiązanie PANEL_DB): zajęcie
// miejsca to jedno zapytanie, a baza wykonuje zapytania po kolei, także z różnych kopii serwera.
// Wiersz: n = błędne próby i próby w toku, t = chwila ostatniej błędnej próby (od niej 15 minut).
const PIN_SQL_TABELA = "CREATE TABLE IF NOT EXISTS pin_proby (id TEXT PRIMARY KEY, n INTEGER NOT NULL, t INTEGER NOT NULL)";
// excluded.t = chwila tej próby; parametry po kolei: teraz, okno, okno, okno, najwyżej prób.
const PIN_SQL_ZAJMIJ = `INSERT INTO pin_proby (id, n, t) VALUES ('pin', 1, ?)
  ON CONFLICT(id) DO UPDATE SET
    n = CASE WHEN excluded.t - pin_proby.t >= ? THEN 1 ELSE pin_proby.n + 1 END,
    t = CASE WHEN excluded.t - pin_proby.t >= ? THEN excluded.t ELSE pin_proby.t END
  WHERE excluded.t - pin_proby.t >= ? OR pin_proby.n < ?
  RETURNING n`;
const PIN_SQL_BLEDNY = "UPDATE pin_proby SET t = ? WHERE id = 'pin'";
const PIN_SQL_DOBRY = "UPDATE pin_proby SET n = MAX(n - 1, 0) WHERE id = 'pin'";
const pinTabele = new WeakSet();     // bazy, w których tabela już na pewno jest
// Bez bazy: licznik w pamięci tej kopii serwera (sprawdzenie i zajęcie miejsca bez przerwy między
// nimi) oraz, jak dotąd, w pamięci KV. Chroni jedną kopię serwera; kilka kopii naraz liczy osobno.
const pinPamiec = new WeakMap();     // powiązanie KV -> { bledy, wToku, t }
const pinPamiecBezKV = { bledy: 0, wToku: 0, t: 0 };

// Zajmuje miejsce dla jednej próby. Zwraca null (blokada) albo funkcję rozliczenia: rozlicz(dobry).
async function pinZajmij(env, teraz) {
  const okno = PIN_FAIL_WINDOW_S * 1000;
  if (env.PANEL_DB) {
    const db = env.PANEL_DB;
    if (!pinTabele.has(db)) { await db.prepare(PIN_SQL_TABELA).run(); pinTabele.add(db); }
    if (!(await db.prepare(PIN_SQL_ZAJMIJ).bind(teraz, okno, okno, okno, PIN_MAX_FAILS).first())) return null;
    return (dobry) => (dobry ? db.prepare(PIN_SQL_DOBRY) : db.prepare(PIN_SQL_BLEDNY).bind(Date.now())).run();
  }
  const zapisane = await numGet(env, "pin-fail");
  // od tego miejsca do zajęcia miejsca nie ma żadnego oczekiwania
  let p = env.PANEL_KV ? pinPamiec.get(env.PANEL_KV) : pinPamiecBezKV;
  if (!p) pinPamiec.set(env.PANEL_KV, p = { bledy: 0, wToku: 0, t: 0 });
  if (teraz - p.t >= okno) p.bledy = 0;
  if (Math.max(p.bledy, zapisane) + p.wToku >= PIN_MAX_FAILS) return null;
  p.wToku++;
  return async (dobry) => {
    p.wToku--;
    if (dobry) return;
    p.bledy = Math.max(p.bledy, zapisane) + 1;
    p.t = Date.now();
    await numPut(env, "pin-fail", p.bledy, PIN_FAIL_WINDOW_S);
  };
}

// Wspólna bramka: PIN ustawiony, brak blokady po błędach, PIN poprawny. Zwraca [status, błąd] albo null.
async function pinGate(env, ps, pin) {
  if (!ps.src) return [503, { error: "Zapis wyłączony: brak PIN-u (sekret PANEL_PIN, min. 8 znaków, w Cloudflare)." }];
  let rozlicz;
  try { rozlicz = await pinZajmij(env, Date.now()); } catch (e) {
    // bez licznika PIN nie jest sprawdzany: inaczej awaria licznika zdejmowałaby blokadę
    console.log("licznik PIN-u: " + (e && e.message));
    return [503, { error: "Licznik prób PIN-u chwilowo nie odpowiada. Spróbuj za chwilę." }];
  }
  if (!rozlicz) return [429, { error: "Za dużo błędnych PIN-ów. Spróbuj za 15 minut." }];
  let dobry = false;
  try { dobry = await pinOk(env, ps, pin); }
  finally {
    // nieudane rozliczenie zostawia miejsce zajęte, czyli liczy się jak błędna próba
    try { await rozlicz(dobry); } catch (e) { console.log("licznik PIN-u: " + (e && e.message)); }
  }
  if (!dobry) {
    await sleep(1500);
    return [403, { error: "Błędny PIN." }];
  }
  return null;
}

async function handlePinChange(request, env) {
  let body;
  try { body = await request.json(); } catch { return [400, { error: "zły format zapytania" }]; }
  const ps = await pinSource(env);
  if (!env.PANEL_KV)
    return [503, { error: "Zmiana PIN-u z panelu wymaga pamięci KV podpiętej do serwera (powiązanie PANEL_KV w Cloudflare)." }];
  const gate = await pinGate(env, ps, body.pin);
  if (gate) return gate;
  const nowy = String(body.nowy ?? "");
  if (nowy.length < PIN_MIN || nowy.length > PIN_MAX) return [400, { error: `Nowy PIN musi mieć od ${PIN_MIN} do ${PIN_MAX} znaków.` }];
  if (nowy === String(body.pin)) return [400, { error: "Nowy PIN jest taki sam jak obecny." }];
  const salt = hex(crypto.getRandomValues(new Uint8Array(16)));
  const rec = { hash: await pbkdf2Hex(nowy, salt, PBKDF2_ITER), salt, iter: PBKDF2_ITER, t: iso(Date.now()) };
  await env.PANEL_KV.put("pin", JSON.stringify(rec));
  return [200, { ok: true, pin: "panel", info: "PIN zmieniony. Na innych urządzeniach nowy PIN zacznie działać w ciągu minuty." }];
}

async function writeInfo(env) {
  const ps = await pinSource(env);
  return {
    wersja: 3,
    czujniki: !!env.PANEL_KV,             // serwer zna adres /czujniki
    cyrkulacja: !!env.PANEL_KV,           // serwer zna adres /cyrkulacja
    cyrk_klucz: !!env.PANEL_KV,           // serwer pamięta urządzenia, które włączają cyrkulację bez PIN-u
    zapis: !!ps.src,
    pin: ps.src,                          // "panel", "sekret" albo null
    licznik_pin: env.PANEL_DB ? "baza" : "pamiec",   // gdzie liczone są błędne PIN-y (baza = powiązanie PANEL_DB)
    cyrk_stan: env.PANEL_DB ? "baza" : "kv",         // gdzie leży stan cyrkulacji (baza = także w PANEL_DB, kv = tylko pamięć KV)
    zmiana_pinu: !!env.PANEL_KV && !!ps.src,
    wymus_pin: !!env.PANEL_KV && ps.src === "sekret",   // najpierw własny PIN, potem zmiany parametrów
    grupy_zapis: writableGroups(env),
    pozycje_zapis: Object.fromEntries(writableGroups(env).map((g) => [g, POZYCJE_ZAPIS[g]])),
    grupy_odczyt: GRUPY_ODCZYT.map(hex2),
    limity: LIMITY_PANELU,
    pin_min: PIN_MIN,
    odstep_s: WRITE_LOCK_S,
  };
}

const fmt = (v, raw) => {
  if (v.type >= 0x20) return `opcja ${raw}`;
  const dec = v.flag & 0x03;
  return dec ? (raw / 10 ** dec).toFixed(dec) : String(raw);
};

async function handleWrite(request, env) {
  let body;
  try { body = await request.json(); } catch { return [400, { error: "zły format zapytania" }]; }
  const ps = await pinSource(env);
  const gate = await pinGate(env, ps, body.pin);
  if (gate) return gate;
  // PIN startowy (sekret) służy tylko do ustawienia własnego PIN-u, gdy serwer ma już pamięć KV
  if (ps.src === "sekret" && env.PANEL_KV)
    return [403, { error: "Najpierw ustaw własny PIN w panelu (Parametry → Zmień PIN). PIN startowy nie zmienia parametrów.", wymus_pin: true }];

  // którą pozycję zmieniamy: nowy panel podaje grupę, numer pozycji i identyfikator,
  // starszy - jedną z trzech nazw
  let grp, idx, pid;
  if (typeof body.param === "string" && body.grupa === undefined) {
    const st = STARE_NAZWY[body.param];
    if (!st) return [400, { error: "Ten parametr nie może być zmieniany z panelu." }];
    grp = 0x00; idx = st.idx; pid = st.pid;
  } else {
    const g = String(body.grupa ?? "").toLowerCase();
    if (!/^[0-9a-f]{2}$/.test(g)) return [400, { error: "Brak numeru grupy." }];
    grp = parseInt(g, 16); idx = Number(body.idx); pid = Number(body.pid);
  }
  const allowed = writableGroups(env);
  if (!GRUPY_ODCZYT.includes(grp) || !allowed.includes(hex2(grp)))
    return [403, { error: "Ta grupa parametrów jest w panelu tylko do odczytu." }];
  if (!Number.isInteger(idx) || idx < 0 || idx > 0x7f || !Number.isInteger(pid) || pid <= 0)
    return [400, { error: "Zły numer pozycji." }];
  if (pozycjaDoZapisu(grp, idx) !== pid)
    return [403, { error: "Ta pozycja jest w panelu tylko do odczytu." }];
  const value = Number(body.value);
  if (!Number.isInteger(value)) return [400, { error: "Wartość musi być liczbą całkowitą (surową, jak w pompie)." }];
  if (value < 0)
    return [400, { error: "Wartości ujemnych panel jeszcze nie zapisuje: aplikacja nigdy takiej nie wysłała, więc nie znamy potwierdzonego zapisu bajtów." }];
  if (await lockGet()) return [429, { error: `Poprzednia zmiana była przed chwilą. Poczekaj ${WRITE_LOCK_S} sekund.` }];

  const tok = await tuya(env, "GET", "/v1.0/token", { query: { grant_type: 1 } });
  if (!tok || !tok.success) return [502, { error: "Tuya token: " + (tok && tok.msg) }];
  const token = tok.result.access_token;

  // 1. świeży odczyt z pompy i kontrola, że pozycja jest tą, którą myślimy
  const before = await readGroup(env, token, grp);
  const cur = before.vals[idx];
  if (!cur || cur.pid !== pid)
    return [409, { error: "Pozycja w pompie nie zgadza się z oczekiwaną - zapis wstrzymany. Odśwież listę parametrów." }];
  const res = { grupa: hex2(grp), idx, pid, parametr: before.names[pid] || `#${pid.toString(16).padStart(4, "0")}`,
    dec: cur.type >= 0x20 ? 0 : cur.flag & 0x03, typ: cur.type, przed_raw: cur.raw, przed: fmt(cur, cur.raw) };
  if (cur.flag & 0x04) return [409, { error: "Pompa oznacza tę pozycję jako niedostępną w obecnej konfiguracji.", ...res }];
  if (cur.min >= cur.max) return [409, { error: "Pompa blokuje teraz zmianę tej pozycji (zakres min = max).", ...res }];
  if (value < cur.min || value > cur.max)
    return [400, { error: cur.type >= 0x20
      ? `Pompa nie dopuszcza teraz tej opcji (dozwolone numery opcji: ${cur.min} do ${cur.max}).`
      : `Pompa dopuszcza ${fmt(cur, cur.min)} do ${fmt(cur, cur.max)}.`, ...res }];
  const lim = LIMITY_PANELU[`${hex2(grp)}/${idx}`];
  if (lim && lim.pid === pid && (value < lim.min || value > lim.max))
    return [400, { error: `Dozwolony zakres w panelu: ${lim.min}-${lim.max} °C.`, ...res }];
  if (grp === 0x00 && idx === STARE_NAZWY.co.idx) {
    const tryb = before.vals[TRYB_CO.idx];
    if (!tryb || tryb.pid !== TRYB_CO.pid || tryb.raw !== 0)
      return [409, { error: "Zadaną CO można zmienić tylko w trybie ręcznym (na krzywej pompa liczy ją sama).", ...res }];
  }
  if (cur.raw === value) return [200, { ok: true, zmiana: false, ...res, po_raw: cur.raw, po: res.przed }];

  // 2. zapis (jedno polecenie) i krótka blokada
  await lockPut();
  const sess = crypto.getRandomValues(new Uint8Array(3));
  const p = writePayload(sess, grp, idx, value, allowed);
  const cmd = await tuya(env, "POST", `/v1.0/iot-03/devices/${env.TUYA_DEVICE_ID}/commands`,
    { token, body: { commands: [{ code: "param_cmd", value: toB64(p) }] } });
  res.wyslano = hex(p.slice(0, 11)).replace(/(..)(?=.)/g, "$1 ") + " … (244 B)";
  if (!cmd || !cmd.success) return [502, { error: "Chmura nie przyjęła polecenia: " + (cmd && cmd.msg), ...res }];

  // 3. odczyt kontrolny
  await sleep(3000);
  try {
    const after = await readGroup(env, token, grp);
    const now = after.vals[idx];
    res.po_raw = now ? now.raw : null;
    res.po = now ? fmt(now, now.raw) : "?";
    return [200, { ok: !!now && now.pid === pid && now.raw === value, zmiana: true, ...res }];
  } catch (e) {
    return [200, { ok: false, zmiana: true, ...res, po: "brak odczytu kontrolnego: " + (e.message || e) }];
  }
}

// ------------------------------------------------- historia odczytów z salonu
// Wspólna dla wszystkich przeglądarek panelu: jeden wpis "salon" w pamięci KV (PANEL_KV).
// Odczyt wpisuje się ręcznie w doradcy zadanej CO albo raz na godzinę dopisuje go czujnik (pole a: 1).
// Do pompy nic stąd nie idzie.
// Bez PIN-u (to tylko temperatury z pokoju), ale z dziennym limitem zapisów i kontrolą wartości.
const SALON_MAX = 1500;         // tyle odczytów trzymamy, starsze odpadają
const SALON_DZIENNIE = 100;     // tyle zmian na dobę (limit KV w darmowym planie: 1000 zapisów na dobę)
function salonEntry(e) {
  if (!e || typeof e !== "object") return null;
  const ts = Number(e.ts), room = Number(e.room);
  const now = Date.now();
  if (!Number.isFinite(ts) || ts < 1764547200000 || ts > now + 10 * 60 * 1000) return null;   // od 1.12.2025, nie z przyszłości
  if (!Number.isFinite(room) || room < 5 || room > 35) return null;
  const opt = (v, lo, hi) => (typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi) ? Math.round(v * 10) / 10 : null;
  return { ts: Math.round(ts), room: Math.round(room * 10) / 10, ta: opt(e.ta, -50, 50), set: opt(e.set, 10, 70) };
}
async function salonRead(env) {
  let rec = null;
  try { rec = await env.PANEL_KV.get("salon", "json"); } catch { rec = null; }
  if (!rec || !Array.isArray(rec.log)) rec = { log: [], dzien: "", n: 0 };
  return rec;
}
async function handleSalon(request, env) {
  if (!env.PANEL_KV)
    return [503, { error: "Wspólna historia wymaga pamięci KV podpiętej do serwera (powiązanie PANEL_KV w Cloudflare)." }];
  const rec = await salonRead(env);
  if (request.method === "GET") return [200, { log: rec.log }];
  let body;
  try { body = await request.json(); } catch { return [400, { error: "Zły format żądania." }]; }
  const dzien = new Date().toISOString().slice(0, 10);
  if (rec.dzien !== dzien) { rec.dzien = dzien; rec.n = 0; }
  if (rec.n >= SALON_DZIENNIE) return [429, { error: "Dzienny limit zmian historii wyczerpany. Spróbuj jutro." }];
  const byTs = new Map(rec.log.map(e => [e.ts, e]));
  let changed = false;
  if (Array.isArray(body && body.dodaj)) {
    if (body.dodaj.length > SALON_MAX) return [400, { error: "Za dużo odczytów naraz." }];
    for (const raw of body.dodaj) {
      const e = salonEntry(raw);
      if (!e) return [400, { error: "Odczyt poza zakresem (salon 5-35 °C, poprawna data)." }];
      if (!byTs.has(e.ts)) { byTs.set(e.ts, e); changed = true; }
    }
  } else if (body && Number.isFinite(Number(body.usun))) {
    changed = byTs.delete(Number(body.usun));
  } else {
    return [400, { error: "Podaj dodaj (lista odczytów) albo usun (czas odczytu)." }];
  }
  if (changed) {
    rec.log = [...byTs.values()].sort((a, b) => a.ts - b.ts).slice(-SALON_MAX);
    rec.n += 1;
    await env.PANEL_KV.put("salon", JSON.stringify(rec));
  }
  return [200, { log: rec.log }];
}

// ------------------------------------------------- czujniki temperatury na rurach
// Sterownik w domu wysyła co 5 minut POST /czujniki z nagłówkiem X-Klucz (sekret CZUJNIKI_KLUCZ).
// Treść: { "0x<adres czujnika>": temperatura albo null }. Panel czyta GET /czujniki.
// Pole "salon" to czujnik pokojowy Shelly BLU H&T Display ZB, który sterownik odbiera przez Bluetooth:
// { t: temperatura, rh: wilgotność, bat: bateria }. Ostatni odczyt jest w GET /czujniki, a raz na godzinę
// temperatura trafia do historii salonu.
// Miejsca przypisuje się do adresów w panelu (POST /czujniki-nazwy, z PIN-em).
// Do pompy nic stąd nie idzie, a sterownik nie dostaje żadnych poleceń.
const CZ_KLUCZ_MIN = 24;
const CZ_ODSTEP_MS = 4 * 60 * 1000;     // częstsze odczyty przyjmujemy bez zapisu (limit KV: 1000 zapisów na dobę)
const CZ_HISTORIA_MS = 24 * 3600 * 1000;
const CZ_MAX = 16;                      // tyle czujników najwyżej
const CZ_ADRES = /^0x[0-9a-f]{16}$/;
export const CZ_MIEJSCA = ["g1z", "g1p", "g2z", "g2p", "g3z", "g3p", "buf", "wyj", "cyr"];
async function kvJson(env, k, pusty) {
  const v = await env.PANEL_KV.get(k, "json");
  return v && typeof v === "object" ? v : pusty;
}
// 85,0 °C to wartość, którą DS18B20 podaje po włączeniu, zanim cokolwiek zmierzy
function czTemp(v) {
  return typeof v === "number" && Number.isFinite(v) && v >= -30 && v <= 110 && v !== 85 ? Math.round(v * 10) / 10 : null;
}
const CZ_SALON_CO_MS = 59 * 60 * 1000;  // co tyle temperatura z salonu trafia do wspólnej historii
function czSalon(s) {
  if (!s || typeof s !== "object") return null;
  const l = (v, lo, hi, d) => typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi ? Math.round(v * d) / d : null;
  const t = l(s.t, 5, 35, 10);
  return t === null ? null : { t, rh: l(s.rh, 0, 100, 1), bat: l(s.bat, 0, 100, 1) };
}
async function salonZCzujnika(env, ts, t) {
  // błąd odczytu przerywa zapis, żeby nie nadpisać historii pustą
  const rec = await kvJson(env, "salon", { log: [], dzien: "", n: 0 });
  rec.log = [...(Array.isArray(rec.log) ? rec.log : []), { ts, room: t, ta: null, set: null, a: 1 }].sort((a, b) => a.ts - b.ts).slice(-SALON_MAX);
  await env.PANEL_KV.put("salon", JSON.stringify(rec));
}
export async function czujnikiOdbierz(request, env, teraz = Date.now()) {
  const klucz = String(env.CZUJNIKI_KLUCZ || "");
  if (!env.PANEL_KV || klucz.length < CZ_KLUCZ_MIN) return [503, { error: "Odbiór czujników wyłączony: brak pamięci KV albo sekretu CZUJNIKI_KLUCZ." }];
  if (!sameText(await sha256Hex(request.headers.get("X-Klucz") || ""), await sha256Hex(klucz))) return [403, { error: "Zły klucz." }];
  const tekst = await request.text();
  if (tekst.length > 4096) return [413, { error: "Za długa wiadomość." }];
  let body;
  try { body = JSON.parse(tekst); } catch { return [400, { error: "Zły format." }]; }
  const nowe = Object.entries(body && typeof body === "object" && !Array.isArray(body) ? body : {}).filter(([a]) => CZ_ADRES.test(a));
  const salon = czSalon(body && body.salon);
  if ((!nowe.length && !salon) || nowe.length > CZ_MAX) return [400, { error: "Brak czujników albo za dużo." }];
  // błąd odczytu KV przerywa zapis, żeby nie nadpisać historii pustą
  const rec = await kvJson(env, "czujniki", { adr: [], log: [] });
  const ostatni = rec.log.at(-1);
  if (ostatni && teraz - ostatni[0] < CZ_ODSTEP_MS) return [200, { ok: true, zapisano: false }];
  // wiersz historii: [czas, temperatura czujnika 0, 1, ...] w kolejności listy adr
  const log = rec.log.filter((w) => teraz - w[0] < CZ_HISTORIA_MS);
  const wart = new Map(nowe.map(([a, v]) => [a, czTemp(v)]));
  const adr = rec.adr.filter((a, i) => wart.has(a) || log.some((w) => w[i + 1] != null));
  const wiersze = log.map((w) => [w[0], ...adr.map((a) => w[rec.adr.indexOf(a) + 1] ?? null)]);
  for (const a of wart.keys()) if (!adr.includes(a)) { adr.push(a); wiersze.forEach((w) => w.push(null)); }
  wiersze.push([teraz, ...adr.map((a) => wart.get(a) ?? null)]);
  const nowy = { adr, log: wiersze, salon: salon ? { ts: teraz, ...salon } : rec.salon || null, salonHist: rec.salonHist || 0 };
  const doHistorii = salon && teraz - nowy.salonHist >= CZ_SALON_CO_MS;
  if (doHistorii) nowy.salonHist = teraz;
  await env.PANEL_KV.put("czujniki", JSON.stringify(nowy));
  if (doHistorii) {
    // temperatury z rur są już zapisane, więc kłopot z historią salonu ich nie cofa
    try { await salonZCzujnika(env, teraz, salon.t); } catch (e) { console.log("salon z czujnika: " + (e && e.message)); }
  }
  return [200, { ok: true, zapisano: true }];
}
async function czujnikiDaj(env) {
  if (!env.PANEL_KV) return [503, { error: "Czujniki wymagają pamięci KV (powiązanie PANEL_KV w Cloudflare)." }];
  const [rec, nazwy] = await Promise.all([kvJson(env, "czujniki", { adr: [], log: [] }), kvJson(env, "czujniki-nazwy", {})]);
  return [200, { teraz: Date.now(), klucz: String(env.CZUJNIKI_KLUCZ || "").length >= CZ_KLUCZ_MIN, adr: rec.adr, log: rec.log, nazwy, salon: rec.salon || null }];
}
async function czujnikiNazwij(request, env) {
  if (!env.PANEL_KV) return [503, { error: "Czujniki wymagają pamięci KV (powiązanie PANEL_KV w Cloudflare)." }];
  let body;
  try { body = await request.json(); } catch { return [400, { error: "Zły format zapytania." }]; }
  const gate = await pinGate(env, await pinSource(env), body && body.pin);
  if (gate) return gate;
  const zmiany = Object.entries(body.nazwy && typeof body.nazwy === "object" ? body.nazwy : {});
  if (!zmiany.length || zmiany.length > CZ_MAX || zmiany.some(([a, m]) => !CZ_ADRES.test(a) || (m !== "" && !CZ_MIEJSCA.includes(m))))
    return [400, { error: "Zły adres albo miejsce czujnika." }];
  const nazwy = { ...(await kvJson(env, "czujniki-nazwy", {})) };
  for (const [a, m] of zmiany) { if (m === "") delete nazwy[a]; else nazwy[a] = m; }
  const uzyte = Object.values(nazwy);
  if (new Set(uzyte).size !== uzyte.length) return [409, { error: "Dwa czujniki mają to samo miejsce. Popraw wybór." }];
  await env.PANEL_KV.put("czujniki-nazwy", JSON.stringify(nazwy));
  return [200, { ok: true, nazwy }];
}

// ------------------------------------------------- pompa cyrkulacyjna ciepłej wody
// Gniazdko Wi-Fi w tym samym projekcie Tuya co pompa ciepła. Serwer zna tylko dwa polecenia: włącz i wyłącz.
// Harmonogram działa na zmianach: polecenie idzie raz, gdy plan przechodzi z „włączona” na „wyłączona” albo
// odwrotnie. Ręczne przełączenie (z panelu, aplikacji albo przyciskiem) trwa więc do najbliższej zmiany planu.
const CYRK_CRON = "*/5 * * * *";
const CYRK_CO_MS = 5 * 60 * 1000;              // odstęp między przebiegami zegara (CYRK_CRON)
const CYRK_KODY = ["switch_1", "switch"];      // tak Tuya nazywa przekaźnik gniazdka
const CYRK_MAX = 12;                           // tyle przedziałów na dobę
const CYRK_SPRAWDZ_MS = 29 * 60 * 1000;        // co tyle sprawdzamy stan, gdy nic się nie zmienia (co szósty przebieg zegara, 2 wywołania Tuya)
const CYRK_PROBY = 3;                          // po tylu nieudanych próbach pytamy rzadziej
const CYRK_PRZERWA_MS = 30 * 60 * 1000;
const cyrkId = (env) => {
  const id = String(env.TUYA_CYRK_ID || "").trim();
  return id && id !== String(env.TUYA_DEVICE_ID || "").trim() ? id : null;   // nigdy pompa ciepła
};

// "05:50-09:00, 14:00-23:30" -> [[350, 540], [840, 1410]] (minuty od północy); błąd opisuje, co poprawić
export function cyrkPrzedzialy(tekst) {
  const czesci = String(tekst ?? "").split(/[,;\n]/).map((x) => x.trim()).filter(Boolean);
  if (czesci.length > CYRK_MAX) throw new Error(`Najwyżej ${CYRK_MAX} przedziałów na dobę.`);
  const lista = czesci.map((c) => {
    const m = /^(\d{1,2}):(\d{2})\s*[-–]\s*(\d{1,2}):(\d{2})$/.exec(c);
    if (!m) throw new Error(`Nie rozumiem „${c.slice(0, 30)}”. Wpisz na przykład 06:00-09:00.`);
    const [a, b, d, e] = m.slice(1).map(Number);
    const od = a * 60 + b, doo = d * 60 + e;
    if (b > 59 || e > 59 || od >= 1440 || doo > 1440) throw new Error(`Zła godzina w „${c}”.`);
    if (od % 5 || doo % 5) throw new Error(`Minuty muszą być wielokrotnością 5 („${c}”).`);
    if (od >= doo) throw new Error(`Koniec musi być po początku („${c}”). Przez północ wpisz dwa przedziały.`);
    return [od, doo];
  }).sort((x, y) => x[0] - y[0]);
  for (let i = 1; i < lista.length; i++) if (lista[i][0] < lista[i - 1][1]) throw new Error("Przedziały nachodzą na siebie.");
  return lista;
}
// Czy według planu cyrkulacja ma teraz działać (czas polski, sobota i niedziela mają osobną listę).
export function cyrkWedlugPlanu(plan, teraz) {
  const cz = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Warsaw", weekday: "short",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(teraz)).map((x) => [x.type, x.value]));
  const min = Number(cz.hour) * 60 + Number(cz.minute);
  return (["Sat", "Sun"].includes(cz.weekday) ? plan.wolne : plan.robocze).some(([a, b]) => min >= a && min < b);
}

async function cyrkToken(env) {
  const tok = await tuya(env, "GET", "/v1.0/token", { query: { grant_type: 1 } });
  if (!tok || !tok.success) throw new Error("Chmura Tuya odmówiła dostępu: " + (tok && tok.msg));
  return tok.result.access_token;
}
async function cyrkOdczyt(env, token) {
  const r = await tuya(env, "GET", `/v1.0/devices/${cyrkId(env)}`, { token });
  if (!r || !r.success || !r.result) throw new Error("Chmura Tuya nie widzi gniazdka: " + (r && r.msg));
  if (r.result.online === false) throw new Error("Gniazdko jest bez zasilania albo bez Wi-Fi.");
  const dp = (r.result.status || []).find((x) => CYRK_KODY.includes(x.code) && typeof x.value === "boolean");
  if (!dp) throw new Error("To urządzenie nie wygląda na gniazdko (brak przełącznika).");
  return { kod: dp.code, wl: dp.value };
}
// Przełącza i sprawdza wynik. Zwraca stan potwierdzony przez gniazdko.
async function cyrkPrzelacz(env, wl) {
  const token = await cyrkToken(env);
  const przed = await cyrkOdczyt(env, token);
  if (przed.wl === wl) return wl;
  const cmd = await tuya(env, "POST", `/v1.0/iot-03/devices/${cyrkId(env)}/commands`,
    { token, body: { commands: [{ code: przed.kod, value: wl }] } });
  if (!cmd || !cmd.success) throw new Error("Chmura Tuya nie przyjęła polecenia: " + (cmd && cmd.msg));
  for (let n = 0; n < 2; n++) {
    await sleep(1500);
    if ((await cyrkOdczyt(env, token)).wl === wl) return wl;
  }
  throw new Error("Gniazdko nie potwierdziło przełączenia.");
}
const cyrkPlanDaj = (env) => kvJson(env, "cyrk-plan", { wl: false, robocze: [], wolne: [] });

// Stan cyrkulacji: co ostatnio potwierdziło gniazdko (wl, t) i co wtedy mówił plan. Leży w pamięci KV,
// a gdy serwer ma bazę D1 (powiązanie PANEL_DB), także w niej; obowiązuje nowszy zapis (pole zap).
// Pamięć KV ma dzienny limit zapisów i bywa spóźniona o minutę. Gdyby była jedynym miejscem, awaria jej
// zapisu cofałaby serwer do stanu sprzed zmiany: inne urządzenia widziałyby „pracuje” po wyłączeniu,
// a zegar powtarzałby zmianę planu, którą już wykonał.
const CYRK_SQL_TABELA = "CREATE TABLE IF NOT EXISTS cyrk_stan (id INTEGER PRIMARY KEY CHECK (id = 1), zap INTEGER NOT NULL, stan TEXT NOT NULL)";
const CYRK_SQL_CZYTAJ = "SELECT stan FROM cyrk_stan WHERE id = 1";
// starszy zapis (wolniejsze zapytanie, które zaczęło się wcześniej) nie zastępuje nowszego
const CYRK_SQL_ZAPISZ = "INSERT INTO cyrk_stan (id, zap, stan) VALUES (1, ?, ?) ON CONFLICT (id) DO UPDATE SET zap = excluded.zap, stan = excluded.stan WHERE excluded.zap >= cyrk_stan.zap";
const cyrkTabele = new WeakSet();
async function cyrkBaza(env) {
  const db = env.PANEL_DB;
  if (!cyrkTabele.has(db)) { await db.prepare(CYRK_SQL_TABELA).run(); cyrkTabele.add(db); }
  return db;
}
// Stan potwierdzony przez gniazdko, którego ta kopia serwera nie zdołała nigdzie zapisać. Inne kopie serwera
// go nie znają, więc to tylko doraźna pomoc - trwałym drugim miejscem jest baza.
const cyrkNiezapisane = new WeakMap();         // PANEL_KV -> stan
const cyrkZap = (st) => st.zap || Math.max(st.t || 0, (st.blad && st.blad.t) || 0);   // stany sprzed tej zmiany nie mają pola zap
const cyrkBezDopisku = ({ niezapisany, ...st }) => st;
const cyrkTxt = (e) => String(e && e.message || e);
async function cyrkStanDaj(env) {
  const [db, kv] = await Promise.allSettled([
    env.PANEL_DB ? cyrkBaza(env).then((b) => b.prepare(CYRK_SQL_CZYTAJ).first()).then((w) => (w ? JSON.parse(w.stan) : {})) : {},
    kvJson(env, "cyrk-stan", {}),
  ]);
  if (kv.status === "rejected" && (db.status === "rejected" || !env.PANEL_DB)) throw kv.reason;
  for (const [co, w] of [["baza", db], ["pamięć KV", kv]]) if (w.status === "rejected") console.log("stan cyrkulacji, " + co + ": " + cyrkTxt(w.reason));
  // przy równych zapisach wygrywa baza: nie oddaje starych danych
  const st = [db, kv].filter((w) => w.status === "fulfilled" && w.value && typeof w.value === "object")
    .map((w) => w.value).reduce((a, b) => (cyrkZap(b) > cyrkZap(a) ? b : a), {});
  const nz = cyrkNiezapisane.get(env.PANEL_KV);
  if (!nz) return st;
  if (cyrkZap(nz) > cyrkZap(st)) return { ...nz, niezapisany: true };
  cyrkNiezapisane.delete(env.PANEL_KV);        // inna kopia serwera zapisała już coś nowszego
  return st;
}
// Zapisuje stan wszędzie, gdzie się da. Wystarczy jedno miejsce; dopiero gdy żadne nie przyjmie zapisu, jest błąd.
async function cyrkStanZapisz(env, st, teraz) {
  const txt = JSON.stringify({ ...cyrkBezDopisku(st), zap: teraz });
  const wyniki = await Promise.allSettled([
    (async () => env.PANEL_KV.put("cyrk-stan", txt))(),
    ...(env.PANEL_DB ? [cyrkBaza(env).then((b) => b.prepare(CYRK_SQL_ZAPISZ).bind(teraz, txt).run())] : []),
  ]);
  const bledy = wyniki.filter((w) => w.status === "rejected").map((w) => cyrkTxt(w.reason));
  if (bledy.length === wyniki.length) throw new Error(bledy.join("; "));
  if (bledy.length) console.log("stan cyrkulacji zapisany tylko w jednym miejscu: " + bledy.join("; "));
  const nz = cyrkNiezapisane.get(env.PANEL_KV);
  if (nz && cyrkZap(nz) <= teraz) cyrkNiezapisane.delete(env.PANEL_KV);
}
// Zapis stanu, który gniazdko właśnie potwierdziło. Nieudany zapis nie cofa przełączenia, więc nie jest
// wyjątkiem: wraca opis błędu, a stan zostaje w pamięci tej kopii serwera.
async function cyrkStanPotwierdzony(env, st, teraz, proby = 1) {
  let blad = null;
  for (let n = 0; n < proby; n++) {
    try { await cyrkStanZapisz(env, st, teraz); return null; }
    catch (e) { blad = cyrkTxt(e); if (n + 1 < proby) await sleep(500); }
  }
  cyrkNiezapisane.set(env.PANEL_KV, { ...cyrkBezDopisku(st), zap: teraz });
  return blad;
}
const cyrkOpis = (env, plan, st, teraz) => ({
  teraz, polaczona: !!cyrkId(env), wl: st.wl ?? null, t: st.t ?? null, zrodlo: st.zrodlo ?? null,
  blad: st.blad ?? null, harmonogram: !!plan.wl, ...(st.niezapisany ? { niezapisany: true } : {}),
});

// Kiedy harmonogram przestawi pompę na stan inny niż wl: { za: ile dni, min: minuta doby, wl } albo null.
export function cyrkNastepna(plan, wl, teraz) {
  if (!plan.wl || typeof wl !== "boolean") return null;
  const cz = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Warsaw", weekday: "short",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(teraz)).map((x) => [x.type, x.value]));
  const dzis = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(cz.weekday);
  const min = Number(cz.hour) * 60 + Number(cz.minute);
  const lista = (d) => ((dzis + d + 7) % 7 >= 5 ? plan.wolne : plan.robocze);
  const praca = (d, m) => lista(d).some(([a, b]) => m >= a && m < b);
  for (let d = 0; d <= 7; d++) {
    const granice = [0, ...lista(d).flat()].filter((m) => m < 1440 && (d > 0 || m > min)).sort((a, b) => a - b);
    for (const m of granice) if (praca(d, m) !== wl && (m ? praca(d, m - 1) : praca(d - 1, 1439)) === wl) return { za: d, min: m, wl: !wl };
  }
  return null;
}

// Klucz urządzenia: losowe 256 bitów. W pamięci KV leży tylko jego skrót i znak PIN-u, z którym powstał.
const CYRK_KLUCZ_S = 366 * 24 * 3600;
const cyrkZnakPinu = async (env, ps, klucz) => ps.src === "panel" ? "panel:" + ps.rec.salt
  : ps.src === "sekret" ? "sekret:" + await sha256Hex(klucz + "|" + env.PANEL_PIN) : null;
const cyrkMiejsceKlucza = async (klucz) => "cyrk-klucz:" + await sha256Hex(klucz);
async function cyrkNowyKlucz(env, ps) {
  const klucz = hex(crypto.getRandomValues(new Uint8Array(32)));
  await env.PANEL_KV.put(await cyrkMiejsceKlucza(klucz), JSON.stringify({ pin: await cyrkZnakPinu(env, ps, klucz) }), { expirationTtl: CYRK_KLUCZ_S });
  return klucz;
}
async function cyrkKluczOk(env, ps, klucz) {
  if (!/^[0-9a-f]{64}$/.test(klucz)) return false;
  const rec = await kvJson(env, await cyrkMiejsceKlucza(klucz), {}), znak = await cyrkZnakPinu(env, ps, klucz);
  return !!znak && rec.pin === znak;
}

// Drugi Cron Trigger (co 5 minut). Tuya jest pytana tylko przy zmianie planu i raz na pół godziny.
export async function cyrkulacjaCron(env, teraz = Date.now()) {
  if (!env.PANEL_KV || !cyrkId(env)) return "niepodłączona";
  const [plan, zPamieci] = await Promise.all([cyrkPlanDaj(env), cyrkStanDaj(env)]);
  const st = cyrkBezDopisku(zPamieci);
  const ma = plan.wl ? cyrkWedlugPlanu(plan, teraz) : null;
  if (ma === null && st.plan != null) st.plan = null;   // po ponownym włączeniu plan ruszy od razu
  // Zmianę planu widać na dwa sposoby. Zwykle mówi o niej pamięć: zapisany stan pochodzi sprzed zmiany.
  // Pamięć, której nie da się zapisać, mówiłaby to samo przy każdym przebiegu i zegar co 5 minut cofałby
  // ręczne „Wyłącz”. Dlatego liczy się też sam plan: czy jego granica minęła od poprzedniego przebiegu.
  const wgPamieci = ma !== null && ma !== st.plan;
  const granica = ma !== null && cyrkWedlugPlanu(plan, teraz - CYRK_CO_MS) !== ma;
  // stan zapisany po granicy z nową wartością planu: tę zmianę ktoś już obsłużył (zegar albo ręczne przełączenie)
  const obsluzona = cyrkZap(st) > teraz - CYRK_CO_MS;
  const zmiana = wgPamieci || (granica && !obsluzona);
  if (!zmiana && st.t && teraz - st.t < CYRK_SPRAWDZ_MS) return "bez zmian";
  if (st.blad && st.blad.n >= CYRK_PROBY && teraz - st.blad.t < CYRK_PRZERWA_MS) return "czekam po błędach";
  if (zmiana && !granica) {
    // Zaległa zmiana: po awarii gniazdka, po nowym planie, po pominiętym przebiegu - albo pamięć, która
    // przestała zapisywać i trzyma stan sprzed wielu godzin. Najpierw próba zapisu: bez działającej pamięci
    // zegar nie będzie wiedział, że już przełączył, więc poza granicą planu niczego nie rusza.
    try { await cyrkStanZapisz(env, st, teraz); }
    catch (e) { return "pamięć serwera nie zapisuje (" + cyrkTxt(e) + "): przełączam tylko na granicach planu"; }
  }
  try {
    if (zmiana) {
      const wl = await cyrkPrzelacz(env, ma);
      const blad = await cyrkStanPotwierdzony(env, { plan: ma, wl, t: teraz, zrodlo: "harmonogram", blad: null }, teraz);
      return (ma ? "włączona" : "wyłączona") + (blad ? ", stan niezapisany: " + blad : "");
    }
    const { wl } = await cyrkOdczyt(env, await cyrkToken(env));
    const blad = await cyrkStanPotwierdzony(env, { ...st, wl, t: teraz, zrodlo: wl === st.wl ? st.zrodlo : "gniazdko", blad: null }, teraz);
    return "sprawdzona" + (blad ? ", stan niezapisany: " + blad : "");
  } catch (e) {
    const txt = cyrkTxt(e);
    try { await cyrkStanZapisz(env, { ...st, blad: { t: teraz, n: ((st.blad && st.blad.n) || 0) + 1, txt } }, teraz); }
    catch (z) { console.log("stan cyrkulacji: " + cyrkTxt(z)); }   // błąd gniazdka jest ważniejszy niż to, że nie dało się go zapisać
    return "błąd: " + txt;
  }
}

async function handleCyrkulacja(request, env, teraz = Date.now()) {
  if (!env.PANEL_KV) return [503, { error: "Cyrkulacja wymaga pamięci KV (powiązanie PANEL_KV w Cloudflare)." }];
  if (request.method === "GET") {
    const [plan, st] = await Promise.all([cyrkPlanDaj(env), cyrkStanDaj(env)]);
    return [200, cyrkOpis(env, plan, st, teraz)];   // godziny planu dopiero po podaniu PIN-u
  }
  let body;
  try { body = await request.json(); } catch { return [400, { error: "Zły format zapytania." }]; }
  if (!body || typeof body !== "object") return [400, { error: "Zły format zapytania." }];
  const ps = await pinSource(env);
  const zKluczem = body.klucz !== undefined;
  if (zKluczem) {
    // klucz urządzenia otwiera tylko te cztery czynności; godziny planu i wszystko inne wymaga PIN-u
    if (!["stan", "wlacz", "wylacz", "zapomnij"].includes(body.akcja)) return [403, { error: "Do tej czynności potrzebny jest PIN." }];
    if (!(await cyrkKluczOk(env, ps, String(body.klucz)))) return [401, { error: "To urządzenie nie jest zapamiętane. Wpisz PIN." }];
  } else {
    const gate = await pinGate(env, ps, body.pin);
    if (gate) return gate;
  }
  if (zKluczem && body.akcja === "zapomnij") {
    await env.PANEL_KV.delete(await cyrkMiejsceKlucza(String(body.klucz)));
    return [200, { ok: true }];
  }
  const [plan, st] = await Promise.all([cyrkPlanDaj(env), cyrkStanDaj(env)]);
  const zeZmiana = (p, s) => ({ ...cyrkOpis(env, p, s, teraz), nastepna: cyrkNastepna(p, s.wl, teraz) });
  const zGodzinami = (p, s) => ({ ...zeZmiana(p, s), robocze: p.robocze, wolne: p.wolne });
  if (zKluczem && body.akcja === "stan") return [200, zeZmiana(plan, st)];
  if (body.akcja === "pokaz") return [200, zGodzinami(plan, st)];
  if (body.akcja === "harmonogram") {
    let nowy;
    try { nowy = { wl: body.wl === true, robocze: cyrkPrzedzialy(body.robocze), wolne: cyrkPrzedzialy(body.wolne) }; }
    catch (e) { return [400, { error: e.message }]; }
    if (nowy.wl && !nowy.robocze.length && !nowy.wolne.length) return [400, { error: "Wpisz co najmniej jeden przedział." }];
    await env.PANEL_KV.put("cyrk-plan", JSON.stringify(nowy));
    return [200, zGodzinami(nowy, st)];
  }
  if (body.akcja !== "wlacz" && body.akcja !== "wylacz") return [400, { error: "Nieznana czynność." }];
  if (!cyrkId(env)) return [503, { error: "Gniazdko nie jest jeszcze podłączone do serwera (zmienna TUYA_CYRK_ID)." }];
  // klucz wraca także wtedy, gdy gniazdko nie odpowie: PIN był dobry, więc nie trzeba go wpisywać drugi raz
  let klucz = {};
  if (!zKluczem && body.zapamietaj === true) {
    // gdy klucza nie da się zapisać, urządzenie po prostu nie zostaje zapamiętane; przełączenie od tego nie zależy
    try { klucz = { klucz: await cyrkNowyKlucz(env, ps) }; } catch (e) { console.log("klucz urządzenia: " + cyrkTxt(e)); }
  }
  let wl;
  try { wl = await cyrkPrzelacz(env, body.akcja === "wlacz"); }
  catch (e) { return [502, { error: String(e && e.message || e), ...klucz }]; }
  // Od tej chwili gniazdko jest przełączone i potwierdzone. Ręczna zmiana trwa do następnej zmiany planu.
  // Zapisujemy, co plan mówi teraz, bo stan z pamięci KV może być sprzed minuty i zegar powtórzyłby
  // poprzednią zmianę.
  const nowy = { ...cyrkBezDopisku(st), plan: plan.wl ? cyrkWedlugPlanu(plan, teraz) : null, wl, t: teraz, zrodlo: "panel", blad: null };
  // Nieudany zapis stanu nie cofa przełączenia, więc nie może wyglądać jak nieudane przełączenie:
  // odpowiedź podaje stan z gniazdka i osobno mówi, że pamięć serwera została przy starym.
  const bladZapisu = await cyrkStanPotwierdzony(env, nowy, teraz, 2);
  return [200, { ...(zKluczem ? zeZmiana : zGodzinami)(plan, nowy), ...klucz,
    ...(bladZapisu ? { niezapisany: true, blad_zapisu: bladZapisu } : {}) }];
}

// ------------------------------------------------------------ limit odczytów na żywo
// Limit jest przybliżony: pamięć KV nie liczy niepodzielnie, więc odczyty z kilku miejsc świata
// naraz mogą go przekroczyć. Chroni pakiet Tuya przed zwykłym nadużyciem, nie jest zabezpieczeniem.
const LIMIT_NA_ZYWO_DOMYSLNY = 300;   // wywołania Tuya na dobę; jeden odczyt zużywa od 5 do 33
const REZERWA_ODCZYTU = 33;           // tyle rezerwujemy przed odczytem, potem poprawiamy na prawdziwą liczbę
const ODCZYT_MAX_MS = 60000;
let odczytOd = 0;                     // początek trwającego odczytu (0 = żaden nie trwa)
let ostatniOdczyt = null;             // { t, body } ostatniego udanego odczytu w tej kopii serwera

// Drugie zapytanie w trakcie odczytu czeka na jego wynik, zamiast pytać pompę jeszcze raz.
async function poczekajNaOdczyt() {
  const od = odczytOd;
  while (odczytOd === od && Date.now() - od < ODCZYT_MAX_MS) await sleep(500);
  return ostatniOdczyt && ostatniOdczyt.t >= od ? ostatniOdczyt.body : null;
}
const kluczDnia = () => "zywo-" + new Date().toISOString().slice(0, 10);
export function limitNaZywo(env) {
  const v = Number(env.LIMIT_NA_ZYWO);
  return env.LIMIT_NA_ZYWO != null && String(env.LIMIT_NA_ZYWO).trim() !== "" && Number.isFinite(v) && v >= 0 ? v : LIMIT_NA_ZYWO_DOMYSLNY;
}

// ------------------------------------------------------------------ strażnik danych
const STRAZNIK_MIN = 60;              // tyle minut bez danych uruchamia alarm
const STRAZNIK_PRZYPOMNIJ_H = 24;
const STRAZNIK_POWROT_H = 2;          // tyle dane muszą przychodzić bez przerwy, żeby odwołać alarm
const LATEST_RAW = `https://raw.githubusercontent.com/${GH_REPO}/main/data/latest.json`;

async function telegram(env, text) {
  // Adres zawiera token, więc błąd połączenia opisujemy sami, żeby token nie trafił do logów.
  let r;
  try {
    r = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/sendMessage`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT, text }),
    });
  } catch { throw new Error("Telegram: brak połączenia"); }
  if (!r.ok) throw new Error("Telegram: odpowiedź " + r.status);
}

export async function straznik(env, teraz = Date.now()) {
  if (!env.TELEGRAM_TOKEN || !env.TELEGRAM_CHAT) return "brak sekretów Telegram";
  if (!env.PANEL_KV) return "brak pamięci PANEL_KV";
  const r = await fetch(LATEST_RAW + "?t=" + teraz, { headers: { "User-Agent": "pompa-rotenso-cron" } });
  if (!r.ok) return "nie wiadomo: GitHub odpowiedział " + r.status;   // awaria GitHuba to nie awaria pompy
  let d;
  try { d = await r.json(); } catch { return "nie wiadomo: nieczytelny latest.json"; }
  // Liczy się tylko odczyt, na który pompa odpowiedziała. Sam data_time nie wystarcza: chmura Tuya
  // oddaje zapamiętane wartości także wtedy, gdy pompa jest wyłączona.
  const pompa = Date.parse((d && (d.fresh_time || (d.fresh ? d.data_time : null))) || "");
  const zapis = Date.parse((d && d.timestamp) || "");   // kiedy logger ostatnio pracował
  const loggerStoi = Number.isFinite(zapis) && teraz - zapis > STRAZNIK_MIN * 60000;
  const ost = Number.isFinite(pompa) ? pompa : loggerStoi ? zapis : NaN;
  if (!Number.isFinite(ost)) return "nie wiadomo: brak potwierdzonego odczytu w latest.json";

  const stan = (await env.PANEL_KV.get("straznik", "json")) || {};
  const zapisz = (nowy) => env.PANEL_KV.put("straznik", JSON.stringify(nowy));
  const min = Math.floor((teraz - ost) / 60000);
  const godz = (ms) => new Date(ms).toLocaleString("pl-PL",
    { timeZone: "Europe/Warsaw", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });

  if (min > STRAZNIK_MIN) {
    if (stan.alarm && teraz - stan.wyslano < STRAZNIK_PRZYPOMNIJ_H * 3600000) {
      if (stan.dobreOd) await zapisz({ ...stan, dobreOd: undefined });   // dane znowu ustały
      return "alarm już wysłany";
    }
    const powod = loggerStoi
      ? "Zapis automatyczny nie działa. Sprawdź Actions w repozytorium na GitHubie."
      : "Zapis automatyczny działa, ale pompa nie odpowiada. Sprawdź jej zasilanie i Wi-Fi oraz limit Tuya.";
    await telegram(env, `Pompa Rotenso: brak nowych danych od ${godz(ost)} (${min} min). ${powod}`);
    await zapisz({ alarm: true, od: stan.alarm ? stan.od : ost, wyslano: teraz });
    return "alarm wysłany";
  }
  if (stan.alarm) {
    // jeden odczyt to jeszcze nie powrót: inaczej przy rzadkich zapisach alarm i odwołanie szłyby na zmianę
    if (!stan.dobreOd) await zapisz({ ...stan, dobreOd: teraz });
    if (teraz - (stan.dobreOd || teraz) < STRAZNIK_POWROT_H * 3600000) return "dane wracają, czekam na potwierdzenie";
    await telegram(env, `Pompa Rotenso: dane znowu przychodzą, ostatnie z ${godz(ost)}. Brakowało ich od ${godz(stan.od)}.`);
    await zapisz({ alarm: false });
    return "powrót danych";
  }
  if (stan.alarm === undefined) {
    await telegram(env, `Pompa Rotenso: strażnik działa. Napiszę, gdy przez ${STRAZNIK_MIN} minut nie będzie nowych danych.`);
    await zapisz({ alarm: false });
    return "powitanie wysłane";
  }
  return "dane świeże";
}

async function uruchomLogger(env) {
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
    const sciezka = new URL(request.url).pathname;
    // sterownik czujników nie jest przeglądarką: zamiast adresu strony ma klucz
    if (sciezka === "/czujniki" && request.method === "POST") {
      let w;
      try { w = await czujnikiOdbierz(request, env); }
      catch (e) { console.log("czujniki: " + (e && e.message)); w = [502, { error: "Nie zapisano." }]; }
      return new Response(JSON.stringify(w[1]), { status: w[0], headers: { "content-type": "application/json" } });
    }
    if (origin !== allowed)
      return new Response(JSON.stringify({ error: "forbidden" }), { status: 403, headers: { "content-type": "application/json" } });
    const path = sciezka;
    const json = (status, data) => new Response(JSON.stringify(data),
      { status, headers: { "content-type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...cors(env, origin) } });

    // wspólna historia odczytów z salonu (pamięć KV, do pompy nic nie idzie)
    if (path === "/salon" && (request.method === "GET" || request.method === "POST")) {
      try {
        const [status, data] = await handleSalon(request, env);
        return json(status, data);
      } catch (e) {
        return json(502, { error: String(e && e.message || e) });
      }
    }

    // temperatury z czujników i ich miejsca (pamięć KV, do pompy nic nie idzie)
    if ((path === "/czujniki" && request.method === "GET") || (path === "/czujniki-nazwy" && request.method === "POST")) {
      try {
        const [status, data] = path === "/czujniki" ? await czujnikiDaj(env) : await czujnikiNazwij(request, env);
        return json(status, data);
      } catch (e) {
        return json(502, { error: String(e && e.message || e) });
      }
    }

    // pompa cyrkulacyjna (gniazdko): stan, przełączanie i harmonogram; zmiany z PIN-em
    if (path === "/cyrkulacja" && (request.method === "GET" || request.method === "POST")) {
      try {
        const [status, data] = await handleCyrkulacja(request, env);
        return json(status, data);
      } catch (e) {
        return json(502, { error: String(e && e.message || e) });
      }
    }

    // zmiana parametru albo PIN-u (zawsze z PIN-em)
    if (request.method === "POST" && (path === "/zapis" || path === "/pin")) {
      try {
        const [status, data] = path === "/pin" ? await handlePinChange(request, env) : await handleWrite(request, env);
        return json(status, data);
      } catch (e) {
        return json(502, { error: String(e && e.message || e) });
      }
    }
    if (request.method !== "GET") return json(405, { error: "method" });

    // co serwer pozwala zmieniać (bez pytania pompy)
    if (path === "/zapis-info") {
      try { return json(200, await writeInfo(env)); } catch (e) { return json(502, { error: String(e && e.message || e) }); }
    }

    // pamięć podręczna 20 s - kilka otwarć panelu naraz nie zasypuje pompy zapytaniami
    const cache = caches.default;
    const cacheKey = new Request(new URL("/live", request.url).toString());
    const hit = await cache.match(cacheKey);
    if (hit) {
      const r = new Response(hit.body, hit);
      for (const [k, v] of Object.entries(cors(env, origin))) r.headers.set(k, v);
      return r;
    }
    const odpowiedz = (body) => new Response(body,
      { headers: { "content-type": "application/json; charset=utf-8", ...cors(env, origin) } });
    if (odczytOd && Date.now() - odczytOd < ODCZYT_MAX_MS) {
      const body = await poczekajNaOdczyt();
      return body ? odpowiedz(body) : json(502, { error: "Odczyt na żywo się nie udał." });
    }
    const start = odczytOd = Date.now();
    const licznikTuya = { n: 0 };
    let klucz = null;            // ustawiony, gdy rezerwa jest już zapisana
    try {
      // dzienny limit wywołań Tuya z odczytów na żywo; logger ma własne wywołania i działa dalej
      const k = kluczDnia();
      try {
        const zuzyte = await numGet(env, k);
        if (zuzyte >= limitNaZywo(env))
          return json(429, { error: "Dzienny limit odczytów na żywo wykorzystany.", limit: true });
        await numPut(env, k, zuzyte + REZERWA_ODCZYTU, 2 * 86400);
        klucz = k;
      } catch (e) { console.log("licznik odczytów: " + (e && e.message)); }   // bez licznika nie blokujemy odczytu
      const body = JSON.stringify(await liveReading({ ...env, licznikTuya }));
      ostatniOdczyt = { t: Date.now(), body };
      ctx.waitUntil(cache.put(cacheKey, new Response(body, {
        headers: { "content-type": "application/json", "Cache-Control": `max-age=${CACHE_SECONDS}` },
      })));
      return odpowiedz(body);
    } catch (e) {
      return json(502, { error: String(e && e.message || e) });
    } finally {
      if (odczytOd === start) odczytOd = 0;
      // rezerwę zamieniamy na prawdziwą liczbę; nieudane odczyty też zużywają pakiet
      if (klucz) ctx.waitUntil((async () => {
        await numPut(env, klucz, Math.max(0, (await numGet(env, klucz)) - REZERWA_ODCZYTU + licznikTuya.n), 2 * 86400);
      })().catch((e) => console.log("licznik odczytów: " + (e && e.message))));
    }
  },

  // Cron Trigger co 15 minut uruchamia logger w GitHub Actions, a drugi, co 5 minut, prowadzi cyrkulację.
  async scheduled(controller, env, ctx) {
    if (controller && controller.cron === CYRK_CRON) {
      console.log("Cyrkulacja: " + await cyrkulacjaCron(env));
      return;
    }
    // Strażnik i logger są niezależne: błąd jednego nie zatrzymuje drugiego.
    const [str, log] = await Promise.allSettled([straznik(env), uruchomLogger(env)]);
    console.log("Strażnik: " + (str.status === "fulfilled" ? str.value : "błąd: " + (str.reason && str.reason.message)));
    if (log.status === "rejected") throw log.reason;
  },
};
