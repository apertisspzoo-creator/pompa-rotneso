// Testy pompy cyrkulacyjnej (gniazdko): bez sieci, chmura Tuya i pamięć KV podstawione.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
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
