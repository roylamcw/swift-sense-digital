// Private Alpha only. Generate a fresh preview from this text alone. Never
// echo free-form input, call a model, contact crew or record a commitment.
const HELP = "Hi CW! Try “Free tomorrow from 2pm to 6pm” or “Busy Monday and Tuesday after 5pm”. I can also guide you on a shift clash or QRF. This pilot doesn’t save updates or notify anyone.";
const NO_CHANGE = "Preview only. Nothing has been saved or sent to Operations.";
const CLASH = "If this affects a confirmed shift, call your IC or Operations now with the event, date and reporting time. Your shift hasn’t been released and no standby has been activated.";
const DAY = 86_400_000;
const dateLabel = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Singapore", weekday: "short", day: "numeric", month: "short", year: "numeric",
});
const dayNames = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];

function clock(value: string) {
  const match = /^(1[0-2]|[1-9])(?::([0-5]\d))?\s*(am|pm)$/.exec(value);
  if (!match) return null;
  const minutes = Number(match[2] ?? 0);
  return {
    label: match[1] + (minutes ? ":" + match[2] : "") + match[3],
    time: (Number(match[1]) % 12 + (match[3] === "pm" ? 12 : 0)) * 60 + minutes,
  };
}

function hours(value: string) {
  if (!value) return "";
  if (/^(?:all day|whole day)$/.test(value)) return "all day";
  const range = /^(?:from )?([\d: ]{1,8}[ap]m)\s*(?:to|until|till|-)\s*([\d: ]{1,8}[ap]m)$/.exec(value);
  if (range) {
    const a = clock(range[1]), b = clock(range[2]);
    if (!a || !b || a.time >= b.time) return null;
    return a.label + " to " + b.label;
  }
  const boundary = /^(?:(from|before|after|until) )?([\d: ]{1,8}[ap]m)( onwards?)?$/.exec(value);
  if (!boundary || (!boundary[1] && !boundary[3]) ||
      (boundary[3] && (boundary[1] === "before" || boundary[1] === "until"))) return null;
  const point = clock(boundary[2]);
  return point ? (boundary[1] || "from") + " " + point.label : null;
}

// Only resolve unambiguous patterns. Bare weekdays mean the next occurrence,
// including today. Week-wide exceptions stay inside the specified Mon–Sun.
function availability(input: string, sent: number) {
  const today = sent * 1000;
  const weekday = (new Date(today + 8 * 3600000).getUTCDay() + 6) % 7;
  const label = (offset: number) => dateLabel.format(today + offset * DAY);
  const phrase = input.replace(/^(?:i'm |i am |im |i will be |i'll be )/, "")
    .replace(/^(?:my )?(.{1,100}) (?:is|are) (busy|free|unavailable|available)$/, "$2 $1")
    .replace(/\bfor the (?:whole )?week$/, "all week")
    .replace(/\b(monday|tues(?:day)?|weds|wednesday|thurs(?:day)?|thur|friday|saturday|sunday)\b/g, d => d.slice(0, 3))
    .replace(/\b(?:tmr|tmrw)\b/g, "tomorrow").replace(/\bevenings? (?=(?:from |after )?(?:[4-9]|1[01])(?::\d\d)? ?pm)/g, "");
  const head = /^(not free|not available|unavailable|busy|available|free) (?:on )?(.+)$/.exec(phrase);
  if (!head) return null;
  const free = head[1] === "free" || head[1] === "available";
  let schedule = head[2];
  const week = /^(all week|this week|next week|all this week|all next week)(?: except (.+))?$/.exec(schedule);
  let prefix = free ? "Available" : "Unavailable";
  let monday = 0;
  if (week) {
    monday = (week[1].includes("next") ? 7 : 0) - weekday;
    prefix += " for the week of " + label(monday) + " to " + label(monday + 6);
    if (!week[2]) return prefix + ".";
    schedule = week[2].replace(/^on /, "");
    prefix += ", except";
  }
  const days = /^(today|tomorrow|mon|tue|wed|thu|fri|sat|sun)(?: (?:and|&) (mon|tue|wed|thu|fri|sat|sun))?(?: (.+))?$/.exec(schedule);
  if (!days) return null;
  const relative = days[1] === "today" || days[1] === "tomorrow";
  if (relative && (week || days[2])) return null;
  const offset = (d: string) => week ? monday + dayNames.indexOf(d) : (dayNames.indexOf(d) - weekday + 7) % 7;
  const first = relative ? Number(days[1] === "tomorrow") : offset(days[1]);
  if (days[2] && offset(days[2]) <= first) return null;
  const dates = label(first) + (days[2] ? " and " + label(offset(days[2])) : "");
  const slot = hours(days[3] ?? "");
  if (slot === null) return null;
  return prefix + " on " + dates + (slot ? " " + slot + "." :
    ". Is that all day or only certain hours? Please resend the full message with the hours or “all day”.");
}

export function crewReply(raw: string, sent: number) {
  const text = raw.trim().toLowerCase().replace(/[’‘]/g, "'").replace(/[–—]/g, "-")
    .replace(/\s+/g, " ").replace(/[.!]+$/, "").replace(/^\/(start|help|status)@ssdcrewbot$/, "/$1");
  if (text === "ess alpha test 1") {
    return "Hello CW! Your message has been received. ESS Alpha Telegram is operational.";
  }
  if (text === "/status" || text === "status" || text === "ping" || text === "are you there?") {
    return "I’m online, CW. Private replies are active around the clock. Roster updates and crew notifications are off.";
  }
  if (/\b(bereavement|passed away|death in (the|my) family)\b/.test(text)) {
    return "I’m sorry for your loss. You don’t need to share personal details here. " + CLASH;
  }
  if (/\b(sick|unwell|ill|on mc|emergency|can'?t make|cannot make|cancel(?:ling)?|drop (?:my )?shift)\b/.test(text) ||
      (/\b(shift|job|report|work|attend|come|duty)\b/.test(text) &&
       /\b(can'?t|cannot|unable|not able|won't|unavailable|busy|not available|not free|clash)\b/.test(text))) {
    return "I’m sorry you’re dealing with this. " + CLASH;
  }
  if (/\b(running late|be late|i'm late|im late|i am late|delayed|late for|mins? late|minutes? late)\b/.test(text)) {
    return "Please call your IC now with the event, reporting point and estimated arrival time. I haven’t notified anyone.";
  }
  if (/\b(qrf|standby|replacement|cover my shift|swap)\b/.test(text)) {
    return "QRF is the standby team. For cover, give Operations the event, role, date and shift time. Wait for confirmation. I haven’t assigned anyone or changed a shift.";
  }
  if (/\b(roster|my shifts?|bookings?|schedule|confirm|confirmed|accept)\b/.test(text)) {
    return "I can’t check or confirm shifts yet. Please verify your event and reporting time with Operations. No booking has changed.";
  }
  if (/\b(free|available|availability|busy|unavailable|blocked)\b/.test(text)) {
    const preview = availability(text, sent);
    const prompt = preview ? "My reading in Singapore time — " + preview :
      "Please include your availability, day and times in one message, for example “Busy Tuesday from 5pm to 10pm”. Use Singapore time.";
    const warning = /\b(busy|unavailable|not free|not available|except|blocked)\b/.test(text)
      ? " If this affects a confirmed shift, call your IC now." : "";
    return prompt + "\n" + NO_CHANGE + warning;
  }
  if (/^(?:thanks|thank you|cheers)\b/.test(text)) return "You’re welcome, CW. Send /help for examples.";
  if (/^(?:hi|hello|hey|good morning|good evening|good afternoon|\/help|\/start)\b/.test(text)) return HELP;
  return "I can help with availability, cancellations, late arrivals and QRF. Send /help for examples. Each message stands alone. No changes have been made.";
}
