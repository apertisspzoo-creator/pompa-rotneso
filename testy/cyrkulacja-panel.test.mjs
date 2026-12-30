// Co panel pisze o pompie cyrkulacyjnej (blok wycięty z index.html): bez połączenia z serwerem
// i po zmianie, której serwer nie zapisał, nie wolno pokazać zielonego „pracuje” z pamięci.
process.env.TZ = "Europe/Warsaw";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const kod = (html.split("// >>> STAN CYRKULACJI")[1] || "").split("// <<< STAN CYRKULACJI")[0].replace(/^.*\n/, "");
const { cyStanNapis, cyStanKarty, cyZNiezapisanym } = new Function(kod + "; return { cyStanNapis, cyStanKarty, cyZNiezapisanym };")();

const T = (s) => Date.parse(s + "+01:00");
const ZIELONY = "#34d399";
// stan z serwera z 12:05: pompa pracuje, harmonogram wyłączy ją o 12:40
const pracuje = { teraz: T("2026-12-30T12:05"), polaczona: true, wl: true, t: T("2026-12-30T12:05"), zrodlo: "harmonogram",
  blad: null, harmonogram: true, nastepna: { za: 0, min: 12 * 60 + 40, wl: false } };

test("cyrkulacja w panelu: z połączeniem pokazuje stan z serwera", () => {
  const n = cyStanNapis(pracuje, { teraz: T("2026-12-30T12:06"), do: "12:40" });
  assert.deepEqual([n.slowo, n.dalej, n.kolor, n.pracuje], ["pracuje", "do 12:40", ZIELONY, true]);
  const k = cyStanKarty(pracuje, { teraz: T("2026-12-30T12:06"), coDalej: "Harmonogram sam ją wyłączy o 12:40." });
  assert.equal(k.stan, "Pracuje, sprawdzone 30.12, 12:05 (harmonogram). Harmonogram sam ją wyłączy o 12:40.");
  assert.equal(k.blad, "");
});

test("cyrkulacja w panelu: po nieudanym odczycie - brak połączenia i godzina ostatniego sprawdzenia, bez zielonego „pracuje”", () => {
  const o = { teraz: T("2026-12-30T14:28"), brakOd: T("2026-12-30T12:10"), do: "12:40", coDalej: "Harmonogram sam ją wyłączy o 12:40." };
  const n = cyStanNapis(pracuje, o);
  assert.equal(n.slowo, "brak połączenia");
  assert.equal(n.dalej, "sprawdzone 12:05");
  assert.notEqual(n.kolor, ZIELONY);
  assert.equal(n.pracuje, false);                      // bez zielonego kółka i bez ruchu w rurze
  const k = cyStanKarty(pracuje, o);
  assert.match(k.stan, /^Brak połączenia z serwerem od 12:10\./);
  assert.match(k.stan, /sprawdzon[ey] 30\.12, 12:05/);
  assert.match(k.stan, /Nie wiadomo, czy teraz pracuje/);
  assert.doesNotMatch(k.stan, /^Pracuje|12:40/);       // ani stan z pamięci, ani godzina, która już minęła
});

test("cyrkulacja w panelu: brak połączenia, gdy stan nigdy nie był znany albo jest z innego dnia", () => {
  const n = cyStanNapis({ polaczona: true, wl: null, t: null }, { teraz: T("2026-12-30T14:28"), brakOd: T("2026-12-30T14:28") });
  assert.deepEqual([n.slowo, n.dalej, n.pracuje], ["brak połączenia", "", false]);
  const wczoraj = cyStanNapis(pracuje, { teraz: T("2026-12-31T08:00"), brakOd: T("2026-12-31T07:58") });
  assert.equal(wczoraj.dalej, "sprawdzone 30.12 12:05");
});

test("cyrkulacja w panelu: w trakcie wysyłania polecenia napis się nie zmienia", () => {
  const n = cyStanNapis(pracuje, { teraz: T("2026-12-30T12:06"), wysylam: true, brakOd: 0, do: "12:40" });
  assert.deepEqual([n.slowo, n.dalej], ["wysyłam…", ""]);
});

test("cyrkulacja w panelu: zmiana niezapisana na serwerze - stan z gniazdka i osobne ostrzeżenie", () => {
  const odp = { ...pracuje, teraz: T("2026-12-30T12:10"), wl: false, t: T("2026-12-30T12:10"), zrodlo: "panel", nastepna: null, niezapisany: true };
  const n = cyStanNapis(odp, { teraz: T("2026-12-30T12:10") });
  assert.deepEqual([n.slowo, n.dalej, n.pracuje], ["stoi", "nie zapisano na serwerze", false]);
  assert.notEqual(n.kolor, ZIELONY);
  const k = cyStanKarty(odp, { teraz: T("2026-12-30T12:10"), coDalej: "" });
  assert.match(k.stan, /^Stoi, sprawdzone 30\.12, 12:10 \(zmiana z panelu\)\./);
  assert.match(k.blad, /Serwer nie zapisał tej zmiany/);
});

test("cyrkulacja w panelu: po odświeżeniu strony niezapisana zmiana nie znika", () => {
  const nz = { wl: false, t: T("2026-12-30T12:10") };
  // serwer nadal pamięta stan sprzed zmiany
  const a = cyZNiezapisanym(pracuje, nz);
  assert.deepEqual([a.d.wl, a.d.t, a.d.niezapisany, a.d.nastepna, a.czysc], [false, nz.t, true, null, false]);
  assert.equal(cyStanNapis(a.d, { teraz: T("2026-12-30T12:12") }).slowo, "stoi");
  // serwer sprawdził gniazdko po zmianie: jego stan jest już prawdziwy, ostrzeżenie znika
  const pozniej = { ...pracuje, wl: false, t: T("2026-12-30T12:45"), zrodlo: "gniazdko" };
  const b = cyZNiezapisanym(pozniej, nz);
  assert.deepEqual([b.d, b.czysc], [pozniej, true]);
  // bez zapamiętanej zmiany nic się nie dzieje
  assert.deepEqual(cyZNiezapisanym(pracuje, null), { d: pracuje, czysc: false });
});
