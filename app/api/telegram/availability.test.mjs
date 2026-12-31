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

test("CW’s multi-exception week uses the Singapore calendar and preserves both exclusions", () => {
  const sent = Date.parse("2026-12-31T11:15:00+08:00") / 1000;
  const plan = parsePlan("I’m free all of next week except Wednesday afternoon and Friday after 5pm.", sent);
  const week = parsePlan("Free next week", sent);
  assert.deepEqual(plan.slots.slice(0, 7), week.slots);
  assert.deepEqual(plan.slots.slice(7), [
    slot("2027-01-06", 720, 1080, false), slot("2027-01-08", 1020, 1440, false)
  ]);
  assert.deepEqual(parsePlan("except for Wednesday afternoon and Friday after 5pm", sent, week), plan);
  assert.deepEqual(parsePlan("Available the whole of next week, but I'm busy Wed afternoon & Fri after 5 pm", sent), plan);
  assert.deepEqual(parsePlan("actually after 6pm", sent, plan).slots.slice(7), [
    plan.slots[7], slot("2027-01-08", 1080, 1440, false)
  ]);
});

test("shared and distinct windows, day parts, weekday ranges and follow-up hours", () => {
  assert.deepEqual(parse("Free next Monday through Friday 8am to noon"), parse("Free weekdays next week in the morning"));
  assert.deepEqual(parse("Busy next week apart from Mon, Wed and Fri evenings").slots.slice(7),
    ["04", "06", "08"].map(day => slot("2027-01-" + day, 1080, 1320)));
  assert.deepEqual(parse("Free next weekend").slots, [slot("2027-01-09", 0, 1440), slot("2027-01-10", 0, 1440)]);
  assert.deepEqual(parse("Free next Mon morning, Wed 3pm-7pm, and Fri evening").slots, [
    slot("2027-01-04", 480, 720), slot("2027-01-06", 900, 1140), slot("2027-01-08", 1080, 1320)
  ]);
  const pending = parse("Free next week except Monday afternoon and Friday");
  assert.deepEqual(pending.need, { days: ["2027-01-08"], free: false });
  assert.deepEqual(parse("evening", pending), parse("Free next week except Monday afternoon, Friday evening"));
});

test("never save a partial exception list", () => {
  for (const phrase of ["Wednesday afternoon and", "Wednesday afternoon and Friday sometime",
    "Wednesday afternoon and tomorrow 9am-2pm", "Wednesday afternoon and Friday after 5pm except Sunday",
    "Wednesday afternoon and Friday after 5pm and accept the role", "Wednesday and Friday 3-7",
    "Wednesday afternoon and free Friday", "Wednesday afternoon and Friday 11pm-2am",
    "Wednesday afternoon and Friday after 5pm or Saturday", "Wednesday afternoon, Friday too",
    "Wednesday afternoon and Friday 3pm-7pm?", "Wednesday afternoon and " + "Fri morning and ".repeat(16) + "Sun evening"]) {
    assert.equal(parse("Free all of next week except " + phrase), "unclear", phrase);
  }
  assert.equal(parse("Free next week except"), "unclear");
  assert.equal(parse("Free next week except Friday afternoon and Wednesday 4-5"), "unclear");
  assert.equal(parse("Free next Friday to Monday"), "unclear");
});

test("sharing explicit hours across relative dates retains support for older inputs", () => {
  assert.deepEqual(parse("Busy tomorrow and Friday afternoon").slots,
    [slot("2026-12-29", 720, 1080, false), slot("2027-01-01", 720, 1080, false)]);
  assert.equal(parse("Free all week except ."), "unclear");
  assert.equal(parse("Free next week and Wednesday afternoon"), "unclear");
});

test("natural work phrases and named changes preserve other exceptions", () => {
  const preview = parse("I can work next week, but I can't make it Wednesday afternoon and Friday after 5pm");
  assert.deepEqual(preview, parse("Free next week except Wed afternoon and Fri after 5pm"));
  const edited = parse("Actually, make Wednesday 2pm to 4pm",preview);
  assert.deepEqual(edited,parse("Free next week except Wed 2pm to 4pm and Fri after 5pm"));
  assert.deepEqual(parse("I can't work Tuesday morning"), parse("Busy Tue 8am–12pm"));
  assert.equal(parse("Change Wednesday to 3-7",preview),"unclear");
  assert.equal(parse("Change Wednesday to 3pm-7pm",parse("Busy Wed morning and Wed evening")),"unclear");
});
