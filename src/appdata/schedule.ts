// Scheduled jobs' declarations and time math (docs/specs/2026-12-06-scheduled-jobs.md, sections 3
// and 8): durations, repeating schedules in the app's time zone, and daylight saving. No I/O here.

export const MAX_JOBS = 20;
export const MAX_PENDING = 50_000;
export const MAX_SCHEDULE_EFFECTS = 5;
export const MAX_FOR_EACH = 1_000;
export const DEFAULT_FOR_EACH = 100;
export const DEFAULT_LATE_MS = 6 * 3_600_000;
export const MAX_LATE_MS = 7 * 86_400_000;
export const MAX_DELAY_MS = 365 * 86_400_000;
const MIN = 60_000;

export const EVERY = ["hour", "day", "weekday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"] as const;
export type Every = (typeof EVERY)[number];

export interface JobDef {
  description: string;
  /** The action it runs, as "system". */
  action: string;
  /** One-off jobs: the table of the rows they're about. */
  subject?: string;
  /** Fixed inputs for the action. */
  input?: Record<string, unknown>;
  every?: Every;
  /** "HH:MM" in the app's time zone, or ":MM" for every hour. */
  at?: string;
  for_each?: { query: string; max?: number };
  /** ISO 8601 duration: how late it may still run. */
  late?: string;
}

export interface ScheduleEffect {
  schedule?: string;
  cancel?: string;
  subject?: string;
  in?: string;
  at?: string;
  before?: string;
  input?: Record<string, unknown>;
}

export interface EmailEffect {
  from: string;
  to: string;
  subject: string;
  body: string;
  thread?: string;
}

/** An ISO 8601 duration of days, hours and minutes (P1D, PT2H, P1DT30M) in milliseconds, or null. */
export function duration(v: unknown): number | null {
  if (typeof v !== "string") return null;
  const m = /^P(?:(\d{1,3})D)?(?:T(?:(\d{1,4})H)?(?:(\d{1,6})M)?)?$/.exec(v);
  if (!m || v === "P" || v.endsWith("T")) return null;
  const ms = (Number(m[1] ?? 0) * 24 * 60 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0)) * MIN;
  return ms > 0 ? ms : null;
}

export const lateMs = (job: JobDef) => (job.late ? duration(job.late)! : DEFAULT_LATE_MS);

interface Local {
  y: number;
  mo: number;
  d: number;
  h: number;
  mi: number;
  /** 0 Sunday … 6 Saturday */
  dow: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function local(tz: string, t: number): Local {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", weekday: "short" });
    formatters.set(tz, f);
  }
  const p = Object.fromEntries(f.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  return { y: +p.year!, mo: +p.month!, d: +p.day!, h: +p.hour! % 24, mi: +p.minute!, dow: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(p.weekday!) };
}

const pad = (n: number) => String(n).padStart(2, "0");
/** The label of a local time, used as a repeating job's occurrence key: 2026-12-07T08:00. */
export const label = (l: Pick<Local, "y" | "mo" | "d" | "h" | "mi">) => `${l.y}-${pad(l.mo)}-${pad(l.d)}T${pad(l.h)}:${pad(l.mi)}`;
const sameMinute = (a: Local, b: Pick<Local, "y" | "mo" | "d" | "h" | "mi">) => a.y === b.y && a.mo === b.mo && a.d === b.d && a.h === b.h && a.mi === b.mi;
/** Minutes since 1970 of a wall-clock time read as if it were UTC (for comparing local times). */
const wall = (l: Pick<Local, "y" | "mo" | "d" | "h" | "mi">) => Date.UTC(l.y, l.mo - 1, l.d, l.h, l.mi);

/**
 * The instant a local time happens in `tz`. A time that happens twice (the autumn change) is the
 * first one; a time that doesn't exist (the spring change) is the first minute after the gap.
 */
export function instantOf(tz: string, want: Pick<Local, "y" | "mo" | "d" | "h" | "mi">): number {
  const guess = wall(want);
  const offset = (t: number) => wall(local(tz, t)) - Math.floor(t / MIN) * MIN;
  const candidates = [...new Set([guess - offset(guess - 12 * 3_600_000), guess - offset(guess + 12 * 3_600_000)])].sort((a, b) => a - b);
  const hit = candidates.find((c) => sameMinute(local(tz, c), want));
  if (hit !== undefined) return hit;
  // In a gap: the first minute whose local time is past the wanted one.
  for (let t = candidates[0]! - 60 * MIN, i = 0; i < 240; t += MIN, i++) if (wall(local(tz, t)) > guess) return t;
  return candidates[0]!;
}

const dayMatches = (every: Every, dow: number) =>
  every === "day" || (every === "weekday" ? dow >= 1 && dow <= 5 : EVERY.indexOf(every) - 3 === (dow + 6) % 7);

/** A repeating job's next occurrence strictly after `after`: its instant and its label. */
export function nextOccurrence(job: Pick<JobDef, "every" | "at">, tz: string, after: number): { at: number; label: string } {
  const [hh, mm] = job.at!.split(":");
  const minute = Number(mm);
  if (job.every === "hour") {
    // Step through local minutes; at most an hour (and a bit, across a change).
    let t = Math.floor(after / MIN) * MIN + MIN;
    for (let i = 0; i < 130; i++, t += MIN) {
      const l = local(tz, t);
      if (l.mi === minute) return { at: t, label: label(l) };
    }
    throw new Error("no next hour");
  }
  const start = local(tz, after);
  for (let i = 0; i < 9; i++) {
    const day = new Date(Date.UTC(start.y, start.mo - 1, start.d + i));
    const want = { y: day.getUTCFullYear(), mo: day.getUTCMonth() + 1, d: day.getUTCDate(), h: Number(hh), mi: minute };
    if (!dayMatches(job.every!, day.getUTCDay())) continue;
    const at = instantOf(tz, want);
    if (at > after) return { at, label: label(want) };
  }
  throw new Error("no next day");
}

/** "Weekdays at 08:00" for the owner's Jobs list. */
export function describeSchedule(job: JobDef): string {
  if (!job.every) return "When an action schedules it";
  if (job.every === "hour") return `Every hour at ${job.at!.slice(1)} past`;
  const day = job.every === "day" ? "Every day" : job.every === "weekday" ? "Weekdays" : `${job.every[0]!.toUpperCase()}${job.every.slice(1)}s`;
  return `${day} at ${job.at}`;
}
