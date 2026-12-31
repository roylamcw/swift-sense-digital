import assert from "node:assert/strict";
import test from "node:test";
import { checkCrewStorage, crewStore } from "./crew-store.ts";
import { converse, sgTime } from "./conversation.ts";
import { snapshot } from "./snapshot.ts";
import { mockKV } from "./mock-kv.mjs";
import { POST } from "../crew/snapshot/route.ts";

const now = Date.parse("2026-12-28T10:00:00+08:00")/1000;
const cfg = {request:"synthetic",token:"test"};
const env = {VERCEL_ENV:"production",CREW_KV_REST_API_URL:"https://kv.invalid",CREW_KV_REST_API_TOKEN:"synthetic"};

test("the pilot never reuses legacy storage or mixes credentials", async () => {
  const legacy = {VERCEL_ENV:"production",KV_REST_API_URL:"https://old.invalid",KV_REST_API_TOKEN:"old"};
  for (const settings of [legacy, {...legacy, CREW_KV_REST_API_URL:env.CREW_KV_REST_API_URL},
    {...legacy, CREW_KV_REST_API_TOKEN:"synthetic"}, {...env, VERCEL_ENV:"preview"}]) {
    assert.throws(() => crewStore(cfg,settings), /storage_unavailable/);
  }
  const kv = mockKV();
  const store = crewStore(cfg,{...legacy,...env},async (url,init) => {
    assert.equal(init.headers.Authorization,"Bearer synthetic");
    return kv.fetch(url,init);
  });
  const input = {text:"/link",sent:now,now,update:1};
  assert.match(await converse(store,input), /\n\n[\w-]{32}$/);
  const offline = crewStore(cfg,env,async () => new Response("private error",{status:404}));
  await assert.rejects(converse(offline,input),/storage_unavailable/);
});

test("the build checks a disposable session and exposes only fixed status labels", async () => {
  const kv = mockKV();
  assert.equal(await checkCrewStorage({...env,VERCEL_ENV:"preview"},kv.fetch),"inactive");
  assert.equal(await checkCrewStorage({VERCEL_ENV:"production"},kv.fetch),"configuration_failed");
  assert.equal(kv.calls.length,0);
  assert.equal(await checkCrewStorage(env,kv.fetch),"verified");
  const [write,read] = kv.calls;
  assert.equal(write[0],"EVAL");
  assert.match(write[3],/^ssd:crew:check:\{[\da-f-]+\}:calendar$/);
  assert.equal(write[4],write[3].replace("calendar","session"));
  assert.deepEqual(write.slice(5),["","","","probe"]);
  assert.deepEqual(read,["MGET",write[3],write[4]]);
  assert.equal(await checkCrewStorage(env,async()=>{throw Error("sensitive");}),"write_failed");
  assert.equal(await checkCrewStorage(env,async()=>Response.json({result:1})),"read_failed");
});
function scenario() {
  const kv = mockKV();
  let update = 12;
  const store = () => crewStore(cfg,env,kv.fetch);
  const send = (text, time=now, id=++update) => converse(store(),{text, sent:time, now:time, update:id});
  const act = (key,action,rev,time=now) => snapshot(store(),key,action,rev,time);
  return {send,act,kv,store};
}

test("private memory survives cold starts and preserves other hours across corrections", async () => {
  const {send,kv} = scenario();
  assert.match(await send("I'm free tomorrow"), /certain hours/);
  assert.match(await send("2pm to 6pm"), /14:00–18:00/);
  assert.match(await send("actually make that 3pm to 7pm"), /15:00–19:00/);
  assert.match(await send("/mine"), /No upcoming/);
  assert.match(await send("yes"), /revision 1/);
  assert.match(await send("Busy tomorrow 4pm to 5pm"), /Free 15:00–16:00, Busy 16:00–17:00, Free 17:00–19:00/);
  assert.match(await send("save"), /revision 2/);
  assert.match(await send("Am I free tomorrow?"), /Busy 16:00/);
  assert.match(await send("What do you remember?",now+86400), /Free 17:00–19:00/);
  assert.match(await send("yes",now+86400), /no current draft/);
  await send("My relative passed away. synthetic-private-name",now+86400);
  assert.doesNotMatch(JSON.stringify(kv.calls), /synthetic-private-name|passed away|actually make|I'm free/);
});

test("exceptions after confirmation and an incomplete exception continuation", async () => {
  const {send} = scenario();
  await send("I am available next week");
  await send("confirm");
  assert.match(await send("except Tuesday after 5pm"), /5 Jan 2027.*Busy 17:00–24:00/);
  await send("yes");
  assert.match(await send("/mine"), /5 Jan 2027.*Free 00:00–17:00.*Busy 17:00–24:00/);
  await send("Available this week except Friday");
  assert.match(await send("yes"), /certain hours/);
  assert.match(await send("after 3pm"), /1 Jan 2027.*Busy 15:00–24:00/);
  assert.match(await send("/cancel"), /discarded/);
  assert.match(await send("yes"), /no current draft/);
});

test("duplicates, delayed yes, stale drafts, ambiguous corrections and emergencies fail closed", async () => {
  const {send} = scenario();
  await send("Available tomorrow all day",now,1);
  await send("Actually after 10am",now+2,3);
  assert.equal(await send("yes",now+1,2),null);
  assert.match(await send("yes",now+2,4),/revision 1/);
  assert.equal(await send("yes",now+2,4),null);
  await send("Busy Friday all day",now+3,5);
  assert.match(await send("yes",now+1203,6),/no current draft/);
  await send("Busy Friday all day",now+1204,7);
  await send("instead Tuesday 6-7",now+1205,8);
  assert.match(await send("yes",now+1206,9),/no current draft/);
  await send("I am free all week",now+1207,10);
  assert.match(await send("I am sick and need cover",now+1208,11),/call your IC/);
  assert.match(await send("yes",now+1209,12),/no current draft/);
});

test("read-only sheet link expires, is single-use and revocable, ack binds revision", async () => {
  const {send,act,kv} = scenario();
  const code = (await send("/link")).split("\n").pop();
  assert.equal(code.length,32);
  assert.equal(await act(code,"link",undefined,now+600),null);
  assert.equal(await act("A".repeat(32),"link"),null);
  const {token} = await act(code,"link");
  assert.equal(token.length,43);
  assert.equal(await act(code,"link"),null);
  assert.equal(await act("Z".repeat(43),"read"),null);
  assert.deepEqual(await act(token,"read"),{revision:0,availability:[],activity:[]});
  assert.deepEqual(await act(token,"ack",0),{ok:true});
  assert.match(await send("/sheet"),/verified revision 0/);
  await send("free tomorrow 3pm to 7pm");
  assert.match(await send("yes"),/Waiting for the sheet/);
  const data = await act(token,"read");
  assert.deepEqual(data.availability,[["C01","2026-12-29","15:00","19:00","Available",sgTime(now),1]]);
  assert.deepEqual(data.activity,[[1,sgTime(now),"C01","2026-12-29","Availability updated"]]);
  assert.equal(await act(token,"ack",0),null);
  assert.equal(await act(token,"edit",1),null);
  assert.deepEqual(await act(token,"ack",1),{ok:true});
  assert.match(await send("/sheet"),/verified revision 1/);
  assert.ok(!JSON.stringify(kv.calls).includes(code) && !JSON.stringify(kv.calls).includes(token));
  await send("/unlink");
  assert.equal(await act(token,"read"),null);
});

test("two concurrent confirmations cannot double-save", async () => {
  const {send,store} = scenario();
  await send("free tomorrow 9am to 5pm");
  const races = await Promise.allSettled([send("yes"),send("yes")]);
  assert.equal(races.filter(x=>x.status==="fulfilled").length,1);
  assert.equal(await store().run(r=>({value:r.profile.revision})),1);
});

test("invalid sheet, missing authentication and non-production never access the store", async t => {
  const vars={...env,TELEGRAM_PAIR_REQUEST:String(now)+":"+"0".repeat(64),TELEGRAM_BOT_TOKEN:"123456:"+"A".repeat(36)};
  const prior = Object.fromEntries(Object.keys(vars).map(k=>[k,process.env[k]]));
  t.after(()=>{for(const [k,v] of Object.entries(prior)){if(v===undefined) delete process.env[k]; else process.env[k]=v;}});
  Object.assign(process.env,vars);
  const net=t.mock.method(globalThis,"fetch",async()=>{throw Error("no network");});
  function post(auth="") {
    return POST(new Request("https://example.org/api/crew/snapshot",{method:"POST",
      headers:{"content-type":"application/json",authorization:auth},body:JSON.stringify({workbook:"other",action:"read"})}));
  }
  assert.equal((await post()).status,403);
  assert.equal((await post("Bearer "+"p".repeat(43))).status,403);
  process.env.VERCEL_ENV="preview";
  assert.equal((await post()).status,404);
  assert.equal(net.mock.callCount(),0);
});

test("questions cannot save and a restored free interval is continuous", async () => {
  const {send} = scenario();
  await send("Free tomorrow all day");
  assert.match(await send("save?"),/Nothing changed/);
  assert.match(await send("/mine"),/No upcoming/);
  await send("yes");
  await send("Busy tomorrow 1pm to 3pm");
  await send("yes");
  await send("Free tomorrow 1pm to 3pm");
  await send("yes");
  assert.match(await send("/mine"),/Free all day/);
});

test("post-save correction replaces the original pilot window only after yes, including in Sheets", async () => {
  const {send,act,store} = scenario();
  const at = Date.parse("2026-12-31T09:25:00+08:00")/1000;
  await send("I'm free tomorrow from 2pm - 6pm",at);
  assert.match(await send("Yes",at),/revision 1/);
  // First pilot record predates the standalone marker.
  await store().run(({profile})=>{delete profile.log[0].standalone;return {write:true,value:null};});
  const preview = await send("actually make that 3pm-7pm",at+1000);
  assert.match(preview,/Before .*1 Jan 2027.*14:00–18:00\nAfter .*1 Jan 2027.*15:00–19:00/);
  assert.equal(await send("/draft",at+1001),preview);
  assert.match(await send("/mine",at+1002),/Free 14:00–18:00/);
  assert.match(await send("yes",at+1003),/revision 2.*\n.*Free 15:00–19:00/);
  const key = (await send("/link",at+1004)).split("\n").pop();
  const {token} = await act(key,"link",undefined,at+1005);
  const data = await act(token,"read",undefined,at+1006);
  assert.deepEqual(data.availability,[["C01","2027-01-01","15:00","19:00","Available",sgTime(at+1003),2]]);
  assert.equal(data.activity.length,2);
  assert.deepEqual(await act(token,"ack",2,at+1007),{ok:true});
  assert.match(await send("/sheet",at+1008),/verified revision 2/);
});

test("a second correction keeps the same original, absolute day and busy status across midnight",async()=>{
  const {send} = scenario();
  const before = Date.parse("2026-12-31T23:59:00+08:00")/1000;
  await send("Free Saturday 8am to 10am",before);
  await send("yes",before);
  await send("Busy tomorrow 2pm to 6pm",before);
  await send("yes",before);
  assert.match(await send("actually make that 3pm-7pm",before+90),/1 Jan 2027.*Busy 15:00–19:00/);
  assert.match(await send("change it to 4pm–8pm",before+100),/14:00–18:00\nAfter .*Busy 16:00–20:00/);
  await send("yes",before+101);
  const saved = await send("/mine",before+102);
  assert.match(saved,/1 Jan 2027.*Busy 16:00–20:00/);
  assert.match(saved,/2 Jan 2027.*Free 08:00–10:00/);
  assert.doesNotMatch(saved,/14:00|15:00/);
});

test("cancelled, unclear, expired and stale replacements leave the original alone",async()=>{
  const {send,store} = scenario();
  await send("Free tomorrow 2pm-6pm");await send("yes");
  for(const s of ["3pm-7pm","actually 3pm-7pm?","actually 11pm-2am","actually sometime"]){
    await send(s);
    assert.match(await send("yes"),/no current draft/);
  }
  await send("actually 3pm-7pm");
  await send("/cancel");
  assert.match(await send("yes"),/no current draft/);
  await send("actually 3pm-7pm");
  assert.match(await send("yes",now+1200),/no current draft/);
  await send("actually 3pm-7pm",now+1201);
  await store().run(({profile})=>{profile.revision++;return {write:true,value:null};});
  assert.match(await send("yes",now+1202),/saved hours changed/);
  assert.match(await send("/mine",now+1203),/14:00–18:00/);
});

test("a multi-day, merged or overlapping save cannot erase earlier availability",async()=>{
  for(const entries of [["Free next week"],["Free tomorrow 12pm-2pm","Free tomorrow 2pm-6pm"],
    ["Busy tomorrow 3pm-4pm","Free tomorrow 2pm-6pm"]]){
    const {send} = scenario();
    for(const entry of entries){await send(entry);await send("yes");}
    const before = await send("/mine");
    assert.doesNotMatch(await send("actually make that 3pm-7pm"),/Replace your saved/);
    assert.match(await send("yes"),/no current draft/);
    assert.equal(await send("/mine"),before);
  }
});
