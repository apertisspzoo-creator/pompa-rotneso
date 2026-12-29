// Testy oceny bufora i różnic na piętrach (blok wycięty z index.html).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const kod = html.split("// >>> OCENA BUFORA I PIĘTER")[1].split("// <<< OCENA BUFORA I PIĘTER")[0].replace(/^.*\n/, "");
const { ocenaRoznicy, ocenaBufora, ocenZHistorii, ocBuforZaniza, OC_ROTAMETRY } = new Function("isDefrostRow", kod + "; return { ocenaRoznicy, ocenaBufora, ocenZHistorii, ocBuforZaniza, OC_ROTAMETRY };")(r => r.ROZMRAZANIE === true);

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

// odczyty z 29.12 o 18:18: podłoga nie grzeje, rury mają 21,2–22,4 °C, a czujnik bufora 18,9 °C
const POSTOJ = [21.9, 21.2, 22.4, 21.8, 22.1, 22.3];
test("czujnik bufora zimniejszy od wszystkich rur przy postoju podłogi zaniża", () => {
  assert.deepEqual(ocBuforZaniza(log([...POSTOJ, 18.9]), wartosc), { buf: 18.9, rura: 21.2 });
  assert.equal(ocBuforZaniza(log([...POSTOJ, 21.5]), wartosc), null);
  assert.equal(ocBuforZaniza(log([...POSTOJ, null]), wartosc), null);
  assert.equal(ocBuforZaniza(log([...RANO.slice(0, 6), 19]), wartosc), null);   // podłoga grzeje: nie rozstrzyga
  const l = log([...POSTOJ, 18.9]); l.slice(-3).forEach(w => { w[7] = 21.6; });     // poprawiony czujnik od razu wraca do oceny
  assert.equal(ocBuforZaniza(l, wartosc), null);
});
test("zaniżający czujnik bufora nie przesądza o mieszaniu ani o wzywaniu instalatora", () => {
  const l = log([...RANO.slice(0, 6), 23.1]);
  l.unshift(...log([...POSTOJ, 18.9]).map(w => [w[0] - 3 * 60 * MIN, ...w.slice(1)]));
  const t = ocenZHistorii(bieg(), l, wartosc, T0).bufor.tekst;
  assert.match(t, /Czujnika bufora nie biorę do oceny, bo zaniża.*18,9 °C.*21,2 °C/);
  assert.doesNotMatch(t, /instalator|23,1|Rozstrzygnie/);
});
test("rotametry: 1104 l/h razem, liczone tylko dla grzania po ich ustawieniu", () => {
  assert.equal(OC_ROTAMETRY.lh, 1104);
  assert.doesNotMatch(ocenZHistorii(bieg(), log(), wartosc, T0).bufor.tekst, /rotametr/i);
  const d = OC_ROTAMETRY.odMs + 120 * MIN - T0;
  const o = ocenZHistorii(bieg().map(r => ({ ...r, ts: new Date(Date.parse(r.ts) + d).toISOString() })), log().map(w => [w[0] + d, ...w.slice(1)]), wartosc, T0 + d);
  assert.match(o.bufor.tekst, /Według rotametrów z 29\.12\.2026 piętra biorą razem 1104 l\/h.*nie powinny wciągać/);
  assert.doesNotMatch(o.bufor.tekst, /Z temperatur wychodzi/);   // szacunek około 1100 l/h się zgadza
});
test("rotametry: niezgodność z temperaturami jest pokazana, a za duży przepływ pięter zgłoszony", () => {
  const p = { zas: 29.2, pow: 26, przeplyw: 1612 }, s = [26.1, 25.3, 24.9], r = [21.9, 23.1, 21.2], dt = [4.2, 2.2, 3.7];
  assert.match(ocenaBufora(p, s, r, dt, null, OC_ROTAMETRY).tekst, /1104 l\/h.*Z temperatur wychodzi jednak około 1500 l\/h/);
  assert.match(ocenaBufora({ ...p, przeplyw: 900 }, s, r, dt, null, OC_ROTAMETRY).tekst, /mogą wciągać chłodny powrót/);
});
