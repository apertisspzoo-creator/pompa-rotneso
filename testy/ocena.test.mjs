// Testy oceny bufora i różnic na piętrach (blok wycięty z index.html).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const kod = html.split("// >>> OCENA BUFORA I PIĘTER")[1].split("// <<< OCENA BUFORA I PIĘTER")[0].replace(/^.*\n/, "");
const { ocenaRoznicy, ocenaBufora, ocenZHistorii } = new Function("isDefrostRow", kod + "; return { ocenaRoznicy, ocenaBufora, ocenZHistorii };")(r => r.ROZMRAZANIE === true);

const T0 = Date.parse("2026-12-26T09:30:00Z"), MIN = 60000;
const pompa = (min, x = {}) => ({ ts: new Date(T0 - min * MIN).toISOString(), COMP: 39, S3V1: true, MOD_OK: true, fresh: true, TWwy1: 30.2, TWW1: 27.1, FLOW: 1606, ...x });
const M = ["g1z", "g1p", "g2z", "g2p", "g3z", "g3p", "buf"];
const wartosc = (m, w) => w[M.indexOf(m) + 1] ?? null;
const RANO = [25.9, 21.7, 27.4, 21.0, 26.4, 23.2, null];   // odczyty z 26.12 ok. 10:30
const log = (t = RANO) => Array.from({ length: 24 }, (_, i) => [T0 - (23 - i) * 5 * MIN, ...t]);
const bieg = (x) => [90, 75, 60, 45, 30, 15, 0].map(m => pompa(m, x));

test("różnica na piętrze: progi", () => {
  assert.deepEqual([null, -1, 1.9, 2, 3, 7, 7.1].map(x => ocenaRoznicy(x).slowo),
    ["brak danych", "błędny odczyt", "mała", "dobra", "dobra", "dobra", "za duża"]);
  assert.equal(ocenaRoznicy(1.5).stan, "info");
  for (const dt of [0.5, 1.5, 2.5, 5, 8]) assert.doesNotMatch(ocenaRoznicy(dt).rada, /obniż/i);
});
test("odczyty z 26.12: piętra w normie, do pięter idzie chłodniejsza woda, biegi nie są winne", () => {
  const o = ocenZHistorii(bieg(), log(), wartosc, T0);
  assert.deepEqual(o.pietra.map(x => [x.g, +x.dt.toFixed(1), x.stan]), [["g2", 6.4, "ok"], ["g3", 3.2, "ok"], ["g1", 4.2, "ok"]]);
  assert.equal(o.bufor.stan, "uwaga");
  assert.equal(+o.bufor.spadek.toFixed(1), 3.6);
  assert.match(o.bufor.tekst, /około 1100 l\/h, nie więcej/);
  assert.match(o.bufor.tekst, /ile wraca do pompy ciepła \(27,1 °C\).*bufor, w którym cała woda się miesza.*podłączony prawidłowo.*Rozstrzygnie to czujnik w buforze/);
  assert.doesNotMatch(o.bufor.tekst, /dłonią|instalator/);   // próba dłonią zrobiona 27.12.2026
  assert.doesNotMatch(o.bufor.tekst, /Obniż/);
});
test("bufor: gorący środek wskazuje na styk czujników, chłodny na mieszanie w buforze", () => {
  const b = buf => ocenaBufora({ zas: 30, pow: 27, przeplyw: 1600 }, [26, 27, 26], [22, 22, 22], [4, 5, 4], buf).tekst;
  assert.match(b(29.8), /bufor jej nie miesza.*przylegają/);
  assert.match(b(27), /miesza się w buforze.*Przyłącza są prawidłowe.*trójnikiem/);
});
test("bufor: chłodniejsza woda niepodobna do powrotu nie przesądza o mieszaniu w buforze", () => {
  assert.match(ocenaBufora({ zas: 32, pow: 26, przeplyw: 1600 }, [29, 29, 29], [24, 24, 24], [5, 5, 5], null).tekst, /najpewniej w buforze albo czujniki słabo/);
});
test("bufor: za szybkie pompy pięter to podejrzenie do potwierdzenia, nie rada zmiany biegu", () => {
  const o = ocenaBufora({ zas: 30, pow: 26, przeplyw: 1000 }, [28, 28, 28], [26, 26, 26], [2, 2, 2], 27);
  assert.match(o.tekst, /około 2000 l\/h, więcej.*potwierdź to czujnikiem bufora/);
  assert.doesNotMatch(o.tekst, /Obniż/);
  assert.doesNotMatch(o.tekst, /przyłącza/);
});
test("bufor: mały spadek jest w porządku, cieplejsze piętra niż pompa to błąd czujników", () => {
  const p = { zas: 30, pow: 26, przeplyw: 1600 };
  assert.equal(ocenaBufora(p, [29, 29, 29], [25, 25, 25], [4, 4, 4], null).stan, "ok");
  assert.equal(ocenaBufora(p, [33], [], [], null).tytul, "Odczyty się nie zgadzają");
  assert.equal(ocenaBufora(p, [], [25], [], 28).stan, "brak");
});
test("nie ocenia przy postoju, ciepłej wodzie, rozmrażaniu, starych danych i zaraz po starcie", () => {
  for (const x of [{ COMP: 0 }, { S3V1: false }, { ROZMRAZANIE: true }, { MOD_OK: false }, { fresh: false }, { TWW1: null }])
    assert.equal(ocenZHistorii(bieg(x), log(), wartosc, T0), null, JSON.stringify(x));
  assert.equal(ocenZHistorii([60, 45].map(m => pompa(m, { COMP: 0 })).concat([30, 15, 0].map(m => pompa(m))), log(), wartosc, T0), null);
  assert.equal(ocenZHistorii([], [], wartosc, T0), null);
});
test("dziura w historii przerywa spokojny bieg, a ocena nie sięga dalej niż 12 godzin", () => {
  assert.equal(ocenZHistorii([90, 45, 0].map(m => pompa(m)), log(), wartosc, T0), null);
  assert.equal(ocenZHistorii(bieg(), log(), wartosc, T0 + 14 * 60 * MIN), null);
});
test("czujnik ogrzany dłonią nie psuje oceny, nawet gdy jest chłodniejszy niż woda z pompy", () => {
  for (const cieplo of [34, 27]) {
    const l = log(); l.slice(-4, -1).forEach(w => { w[4] = cieplo; });   // powrót z piętra, wiersze sprzed 5–15 minut
    const p = ocenZHistorii(bieg(), l, wartosc, T0).pietra[0];
    assert.equal(+p.dt.toFixed(1), 6.4);
  }
  const l = log(); l.forEach((w, i) => { w[4] = i % 2 ? 21 : 27; });
  assert.equal(ocenZHistorii(bieg(), l, wartosc, T0).pietra[0].stan, "brak");
});
