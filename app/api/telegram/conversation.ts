import { randomBytes } from "node:crypto";
import { parsePlan, type Plan, type Slot } from "./availability.ts";
import { digest, type Profile, type Row, type Store } from "./crew-store.ts";
import { crewReply } from "./replies.ts";

export function sgTime(sent: number) {
  return new Date((sent + 28800) * 1000).toISOString().slice(0, 16).replace("T", " ");
}
export const clock = (m: number) => String(Math.floor(m / 60)).padStart(2, "0") + ":" + String(m % 60).padStart(2, "0");
const formatter = new Intl.DateTimeFormat("en-GB", {weekday:"short", day:"numeric", month:"short", year:"numeric", timeZone:"UTC"});
const dayLabel = (day: string) => formatter.format(new Date(day + "T00:00:00Z"));
const daysOf = (slots: Slot[]) => [...new Set(slots.map(s => s.day))].sort();

// Replace the overlapping minutes only. Preserve both edges of any earlier
// window and never infer availability in an unknown gap.
export function overlay(old: Row[], slots: Slot[], revision: number, updated: string) {
  let rows = [...old];
  for (const s of slots) {
    const next: Row[] = [];
    for (const r of rows) {
      if (r.day !== s.day || r.end <= s.start || s.end <= r.start) next.push(r);
      else {
        if (r.start < s.start) next.push({...r, end:s.start});
        if (r.end > s.end) next.push({...r, start:s.end});
      }
    }
    next.push({...s, revision, updated});
    rows = next;
  }
  const joined: Row[] = [];
  for (const row of rows.sort((a,b) => a.day.localeCompare(b.day) || a.start - b.start)) {
    const last = joined.at(-1);
    if (last && last.day === row.day && last.free === row.free && last.end === row.start) {
      joined[joined.length-1] = {...last, end:row.end, revision, updated};
    } else joined.push(row);
  }
  return joined;
}

function lines(rows: Row[], days: string[]) {
  return days.map(d => {
    const parts = rows.filter(s => s.day === d).map(s =>
      (s.free ? "Free " : "Busy ") + (s.start === 0 && s.end === 1440 ? "all day" : clock(s.start) + "–" + clock(s.end)));
    return dayLabel(d) + " · " + (parts.join(", ") || "No hours saved");
  }).join("\n");
}

function linkState(p: Profile) {
  if (!p.link) return "Google Sheets isn’t linked yet. Use /link to connect it.";
  if (p.link.ack !== p.revision) return "Waiting for the sheet to confirm revision " + p.revision + ".";
  return "The sheet verified revision " + p.revision + " on " + p.link.at + " SGT.";
}

// A merged row can include older hours. Offer implicit edits only for a
// standalone save. Revision one also supports the original pilot record.
function lastSlot(p: Profile) {
  const event = p.log[0];
  if (!event || event.revision !== p.revision || event.days.length !== 1 ||
      !(event.standalone ?? (p.revision === 1))) return;
  const rows = p.rows.filter(r => r.day === event.days[0]);
  if (rows.length === 1 && rows[0].revision === p.revision) return rows[0];
}

function proposedRows(plan: Plan, p: Profile, at: string) {
  if (plan.replaceRevision === undefined) return overlay(p.rows, plan.slots, p.revision+1, at);
  const old = lastSlot(p);
  if (!old || plan.replaceRevision !== p.revision || plan.slots.length !== 1 ||
      old.day !== plan.slots[0].day || old.free !== plan.slots[0].free) return null;
  // A correction replaces the entire original window. Any hours removed
  // become unknown. Other days are left untouched.
  return overlay(p.rows.filter(r => r !== old), plan.slots, p.revision+1, at);
}

function draftText(plan: Plan, p: Profile, at: string) {
  if (plan.need) {
    return "You’re " + (plan.need.free ? "free" : "busy") + " on " +
      plan.need.days.map(dayLabel).join(" and ") + ". All day or certain hours? Try “2pm to 6pm” or “after 5pm”.";
  }
  const result = proposedRows(plan, p, at);
  if (!result) return null;
  if (plan.replaceRevision !== undefined) {
    const days = daysOf(plan.slots);
    return "Replace your saved hours for C01 (Singapore time)?\n" +
      "Before  " + lines(p.rows, days) + "\nAfter  " + lines(result, days) +
      "\n\nHours left out become unknown. Reply “yes” to replace or /cancel to keep the original.";
  }
  const details = lines(result, daysOf(plan.slots));
  if (result.length > 500 || details.length > 3200) return null;
  const warning = plan.slots.some(s => !s.free) ? "\nFor a confirmed shift, call your IC. No one will be notified." : "";
  return "Here’s how C01 would look in Singapore time.\n" + details +
    "\n\nNothing has been saved yet. Reply “yes” to save, correct the hours, or send /cancel." + warning;
}

const HELP = "Hi CW! You’re testing as C01. Try “I’m free tomorrow”. I’ll ask about hours, then you can correct them or reply “yes”.\n\n" +
  "/mine shows saved availability. /cancel discards a draft. /sheet checks sync. I can’t release shifts or call standby crew.";
const AGAIN = "I couldn’t pin down the change. Please give the day and hours together, e.g. “Busy Friday after 5pm”. No change is pending.";
const YES = /^(?:yes|yep|yeah|save|save it|confirm|yes please|yes save it|looks good|\/save)$/;
const SHOW = /^(?:\/mine|my availability|show (?:me )?my availability|what(?:'s| is) my availability|what do you remember|when am i free|what have i saved|what did i save)$/;
const STOP = /^(?:no|nope|discard|cancel|cancel that|never mind|nevermind|\/cancel)$/;

export type Input = { text:string; sent:number; now:number; update:number };
export async function converse(store: Store, input: Input): Promise<string | null> {
  const {sent, now, update} = input;
  const text = input.text.trim().toLowerCase().replace(/[’‘]/g, "'").replace(/\s+/g, " ")
    .replace(/[.!?]+$/, "").replace(/^(\/\w+)@ssdcrewbot$/, "$1");
  const at = sgTime(now), today = at.slice(0,10);
  // Invites and private commands are never included in a conversation draft.
  if (/^\/start(?: |$)/.test(text) || text === "/help" || text === "help") return HELP;
  if (text === "ess alpha test 1") return "Hello CW! Your message has been received. SSD Crew Alpha is operational.";
  if (["/status","status","ping","are you there"].includes(text)) {
    return "I’m online, CW. You’re paired as C01. Use /mine to check saved hours and /sheet to check Google Sheets.";
  }
  // All calendar changes go through an explicit preview. Simple reads and
  // courtesy responses cannot be mistaken for permission to change a shift.
  return store.run<string | null>(({profile:p, session:s}) => {
    if (s.last && (sent < s.last.sent || (sent === s.last.sent && update <= s.last.update) || update === s.last.update)) {
      return {value:null};
    }
    s.last = {sent,update};
    const finish = (value: string) => ({value, write:true});
    const draft = (s.expires ?? 0) > now ? s.draft : undefined;
    const reset = () => { delete s.draft; delete s.expires; };
    if (!draft) reset();
    if (s.code && s.code.expires <= now) delete s.code;
    if (/[?？]$/.test(input.text.trim()) && (YES.test(text) || STOP.test(text) ||
        text === "/unlink" || text === "/link")) {
      return finish("Nothing changed. " + (draft ? "Use /draft to review, then send yes to save or /cancel to discard." :
        "Send /help for examples."));
    }
    if (text === "/sheet") return finish(linkState(p));
    if (text === "/link") {
      reset();
      const code = randomBytes(24).toString("base64url");
      s.code = {hash:digest(code), expires:now+600};
      return finish("Paste this one-time code into the private SSD Crew Alpha sheet’s connection prompt within 10 minutes. Keep it private.\n\n" + code);
    }
    if (text === "/unlink") {
      reset(); delete s.code; delete p.link;
      return finish("Sheet sync access revoked. Your saved availability and the existing sheet have been kept.");
    }
    if (STOP.test(text)) {
      reset();
      return finish(draft ? "Draft discarded. Your saved hours are unchanged." : "There’s no open draft. No shifts have changed.");
    }
    if (SHOW.test(text) || /^\/mine \d+$/.test(text)) {
      const days = daysOf(p.rows).filter(d => d >= today);
      const page = text.startsWith("/mine ") ? Number(text.slice(6)) : 1;
      const part = days.slice((page-1)*7, page*7);
      if (!part.length) return finish(days.length ? "That page is empty. Try /mine." :
        "No upcoming hours saved for C01. Try “Free tomorrow from 9am to 5pm”." + (draft ? " You still have an unsaved draft." : ""));
      return finish("C01 · Saved availability in Singapore time\n" + lines(p.rows, part).slice(0,3300) +
        (days.length > 7*page ? "\nFor more dates, send /mine " + (page+1) + "." : "") +
        "\nUnlisted times are unknown." + (draft ? "\nAn unsaved draft is separate. Use /draft to review it." : ""));
    }
    const query = /^(?:am i (?:free|available|busy)|what about|show me|how about|what have i got) (?:on )?(.+)$/.exec(text);
    if (query) {
      const q = parsePlan("free " + query[1], sent);
      if (!q || q === "unclear") return finish("Which day should I check? Try “Am I free tomorrow?”");
      const days = q.need?.days ?? daysOf(q.slots);
      return finish("C01 · Saved hours only (SGT)\n" + lines(p.rows, days).slice(0,3300) + "\nUnlisted times are unknown.");
    }
    if (text === "/draft") return finish((draft && draftText(draft,p,at)) || "No open draft. Send your availability to begin.");
    if (YES.test(text)) {
      if (!draft) return finish("There’s no current draft. Please send the day and hours again.");
      if (draft.need) return finish(draftText(draft,p,at) || AGAIN);
      if (!draft.slots.length || draft.slots.some(r=>r.day < today)) {
        reset(); return finish("The dates have changed since that preview. Please resend your availability.");
      }
      const days = daysOf(draft.slots);
      const revision = p.revision+1;
      const rows = proposedRows(draft, p, at);
      if (!rows) { reset(); return finish("Your saved hours changed. Check /mine and try again."); }
      if (rows.length>500) { reset(); return finish("That would exceed the sheet’s capacity. Nothing changed."); }
      const standalone = draft.slots.length === 1 &&
        (draft.replaceRevision !== undefined || !p.rows.some(r => r.day === days[0]));
      p.rows = rows;
      p.revision = revision;
      p.log = [{revision, saved:at, days, standalone}, ...p.log].slice(0,100);
      reset();
      return finish("Saved for C01 · revision " + revision + " (SGT)\n" + lines(rows,days) + "\n" + linkState(p));
    }
    // A follow-up exception can target the last confirmed all-day block.
    // Only the exception is saved. Reapplying old days could erase a correction.
    let plan = parsePlan(text,sent,draft);
    // Reuse the same explicit time-correction grammar after a save. Do not
    // interpret a bare time, a different day or a question as a replacement.
    if (!draft && (!plan || plan === "unclear")) {
      const old = lastSlot(p);
      if (old && old.day >= today) {
        const edit = parsePlan(text, sent, {slots:[old], replaceRevision:p.revision});
        if (edit && edit !== "unclear" && edit.replaceRevision !== undefined) plan = edit;
      }
    }
    if (draft?.replaceRevision !== undefined && /^(?:and|also|except)\b/.test(text)) {
      plan = "unclear";
    }
    if (!draft && text.startsWith("except ") && p.log.length) {
      const saved = p.rows.filter(r => r.revision === p.revision && r.day >= today);
      if (saved.length && saved.every(r => r.free && r.start === 0 && r.end === 1440)) {
        const amendment = parsePlan(text,sent,{slots:saved});
        if (amendment && amendment !== "unclear") {
          plan = {...amendment,slots:amendment.slots.slice(saved.length)};
        }
      }
    }
    if (plan && plan !== "unclear" && !/[?？]$/.test(input.text.trim())) {
      const preview = draftText(plan,p,at);
      if (!preview || plan.slots.some(r=>r.day < today)) {
        reset(); return finish("Please send a smaller range of upcoming dates. Nothing changed.");
      }
      s.draft = plan; s.expires = now+1200;
      return finish(preview);
    }
    // Never allow a later 'yes' to accept an older draft after a failed correction.
    reset();
    const info = crewReply(input.text,sent);
    if (/^I’m sorry|^Please call|^QRF is|^I can’t check/.test(info)) return finish(info);
    if (plan || /\b(actually|instead|change|except|also)\b/.test(text)) return finish(AGAIN);
    if (info.startsWith("Hi CW")) return finish(HELP);
    if (info.startsWith("You’re welcome")) return finish(info);
    return finish("I can remember availability, check saved hours and guide you on shift changes. Try /mine or /help. No change is pending.");
  });
}
