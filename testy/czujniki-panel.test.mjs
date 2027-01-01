// Co zakładka „Czujniki” pisze o stanie czujników (blok wycięty z index.html): gdy czujnik w salonie milczy,
// nagłówek ma to powiedzieć wprost, a nie pisać „Działa 9 z 9”.
process.env.TZ = "Europe/Warsaw";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const kod = (html.split("// >>> STAN CZUJNIKÓW")[1] || "").split("// <<< STAN CZUJNIKÓW")[0].replace(/^.*\n/, "");
const { czNaglowek, czSalonOpis } = new Function(kod + "; return { czNaglowek, czSalonOpis };")();

const T = (s) => Date.parse(s + "+01:00"), MIN = 60000;
const TERAZ = T("2027-01-01T12:17");
const rury = (x = {}) => ({ teraz: TERAZ, ostatni: T("2027-01-01T12:13"), dziala: 9, bez: 0, swieze: true, ...x });
const salon = (ts, x = {}) => ({ ts, t: 22.2, rh: 48, bat: 100, ...x });

test("nagłówek: wszystko działa, salon jest w liczniku", () => {
  const n = czNaglowek(rury({ salon: salon(T("2027-01-01T12:13")) }));
  assert.deepEqual(n, { txt: "Działa 10 z 10 czujników, ostatni odczyt 12:13.", uwaga: false, salon: "" });
});
test("nagłówek: salon milczy od wczoraj - licznik go odejmuje, ostrzeżenie ma datę i godzinę", () => {
  const n = czNaglowek(rury({ salon: salon(T("2026-12-31T23:53")) }));
  assert.equal(n.txt, "Działa 9 z 10 czujników, ostatni odczyt 12:13.");
  assert.equal(n.salon, "Salon nie odpowiada od 31 grudnia, 23:53.");
});
test("nagłówek: salon milczy od dzisiaj - wystarczy godzina", () => {
  assert.equal(czNaglowek(rury({ salon: salon(T("2027-01-01T09:05")) })).salon, "Salon nie odpowiada od 09:05.");
});
test("nagłówek: krótka przerwa to jeszcze nie awaria, próg 20 minut", () => {
  assert.equal(czNaglowek(rury({ salon: salon(TERAZ - 19 * MIN) })).salon, "");
  assert.notEqual(czNaglowek(rury({ salon: salon(TERAZ - 21 * MIN) })).salon, "");
});
test("nagłówek: milczy cały sterownik - jedna przyczyna, bez obwiniania salonu", () => {
  const n = czNaglowek(rury({ swieze: false, ostatni: T("2026-12-31T23:53"), salon: salon(T("2026-12-31T23:53")) }));
  assert.match(n.txt, /^Sterownik milczy\. Ostatni odczyt: 31 grudnia, 23:53\./);
  assert.deepEqual([n.uwaga, n.salon], [true, ""]);
});
test("nagłówek: serwer nigdy nie miał odczytu z salonu - liczy tylko 9 czujników na rurach", () => {
  assert.deepEqual(czNaglowek(rury({ salon: null, bez: 2 })),
    { txt: "Działa 9 z 9 czujników, ostatni odczyt 12:13. Bez przypisanego miejsca: 2.", uwaga: false, salon: "" });
});

test("salon na rysunku: świeży odczyt z wilgotnością", () => {
  const o = czSalonOpis(salon(T("2027-01-01T12:13")), TERAZ, true);
  assert.deepEqual(o, { t: "22,2°", dol: "wilg. 48%", stary: false, alarm: false });
  assert.equal(czSalonOpis(salon(T("2027-01-01T12:13"), { rh: null }), TERAZ, true).dol, "");
});
test("salon na rysunku: odczyt z wczoraj ma datę, nie samą godzinę", () => {
  assert.deepEqual(czSalonOpis(salon(T("2026-12-31T23:53")), TERAZ, true), { t: "22,2°", dol: "31.12 23:53", stary: true, alarm: true });
  assert.equal(czSalonOpis(salon(T("2027-01-01T09:05")), TERAZ, true).dol, "o 09:05");
});
test("salon na rysunku: po dobie ciszy znika temperatura, a ostrzeżenie zostaje", () => {
  assert.deepEqual(czSalonOpis(salon(T("2026-12-30T08:00")), TERAZ, true), { t: "—", dol: "30.12 08:00", stary: true, alarm: true });
});
test("salon na rysunku: gdy milczy cały sterownik, odczyt jest stary, ale bez alarmu", () => {
  const o = czSalonOpis(salon(T("2026-12-31T23:53")), TERAZ, false);
  assert.deepEqual([o.stary, o.alarm], [true, false]);
});
