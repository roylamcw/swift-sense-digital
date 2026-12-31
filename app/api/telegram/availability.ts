// Singapore local calendar. Slots are ordered, with exclusive end minutes.
// Parse the entire phrase or ask for clarification. Do not keep user text.
export type Slot = { day: string; start: number; end: number; free: boolean };
export type Plan = { slots: Slot[]; need?: { days: string[]; free: boolean }; replaceRevision?: number };
type Hours = Pick<Slot, "start" | "end">;

const DAY = 86_400_000;
const week = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
const months = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const full = { start: 0, end: 1440 };
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const weekday = (ms: number) => (new Date(ms).getUTCDay() + 6) % 7;

function minute(text: string) {
  const t = /^(\d{1,2})(?::([0-5]\d))? ?([ap]m)?$/.exec(text);
  if (!t) return -1;
  const hour = Number(t[1]), mins = Number(t[2] ?? 0);
  if (t[3]) return hour < 1 || hour > 12 ? -1 : (hour % 12 + (t[3] === "pm" ? 12 : 0)) * 60 + mins;
  return t[2] && hour < 24 ? hour * 60 + mins : -1;
}

function hours(text: string): Hours | null {
  if (/^(?:all day|whole day|the whole day|full day)$/.test(text)) return full;
  // Always preview these local day-part defaults as exact hours before saving.
  const part = /^(?:in the )?(morning|afternoon|evening)s?$/.exec(text);
  if (part) {
    if (part[1] === "morning") return { start: 480, end: 720 };
    if (part[1] === "afternoon") return { start: 720, end: 1080 };
    return { start: 1080, end: 1320 };
  }
  const range = /^(?:from )?([\d: ]{1,7}(?:[ap]m)?) ?(?:to|until|till|-) ?([\d: ]{1,7}(?:[ap]m)?)$/.exec(text);
  if (range) {
    const start = minute(range[1].trim()), end = minute(range[2].trim());
    return start >= 0 && end > start ? { start, end } : null;
  }
  const after = /^(?:from|after) (.+?)(?: onwards?)?$|^(.+) onwards?$/.exec(text);
  if (after) {
    const start = minute(after[1] ?? after[2]);
    return start >= 0 ? { start, end: 1440 } : null;
  }
  const before = /^(?:before|until|till) (.+)$/.exec(text);
  const end = before ? minute(before[1]) : -1;
  return end > 0 ? { start: 0, end } : null;
}

function single(value: string, today: number, inside?: string[]) {
  if (value === "today") return iso(today);
  if (value === "tomorrow") return iso(today + DAY);
  const index = week.indexOf(value);
  if (index !== -1) {
    // Anchor exceptions to the stated week, including when it is next week.
    if (inside) {
      const candidates = inside.filter(d => weekday(Date.parse(d)) === index);
      return candidates.length === 1 ? candidates[0] : "";
    }
    return iso(today + ((index - weekday(today) + 7) % 7) * DAY);
  }
  const named = /^(\d{1,2}) ([a-z]{3})(?: (\d{4}))?$/.exec(value);
  if (named) {
    const month = months.indexOf(named[2]);
    if (month < 0) return "";
    let year = Number(named[3]) || new Date(today).getUTCFullYear();
    if (!named[3] && month < new Date(today).getUTCMonth()) year++;
    value = [year, String(month + 1).padStart(2, "0"), named[1].padStart(2, "0")].join("-");
  }
  const ms = Date.parse(value);
  return ms >= today && ms <= today + 90 * DAY && iso(ms) === value ? value : "";
}

function target(text: string, today: number, inside?: string[]) {
  text = text.replace(/^on /, "");
  const span = /^(all week|(?:all )?(this|next) (week|weekdays|weekend)|the rest of this week)(?: (.+))?$/.exec(text);
  if (span && !inside) {
    const next = span[2] === "next";
    const start = next ? 7 - weekday(today) : 0;
    const days = Array.from({ length: next ? 7 : 7 - weekday(today) }, (_, i) => iso(today + (i + start) * DAY));
    if (span[3] === "weekdays") days.splice(Math.max(0, days.length - 2));
    if (span[3] === "weekend") days.splice(0, Math.max(0, days.length - 2));
    return days.length ? { days, tail: span[4] ?? "all day" } : null;
  }
  const range = /^(mon|tue|wed|thu|fri|sat|sun) ?(?:to|through|till|-) ?(mon|tue|wed|thu|fri|sat|sun)(?: (.+))?$/.exec(text);
  if (range) {
    const from = week.indexOf(range[1]), to = week.indexOf(range[2]);
    if (from >= to) return null;
    text = week.slice(from, to + 1).join(" and ") + " " + (range[3] ?? "all day");
  }
  const d = /^(today|tomorrow|mon|tue|wed|thu|fri|sat|sun|\d{4}-\d\d-\d\d|\d{1,2} [a-z]{3}(?: \d{4})?)(?: (.+))?$/.exec(text);
  if (!d) return null;
  const days = [single(d[1], today, inside)];
  let tail = d[2] ?? "";
  while (tail.startsWith("and ")) {
    const more = /^and (mon|tue|wed|thu|fri|sat|sun)(?: (.+))?$/.exec(tail);
    if (!more) return null;
    days.push(single(more[1], today, inside));
    tail = more[2] ?? "";
  }
  if (days.some((day, i) => !day || day < iso(today) || (inside && !inside.includes(day)) ||
      (i > 0 && days[i - 1] >= day))) return null;
  return { days, tail };
}

function add(slots: Slot[], days: string[], free: boolean, tail: string): Plan | "unclear" {
  if (slots.length + days.length > 24) return "unclear";
  if (!tail) return { slots, need: { days, free } };
  const time = hours(tail);
  if (!time) return "unclear";
  return { slots: [...slots, ...days.map(day => ({ day, free, ...time }))] };
}

function exception(plan: Plan, text: string, today: number): Plan | "unclear" {
  if (plan.need || !plan.slots.length) return "unclear";
  const free = plan.slots[0].free;
  const base = plan.slots.filter(s => s.free === free);
  if (base.some(s => s.start !== 0 || s.end !== 1440)) return "unclear";
  return windows(text, today, !free, plan.slots, base.map(s => s.day));
}

function windows(text: string, today: number, free: boolean, slots: Slot[] = [], inside?: string[]): Plan | "unclear" {
  // Keep a shared "next" or "this" for every day in a list.
  if (!inside && /^(?:on )?(next|this) (?:mon|tue|wed|thu|fri|sat|sun)\b/.test(text)) {
    text = text.replace(/^on /, "");
    const monday = (text.startsWith("next ") ? 7 : 0) - weekday(today);
    inside = Array.from({ length: 7 }, (_, i) => iso(today + (monday + i) * DAY));
    text = text.slice(5);
  }

  // "Mon and Tue after 5pm" shares a window. "Mon morning and Tue
  // after 5pm" has two independent windows, both within the stated week.
  const parts = text.replace(/^on /, "").split(" and ");
  let result: Plan = { slots };
  for (let i = 0; i < parts.length; i++) {
    let clause = parts[i];
    while (i + 1 < parts.length && (week.includes(parts[i]) ||
        /^(?:today|tomorrow|\d{4}-\d\d-\d\d|\d{1,2} [a-z]{3}(?: \d{4})?)$/.test(parts[i]))) {
      clause += " and " + parts[++i];
    }
    const part = target(clause, today, inside);
    if (!part || (!part.tail && i + 1 < parts.length)) return "unclear";
    // Do not mix a week anchor and a floating weekday in separate clauses.
    if (!inside && parts.length > 1 && /\b(?:week|weekend|weekdays)\b/.test(clause)) return "unclear";
    const next = add(result.slots, part.days, free, part.tail);
    if (next === "unclear") return "unclear";
    result = next;
  }
  return result;
}

export function parsePlan(raw: string, sent: number, previous?: Plan): Plan | "unclear" | null {
  if (raw.length > 320 || !Number.isSafeInteger(sent) || sent < 1_000_000_000 || sent > 4_000_000_000) return "unclear";
  const today = Math.floor((sent + 8 * 3600) / 86400) * DAY;
  const input = raw.toLowerCase().trim().replace(/[’‘]/g, "'").replace(/[–—]/g, "-")
    .replace(/[.!]+$/, "").replace(/\s+/g, " ")
    .replace(/\b(monday|tues(?:day)?|weds|wednesday|thurs(?:day)?|thur|friday|saturday|sunday)\b/g, s => s.slice(0, 3))
    .replace(/^(actually|instead),\s*/, "$1 ")
    .replace(/, ?(?=(?:mon|tue|wed|thu|fri|sat|sun)\b)/g, " and ")
    .replace(/, /g, " ").replace(/ & /g, " and ")
    .replace(/^(?:i'm |i am |im |i will be |i'll be )/, "")
    .replace(/^can(?: work| do| make it) /, "free ")
    .replace(/^i can(?: work| do| make it) /, "free ")
    .replace(/^(?:i )?(?:can't|cannot) (?:work|do|make it) /, "busy ")
    .replace(/^(?:my )?(.{1,100}) (?:is|are) (busy|free|unavailable|available)$/, "$2 $1")
    .replace(/\b(?:for )?the (?:whole |entire )?week\b/, "all week")
    .replace(/\b(?:all of|the whole of|the whole|the entire|for all of) (this|next) week\b/, "$1 week")
    .replace(/\b(?:weekdays|mon to fri) (this|next) week\b/, "$1 weekdays")
    .replace(/\b(this|next) week (?:weekdays|mon to fri)\b/, "$1 weekdays")
    .replace(/\b(?:except for|apart from|excluding)\b/g, "except")
    .replace(/^(free|available) (.+?) but (?:(?:i'm|i am) )?(?:busy|unavailable|not free) /, "$1 $2 except ")
    .replace(/^(free|available) (.+?) but (?:i )?(?:can't|cannot) (?:work|make it) /, "$1 $2 except ")
    .replace(/\b(?:12 )?noon\b/g, "12pm")
    .replace(/\b(?:tmr|tmrw)\b/g, "tomorrow")
    .replace(/\bevenings? (?=(?:after |from )?(?:[4-9]|1[01])(?::\d\d)? ?pm)/g, "");
  const text = input.replace(/^(?:actually |instead )?(?:make (?:that|it) |change (?:that|it) to )?/, "");
  const explicit = /^(free|available|not free|not available|busy|unavailable|blocked) (.+)$/.exec(text);
  if (explicit) {
    const [main, except, extra] = explicit[2].split(" except ");
    if (extra !== undefined || except === "") return "unclear";
    const plan = windows(main, today, ["free", "available"].includes(explicit[1]));
    return except && plan !== "unclear" ? exception(plan, except, today) : plan;
  }
  if (previous) {
    if (text.startsWith("except ")) return exception(previous, text.slice(7), today);
    const { slots, need } = previous;
    // A named change in a preview edits only one unambiguous window.
    // With a week and exclusions, the named exception takes precedence.
    const edit = /^(?:actually (?:make )?|change |make )(mon|tue|wed|thu|fri|sat|sun) (?:to )?(.+)$/.exec(input);
    if (edit && !need && slots.length) {
      const dates = [...new Set(slots.map(s => s.day))];
      const day = single(edit[1], today, dates);
      const selected = slots.filter(s => s.day === day);
      const exceptions = selected.filter(s => s.free !== slots[0].free);
      const candidates = exceptions.length ? exceptions : selected;
      const time = hours(edit[2]);
      if (!time || candidates.length !== 1 || day < iso(today)) return "unclear";
      return {...previous, slots: slots.map(s => s === candidates[0] ? {...s, ...time} : s)};
    }
    if (hours(text)) {
      if (need) return need.days.some(day => day < iso(today)) ? "unclear" : add(slots, need.days, need.free, text);
      if (!slots.length || text === input) return "unclear";
      // Amend the last group only, leaving earlier windows intact.
      const last = slots[slots.length - 1];
      let first = slots.length - 1;
      while (first > 0) {
        const before = slots[first - 1];
        if (before.free !== last.free || before.start !== last.start || before.end !== last.end) break;
        first--;
      }
      const days = slots.slice(first).map(s => s.day);
      if (days.some(day => day < iso(today))) return "unclear";
      const amended = add(slots.slice(0, first), days, last.free, text);
      if (amended !== "unclear" && previous.replaceRevision !== undefined) {
        amended.replaceRevision = previous.replaceRevision;
      }
      return amended;
    }
    const more = /^(?:and |also )(.+?)(?: too)?$/.exec(text);
    if (more && slots.length && !need) {
      const last = slots[slots.length - 1];
      const base = slots.filter(s => s.free !== last.free && s.start === 0 && s.end === 1440);
      const t = windows(more[1], today, last.free, slots, base.length ? base.map(s => s.day) : undefined);
      if (t === "unclear" || !t.need || t.slots.length !== slots.length) return t;
      return { slots: [...slots, ...t.need.days.map(day => ({ ...last, day }))] };
    }
  }
  return /\b(free|available|busy|unavailable|blocked|except|onwards|actually)\b/.test(input) || hours(text) ? "unclear" : null;
}
