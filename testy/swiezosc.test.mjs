// Świeżość danych: zapamiętane wartości z chmury nie mogą udawać odczytu sprzed chwili.
// Bez sieci i bez pompy: chmura Tuya jest podstawiona.
process.env.TZ = "Europe/Warsaw";          // godziny na ekranie liczymy w czasie polskim
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import worker from "../server/worker.js";

const PANEL = "https://apertisspzoo-creator.github.io";
const OBCA = [0xaa, 0xbb, 0xcc];              // sesja dawnego zapytania (np. z aplikacji)
let pompaOdpowiada, logi, mojaSesja, wywolania;

// blok opisów z wartościami (0b): pozycja = typ, wartość, długość nazwy, nazwa
function blok(sesja, chunk, nazwa, wartosc) {
  const txt = [...nazwa].flatMap((z) => [z.charCodeAt(0) >> 8, z.charCodeAt(0) & 255]);
  const b = [0x02, ...sesja, 0x04, chunk, 0x0b, 0, 0, 0x00, 0x01, wartosc >> 8, wartosc & 255, txt.length >> 8, txt.length & 255, ...txt, 0xff, 0xff];
  return btoa(String.fromCharCode(...b));
}
const NAZWY = ["T5 zasobnik", "TR pokój", "TA zewn.", "TWout2 wyjście"];
const bloki = (sesja) => NAZWY.map((n, i) => blok(sesja, i, n, 40 + i));

beforeEach(() => {
  pompaOdpowiada = false; logi = []; mojaSesja = null; wywolania = [];
  globalThis.setTimeout = ((org) => (f) => org(f, 0))(globalThis.__st ||= globalThis.setTimeout);
  globalThis.caches = { default: { async match() {}, async put() {} } };
  globalThis.fetch = async (u, o) => {
    const url = new URL(u), p = url.pathname;
    if (url.hostname.includes("githubusercontent")) return new Response("", { status: 404 });
    wywolania.push((o && o.method || "GET") + " " + p);
    if (p === "/v1.0/token") return Response.json({ success: true, result: { access_token: "t" } });
    if (p === "/v1.0/iot-03/devices/pompa/commands") {
      const c = JSON.parse(o.body).commands[0];
      assert.equal(c.code, "sys_sta_cmd");
      mojaSesja = [...atob(c.value)].slice(1, 4).map((z) => z.charCodeAt(0));
      return Response.json({ success: true, result: true });
    }
    if (p === "/v1.0/iot-03/devices/pompa/status")
      return Response.json({ success: true, result: bloki(pompaOdpowiada ? mojaSesja : OBCA)
        .map((value, i) => ({ code: "mod_stat_data_0" + i, value })) });
    if (p === "/v1.0/devices/pompa/logs")
      return Response.json({ success: true, result: { logs: url.searchParams.get("codes").startsWith("mod_stat") ? logi : [], has_next: false } });
    throw new Error("niedozwolony adres: " + p);
  };
});
const naZywo = async () => {
  const r = await worker.fetch(new Request("https://s/", { headers: { Origin: PANEL } }),
    { TUYA_ACCESS_ID: "a", TUYA_ACCESS_SECRET: "b", TUYA_DEVICE_ID: "pompa" }, { waitUntil() {} });
  assert.equal(r.status, 200);
  return r.json();
};
const blisko = (isoCzas, ms) => Math.abs(Date.parse(isoCzas) - ms) < 5000;

test("na żywo: pompa milczy, chmura oddaje zapamiętane wartości - czas danych nie jest czasem pytania", async () => {
  const j = await naZywo();
  assert.equal(j.T5, 40);                       // wartości są, ale nie wiadomo, z kiedy
  assert.equal(j.fresh, false);
  assert.equal(j.data_time, null);
  assert.equal(j.fresh_time, null);
  assert.equal(j.groups.system.time, null);
  assert.ok(blisko(j.timestamp, Date.now()));   // czas pytania zostaje osobno
});

test("na żywo: gdy chmura ma w historii godzinę tych wartości, to ona jest czasem danych", async () => {
  const szescGodzinTemu = Date.now() - 6 * 3600000;
  logi = bloki(OBCA).map((value, i) => ({ code: "mod_stat_data_0" + i, value, event_time: szescGodzinTemu }));
  const j = await naZywo();
  assert.equal(j.fresh, false);
  assert.ok(blisko(j.data_time, szescGodzinTemu), j.data_time);
  assert.ok(blisko(j.fresh_time, szescGodzinTemu), j.fresh_time);
  assert.ok(blisko(j.groups.system.time, szescGodzinTemu));
});

test("na żywo: pompa odpowiedziała teraz - dane są świeże i mają czas odczytu", async () => {
  pompaOdpowiada = true;
  const j = await naZywo();
  assert.equal(j.fresh, true);
  assert.equal(j.groups.system.fresh, true);
  assert.ok(blisko(j.data_time, Date.now()), j.data_time);
  assert.ok(blisko(j.fresh_time, Date.now()), j.fresh_time);
});

test("na żywo: do pompy idzie tylko zapytanie o status, bez nowych adresów chmury", async () => {
  await naZywo();
  const rodzaje = [...new Set(wywolania)].sort();
  assert.deepEqual(rodzaje, ["GET /v1.0/devices/pompa/logs", "GET /v1.0/iot-03/devices/pompa/status",
    "GET /v1.0/token", "POST /v1.0/iot-03/devices/pompa/commands"]);
  assert.equal(wywolania.filter((w) => w.startsWith("POST")).length, 1);
});

// ------------------------------------------------------------------ ekran panelu
// Blok wycięty z index.html: z czego panel bierze godzinę danych i kiedy wolno napisać „NA ŻYWO”.
const html = fs.readFileSync(new URL("../index.html", import.meta.url), "utf8");
const wytnij = (nazwa) => (html.split("// >>> " + nazwa)[1] || "").split("// <<< " + nazwa)[0].replace(/^.*\n/, "");
const { pewnyCzasMs, swiezosc, probaNieudana } = new Function(wytnij("ŚWIEŻOŚĆ DANYCH")
  + "; return { pewnyCzasMs, swiezosc, probaNieudana: typeof probaNieudana === 'function' ? probaNieudana : null };")();
const TERAZ = Date.parse("2026-12-30T20:21:00+01:00"), MIN = 60000, GODZ = 3600000;
const kiedy = (ms) => new Date(ms).toISOString();

test("panel: „NA ŻYWO” tylko przy świeżej odpowiedzi pompy", () => {
  const s = swiezosc({ fresh: true, data_time: kiedy(TERAZ - MIN), timestamp: kiedy(TERAZ) }, "live", TERAZ);
  assert.equal(s.stare, false);
  assert.equal(s.napis, "NA ŻYWO 20:20");
  // zapis loggera sprzed 10 minut jest aktualny, ale nie jest odczytem na żywo
  const c = swiezosc({ fresh: true, data_time: kiedy(TERAZ - 10 * MIN), fresh_time: kiedy(TERAZ - 10 * MIN) }, "cloud", TERAZ);
  assert.equal(c.stare, false);
  assert.equal(c.napis, "POMPA 20:11");
});

test("panel: pompa milczy 6 godzin - godzina danych zamiast „NA ŻYWO”, tryb nieznany", () => {
  // tak odpowiadał serwer przed poprawką: zapamiętane wartości z czasem pytania
  const stary = swiezosc({ fresh: false, data_time: kiedy(TERAZ), timestamp: kiedy(TERAZ), COMP: 68, INVT_KW: 8.5 }, "live", TERAZ);
  assert.equal(stary.stare, true);
  assert.doesNotMatch(stary.napis, /NA ŻYWO|20:21/);
  assert.equal(stary.napis, "BRAK ŚWIEŻYCH DANYCH");
  assert.equal(stary.tryb, "brak świeżych danych");
  // serwer po poprawce podaje, z kiedy są wartości
  const s = swiezosc({ fresh: false, data_time: kiedy(TERAZ - 6 * GODZ), fresh_time: kiedy(TERAZ - 6 * GODZ), timestamp: kiedy(TERAZ) }, "live", TERAZ);
  assert.equal(s.stare, true);
  assert.equal(s.napis, "DANE Z 14:21");
  assert.equal(s.tryb, "dane z 14:21");
});

test("panel: dane starsze niż doba mają także datę", () => {
  const s = swiezosc({ fresh: true, data_time: kiedy(TERAZ - 48 * GODZ) }, "saved", TERAZ);
  assert.equal(s.stare, true);
  assert.equal(s.napis, "DANE Z 28.12 20:21");
  assert.equal(swiezosc({ fresh: false, fresh_time: kiedy(TERAZ - 25 * GODZ) }, "cloud", TERAZ).napis, "DANE Z 29.12 19:21");
  // wczoraj wieczorem to też inny dzień: sama godzina wprowadzałaby w błąd
  assert.equal(swiezosc({ fresh: true, data_time: kiedy(TERAZ - 21 * GODZ) }, "cloud", TERAZ).napis, "DANE Z 29.12 23:21");
});

test("panel: zapis loggera bez odpowiedzi pompy liczy się od ostatniej potwierdzonej odpowiedzi", () => {
  const j = { fresh: false, data_time: kiedy(TERAZ - 3 * MIN), timestamp: kiedy(TERAZ - 3 * MIN), fresh_time: kiedy(TERAZ - 90 * MIN) };
  assert.equal(pewnyCzasMs(j), TERAZ - 90 * MIN);
  assert.equal(swiezosc(j, "cloud", TERAZ).napis, "DANE Z 18:51");
  assert.equal(pewnyCzasMs({ fresh: false, data_time: kiedy(TERAZ) }), 0);
  assert.equal(pewnyCzasMs(null), 0);
});

test("panel: po 45 minutach nawet potwierdzony odczyt jest stary", () => {
  assert.equal(swiezosc({ fresh: true, data_time: kiedy(TERAZ - 45 * MIN) }, "live", TERAZ).stare, false);
  const s = swiezosc({ fresh: true, data_time: kiedy(TERAZ - 46 * MIN) }, "live", TERAZ);
  assert.equal(s.stare, true);
  assert.equal(s.napis, "DANE Z 19:35");
});

// ------------------------------------------------------------------ po nieudanym odczycie na żywo
// Jeden dobry odczyt, potem pompa milczy albo serwer nie odpowiada, a logger nie zapisał nic nowszego.
// Na ekranie zostaje tamten odczyt: jest sprzed kilku minut, ale nie wolno go już podpisać „NA ŻYWO”.
const dobry = { fresh: true, data_time: kiedy(TERAZ - 3 * MIN), fresh_time: kiedy(TERAZ - 3 * MIN), timestamp: kiedy(TERAZ - 3 * MIN) };

test("panel: nieudana próba odczytu zostaje zapamiętana, dopóki na ekranie jest ten sam odczyt", () => {
  assert.equal(typeof probaNieudana, "function");
  // 'failed' - serwer nie odpowiedział, 'silent' - pompa nie odpowiedziała, 'limit' - serwer odmówił odczytu
  for (const stan of ["failed", "silent", "limit"]) assert.equal(probaNieudana(false, stan), true, stan);
  // samo pytanie ('pending') ani odświeżenie bez pytania pompy ('') nie cofają tego, co już wiadomo
  for (const stan of ["pending", ""]) {
    assert.equal(probaNieudana(true, stan), true, stan);
    assert.equal(probaNieudana(false, stan), false, stan);
  }
});

test("panel: po nieudanym odczycie nagłówek podaje godzinę danych, bez „NA ŻYWO” i bez trybu pracy", () => {
  assert.equal(swiezosc(dobry, "live", TERAZ).napis, "NA ŻYWO 20:18");          // przed nieudaną próbą
  for (const stan of ["failed", "silent", "limit"]) {
    const s = swiezosc(dobry, "live", TERAZ, probaNieudana(false, stan));
    assert.equal(s.napis, "DANE Z 20:18", stan);
    assert.equal(s.stare, true, stan);                                          // pomarańczowy, nie zielony
    assert.equal(s.tryb, "dane z 20:18", stan);                                 // tryb pracy: NIEZNANY
  }
});

test("panel: tak samo po powrocie do karty i przy następnym pytaniu - aż do udanego odczytu", () => {
  let nieudany = probaNieudana(false, "failed");                                // powrót do karty, bez dymka
  nieudany = probaNieudana(nieudany, "pending");                                // następne pytanie w toku
  assert.equal(swiezosc(dobry, "live", TERAZ + MIN, nieudany).napis, "DANE Z 20:18");
  nieudany = probaNieudana(nieudany, "");                                       // samo odświeżenie z zapisu loggera
  assert.equal(swiezosc(dobry, "live", TERAZ + 6 * MIN, nieudany).napis, "DANE Z 20:18");
  // udany odczyt to nowe dane na ekranie, bez zapamiętanej nieudanej próby
  const nowy = { fresh: true, data_time: kiedy(TERAZ + 7 * MIN), timestamp: kiedy(TERAZ + 7 * MIN) };
  assert.equal(swiezosc(nowy, "live", TERAZ + 7 * MIN, false).napis, "NA ŻYWO 20:28");
});

test("panel: dane zapamiętane w przeglądarce po nieudanym odczycie też nie są zielone", () => {
  const s = swiezosc(dobry, "saved", TERAZ, true);
  assert.deepEqual([s.napis, s.stare], ["DANE Z 20:18", true]);
});

test("panel: zapis loggera zostaje „POMPA gg:mm” - to nie jest odczyt na żywo i nigdy tak się nie nazywał", () => {
  const s = swiezosc(dobry, "cloud", TERAZ, true);
  assert.deepEqual([s.napis, s.stare, s.tryb], ["POMPA 20:18", false, ""]);
});
