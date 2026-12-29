import test from "node:test";
import assert from "node:assert/strict";
import { sheepSeasonAt, nextSheepChange } from "../js/sheep-season.js";

const january = Date.parse("2027-01-01T00:00:00+08:00");
const february = Date.parse("2027-02-01T00:00:00+08:00");
const march = Date.parse("2027-03-01T00:00:00+08:00");

for (const [instant, season, next] of [
  ["2026-01-15T04:00:00Z", "", january],
  ["2026-12-31T15:59:59.999Z", "", january],
  ["2026-12-31T16:00:00Z", "january", february],
  ["2027-01-31T15:59:59.999Z", "january", february],
  ["2027-01-31T16:00:00Z", "february", march],
  ["2027-02-28T15:59:59.999Z", "february", march],
  ["2027-02-28T16:00:00Z", "", null],
  ["2028-02-15T04:00:00Z", "", null]
]) {
  test(`羊年背景依台灣時間判定當前主題及下次切換時間（${instant}）`, () => {
    const now = new Date(instant);
    assert.equal(sheepSeasonAt(now), season);
    assert.equal(nextSheepChange(now), next);
  });
}
