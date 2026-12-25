// Testy serwera bez sieci: Tuya, GitHub i Telegram są podstawione.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import worker, { straznik, limitNaZywo } from "../server/worker.js";

const T0 = Date.parse("2026-12-25T12:00:00Z");
let wyslane, odpowiedz, tuyaWywolania, telegramStatus, dispatchStatus;
const iso = (min) => new Date(T0 - min * 60000).toISOString();
const kv = () => {
  const m = new Map();
  return { m, zapisy: 0, async get(k, typ) { const v = m.get(k) ?? null; return v && typ === "json" ? JSON.parse(v) : v; },
    async put(k, v) { this.zapisy++; m.set(k, v); } };
};
const envStr = () => ({ TELEGRAM_TOKEN: "tajny", TELEGRAM_CHAT: "1", PANEL_KV: kv(), GH_TOKEN: "x" });
beforeEach(() => {
  wyslane = []; tuyaWywolania = 0; telegramStatus = 200; dispatchStatus = 204;
  odpowiedz = { data_time: iso(5), timestamp: iso(5) };
  globalThis.caches = { default: { async match() {}, async put() {} } };
  globalThis.fetch = async (u, o) => {
    const url = String(u);
    if (url.includes("api.telegram.org")) {
      if (telegramStatus === 200) wyslane.push(JSON.parse(o.body).text);
      return new Response("{}", { status: telegramStatus });
    }
    if (url.includes("raw.githubusercontent")) return odpowiedz ? Response.json(odpowiedz) : new Response("", { status: 503 });
    if (url.includes("api.github.com")) return new Response(null, { status: dispatchStatus });
    tuyaWywolania++;
    return Response.json({ success: false, msg: "test" });
  };
});

test("strażnik: powitanie, cisza, jeden alarm, przypomnienie po dobie, powrót", async () => {
  const env = envStr();
  assert.equal(await straznik(env, T0), "powitanie wysłane");
  assert.equal(await straznik(env, T0), "dane świeże");
  odpowiedz = { data_time: iso(61), timestamp: iso(61) };
  assert.equal(await straznik(env, T0), "alarm wysłany");
  assert.match(wyslane.at(-1), /Zapis automatyczny nie działa/);
  assert.equal(await straznik(env, T0 + 900000), "alarm już wysłany");
  assert.equal(await straznik(env, T0 + 24 * 3600000), "alarm wysłany");
  odpowiedz = { data_time: iso(-1500), timestamp: iso(-1500) };
  assert.equal(await straznik(env, T0 + 1501 * 60000), "powrót danych");
  assert.match(wyslane.at(-1), /25\.12.*11:59/);
  assert.equal(wyslane.length, 4);
  assert.equal(env.PANEL_KV.zapisy, 4);
});
test("strażnik: logger działa, ale pompa milczy", async () => {
  odpowiedz = { data_time: iso(90), timestamp: iso(3) };
  await straznik(envStr(), T0);
  assert.match(wyslane[0], /pompa nie odpowiada/);
});
test("strażnik: awaria GitHuba i brak sekretów nie dają alarmu", async () => {
  odpowiedz = null;
  assert.match(await straznik(envStr(), T0), /nie wiadomo/);
  assert.equal(await straznik({ PANEL_KV: kv() }, T0), "brak sekretów Telegram");
  assert.equal(wyslane.length, 0);
});
test("strażnik: nieudana wysyłka zostanie ponowiona, a token nie trafia do błędu", async () => {
  const env = envStr(); telegramStatus = 500;
  odpowiedz = { data_time: iso(90), timestamp: iso(90) };
  await assert.rejects(straznik(env, T0), (e) => !e.message.includes("tajny"));
  telegramStatus = 200;
  assert.equal(await straznik(env, T0), "alarm wysłany");
});
test("harmonogram: błąd strażnika nie blokuje loggera, błąd loggera jest widoczny", async () => {
  telegramStatus = 500;
  await worker.scheduled({}, envStr(), {});
  dispatchStatus = 401;
  await assert.rejects(worker.scheduled({}, envStr(), {}), /workflow_dispatch 401/);
});
test("odczyt na żywo: zlicza wywołania Tuya i po limicie odmawia bez pytania", async () => {
  const env = { ...envStr(), LIMIT_NA_ZYWO: "2", TUYA_ACCESS_ID: "id", TUYA_ACCESS_SECRET: "s", TUYA_DEVICE_ID: "d" };
  const zad = () => new Request("https://x/", { headers: { Origin: "https://apertisspzoo-creator.github.io" } });
  const czekaj = [];
  const ctx = { waitUntil: (p) => czekaj.push(p) };
  for (let i = 0; i < 2; i++) { assert.equal((await worker.fetch(zad(), env, ctx)).status, 502); await Promise.all(czekaj); }
  assert.equal(tuyaWywolania, 2);
  const r = await worker.fetch(zad(), env, ctx);
  assert.equal(r.status, 429);
  assert.equal((await r.json()).limit, true);
  assert.equal(r.headers.get("Access-Control-Allow-Origin"), "https://apertisspzoo-creator.github.io");
  assert.equal(tuyaWywolania, 2);
});
test("limit: domyślny 300, zero wyłącza odczyt, błędny wpis nie", () => {
  assert.equal(limitNaZywo({}), 300);
  assert.equal(limitNaZywo({ LIMIT_NA_ZYWO: "0" }), 0);
  assert.equal(limitNaZywo({ LIMIT_NA_ZYWO: "abc" }), 300);
});
