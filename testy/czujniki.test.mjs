// Testy odbioru temperatur z czujników (bez sieci, pamięć KV podstawiona).
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import worker, { czujnikiOdbierz } from "../server/worker.js";

const KLUCZ = "test-".repeat(6), PANEL = "https://apertisspzoo-creator.github.io";
const A = "0x760b24abf03a1928", B = "0x4e0b24abe6d64d28", T0 = Date.parse("2026-12-26T08:00:00Z");
let env, zapisy;
beforeEach(() => {
  const m = new Map(); zapisy = 0;
  globalThis.fetch = async () => { throw new Error("test nie może łączyć się z siecią"); };
  env = { CZUJNIKI_KLUCZ: KLUCZ, PANEL_PIN: "pin-testowy", PANEL_KV: {
    async get(k, t) { const v = m.get(k) ?? null; return v && t === "json" ? JSON.parse(v) : v; },
    async put(k, v) { zapisy++; m.set(k, v); } } };
});
const post = (body, klucz = KLUCZ) => new Request("https://s/czujniki", { method: "POST", headers: { "X-Klucz": klucz }, body: typeof body === "string" ? body : JSON.stringify(body) });
const daj = async () => (await worker.fetch(new Request("https://s/czujniki", { headers: { Origin: PANEL } }), env, {})).json();
const nazwij = (nazwy, pin = "pin-testowy") => worker.fetch(new Request("https://s/czujniki-nazwy", { method: "POST", headers: { Origin: PANEL }, body: JSON.stringify({ pin, nazwy }) }), env, {});

test("czujniki: bez klucza, ze złym albo za krótkim kluczem nic nie zapisuje", async () => {
  assert.equal((await worker.fetch(post({ [A]: 23 }, ""), env, {})).status, 403);
  assert.equal((await worker.fetch(post({ [A]: 23 }, KLUCZ + "x"), env, {})).status, 403);
  env.CZUJNIKI_KLUCZ = "krótki";
  assert.equal((await worker.fetch(post({ [A]: 23 }, "krótki"), env, {})).status, 503);
  assert.equal(zapisy, 0);
});
test("czujniki: odczyt od sterownika trafia do panelu", async () => {
  assert.equal((await worker.fetch(post({ [A]: 23.24, [B]: null }), env, {})).status, 200);
  const d = await daj();
  assert.deepEqual(d.adr, [A, B]);
  assert.deepEqual(d.log[0].slice(1), [23.2, null]);
  assert.equal(d.klucz, true);
  assert.ok(!JSON.stringify(d).includes(KLUCZ));
});
test("czujniki: za częste odczyty nie zużywają zapisów, historia ma dobę", async () => {
  await czujnikiOdbierz(post({ [A]: 20 }), env, T0);
  await czujnikiOdbierz(post({ [A]: 21 }), env, T0 + 60000);
  assert.equal(zapisy, 1);
  await czujnikiOdbierz(post({ [A]: 21, [B]: 30 }), env, T0 + 300000);
  let d = await daj();
  assert.deepEqual(d.log, [[T0, 20, null], [T0 + 300000, 21, 30]]);
  await czujnikiOdbierz(post({ [B]: 31 }), env, T0 + 25 * 3600000);
  d = await daj();
  assert.deepEqual([d.adr, d.log], [[B], [[T0 + 25 * 3600000, 31]]]);
});
test("czujniki: odrzuca śmieci i wartość rozruchową 85", async () => {
  for (const zle of ["{", "[]", "{}", { zly: 1 }, "x".repeat(5000)]) assert.ok((await worker.fetch(post(zle), env, {})).status >= 400);
  assert.equal(zapisy, 0);
  await czujnikiOdbierz(post({ [A]: 85, [B]: "22" }), env, T0);
  assert.deepEqual((await daj()).log[0].slice(1), [null, null]);
});
test("czujniki: błąd pamięci nie kasuje historii", async () => {
  env.PANEL_KV.get = async () => { throw new Error("KV"); };
  assert.equal((await worker.fetch(post({ [A]: 20 }), env, {})).status, 502);
  assert.equal(zapisy, 0);
});
test("czujniki: miejsca tylko z PIN-em, każde raz", async () => {
  assert.equal((await nazwij({ [A]: "g1z" }, "zły")).status, 403);
  assert.equal((await nazwij({ [A]: "g1z", [B]: "g1z" })).status, 409);
  assert.equal((await nazwij({ [A]: "strych" })).status, 400);
  assert.equal((await nazwij({ [A]: "g1z", [B]: "buf" })).status, 200);
  assert.equal((await nazwij({ [A]: "buf", [B]: "g1z" })).status, 200);   // zamiana miejsc naraz
  assert.deepEqual((await daj()).nazwy, { [A]: "buf", [B]: "g1z" });
  await nazwij({ [A]: "" });
  assert.deepEqual((await daj()).nazwy, { [B]: "g1z" });
});
test("czujniki: obca strona nie czyta", async () => {
  assert.equal((await worker.fetch(new Request("https://s/czujniki", { headers: { Origin: "https://obca.pl" } }), env, {})).status, 403);
});
