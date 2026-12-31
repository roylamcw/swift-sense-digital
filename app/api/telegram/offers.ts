import type { Profile } from "./crew-store.ts";

export type Shift = {
  member: "C01"; day: string; start: number; end: number; event: string; role: string;
};
export type Offer = Shift & {
  status: "Pending" | "Accepted" | "Declined" | "Check delivery" | "Failed";
  created: number;
  messageId?: number;
  delivered?: number;
  answered?: number;
  directReply?: boolean;
};

const date = new Intl.DateTimeFormat("en-GB", {
  weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: "UTC",
});
function time(m: number) {
  const hour = Math.floor(m / 60);
  const minutes = m % 60 ? ":" + String(m % 60).padStart(2, "0") : "";
  return (hour % 12 || 12) + minutes + (hour < 12 ? "am" : "pm");
}
function summary(o: Shift) {
  return date.format(new Date(o.day + "T00:00:00Z")) + " · " + time(o.start) + "–" + time(o.end) + " SGT";
}

export function invitation(o: Shift) {
  const article = /^(?:[aeiou]|IC\b|FOH[M]?\b)/i.test(o.role) ? "an" : "a";
  return "Hi CW, we’d love to have you join the team as " + article + " " + o.role + " for " + o.event +
    ".\n" + summary(o) + "\n\nReply Yes to accept or No to decline.\nSSD Alpha · Practice shift only.";
}

export function startsAt(o: Shift) {
  return Date.parse(o.day + "T00:00:00+08:00") / 1000 + o.start * 60;
}
export function covers(p: Profile, o: Shift) {
  return p.rows.some(r => r.day === o.day && r.free && r.start <= o.start && r.end >= o.end) &&
    !p.rows.some(r => r.day === o.day && !r.free && r.start < o.end && r.end > o.start);
}
export function status(p: Profile, o: Offer, now: number) {
  if (o.status === "Pending" || o.status === "Check delivery") {
    if (now >= startsAt(o)) return "Expired";
    if (o.status === "Pending" && !covers(p, o)) return "Conflict";
  }
  return o.status;
}
export function clash(p: Profile, days: string[]) {
  const problem = p.offers?.find(o => o.status === "Accepted" && days.includes(o.day) && !covers(p, o));
  return problem ? "\nYour hours clash with " + problem.event + " on " + problem.day +
    ". Your accepted practice shift is still in place. Contact Operations." : "";
}

// An answer is only meaningful after the office has sent a specific invitation.
// Once a second conversation starts, require a Telegram reply to that message.
export function answerOffer(p: Profile, answer: string, now: number, sent: number,
  replyTo: number | undefined, hasDraft: boolean) {
  const choice = answer === "yes" || answer === "no";
  const active = p.offers?.find(o => o.status === "Pending" && startsAt(o) > now);
  if (replyTo !== undefined && choice) {
    const target = p.offers?.find(o => o.messageId === replyTo);
    if (target && target !== active) return "That invitation is closed. Nothing changed.";
    if (!target && active) return "Please reply to the current invitation. Nothing changed.";
  }
  if (!active) {
    if (choice && p.offers?.some(o => o.status === "Check delivery" && startsAt(o) > now)) {
      return "The office needs to verify delivery of your invitation. Nothing changed. Use Save or /cancel for availability.";
    }
    return;
  }
  if (!choice) {
    active.directReply = true;
    return;
  }
  const delivered = active.delivered ?? active.created;
  if (sent < delivered || (replyTo === undefined && (hasDraft || active.directReply || sent <= delivered))) {
    return "Nothing changed. Swipe to reply to the invitation with Yes or No." +
      (hasDraft ? " For your availability, use /draft, then send Save or /cancel." : "");
  }
  if (answer === "yes" && !covers(p, active)) {
    return "Your saved hours no longer cover that shift. I haven’t accepted it. Please contact Operations.";
  }
  active.status = answer === "yes" ? "Accepted" : "Declined";
  active.answered = now;
  return (answer === "yes" ? "Thanks, CW! You’ve accepted" : "Thanks for letting us know, CW. You’ve declined") +
    " the practice shift.\n" + active.role + " · " + active.event + "\n" + summary(active) +
    (hasDraft ? "\nYour availability draft is still open. Use /draft to review it." : "");
}
