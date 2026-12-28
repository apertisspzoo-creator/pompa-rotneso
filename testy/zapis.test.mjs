// Testy listy pozycji, które wolno zmienić PIN-em. Bez sieci: Tuya jest podstawiona,
// do pompy nic nie idzie. Grupy pompy pochodzą z próbki data/grupy.json z 28.12.2026.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import worker, { writePayload } from "../server/worker.js";

const grupy = JSON.parse(readFileSync(new URL("dane/grupy_2026-12-28.json", import.meta.url))).grupy;
const PIN = "test-pin-123";
const ORIGIN = "https://panel.test";
const BYLE = ["00", "01", "03", "04", "05", "0a", "0b", "0c", "0d"];   // grupy otwarte przed zawężeniem

// Reguła z analizy z 25.12.2026, liczona z próbki niezależnie od listy w serwerze:
// pozycja dostępna, z zakresem, ma nazwę (nie P_xx_yy ani BAK) i nie jest fabryczna (bity 0x30).
const wszystkie = Object.entries(grupy).flatMap(([g, v]) => v.pozycje.map((p, idx) => ({ g, idx, ...p })));
const zmienne = wszystkie.filter((p) => BYLE.includes(p.g) && !(p.flaga & 4) && p.rmin < p.rmax);
const oczekiwane = zmienne.filter((p) => !/^(P_\d\d_\d\d|BAK)$/.test(p.nazwa.trim()) && (p.flaga & 0x30) !== 0x30);
const klucz = (p) => `${p.g}/${p.idx}/${p.pid}`;
const naLiscie = new Set(oczekiwane.map(klucz));

let polecenia, odpowiedzTuya;
const env = (extra) => ({ PANEL_PIN: PIN, ALLOWED_ORIGIN: ORIGIN, TUYA_ACCESS_ID: "a", TUYA_ACCESS_SECRET: "b", TUYA_DEVICE_ID: "d", ...extra });
beforeEach(() => {
  polecenia = [];
  odpowiedzTuya = () => ({ success: false, msg: "test" });
  globalThis.caches = { default: { async match() {}, async put() {} } };
  globalThis.fetch = async (u, o) => { polecenia.push(String(u)); return Response.json(odpowiedzTuya(String(u), o)); };
});
const ctx = { waitUntil() {} };
const wyslij = async (body, e = env()) => {
  const r = await worker.fetch(new Request("https://serwer.test/zapis",
    { method: "POST", headers: { Origin: ORIGIN, "content-type": "application/json" }, body: JSON.stringify({ pin: PIN, ...body }) }), e, ctx);
  return { status: r.status, ...(await r.json()) };
};
const info = async (e = env()) =>
  (await worker.fetch(new Request("https://serwer.test/zapis-info", { headers: { Origin: ORIGIN } }), e, ctx)).json();

test("próbka odtwarza liczby z analizy: 342 pozycje do zmiany, 60 nazwanych", () => {
  assert.equal(zmienne.length, 342);
  assert.equal(oczekiwane.length, 60);
});

test("serwer podaje dokładnie 60 pozycji z analizy", async () => {
  const j = await info();
  const z = Object.entries(j.pozycje_zapis || {}).flatMap(([g, v]) => Object.entries(v).map(([i, pid]) => `${g}/${i}/${pid}`));
  assert.deepEqual(z.sort(), [...naLiscie].sort());
  assert.deepEqual(j.grupy_zapis, ["00", "01", "0a", "0c", "0d"]);
});

test("każda pozycja spoza listy jest odrzucana, zanim cokolwiek pójdzie do Tuya", async () => {
  let n = 0;
  for (const p of wszystkie.filter((x) => !naLiscie.has(klucz(x)))) {
    const r = await wyslij({ grupa: p.g, idx: p.idx, pid: p.pid, value: Math.max(0, p.rmin) });
    assert.equal(r.status, 403, `${klucz(p)} ${p.nazwa}`);
    n++;
  }
  assert.equal(n, wszystkie.length - 60);
  assert.equal(polecenia.length, 0);
});

test("każda z 60 pozycji przechodzi kontrolę listy", async () => {
  for (const p of oczekiwane) {
    const r = await wyslij({ grupa: p.g, idx: p.idx, pid: p.pid, value: Math.max(0, p.rmin) });
    assert.equal(r.status, 502, `${klucz(p)} ${p.nazwa}`);   // doszło do (podstawionej) chmury Tuya
    assert.match(r.error, /Tuya token/);
  }
});

test("pozycja z listy z cudzym identyfikatorem jest odrzucana", async () => {
  assert.equal((await wyslij({ grupa: "00", idx: 3, pid: 413, value: 45 })).status, 403);
  assert.equal(polecenia.length, 0);
});

test("zmienna ZAPIS_GRUPY może listę tylko zawęzić, nigdy poszerzyć", async () => {
  const e = env({ ZAPIS_GRUPY: "00,02,03,09,0b" });
  assert.deepEqual((await info(e)).grupy_zapis, ["00"]);
  assert.equal((await wyslij({ grupa: "03", idx: 2, pid: 557, value: 800 }, e)).status, 403);
  assert.equal((await wyslij({ grupa: "0c", idx: 3, pid: 990, value: 20 }, e)).status, 403);
  assert.equal(polecenia.length, 0);
});

test("samo polecenie zapisu też nie powstanie dla pozycji spoza listy", () => {
  const s = [1, 2, 3];
  assert.throws(() => writePayload(s, 0x03, 2, 800, BYLE), /zablokowana/);
  assert.throws(() => writePayload(s, 0x0d, 16, 45, BYLE), /zablokowana/);
  assert.deepEqual([...writePayload(s, 0x00, 3, 50, ["00"]).slice(0, 11)], [1, 1, 2, 3, 4, 0, 0, 0, 3, 0, 50]);
});
