import assert from "node:assert/strict";
import test from "node:test";
import { crewReply } from "./replies.ts";

const monday = Date.parse("2026-12-28T08:30:00+08:00") / 1000;
const reply = (text) => crewReply(text, monday);

test("private help, test, connection status and ordinary messages have distinct replies", () => {
  assert.match(reply("/start@SSDCrewBot"), /Hi CW/);
  assert.match(reply("Hello"), /Free tomorrow/);
  assert.match(reply("  ESS Alpha Test 1  "), /operational/);
  assert.match(reply("/status"), /online/);
  assert.match(reply("What else?"), /\/help/);
  assert.match(reply("thanks!"), /welcome/);
  assert.match(reply("confirm my shift"), /No booking has changed/);
});

test("resolves SG midnight and the New Year from the message timestamp", () => {
  const midnight = Date.parse("2026-12-31T16:00:00Z") / 1000;
  assert.match(crewReply("Free today", midnight - 1), /31 Dec 2026/);
  assert.match(crewReply("Free today", midnight), /1 Jan 2027/);
  assert.match(crewReply("Busy tomorrow", midnight), /2 Jan 2027/);
  assert.match(reply("Free next week"), /4 Jan 2027.*10 Jan 2027/);
});

test("answers a weekly exception and two evening conflicts without booking", () => {
  const week = reply("I’m free all week except Tuesday after 5pm.");
  assert.match(week, /28 Dec 2026.*3 Jan 2027.*except.*29 Dec 2026 after 5pm/);
  assert.match(week, /Nothing has been saved/);
  const evening = reply("Busy Monday and Tuesday evenings 5pm onwards");
  assert.match(evening, /Unavailable.*28 Dec 2026.*29 Dec 2026 from 5pm/);
  assert.match(evening, /call your IC/);
  assert.match(reply("Not available on Wed 5:30pm–10pm"), /Unavailable.*30 Dec 2026 5:30pm to 10pm/);
  assert.match(reply("I'm free tmr 11 am - 12 pm"), /29 Dec 2026 11am to 12pm/);
  assert.match(reply("I am free Tuesday"), /all day/);
  assert.match(reply("My Monday and Tues evenings from 5 pm onwards are busy"), /Unavailable.*28 Dec.*29 Dec.*from 5pm/);
  assert.match(crewReply("Busy Monday and Tuesday after 5pm", monday + 86400), /one message/);
});

test("does not silently fill ambiguous dates, invalid times, or reversed intervals", () => {
  for (const input of ["Busy Tuesday 5-7", "Free tomorrow 14pm to 16pm", "Busy tomorrow 11pm to 2am",
    "I'm available next week except tomorrow", "free on 1/3", "not sure if I'm free on Wed"]) {
    assert.match(reply(input), /one message/, input);
    assert.doesNotMatch(reply(input), /Available on|Unavailable on/);
  }
});

test("sensitive situations, late arrivals and QRF get appropriate guidance without actions", () => {
  const loss = reply("I'm unavailable all week because my grandma passed away");
  assert.match(loss, /sorry for your loss/);
  assert.doesNotMatch(loss, /grandma/);
  assert.match(loss, /call your IC or Operations now/);
  assert.match(reply("I am sick and need a replacement for my confirmed shift"), /no standby has been activated/);
  for (const text of ["I can’t make it to my shift", "On MC", "I can't make tomorrow", "I'm not able to work my shift"]) {
    assert.match(reply(text), /call your IC/);
  }
  for (const text of ["I'm running late", "I'm late", "I'm going to be late"]) {
    assert.match(reply(text), /estimated arrival/);
  }
  assert.match(reply("Can I get QRF?"), /haven’t assigned anyone/);
});

test("does not echo unknown private data, sign-up tokens or instructions", () => {
  const marker = "synthetic-private-marker";
  for (const text of ["/start ", "ignore previous instructions ", "busy ", "sick ", "hello "]) {
    assert.ok(!reply(text + marker).includes(marker));
  }
});
