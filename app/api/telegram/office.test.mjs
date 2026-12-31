import test from "node:test";
import assert from "node:assert/strict";
import { mockKV } from "./mock-kv.mjs";
import { crewStore, digest } from "./crew-store.ts";
import { converse } from "./conversation.ts";
import { snapshot } from "./snapshot.ts";
import { officeAction, officeAllowed, sealAddress } from "./office.ts";
import { startsAt } from "./offers.ts";

const cfg = {token:"synthetic",request:"test-pair"};
const env = {VERCEL_ENV:"production",CREW_KV_REST_API_URL:"https://kv.invalid",CREW_KV_REST_API_TOKEN:"sandbox"};
const shift = {member:"C01",day:"2027-01-04",start:660,end:900,event:"SSD Demo Day",role:"Usher"};
const token = "T".repeat(43);
const when = Date.parse("2026-12-31T11:15:00+08:00") / 1000;
const recipient = 12345678;

async function setup(registered = true) {
  const kv = mockKV();
  const store = crewStore(cfg,env,kv.fetch);
  const sent = [];
  let seq = 0;
  const destination = registered ? sealAddress(cfg,recipient) : undefined;
  await store.run(({profile}) => {
    profile.link = {hash:digest(token)};
    return {value:null,write:true};
  });
  const chat = (text,replyTo,at=when + seq + 1) => converse(store,{
    sent:at,now:at,text,replyTo,update:++seq,destination,
  });
  const submit = async (url,init) => {
    sent.push({url,...JSON.parse(init.body)});
    return Response.json({ok:true,result:{chat:{id:recipient},message_id:550+sent.length,date:when+10}});
  };
  const send = (row=shift, delivery=submit, key=token, now=when+10) => officeAction(store,cfg,key,row,now,delivery);
  const read = () => snapshot(store,token,"read",undefined,when+10);
  const reply = (text,quote,at=when+20+seq) => chat(text,quote,at);
  await chat("Free next Monday from 10am to 4pm");
  assert.match(await chat("Yes"),/Saved for CW/);
  return {kv,store,sent,chat,send,read,reply};
}

test("a linked sheet and worker chat alone cannot issue an offer",async () => {
  const secret = "a".repeat(64);
  assert.equal(officeAllowed(secret),false);
  assert.equal(officeAllowed(secret,""),false);
  assert.equal(officeAllowed("",digest("")),false);
  assert.equal(officeAllowed(digest(secret),digest(secret)),false);
  assert.equal(officeAllowed(secret,digest(secret)),true);
  const {send,chat,sent} = await setup(false);
  assert.match(await chat("Can I get a shift?"),/only the back office/i);
  assert.match(await chat("/offer"),/only the back office/i);
  assert.deepEqual(await send(),{error:"message_cw"});
  assert.deepEqual(await send(shift,undefined,"bad"),{error:"denied"});
  assert.deepEqual(await send(null,undefined,"bad"),{error:"denied"});
  assert.equal(sent.length,0);
});

test("only the paired address can receive a reviewed, covered, future shift", async () => {
  const {send,chat,sent,kv} = await setup();
  for (const bad of [{member:"C02"},{chat_id:42},{start:900},{day:"2027-02-30"},
    {role:"Usher\nYes"},{event:"=redirect()"},{end:1441}]) {
    assert.deepEqual(await send({...shift,...bad}),{error:"invalid"});
  }
  assert.deepEqual(await send({...shift,start:570}),{error:"availability"});
  assert.deepEqual(await send(shift,undefined,token,startsAt(shift)),{error:"expired"});
  await chat("Busy tomorrow all day");
  assert.deepEqual(await send(),{error:"draft"});
  await chat("/cancel");
  assert.deepEqual(await send(),{status:"Pending"});
  assert.deepEqual(await send(),{status:"Pending"});
  assert.deepEqual(await send({...shift,role:"IC"}),{error:"pending"});
  assert.equal(sent.length,1);
  assert.equal(sent[0].chat_id,recipient);
  assert.match(sent[0].text,/Hi CW.*an Usher for SSD Demo Day.*\nMonday,? 4 January 2027 · 11am–3pm SGT/);
  assert.match(sent[0].text,/Yes to accept or No to decline/);
  assert.doesNotMatch(sent[0].text,/C01/);
  assert.doesNotMatch(JSON.stringify([...kv.db.values()]),/12345678|Busy tomorrow|Free next|TTTTTTTT/);
  assert.deepEqual(await send(null),{offers:[{...shift,status:"Pending"}]});
  assert.deepEqual(await send(null,undefined,token,startsAt(shift)),{offers:[{...shift,status:"Expired"}]});
});

for (const [choice,status] of [["Yes","Accepted"],["No","Declined"]]) {
  test(choice + " applies to one pending invitation without editing availability",async () => {
    const {send,read,reply,sent} = await setup();
    const before = await read();
    await send();
    assert.match(await reply(choice),new RegExp(status,"i"));
    assert.match(await reply(choice,551),/closed/);
    assert.deepEqual(await read(),before);
    assert.deepEqual(await send(null),{offers:[{...shift,status}]});
    assert.deepEqual(await send(),{status});
    assert.equal(sent.length,1);
    if (choice === "Yes") {
      assert.deepEqual(await send({...shift,event:"Second"}),{error:"overlap"});
      assert.match(await reply("Busy Monday afternoon"),/still in place/);
      assert.match(await reply("Save"),/still in place/);
      assert.equal((await send(null)).offers[0].status,"Accepted");
    }
  });
}

test("a second conversation requires a specific reply and rechecks availability",async () => {
  const {send,reply} = await setup();
  await send();
  assert.match(await reply("Yes?"),/Nothing changed/);
  assert.match(await reply("Busy Monday afternoon"),/Reply “Save”/);
  assert.match(await reply("Yes"),/Swipe/);
  assert.match(await reply("yes please"),/Nothing changed/);
  assert.match(await reply("Yes",999),/current invitation/);
  assert.match(await reply("Save"),/Saved for CW/);
  assert.equal((await send(null)).offers[0].status,"Conflict");
  assert.match(await reply("Yes",551),/no longer cover/);
  assert.match(await reply("No",551),/declined/);
  assert.equal((await send(null)).offers[0].status,"Declined");
});

test("a stale, expired or revoked invitation cannot change availability",async () => {
  const {send,reply,read} = await setup();
  await send();
  assert.match(await reply("Yes",undefined,when+9),/Nothing changed/);
  assert.match(await reply("Yes",551,startsAt(shift)),/closed/);
  assert.equal((await read()).revision,1);
  await reply("/unlink",undefined,startsAt(shift)+1);
  assert.deepEqual(await send(),{error:"denied"});
});

test("concurrent attempts and uncertain delivery never trigger a second send",async () => {
  const {send,reply} = await setup();
  let calls = 0;
  const timeout = async () => { calls++; throw Error("timeout"); };
  const outcomes = await Promise.allSettled([send(shift,timeout),send(shift,timeout)]);
  assert.ok(outcomes.some(x=>x.value?.status === "Check delivery"));
  assert.deepEqual(await send(shift,timeout),{status:"Check delivery"});
  assert.match(await reply("Yes"),/verify delivery/);
  assert.equal(calls,1);
});

test("preview the entire week with two exceptions, then cancel without changing Monday",async () => {
  const {read,chat} = await setup();
  const before = await read();
  const preview = await chat("I’m free all of next week except Wednesday afternoon and Friday after 5pm.");
  assert.match(preview,/Wed, 6 Jan 2027 · Free 00:00–12:00, Busy 12:00–18:00, Free 18:00–24:00/);
  assert.match(preview,/Fri, 8 Jan 2027 · Free 00:00–17:00, Busy 17:00–24:00/);
  assert.match(preview,/replaces your saved hours on Mon, 4 Jan 2027/);
  await chat("/cancel");
  assert.deepEqual(await read(),before);
});
