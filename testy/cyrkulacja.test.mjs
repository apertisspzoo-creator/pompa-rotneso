// Testy pompy cyrkulacyjnej (gniazdko): bez sieci, chmura Tuya i pamięć KV podstawione.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import worker, { cyrkPrzedzialy, cyrkWedlugPlanu, cyrkNastepna, cyrkulacjaCron } from "../server/worker.js";

const PANEL = "https://apertisspzoo-creator.github.io", PIN = "pin-testowy";
const T = (s) => Date.parse(s + "+01:00");           // czas polski zimą
let env, m, gniazdko, polecenia, wywolania;
beforeEach(() => {
  m = new Map(); polecenia = []; wywolania = 0;
  gniazdko = { online: true, wl: false, glucha: false };
  globalThis.setTimeout = ((org) => (f) => org(f, 0))(globalThis.__st ||= globalThis.setTimeout);
  globalThis.fetch = async (u, o) => {
    const p = new URL(u).pathname; wywolania++;
    if (p === "/v1.0/token") return Response.json({ success: true, result: { access_token: "t" } });
    if (p === "/v1.0/devices/gniazdko") return Response.json({ success: true, result: { online: gniazdko.online,
      status: [{ code: "countdown_1", value: 0 }, { code: "switch_1", value: gniazdko.wl }] } });
    if (p === "/v1.0/iot-03/devices/gniazdko/commands") {
      const c = JSON.parse(o.body).commands; polecenia.push(c);
      if (!gniazdko.glucha) gniazdko.wl = c[0].value;
      return Response.json({ success: true, result: true });
    }
    throw new Error("niedozwolony adres: " + p);
  };
  env = { TUYA_ACCESS_ID: "a", TUYA_ACCESS_SECRET: "b", TUYA_DEVICE_ID: "pompa", TUYA_CYRK_ID: "gniazdko", PANEL_PIN: PIN,
    PANEL_KV: { async get(k, t) { const v = m.get(k) ?? null; return v && t === "json" ? JSON.parse(v) : v; }, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); } } };
});
const zap = (method, body, origin = PANEL) => worker.fetch(new Request("https://s/cyrkulacja",
  { method, headers: { Origin: origin }, body: body && JSON.stringify(body) }), env, {});
const plan = (robocze, wolne = "", wl = true) => zap("POST", { pin: PIN, akcja: "harmonogram", wl, robocze, wolne });

test("cyrkulacja: godziny z tekstu", () => {
  assert.deepEqual(cyrkPrzedzialy("14:00-23:30, 5:50 – 09:00"), [[350, 540], [840, 1410]]);
  assert.deepEqual(cyrkPrzedzialy("22:00-24:00"), [[1320, 1440]]);
  assert.deepEqual(cyrkPrzedzialy(""), []);
  for (const zle of ["6-9", "09:00-08:00", "06:02-07:00", "06:00-25:00", "06:70-08:00", "06:00-08:00,07:55-09:00"])
    assert.throws(() => cyrkPrzedzialy(zle), Error, zle);
});
test("cyrkulacja: plan liczy się w czasie polskim, weekend osobno, także latem", () => {
  const p = { robocze: [[360, 540]], wolne: [[480, 660]] };
  assert.equal(cyrkWedlugPlanu(p, T("2026-12-29T05:59")), false);   // wtorek
  assert.equal(cyrkWedlugPlanu(p, T("2026-12-29T06:00")), true);
  assert.equal(cyrkWedlugPlanu(p, T("2026-12-29T09:00")), false);
  assert.equal(cyrkWedlugPlanu(p, T("2027-01-02T06:00")), false);   // sobota
  assert.equal(cyrkWedlugPlanu(p, T("2027-01-02T08:00")), true);
  assert.equal(cyrkWedlugPlanu(p, Date.parse("2027-07-06T04:00:00Z")), true);   // 6:00 czasu letniego
});
test("cyrkulacja: przełączanie tylko z PIN-em i z naszej strony, bez wysyłki przy zgodnym stanie", async () => {
  assert.equal((await zap("POST", { pin: "zły-pin-1", akcja: "wlacz" })).status, 403);
  assert.equal((await zap("POST", { pin: PIN, akcja: "wlacz" }, "https://obca.pl")).status, 403);
  assert.equal(wywolania, 0);
  const d = await (await zap("POST", { pin: PIN, akcja: "wlacz" })).json();
  assert.deepEqual([d.wl, d.zrodlo], [true, "panel"]);
  assert.deepEqual(polecenia, [[{ code: "switch_1", value: true }]]);
  await zap("POST", { pin: PIN, akcja: "wlacz" });
  assert.equal(polecenia.length, 1);
  assert.equal((await zap("POST", { pin: PIN, akcja: "reset" })).status, 400);
});
test("cyrkulacja: nigdy nie steruje pompą ciepła", async () => {
  env.TUYA_CYRK_ID = "pompa";
  assert.equal((await zap("POST", { pin: PIN, akcja: "wlacz" })).status, 503);
  await plan("00:00-24:00", "00:00-24:00");
  assert.equal(await cyrkulacjaCron(env), "niepodłączona");
  assert.equal(wywolania, 0);
});
test("cyrkulacja: godziny widać dopiero po PIN-ie, zły plan nie zastępuje dobrego", async () => {
  await plan("06:00-09:00");
  assert.equal((await plan("09:00-06:00")).status, 400);
  assert.equal((await plan("", "")).status, 400);
  const d = await (await zap("GET")).json();
  assert.equal(d.harmonogram, true);
  assert.ok(!("robocze" in d));
  assert.deepEqual((await (await zap("POST", { pin: PIN, akcja: "pokaz" })).json()).robocze, [[360, 540]]);
});
test("cyrkulacja: harmonogram wysyła polecenie tylko przy zmianie, ręczna zmiana trwa do następnej", async () => {
  await plan("06:00-09:00");
  assert.equal(await cyrkulacjaCron(env, T("2026-12-29T06:00")), "włączona");
  const po = wywolania;
  assert.equal(await cyrkulacjaCron(env, T("2026-12-29T06:05")), "bez zmian");
  assert.equal(wywolania, po);
  gniazdko.wl = false;                                              // ktoś wyłączył przyciskiem
  assert.equal(await cyrkulacjaCron(env, T("2026-12-29T08:00")), "sprawdzona");
  const d = await (await zap("GET")).json();
  assert.deepEqual([d.wl, d.zrodlo], [false, "gniazdko"]);
  assert.equal(polecenia.length, 1);
  gniazdko.wl = true;
  assert.equal(await cyrkulacjaCron(env, T("2026-12-29T09:00")), "wyłączona");
  assert.equal(gniazdko.wl, false);
});
test("cyrkulacja: po awarii ponawia, ale nie zasypuje chmury", async () => {
  await plan("06:00-09:00");
  gniazdko.online = false;
  for (const g of ["06:00", "06:05", "06:10"]) assert.match(await cyrkulacjaCron(env, T("2026-12-29T" + g)), /bez zasilania/);
  assert.equal(await cyrkulacjaCron(env, T("2026-12-29T06:15")), "czekam po błędach");
  assert.match((await (await zap("GET")).json()).blad.txt, /Wi-Fi/);
  gniazdko.online = true;
  assert.equal(await cyrkulacjaCron(env, T("2026-12-29T06:40")), "włączona");
  assert.equal((await (await zap("GET")).json()).blad, null);
});
test("cyrkulacja: brak potwierdzenia to błąd, nie sukces", async () => {
  gniazdko.glucha = true;
  assert.equal((await zap("POST", { pin: PIN, akcja: "wlacz" })).status, 502);
  assert.equal(m.has("cyrk-stan"), false);
});
test("cyrkulacja: cron co 5 minut nie uruchamia loggera, wyłączony plan nic nie przełącza", async () => {
  await plan("00:00-24:00", "00:00-24:00", false);
  await worker.scheduled({ cron: "*/5 * * * *" }, env, {});
  assert.equal(polecenia.length, 0);
  assert.equal(JSON.parse(m.get("cyrk-stan")).wl, false);
});
const zapamietaj = async () => (await (await zap("POST", { pin: PIN, akcja: "wlacz", zapamietaj: true })).json()).klucz;
test("cyrkulacja: zapamiętane urządzenie włącza i wyłącza bez PIN-u", async () => {
  const klucz = await zapamietaj();
  assert.match(klucz, /^[0-9a-f]{64}$/);
  assert.ok(![...m.keys(), ...m.values()].some((x) => x.includes(klucz)), "klucz nie leży w pamięci serwera");
  const d = await (await zap("POST", { klucz, akcja: "wylacz" })).json();
  assert.deepEqual([d.wl, d.zrodlo, "klucz" in d, "robocze" in d], [false, "panel", false, false]);
  assert.equal(gniazdko.wl, false);
  assert.equal((await zap("POST", { klucz, akcja: "stan" })).status, 200);
  assert.equal((await zap("POST", { klucz, akcja: "wlacz" }, "https://obca.pl")).status, 403);
});
test("cyrkulacja: klucz urządzenia nie daje niczego poza przełączaniem", async () => {
  await plan("06:00-09:00");
  const klucz = await zapamietaj();
  for (const akcja of ["pokaz", "harmonogram", "reset"]) assert.equal((await zap("POST", { klucz, akcja, wl: false })).status, 403, akcja);
  assert.equal(JSON.parse(m.get("cyrk-plan")).wl, true);
  for (const adres of ["zapis", "pin", "czujniki-nazwy"]) {
    const r = await worker.fetch(new Request("https://s/" + adres, { method: "POST", headers: { Origin: PANEL },
      body: JSON.stringify({ klucz, pin: klucz, nowy: "nowy-pin-1", nazwy: {} }) }), env, {});
    assert.ok(r.status >= 400, adres);
  }
  assert.equal(m.has("pin"), false);
});
test("cyrkulacja: zły, zapomniany i sprzed zmiany PIN-u klucz nie działa", async () => {
  const klucz = await zapamietaj(), drugi = await zapamietaj();
  const ile = polecenia.length;
  for (const zly of ["", "a".repeat(64), "../pin", null, 5]) assert.equal((await zap("POST", { klucz: zly, akcja: "wylacz" })).status, 401);
  assert.equal((await zap("POST", { klucz, akcja: "zapomnij" })).status, 200);
  assert.equal((await zap("POST", { klucz, akcja: "wylacz" })).status, 401);
  const zmiana = await worker.fetch(new Request("https://s/pin", { method: "POST", headers: { Origin: PANEL },
    body: JSON.stringify({ pin: PIN, nowy: "nowy-pin-1" }) }), env, {});
  assert.equal(zmiana.status, 200);
  assert.equal((await zap("POST", { klucz: drugi, akcja: "wylacz" })).status, 401);
  assert.equal(polecenia.length, ile);
  const nowy = (await (await zap("POST", { pin: "nowy-pin-1", akcja: "wlacz", zapamietaj: true })).json()).klucz;
  assert.equal((await zap("POST", { klucz: nowy, akcja: "wylacz" })).status, 200);
});
test("cyrkulacja: klucz wraca, gdy PIN jest dobry, a gniazdko milczy", async () => {
  gniazdko.online = false;
  const r = await zap("POST", { pin: PIN, akcja: "wlacz", zapamietaj: true });
  assert.equal(r.status, 502);
  assert.match((await r.json()).klucz, /^[0-9a-f]{64}$/);
  assert.equal("klucz" in await (await zap("POST", { pin: "zły-pin-1", akcja: "wlacz", zapamietaj: true })).json(), false);
});
test("cyrkulacja: kiedy harmonogram przestawi pompę", () => {
  const p = { wl: true, robocze: [[360, 540], [840, 1380]], wolne: [[480, 660]] };
  const n = (wl, t, pl = p) => { const x = cyrkNastepna(pl, wl, T(t)); return x && [x.za, x.min, x.wl]; };
  assert.deepEqual(n(true, "2026-12-29T07:00"), [0, 540, false]);
  assert.deepEqual(n(false, "2026-12-29T07:00"), [0, 840, true]);      // ręcznie wyłączona w trakcie pracy
  assert.deepEqual(n(true, "2026-12-29T10:00"), [0, 1380, false]);     // ręcznie włączona w przerwie: włączenie o 14:00 nic nie zmienia
  assert.deepEqual(n(false, "2026-12-29T23:30"), [1, 360, true]);
  assert.deepEqual(n(false, "2027-01-01T23:30"), [1, 480, true]);      // piątek, jutro sobota
  assert.deepEqual(n(false, "2026-12-29T14:00"), [1, 360, true]);      // granica właśnie minęła
  assert.equal(n(true, "2026-12-29T07:00", { ...p, wl: false }), null);
  assert.equal(n(true, "2026-12-29T07:00", { wl: true, robocze: [[0, 1440]], wolne: [[0, 1440]] }), null);
  assert.deepEqual(n(true, "2026-12-29T07:00", { wl: true, robocze: [[0, 1440]], wolne: [] }), [4, 0, false]);
  assert.deepEqual(n(true, "2026-12-29T23:00", { wl: true, robocze: [[0, 60], [1320, 1440]], wolne: [] }), [1, 60, false]);   // przez północ
  assert.equal(n(null, "2026-12-29T07:00"), null);
});
test("cyrkulacja: ręczna zmiana tuż po zmianie planu nie jest cofana przez zegar", async () => {
  await plan("06:00-09:00", "06:00-09:00");
  const org = Date.now;
  try {
    Date.now = () => T("2026-12-29T09:01");
    m.set("cyrk-stan", JSON.stringify({ plan: true, wl: true, t: T("2026-12-29T06:00"), zrodlo: "harmonogram", blad: null }));  // stary stan z KV
    gniazdko.wl = false;                                                                                       // zegar już ją wyłączył
    assert.equal((await zap("POST", { pin: PIN, akcja: "wlacz" })).status, 200);
  } finally { Date.now = org; }
  assert.equal(await cyrkulacjaCron(env, T("2026-12-29T09:05")), "bez zmian");
  assert.equal(gniazdko.wl, true);
});

// Gniazdko przełączyło się, ale serwer nie zdołał zapisać stanu w pamięci KV.
const bezZapisuStanu = () => {
  const put = env.PANEL_KV.put;
  let proby = 0;
  env.PANEL_KV.put = async (k, v, o) => { if (k === "cyrk-stan") { proby++; throw new Error("KV: zapis odrzucony"); } return put(k, v, o); };
  return () => proby;
};
test("cyrkulacja: po „Wyłącz” bez zapisu na serwerze odpowiedź podaje stan z gniazdka i mówi o braku zapisu", async () => {
  await zap("POST", { pin: PIN, akcja: "wlacz" });
  assert.equal(JSON.parse(m.get("cyrk-stan")).wl, true);
  const proby = bezZapisuStanu();
  const r = await zap("POST", { pin: PIN, akcja: "wylacz" });
  const j = await r.json();
  assert.equal(gniazdko.wl, false);                    // gniazdko naprawdę wyłączone
  assert.equal(r.status, 200);                         // to nie jest nieudane przełączenie
  assert.equal(j.wl, false);                           // stan potwierdzony przez gniazdko
  assert.equal(j.niezapisany, true);                   // osobno: stanu nie udało się zapisać
  assert.match(j.blad_zapisu, /zapis odrzucony/);
  assert.ok(proby() >= 2);                             // zapis był ponawiany
  assert.equal(JSON.parse(m.get("cyrk-stan")).wl, true);   // pamięć serwera została przy starym stanie
});
test("cyrkulacja: to samo po „Włącz”, także dla zapamiętanego urządzenia", async () => {
  const klucz = await zapamietaj();
  await zap("POST", { klucz, akcja: "wylacz" });
  bezZapisuStanu();
  const r = await zap("POST", { klucz, akcja: "wlacz" });
  const j = await r.json();
  assert.equal(gniazdko.wl, true);
  assert.deepEqual([r.status, j.wl, j.niezapisany], [200, true, true]);
  assert.equal(j.robocze, undefined);                  // klucz urządzenia nadal nie pokazuje godzin
});
test("cyrkulacja: udany zapis nie zgłasza braku zapisu, a głuche gniazdko nadal jest błędem", async () => {
  const j = await (await zap("POST", { pin: PIN, akcja: "wlacz" })).json();
  assert.equal(j.niezapisany, undefined);
  bezZapisuStanu();
  gniazdko.glucha = true;
  assert.equal((await zap("POST", { pin: PIN, akcja: "wylacz" })).status, 502);
});

// ------------------------------------------------------------------ zapisy do pamięci KV przestają działać
// Odczyty z KV działają dalej, więc serwer widzi stan sprzed awarii. Baza D1 jest podstawiona przez SQLite z Node.
function baza(zepsuta = () => false) {
  const db = new DatabaseSync(":memory:");
  const pytanie = (sql, args = []) => ({
    bind: (...a) => pytanie(sql, a),
    async first() { if (zepsuta(sql)) throw new Error("D1: baza nie odpowiada"); return db.prepare(sql).get(...args) ?? null; },
    async run() { if (zepsuta(sql)) throw new Error("D1: baza nie odpowiada"); db.prepare(sql).run(...args); return { success: true }; },
  });
  return { prepare: (sql) => pytanie(sql) };
}
const bezZapisuKV = () => { env.PANEL_KV.put = async () => { throw new Error("KV: zapis odrzucony"); }; };
// Inna kopia serwera: własna pamięć procesu, wspólna pamięć KV i baza. Tak Cloudflare obsługuje kolejne
// zapytania i przebiegi zegara - nie ma gwarancji, że trafią do tej samej kopii.
let nrKopii = 0;
const kopia = () => import("../server/worker.js?kopia=cyrk" + ++nrKopii);
const zapK = (k, method, body) => k.default.fetch(new Request("https://s/cyrkulacja",
  { method, headers: { Origin: PANEL }, body: body && JSON.stringify(body) }), env, {});
const D = "2026-12-29T";                               // wtorek
const oGodzinie = async (g, f) => { const org = Date.now; Date.now = () => T(D + g); try { return await f(); } finally { Date.now = org; } };
const pilot = (g, akcja, serwer) => oGodzinie(g, async () => (await (serwer ? zapK(serwer, "POST", { pin: PIN, akcja }) : zap("POST", { pin: PIN, akcja }))).json());
const stanO = (g, serwer) => oGodzinie(g, async () => (await (serwer ? zapK(serwer, "GET") : zap("GET"))).json());

test("awaria zapisu KV, baza D1 działa: drugie urządzenie w innej kopii serwera widzi stan potwierdzony przez gniazdko", async () => {
  env.PANEL_DB = baza();
  await pilot("09:00", "wlacz");
  bezZapisuKV();
  const j = await pilot("09:01", "wylacz");
  assert.equal(gniazdko.wl, false);
  assert.deepEqual([j.wl, j.niezapisany], [false, undefined]);     // stan jest zapisany w bazie, więc nie ma czego ostrzegać
  const d = await stanO("09:02", await kopia());
  assert.deepEqual([d.wl, d.t, d.zrodlo, d.niezapisany], [false, T(D + "09:01"), "panel", undefined]);
  // 31 minut później: zegar (jeszcze inna kopia) sprawdził gniazdko i to też jest zapisane
  assert.equal(await (await kopia()).cyrkulacjaCron(env, T(D + "09:32")), "sprawdzona");
  const p = await stanO("09:33", await kopia());
  assert.deepEqual([p.wl, p.t], [false, T(D + "09:32")]);
});

test("awaria zapisu KV bez bazy: ta sama kopia serwera oddaje drugiemu urządzeniu stan z gniazdka i mówi, że nie jest zapisany", async () => {
  await pilot("09:00", "wlacz");
  bezZapisuKV();
  assert.equal((await pilot("09:01", "wylacz")).niezapisany, true);
  const d = await stanO("09:02");
  assert.deepEqual([d.wl, d.t, d.niezapisany], [false, T(D + "09:01"), true]);
  // 31 minut później zegar sprawdza gniazdko; nie umie tego zapisać, ale przebieg nie kończy się wyjątkiem
  assert.match(await cyrkulacjaCron(env, T(D + "09:32")), /^sprawdzona, stan niezapisany: .*zapis odrzucony/);
  const p = await stanO("09:33");
  assert.deepEqual([p.wl, p.t, p.niezapisany], [false, T(D + "09:32"), true]);
  // Inna kopia serwera nie ma skąd tego wiedzieć: oddaje stan sprzed awarii, ale z jego godziną (09:00),
  // po której panel po 40 minutach sam uznaje go za niepewny (testy/cyrkulacja-panel.test.mjs). Do tego służy baza D1.
  const obca = await stanO("09:42", await kopia());
  assert.deepEqual([obca.wl, obca.t, obca.teraz], [true, T(D + "09:00"), T(D + "09:42")]);
});

test("awaria zapisu KV i bazy naraz: zmiana jest potwierdzona przez gniazdko, ale niezapisana", async () => {
  env.PANEL_DB = baza((sql) => /cyrk_stan/.test(sql));
  await pilot("09:00", "wlacz");                                   // baza nie działa, KV wystarcza
  assert.equal((await stanO("09:00", await kopia())).wl, true);
  bezZapisuKV();
  const j = await pilot("09:01", "wylacz");
  assert.deepEqual([j.wl, j.niezapisany], [false, true]);
  assert.match(j.blad_zapisu, /zapis odrzucony/);
  assert.deepEqual([(await stanO("09:02")).wl, (await stanO("09:02")).niezapisany], [false, true]);
});

test("baza D1 nie odpowiada, KV działa: wszystko jak dotąd, bez ostrzeżeń", async () => {
  env.PANEL_DB = baza((sql) => /cyrk_stan/.test(sql));
  const j = await pilot("09:00", "wlacz");
  assert.deepEqual([j.wl, j.niezapisany], [true, undefined]);
  await plan("10:00-12:00");
  assert.equal(await (await kopia()).cyrkulacjaCron(env, T(D + "10:00")), "włączona");
  assert.equal((await stanO("10:01", await kopia())).zrodlo, "harmonogram");
});

// Kroki z kontroli: zegar, „Włącz”, „Wyłącz”, zapisy przestają działać, zegar włącza według planu,
// „Wyłącz”, kolejne przebiegi zegara. Każdy przebieg w innej kopii serwera, czyli bez pamięci procesu.
for (const [nazwa, zBaza] of [["bez bazy", false], ["z bazą D1", true]]) {
  test(`awaria zapisu KV ${nazwa}: ręczne „Wyłącz” trwa do następnej zmiany w harmonogramie`, async () => {
    if (zBaza) env.PANEL_DB = baza();
    await plan("10:00-12:00");
    assert.equal(await cyrkulacjaCron(env, T(D + "09:00")), "wyłączona");
    await pilot("09:10", "wlacz");
    await pilot("09:11", "wylacz");
    bezZapisuKV();
    assert.match(await (await kopia()).cyrkulacjaCron(env, T(D + "10:00")), /^włączona/);
    assert.equal(gniazdko.wl, true);
    const j = await pilot("10:01", "wylacz", await kopia());
    assert.deepEqual([j.wl, j.niezapisany], [false, zBaza ? undefined : true]);
    const ile = polecenia.length;
    for (const g of ["10:05", "10:10", "10:40"]) {
      await (await kopia()).cyrkulacjaCron(env, T(D + g));
      assert.equal(gniazdko.wl, false, "zegar nie włącza ponownie o " + g);
    }
    assert.equal(polecenia.length, ile);
    // następna zmiana w harmonogramie działa: koniec przedziału wyłącza pompę włączoną ręcznie…
    await pilot("11:00", "wlacz", await kopia());
    assert.match(await (await kopia()).cyrkulacjaCron(env, T(D + "12:00")), /^wyłączona/);
    assert.equal(gniazdko.wl, false);
    // …a początek przedziału następnego dnia ją włącza
    assert.match(await (await kopia()).cyrkulacjaCron(env, T("2026-12-30T10:00")), /^włączona/);
    assert.equal(gniazdko.wl, true);
  });
}

test("awaria zapisu KV bez bazy: zegar bez pamięci nie przełącza poza granicami planu i nie kończy się wyjątkiem", async () => {
  await plan("10:00-12:00");
  await cyrkulacjaCron(env, T(D + "09:00"));
  bezZapisuKV();
  // przebieg o 10:00 nie doszedł do skutku; o 10:05 pamięć mówi „zaległa zmiana”, ale zapis nie działa
  assert.match(await (await kopia()).cyrkulacjaCron(env, T(D + "10:05")), /^pamięć serwera nie zapisuje/);
  assert.equal(polecenia.length, 0);
  // gniazdko bez Wi-Fi i brak zapisu naraz: opis błędu zamiast wyjątku
  gniazdko.online = false;
  assert.match(await (await kopia()).cyrkulacjaCron(env, T("2026-12-30T10:00")), /^błąd: .*Wi-Fi/);
});

test("zaległa zmiana planu przy działającej pamięci jest nadrabiana jak dotąd", async () => {
  await plan("10:00-12:00");
  await cyrkulacjaCron(env, T(D + "09:00"));
  assert.equal(await (await kopia()).cyrkulacjaCron(env, T(D + "10:20")), "włączona");   // przebiegi 10:00-10:15 nie doszły do skutku
  assert.equal(gniazdko.wl, true);
});

test("awaria zapisu KV: nowe urządzenie z dobrym PIN-em nadal przełącza, tylko nie zostaje zapamiętane", async () => {
  bezZapisuKV();
  const r = await zap("POST", { pin: PIN, akcja: "wlacz", zapamietaj: true });
  const j = await r.json();
  assert.deepEqual([r.status, j.wl, "klucz" in j, j.niezapisany], [200, true, false, true]);
  assert.equal(gniazdko.wl, true);
});

test("serwer mówi, gdzie trzyma stan cyrkulacji", async () => {
  const info = async () => (await worker.fetch(new Request("https://s/zapis-info", { headers: { Origin: PANEL } }), env, {})).json();
  assert.equal((await info()).cyrk_stan, "kv");
  env.PANEL_DB = baza();
  assert.equal((await info()).cyrk_stan, "baza");
});
