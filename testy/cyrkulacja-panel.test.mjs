// Co panel pisze o pompie cyrkulacyjnej (blok wycięty z index.html): bez połączenia z serwerem
// i po zmianie, której serwer nie zapisał, nie wolno pokazać zielonego „pracuje” z pamięci.
process.env.TZ = "Europe/Warsaw";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const kod = (html.split("// >>> STAN CYRKULACJI")[1] || "").split("// <<< STAN CYRKULACJI")[0].replace(/^.*\n/, "");
const { cyStanNapis, cyStanKarty, cyZNiezapisanym, cyNastepnaMs, cyNowszy } = new Function(kod
  + "; const jest = (f) => { try { return eval(f); } catch (e) { return null; } };"
  + " return { cyStanNapis, cyStanKarty, cyZNiezapisanym, cyNastepnaMs: jest('cyNastepnaMs'), cyNowszy: jest('cyNowszy') };")();
const wytnij = (nazwa) => (html.split("// >>> " + nazwa)[1] || "").split("// <<< " + nazwa)[0].replace(/^.*\n/, "");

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

// ------------------------------------------------------------------ serwer nie zapisuje stanu
// Serwer sprawdza gniazdko co 29 minut (zegar chodzi co 5). Stan starszy niż 40 minut znaczy, że sprawdzenia
// nie ma albo nie dało się go zapisać: drugie urządzenie nie może wtedy pokazać zielonego „pracuje”.
test("cyrkulacja w panelu: stan, którego serwer od 40 minut nie potwierdził, jest niepewny", () => {
  const o = { do: "12:40", coDalej: "Harmonogram sam ją wyłączy o 12:40." };
  // 39 minut po sprawdzeniu: zwykły odstęp między sprawdzeniami plus jeden pominięty przebieg zegara
  const jeszcze = { ...pracuje, teraz: T("2026-12-30T12:44") };
  assert.equal(cyStanNapis(jeszcze, { ...o, teraz: jeszcze.teraz }).slowo, "pracuje");
  const stary = { ...pracuje, teraz: T("2026-12-30T12:46") };
  const n = cyStanNapis(stary, { ...o, teraz: stary.teraz });
  assert.deepEqual([n.slowo, n.dalej, n.pracuje], ["nie wiadomo", "sprawdzone 12:05", false]);
  assert.notEqual(n.kolor, ZIELONY);
  const k = cyStanKarty(stary, { ...o, teraz: stary.teraz });
  assert.match(k.stan, /^Nie wiadomo, czy pompa teraz pracuje\. Ostatni znany stan: pracowała, sprawdzone 30\.12, 12:05 \(harmonogram\)\./);
  assert.doesNotMatch(k.stan, /12:40/);                // zapowiedź z harmonogramu też nie jest już pewna
  assert.match(k.blad, /co pół godziny/);
  assert.match(k.blad, /12:05/);
});

test("cyrkulacja w panelu: drugie urządzenie dostaje od serwera stan z gniazdka z ostrzeżeniem, że nie jest zapisany", () => {
  // tak odpowiada serwer, który przełączył gniazdko, ale nie zdołał tego zapisać
  const odp = { teraz: T("2026-12-30T12:12"), polaczona: true, wl: false, t: T("2026-12-30T12:10"), zrodlo: "panel", blad: null, harmonogram: true, niezapisany: true };
  const z = cyZNiezapisanym(odp, null).d;
  const n = cyStanNapis(z, { teraz: odp.teraz });
  assert.deepEqual([n.slowo, n.dalej, n.pracuje], ["stoi", "nie zapisano na serwerze", false]);
  assert.notEqual(n.kolor, ZIELONY);
  assert.match(cyStanKarty(z, { teraz: odp.teraz, coDalej: "" }).blad, /Gniazdko potwierdziło ten stan o 12:10/);
});

// Zmiana, której serwer nie zapisał, jest pamiętana w przeglądarce. Gniazdko potwierdziło ją o konkretnej
// godzinie: po 40 minutach albo po zmianie w harmonogramie nie wolno jej dalej pokazywać jako stanu pompy.
const nz = { wl: false, t: T("2026-12-30T12:10") };
const zSerwera = (g) => ({ ...pracuje, teraz: T("2026-12-30T" + g) });   // serwer nadal pamięta „pracuje” z 12:05

test("cyrkulacja w panelu: niezapisana zmiana ma godzinę potwierdzenia, a nie „stan wyżej potwierdziło gniazdko”", () => {
  const d = cyZNiezapisanym(zSerwera("12:30"), nz).d;
  assert.equal(cyStanNapis(d, { teraz: d.teraz }).slowo, "stoi");
  const k = cyStanKarty(d, { teraz: d.teraz, coDalej: "" });
  assert.match(k.blad, /Gniazdko potwierdziło ten stan o 12:10/);
  assert.doesNotMatch(k.blad, /Stan wyżej potwierdziło gniazdko/);
});

test("cyrkulacja w panelu: po 40 minutach niezapisana zmiana nie jest już stanem pompy", () => {
  assert.equal(cyStanNapis(cyZNiezapisanym(zSerwera("12:50"), nz).d, { teraz: T("2026-12-30T12:50") }).slowo, "stoi");
  const d = cyZNiezapisanym(zSerwera("12:51"), nz).d;
  const n = cyStanNapis(d, { teraz: d.teraz });
  assert.deepEqual([n.slowo, n.dalej, n.pracuje], ["nie wiadomo", "sprawdzone 12:10", false]);
  const k = cyStanKarty(d, { teraz: d.teraz, coDalej: "" });
  assert.match(k.stan, /^Nie wiadomo, czy pompa teraz pracuje\. Ostatni znany stan: stała, sprawdzone 30\.12, 12:10/);
  assert.doesNotMatch(k.stan + k.blad, /Stan wyżej potwierdziło gniazdko|^Stoi/);
  assert.match(k.blad, /nie jest już pewn/);
});

test("cyrkulacja w panelu: po zmianie w harmonogramie niezapisana zmiana też przestaje obowiązywać", () => {
  assert.equal(typeof cyNastepnaMs, "function");
  // odpowiedź na „Wyłącz” o 12:10: harmonogram włączy pompę o 12:20
  const odp = { ...pracuje, teraz: nz.t, wl: false, t: nz.t, zrodlo: "panel", nastepna: { za: 0, min: 12 * 60 + 20, wl: true }, niezapisany: true };
  assert.equal(cyNastepnaMs(odp), T("2026-12-30T12:20"));
  assert.equal(cyNastepnaMs({ ...odp, nastepna: { za: 1, min: 6 * 60, wl: true } }), T("2026-12-31T06:00"));
  assert.equal(cyNastepnaMs({ ...odp, nastepna: null }), null);
  const zapamietana = { ...nz, do: cyNastepnaMs(odp) };
  assert.equal(cyStanNapis(cyZNiezapisanym(zSerwera("12:19"), zapamietana).d, { teraz: T("2026-12-30T12:19") }).slowo, "stoi");
  const po = cyZNiezapisanym(zSerwera("12:21"), zapamietana).d;
  assert.equal(cyStanNapis(po, { teraz: po.teraz }).slowo, "nie wiadomo");
  assert.equal(cyStanNapis(po, { teraz: po.teraz }).pracuje, false);
});

test("cyrkulacja w panelu: starsza odpowiedź serwera nie zastępuje nowszej, ale czas idzie naprzód", () => {
  assert.equal(typeof cyNowszy, "function");
  // jedna kopia serwera oddała stan z gniazdka (12:10, niezapisany), inna oddaje potem stan sprzed awarii (12:05)
  const zGniazdka = { ...pracuje, teraz: T("2026-12-30T12:12"), wl: false, t: T("2026-12-30T12:10"), zrodlo: "panel", niezapisany: true };
  const stary = (g) => ({ ...pracuje, teraz: T("2026-12-30T" + g) });
  const a = cyNowszy(zGniazdka, stary("12:14"));
  assert.deepEqual([a.wl, a.t, a.niezapisany, a.teraz], [false, zGniazdka.t, true, T("2026-12-30T12:14")]);
  assert.equal(cyStanNapis(a, { teraz: a.teraz }).slowo, "stoi");
  // gdy tak zostaje, po 40 minutach ten stan też przestaje być pewny
  const b = cyNowszy(a, stary("12:51"));
  assert.equal(cyStanNapis(b, { teraz: b.teraz }).slowo, "nie wiadomo");
  // nowsza odpowiedź wchodzi w całości, a pierwsza odpowiedź po otwarciu panelu zawsze
  const nowa = { ...pracuje, teraz: T("2026-12-30T12:47"), wl: false, t: T("2026-12-30T12:42"), zrodlo: "gniazdko" };
  assert.equal(cyNowszy(b, nowa), nowa);
  assert.equal(cyNowszy(null, nowa), nowa);
});

// ------------------------------------------------------------------ serwer odpowiedział błędem na pytanie o swoje możliwości
test("panel: błąd serwera przy otwarciu to nie jest „starsza wersja” serwera", () => {
  const { infoSerwera } = new Function(wytnij("ODPOWIEDŹ ZAPIS-INFO") + "; return { infoSerwera: typeof infoSerwera === 'function' ? infoSerwera : null };")();
  assert.equal(typeof infoSerwera, "function");
  const blad = infoSerwera(false, 500, { error: "pamięć KV nie odpowiada" });
  assert.equal(blad.stary, undefined);                 // inaczej panel nie zapyta drugi raz i cyrkulacja nie wróci
  assert.match(blad.blad, /pamięć KV nie odpowiada/);
  assert.match(infoSerwera(false, 502, null).blad, /502/);
  // starszy serwer odpowiada na ten adres zwykłym odczytem pompy, a nowy - opisem możliwości
  assert.deepEqual(infoSerwera(true, 200, { TA: 3.5 }), { stary: true, zapis: true });
  const nowy = { wersja: 3, zapis: true, cyrkulacja: true };
  assert.equal(infoSerwera(true, 200, nowy), nowy);
});
