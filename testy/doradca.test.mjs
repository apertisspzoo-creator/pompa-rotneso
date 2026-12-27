// Testy podpowiedzi zadanej CO (blok wycięty z index.html).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const kod = html.split("// >>> DORADCA CO")[1].split("// <<< DORADCA CO")[0].replace(/^.*\n/, "");
const { advLicz, advDoba, advKrok } = new Function(kod + "; return { advLicz, advDoba, advKrok };")();
const krzywa = ta => 28 + (10 - Math.max(-15, Math.min(10, ta))) * 0.4;     // krzywa #9 z panelu
const bliskie = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} ≠ ${b}`);

test("bez odczytu z salonu liczy samą krzywą", () => {
  assert.deepEqual(advLicz(krzywa, 0, 21.5, null, null), { base: 32, corr: 0, advice: 32 });
  assert.equal(advLicz(krzywa, 0, null, 21, { set: 29, ta: 0 }).advice, 32);
});
test("bez historii nastaw poprawia krzywą o różnicę w salonie", () => {
  bliskie(advLicz(krzywa, 0, 21.5, 20.5, null).corr, 1.3);
  bliskie(advLicz(krzywa, 0, 21.5, 22.5, null).corr, -1.3);
});
test("wychodzi od wody, przy której salon naprawdę ma swoją temperaturę", () => {
  // 25.12.2026: nastawa 29, średnio 3,5 °C, w salonie 21,7 przy celu 21,5; krzywa sama dałaby 30,6
  const r = advLicz(krzywa, 3.5, 21.5, 21.7, { set: 29, ta: 3.5 });
  bliskie(r.base + r.corr, 29 - 0.26);
  assert.equal(r.advice, 29);
  // ta sama nastawa i salon, ale jutro o 5 K zimniej: woda w górę tylko o tyle, ile mówi krzywa
  assert.equal(advLicz(krzywa, -1.5, 21.5, 21.7, { set: 29, ta: 3.5 }).advice, 31);
});
test("poprawka nie przekracza 3 °C", () => {
  bliskie(advLicz(krzywa, 0, 21.5, 15, null).corr, 3);
  bliskie(advLicz(krzywa, 0, 21.5, 24, { set: 26, ta: 0 }).corr, -3);
});
test("średnia z doby przed odczytem, a przy małej liczbie odczytów brak", () => {
  const t0 = Date.parse("2026-12-26T12:00:00Z");
  const h = (n, x) => Array.from({ length: n }, (_, i) => ({ ts: new Date(t0 - i * 15 * 60000).toISOString(), TA: 4, SET_CO: i < 48 ? 31 : 29, ...x }));
  assert.deepEqual(advDoba(h(200), t0), { ta: 4, set: 30 });
  assert.deepEqual(advDoba(h(200, { SET_CO: null }), t0), { ta: 4, set: null });
  assert.equal(advDoba(h(20), t0), null);
});
test("dwa stopnie na dobę tylko przy dużym ochłodzeniu", () => {
  assert.deepEqual([[-3, 4], [-2, 4], [4, null], [5, -3]].map(([sr, dotad]) => advKrok(sr, dotad)), [2, 1, 1, 1]);
});
