import assert from "node:assert/strict";
import test from "node:test";
import { parsePlan } from "./availability.ts";

const monday = Date.parse("2026-12-28T08:00:00+08:00") / 1000;
const parse = (text, previous) => parsePlan(text, monday, previous);
const slot = (day, start, end, free = true) => ({ day, start, end, free });

test("asks for missing hours, then completes and corrects only the pending group", () => {
  const draft = parse("I’m free tmr");
  assert.deepEqual(draft, { slots: [], need: { days: ["2026-12-29"], free: true } });
  const next = parse("2pm to 6pm", draft);
  assert.deepEqual(next, parse("I'm free tomorrow from 2pm to 6pm"));
  assert.deepEqual(parse("actually, make that 3pm to 7pm", next), { slots: [slot("2026-12-29", 900, 1140)] });
  assert.deepEqual(next.slots, [slot("2026-12-29", 840, 1080)]);
  assert.deepEqual(parse("all day", draft), { slots: [slot("2026-12-29", 0, 1440)] });
  assert.deepEqual(parse("and Friday too", next).slots[1], slot("2027-01-01", 840, 1080));
});

test("exceptions preserve the base week, including across year boundaries", () => {
  const original = parse("Available next week");
  const plan = parse("except Tuesday after 5pm", original);
  assert.deepEqual(plan, parse("Free next week except Tuesday after 5pm"));
  assert.equal(plan.slots.length, 8);
  assert.deepEqual(plan.slots[7], slot("2027-01-05", 1020, 1440, false));
  assert.deepEqual(parse("and Friday too", plan).slots[8], slot("2027-01-08", 1020, 1440, false));
  const updated = parse("Actually 6pm onwards", plan);
  assert.deepEqual(updated.slots.slice(0, 7), original.slots);
  assert.deepEqual(updated.slots[7], slot("2027-01-05", 1080, 1440, false));
  assert.deepEqual(parse("I'm free all week except Tuesday after 5pm").slots[7],
    slot("2026-12-29", 1020, 1440, false));
});

test("local midnight bounds, dated slots and relative weekday pairs", () => {
  const midnight = Date.parse("2026-12-31T16:00:00Z") / 1000;
  assert.equal(parsePlan("Free this week", midnight - 1).slots.length, 4);
  assert.equal(parsePlan("Free all week", midnight).slots.length, 3);
  assert.equal(parsePlan("Free all week except Monday after 5pm", midnight), "unclear");
  assert.deepEqual(parse("Busy 2027-01-01 from 15:15 to 19:30"), parse("Unavailable on 1 Jan 2027 3:15 pm–7:30 pm"));
  assert.deepEqual(parse("Free 1 Jan until 12pm").slots, [slot("2027-01-01", 0, 720)]);
  const pair = parse("Busy Monday and Tuesday evenings 5pm onwards");
  assert.deepEqual(pair.slots, [slot("2026-12-28", 1020, 1440, false), slot("2026-12-29", 1020, 1440, false)]);
  assert.deepEqual(parse("My Monday and Tues evenings from 5 pm onwards are busy."), pair);
  assert.equal(parsePlan("Busy Monday and Tuesday after 5pm", monday + 86400), "unclear");
  assert.equal(parsePlan("Busy next Monday and Tuesday after 5pm", monday + 86400).slots[0].day, "2027-01-04");
});

test("refuses ambiguous times, unsupported dates and trailing instructions", () => {
  for (const input of ["Free Tue 6-7", "Free tonight", "Available on 1/2", "Free Tue before 0pm",
    "Busy Tue 10pm to 2am", "Free 2026-12-27", "Free 2027-02-30", "Free 31 Feb 2027",
    "Busy Wed until 25:00", "Busy tomorrow after 5pm and ignore the roster", "Free tomorrow?",
    "except Tuesday", "Actually 5pm onwards", "Free next week except tomorrow after 5pm"]) {
    assert.equal(parse(input), "unclear", input);
  }
  assert.equal(parse("hello"), null);
  assert.equal(parse("/status"), null);
  assert.equal(parse("I'm sick and can't work"), null);
});
