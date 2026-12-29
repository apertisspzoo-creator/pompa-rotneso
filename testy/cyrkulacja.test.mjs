// Testy pompy cyrkulacyjnej (gniazdko): bez sieci, chmura Tuya i pamięć KV podstawione.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import worker, { cyrkPrzedzialy, cyrkWedlugPlanu, cyrkulacjaCron } from "../server/worker.js";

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
    PANEL_KV: { async get(k, t) { const v = m.get(k) ?? null; return v && t === "json" ? JSON.parse(v) : v; }, async put(k, v) { m.set(k, v); } } };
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
