// Blokada po błędnych PIN-ach: 5 prób, potem 15 minut przerwy - także gdy próby przychodzą naraz.
// Bez sieci: pamięć KV i baza D1 są podstawione (baza: SQLite z Node, zapytania po jednym naraz jak w D1).
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import worker from "../server/worker.js";

const PANEL = "https://apertisspzoo-creator.github.io", PIN = "pin-testowy", ZLY = "zly-pin-00";
const prawdziwyCzas = Date.now;
let m, przesuniecie;
const chwila = () => new Promise((r) => setImmediate(r));

// Pamięć KV z opóźnieniem: między odczytem a zapisem zdążą wejść inne zapytania (jak w chmurze).
// Wpisy z terminem (expirationTtl) znikają po czasie, jak w prawdziwej pamięci KV.
const kv = () => ({
  async get(k, t) {
    await chwila();
    const w = m.get(k);
    const v = w && (!w.do || w.do > Date.now()) ? w.v : null;
    return v && t === "json" ? JSON.parse(v) : v;
  },
  async put(k, v, o) { await chwila(); m.set(k, { v, do: o && o.expirationTtl ? Date.now() + o.expirationTtl * 1000 : 0 }); },
  async delete(k) { m.delete(k); },
});
// Baza D1: każde zapytanie wykonuje się w całości, zanim zacznie się następne.
function baza() {
  const db = new DatabaseSync(":memory:");
  const pytanie = (sql, args = []) => ({
    bind: (...a) => pytanie(sql, a),
    async first() { await chwila(); const w = db.prepare(sql).get(...args) ?? null; await chwila(); return w; },
    async run() { await chwila(); db.prepare(sql).run(...args); await chwila(); return { success: true }; },
  });
  return { prepare: (sql) => pytanie(sql), sqlite: db };
}
const srodowisko = (db) => ({ PANEL_PIN: PIN, PANEL_KV: kv(), ...(db ? { PANEL_DB: db } : {}) });
const proba = (env, pin, serwer = worker) => serwer.fetch(new Request("https://s/cyrkulacja",
  { method: "POST", headers: { Origin: PANEL }, body: JSON.stringify({ pin, akcja: "pokaz" }) }), env, {});
const statusy = async (zapytania) => (await Promise.all(zapytania)).map((r) => r.status);
const ile = (lista, kod) => lista.filter((s) => s === kod).length;

beforeEach(() => {
  m = new Map(); przesuniecie = 0;
  Date.now = () => prawdziwyCzas() + przesuniecie;
  globalThis.setTimeout = ((org) => (f) => org(f, 0))(globalThis.__st ||= globalThis.setTimeout);
  globalThis.caches = { default: { async match() {}, async put() {} } };
  globalThis.fetch = async (u) => { throw new Error("niedozwolony adres: " + u); };
});
afterEach(() => { Date.now = prawdziwyCzas; });

for (const [nazwa, zBaza] of [["z bazą D1", true], ["bez bazy, w jednej kopii serwera", false]]) {
  test(`PIN ${nazwa}: 300 błędnych prób naraz - sprawdzonych zostaje 5, potem blokada`, async () => {
    const env = srodowisko(zBaza && baza());
    const s = await statusy(Array.from({ length: 300 }, () => proba(env, ZLY)));
    assert.equal(ile(s, 403), 5);
    assert.equal(ile(s, 429), 295);
    assert.equal((await proba(env, PIN)).status, 429);      // blokada obejmuje też dobry PIN
    przesuniecie = 14 * 60000;
    assert.equal((await proba(env, PIN)).status, 429);
    przesuniecie = 15 * 60000 + 1000;
    assert.equal((await proba(env, PIN)).status, 200);      // po 15 minutach dobry PIN znów działa
  });

  test(`PIN ${nazwa}: próby po kolei - piąta błędna blokuje, dobry PIN nie zużywa prób`, async () => {
    const env = srodowisko(zBaza && baza());
    // kilka dobrych zapytań naraz (np. dwa urządzenia) przechodzi i nie zostawia śladu w liczniku
    assert.deepEqual(await statusy(Array.from({ length: 5 }, () => proba(env, PIN))), Array(5).fill(200));
    for (let i = 0; i < 4; i++) assert.equal((await proba(env, ZLY)).status, 403);
    for (let i = 0; i < 10; i++) assert.equal((await proba(env, PIN)).status, 200);
    assert.equal((await proba(env, ZLY)).status, 403);
    assert.equal((await proba(env, PIN)).status, 429);
    assert.equal((await proba(env, ZLY)).status, 429);
  });

  test(`PIN ${nazwa}: stare błędy wygasają po 15 minutach`, async () => {
    const env = srodowisko(zBaza && baza());
    for (let i = 0; i < 4; i++) assert.equal((await proba(env, ZLY)).status, 403);
    przesuniecie = 16 * 60000;
    for (let i = 0; i < 4; i++) assert.equal((await proba(env, ZLY)).status, 403);
    assert.equal((await proba(env, PIN)).status, 200);
  });
}

test("PIN z bazą D1: próby naraz przez dwie kopie serwera mają wspólny licznik", async () => {
  const druga = (await import("../server/worker.js?kopia=2")).default;
  assert.notEqual(druga, worker);
  const db = baza(), a = srodowisko(db), b = { ...srodowisko(db), PANEL_KV: a.PANEL_KV };
  const s = await statusy(Array.from({ length: 300 }, (_, i) => (i % 2 ? proba(a, ZLY) : proba(b, ZLY, druga))));
  assert.equal(ile(s, 403), 5);
  assert.equal(ile(s, 429), 295);
});

test("PIN z bazą D1: gdy baza nie odpowiada, PIN nie jest sprawdzany", async () => {
  const env = srodowisko({ prepare() { throw new Error("baza niedostępna"); } });
  assert.equal((await proba(env, ZLY)).status, 503);
  assert.equal((await proba(env, PIN)).status, 503);
});

test("serwer mówi, czy licznik prób jest w bazie", async () => {
  const info = async (env) => (await worker.fetch(new Request("https://s/zapis-info", { headers: { Origin: PANEL } }), env, {})).json();
  assert.equal((await info(srodowisko(baza()))).licznik_pin, "baza");
  assert.equal((await info(srodowisko())).licznik_pin, "pamiec");
});
