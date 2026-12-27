// node --test test.mjs — each case is a real trap met on a GTA mosque site on 27 Dec 2026.
import test from "node:test"; import assert from "node:assert/strict"; import { readPage, prove, prayerFingerprint, to24 } from "./lib.mjs";
const m = { geom: null, tz: "America/Toronto" }, D = "2026-12-27", four = (r) => r.row && [r.row.fajr, r.row.dhuhr, r.row.asr, r.row.isha].join(" ");
const page = (t, d = D) => readPage(m, t, d);
test("adhan and iqama columns, either way round", () => {
  assert.equal(four(page("Fajr 6:24 AM 6:45 AM\nDhuhr 12:19 PM 1:15 PM\nAsr 3:05 PM 3:45 PM\nMaghrib 4:48 PM 4:50 PM\nIsha 6:14 PM 7:15 PM")), "06:45 13:15 15:45 19:15");
  assert.equal(four(page("FAJR 6:45 AM ATHAN: 06:22 AM\nDHUHR 12:45 PM ATHAN: 12:17 PM\nASR 3:00 PM ATHAN: 02:27 PM\nMUGHRIB 4:50 PM ATHAN: 04:45 PM\nISHA 7:15 PM ATHAN:06:12 PM")), "06:45 12:45 15:00 19:15"); });
test("Begins | Adhan | Iqamah", () => assert.equal(four(page("Salah Begins Adhan Iqamah\nFajr 6:23 AM 6:30 AM 6:45 AM\nSunrise 7:50 AM\nZawal 12:09 PM - 12:19 PM\nDhuhr 12:19 PM 12:45 PM 1:00 PM\nAsr 3:04 PM 3:30 PM 3:45 PM\nMaghrib 4:47 PM 4:47 PM 4:52 PM\nIsha 6:13 PM 7:15 PM 7:30 PM")), "06:45 13:00 15:45 19:30"));
test("sideways table", () => assert.equal(four(page("FAJR DHUHR ASR MAGHRIB ISHA\nBEGINS 6:05 AM 12:17 PM 3:03 PM 4:45 PM 6:12 PM\nADHAN 6:30 AM 12:45 PM 3:15 PM 4:46 PM 6:15 PM\nIQAMAH 6:45 AM 1:00 PM 3:30 PM 4:49 PM 6:30 PM")), "06:45 13:00 15:30 18:30"));
test("glued text and split digits", () => {
  assert.equal(four(page("STARTS IQAMAH\nFajr6:23 AM6:40 AM\nDhuhr12:18 PM1:00 PM\nAsr3:04 PM3:45 PM\nMaghrib4:47 PM4:51 PM\nIsha6:13 PM7:30 PM\n1:00 PM\nJUMU'AH")), "06:40 13:00 15:45 19:30");
  assert.equal(four(page("FAJR\n6\n:\n45\nAM\nATHAN\n6\n:\n24\nAM\nDHUHR\n12\n:\n40\nPM\nATHAN\n12\n:\n19\nPM\nASR\n4\n:\n00\nPM\nATHAN\n3\n:\n06\nPM\nMAGHRIB\n4\n:\n51\nPM\nATHAN\n4\n:\n48\nPM\nISHA\n6\n:\n45\nPM\nATHAN\n6\n:\n15\nPM")), "06:45 12:40 16:00 18:45"); });
test("refuses: weekend Isha differs (Darul Khair, Abu Huraira, Al-Misbah)", () => {
  assert.ok(!page("Iqamah Times\nFajr 6:45 AM\nDhuhr 1:00 PM\nAsr 3:30 PM\nMaghrib Sunset\nIsha 8:00 PM\nIsha Weekends 7:00 PM").row);
  assert.ok(!page("IQAMAH\nFAJR 6:45 AM\nDHUHR 12:45 PM\nASR 3:30 PM\nMAGHRIB Sunset\nISHA\n8:00 PM\nISHA WKND\n7:00 PM").row);
  assert.ok(!page("Fajr ADHAN 6:24 AM IQAMAH 6:45 AM\nDhuhr ADHAN 12:18 PM IQAMAH 1:15 PM\nAsr ADHAN 3:05 PM IQAMAH 3:45 PM\nMaghrib ADHAN 4:48 PM IQAMAH 4:50 PM\nIsha ADHAN 6:04 PM WEEKEND IQAMAH 6:30 PM\nMon – Fri: 7:15 PM").row); });
test("refuses: prayer-start times only", () => assert.ok(!page("Iqama soon\nFajr 6:24 AM\nDhuhr 12:19 PM\nAsr 3:05 PM\nMaghrib 4:49 PM\nIsha 6:14 PM").row));
test("refuses: summer times left up in December (Bahen)", () => assert.ok(!page("IQAMA TIMES\nFajr 5:15 AM\nDhuhr 1:40 PM\nAsr 5:30 PM\nMaghrib\nIsha 10:00 PM").row));
test("uses today's table, not the next change (Agincourt)", () => assert.equal(four(page("CURRENT PRAYER TIMINGS\nFAJR 6:45 AM\nDHUHR 1:00 PM\nASR 3:30 PM\nMAGHRIB SUNSET\nISHA 7:20 PM\nJUMU'AH 1: 1:00 PM\nNEXT TIME CHANGE – January-11th-2027\nFAJR 6:45 AM\nDHUHR 1:00 PM\nASR 3:45 PM\nMAGHRIB SUNSET\nISHA 7:20 PM")), "06:45 13:00 15:30 19:20"));
test("a December time does not survive the clock change", () => assert.ok(!prove(m, { date: "2027-03-15", fajr: "06:45", dhuhr: "13:00", asr: "15:30", maghrib: null, isha: "19:30" }).ok));
test("fingerprint ignores everything but the prayer block", () => { const b = "Iqama Fajr 6:45 AM Dhuhr 1:00 PM Asr 3:30 PM Maghrib 4:50 PM Isha 7:30 PM"; assert.equal(prayerFingerprint("News A 10:15\n" + b), prayerFingerprint("Donate today!\n" + b)); });
test("times", () => { assert.equal(to24("1:15", "dhuhr"), "13:15"); assert.equal(to24("12:45 am", "isha"), "00:45"); assert.equal(to24("00:00", "maghrib"), null); assert.equal(to24("6:45", "fajr"), "06:45"); });
