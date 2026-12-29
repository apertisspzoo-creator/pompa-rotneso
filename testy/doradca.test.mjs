// Testy podpowiedzi zadanej CO (blok wycięty z index.html).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const kod = html.split("// >>> DORADCA CO")[1].split("// <<< DORADCA CO")[0].replace(/^.*\n/, "");
const { advLicz, advDoba, advZPogody, advZPompy } = new Function(kod + "; return { advLicz, advDoba, advZPogody, advZPompy };")();
const krzywa = ta => 28 + (10 - Math.max(-15, Math.min(10, ta))) * 0.4;     // krzywa #9 z panelu
const bliskie = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} ≠ ${b}`);

test("bez odczytu z salonu liczy samą krzywą", () => {
  assert.deepEqual(advLicz(krzywa, 0, 21.5, null, null), { base: 32, corr: 0, advice: 32 });
  assert.equal(advLicz(krzywa, 0, null, 21, { set: 29, ta: 0 }).advice, 32);
});
test("bez historii nastaw poprawia krzywą o różnicę w salonie", () => {
  bliskie(advLicz(krzywa, 0, 21.5, 20.5, null).corr, 0.8);
  bliskie(advLicz(krzywa, 0, 21.5, 22.5, null).corr, -0.8);
});
test("wychodzi od wody, przy której salon naprawdę ma swoją temperaturę", () => {
  // 25.12.2026: nastawa 29, średnio 3,5 °C, w salonie 21,7 przy celu 21,5; krzywa sama dałaby 30,6
  const r = advLicz(krzywa, 3.5, 21.5, 21.7, { set: 29, ta: 3.5 });
  bliskie(r.base + r.corr, 29 - 0.16);
  assert.equal(r.advice, 29);
  // ta sama nastawa i salon, ale jutro o 5 K zimniej: woda w górę tylko o tyle, ile mówi krzywa
  assert.equal(advLicz(krzywa, -1.5, 21.5, 21.7, { set: 29, ta: 3.5 }).advice, 31);
});
test("salon zmienia wodę najwyżej o 1 °C na dobę, a razem najwyżej o 3 °C od krzywej", () => {
  bliskie(advLicz(krzywa, 0, 21.5, 15, null).corr, 1);
  bliskie(advLicz(krzywa, 0, 21.5, 24, { set: 31, ta: 0 }).corr, -2);
  bliskie(advLicz(krzywa, 0, 21.5, 24, { set: 26, ta: 0 }).corr, -3);
});
test("mróz wchodzi od razu, bez limitu dobowego", () => {
  const r = advLicz(krzywa, -5, 21.5, 21.5, { set: 30, ta: 5 });     // krzywa: 30 → 34
  assert.equal(r.advice, 34);
});
test("dobowe poprawki nie rozkołyszą wolnego jastrychu", () => {
  // dom o dwóch bezwładnościach (30 h i 36 h), 0,77 °C w salonie na 1 °C wody, krzywa za ciepła o 1,6 °C
  let woda = krzywa(3), jastrych = 1.6, salon = 0, zmiany = 0;
  for (let d = 0; d < 60; d++) {
    const nowa = advLicz(krzywa, 3, 21.5, Math.round((21.5 + salon) * 10) / 10, { set: woda, ta: 3 }).advice;
    if (d > 20 && nowa !== woda) zmiany++;
    woda = nowa;
    for (let h = 0; h < 24; h++) {
      jastrych += (woda - (krzywa(3) - 1.6) - jastrych) / 30;
      salon += (0.77 * jastrych - salon) / 36;
    }
  }
  assert.ok(Math.abs(salon) < 0.7 && zmiany === 0, `salon ${salon}, zmian ${zmiany}`);
});
test("średnia z doby przed odczytem, a przy małej liczbie odczytów brak", () => {
  const t0 = Date.parse("2026-12-26T12:00:00Z");
  const h = (n, x) => Array.from({ length: n }, (_, i) => ({ ts: new Date(t0 - i * 15 * 60000).toISOString(), TA: 4, SET_CO: i < 48 ? 31 : 29, ...x }));
  assert.deepEqual(advDoba(h(200), t0), { ta: 4, set: 30 });
  assert.deepEqual(advDoba(h(200, { SET_CO: null }), t0), { ta: 4, set: null });
  assert.equal(advDoba(h(20), t0), null);
});
test("rozpoznaje, czy zmiana bierze się z pogody", () => {
  assert.deepEqual([[4, 4], [3, 4], [-2, 0], [-2, 1.5], [2, 0.4]].map(([dlt, p]) => advZPogody(dlt, p)), [true, true, false, false, false]);
});
test("wpis z czujnika dostaje pogodę i nastawę z najbliższego świeżego odczytu pompy", () => {
  const t0 = Date.parse("2026-12-29T17:00:00Z"), min = 60000;
  const w = (m, x) => ({ ts: new Date(t0 + m * min).toISOString(), fresh: true, TA: 5, TA_SYS: 5.5, SET_CO: 29, ...x });
  const h = [w(0), w(15, { TA_SYS: 6, SET_CO: 30 }), w(30, { TA_SYS: 9, fresh: false }), w(120, { TA_SYS: undefined, SET_CO: null })];
  assert.deepEqual(advZPompy(h, t0 + 5 * min), { ta: 5.5, set: 29 });
  assert.deepEqual(advZPompy(h, t0 + 18 * min), { ta: 6, set: 30 });
  assert.deepEqual(advZPompy(h, t0 + 29 * min), { ta: 6, set: 30 });      // nieświeży odczyt pominięty
  assert.equal(advZPompy(h, t0 + 70 * min), null);                       // w pobliżu nic nie ma
  assert.deepEqual(advZPompy(h, t0 + 125 * min), { ta: 5, set: null });
  assert.equal(advZPompy([], t0), null);
});
