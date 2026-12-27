// Every rule of the break board, as plain functions with no database in them.
// The popup and the background worker both import this file, so a rule is
// written once and cannot drift between the two.

export const DEFAULTS = {
  max_breaks_per_day: 3,
  daily_max_minutes: 60,
  min_break_minutes: 15,
  max_break_minutes: 30,
  booking_lead_minutes: 5,
  early_window_minutes: 5,
  warning_minutes: 5,
  grace_minutes: 5,
  absent_after_minutes: 10,
  shift_hours: 9,
  exclusive_breaks: true,
};

export function pad(n) {
  return String(n).padStart(2, "0");
}

export function label(minute) {
  const m = Number(minute);
  if (!Number.isFinite(m) || m < 0) return "--:--";
  return pad(Math.floor(m / 60) % 24) + ":" + pad(m % 60);
}

export function todayISO(now = new Date()) {
  return now.getFullYear() + "-" + pad(now.getMonth() + 1) + "-" + pad(now.getDate());
}

export function addDays(iso, days) {
  const [y, m, d] = iso.split("-").map(Number);
  const dt = new Date(y, m - 1, d);
  dt.setDate(dt.getDate() + days);
  return todayISO(dt);
}

export function minuteOfDay(now = new Date()) {
  return now.getHours() * 60 + now.getMinutes();
}

export function overlaps(aStart, aLen, bStart, bLen) {
  return aStart < bStart + bLen && bStart < aStart + aLen;
}

// The team is exclusive: one agent on a break at a time, so a candidate slot may
// not touch any break already booked today, whoever owns it.
export function slotIsFree(minute, duration, breaks) {
  return !breaks.some((b) => b.status !== "cancelled" &&
    overlaps(minute, duration, b.start_minute, b.duration_minutes));
}

// Hours the leader has closed to breaks: [[fromMinute, toMinute], ...]
export function blockedOf(settings = DEFAULTS) {
  const raw = settings && settings.blocked_ranges;
  if (!Array.isArray(raw)) return [];
  return raw
    .map((r) => (Array.isArray(r) ? { from: Number(r[0]), to: Number(r[1]) } : null))
    .filter((r) => r && Number.isFinite(r.from) && Number.isFinite(r.to) && r.from < r.to);
}

export function inBlocked(minute, duration, blocked = []) {
  return blocked.some((b) => minute < b.to && minute + duration > b.from);
}

export function freeStarts({ breaks = [], dayStart, dayEnd, duration, step = 15, notBefore = null, blocked = [] }) {
  const out = [];
  const floor = notBefore == null ? -Infinity : notBefore;
  // Slots sit on the quarter hour: the grid opens at the first :00 / :15 / :30 /
  // :45 inside the window, not at whatever minute the window happened to open.
  const first = Math.ceil(dayStart / step) * step;
  for (let m = first; m + duration <= dayEnd; m += step) {
    // A slot that has already started is not bookable: otherwise a shift start
    // left at 00:00 offers times from midnight and books breaks into the past.
    if (m < floor) continue;
    if (inBlocked(m, duration, blocked)) continue;
    if (slotIsFree(m, duration, breaks)) out.push(m);
  }
  return out;
}

export function nearestFree({ breaks = [], from, duration, dayStart, dayEnd, step = 15, notBefore = null, blocked = [] }) {
  const starts = freeStarts({ breaks, dayStart, dayEnd, duration, step, notBefore, blocked });
  if (!starts.length) return null;
  const atOrAfter = starts.filter((m) => m >= from);
  if (atOrAfter.length) return atOrAfter[0];
  return starts[starts.length - 1];
}

export function allowance(breaksToday, settings = DEFAULTS) {
  const live = (breaksToday || []).filter((b) => b.status !== "cancelled");
  const minutesUsed = live.reduce((sum, b) => sum + b.duration_minutes, 0);
  const maxBreaks = Number(settings.max_breaks_per_day || 3);
  const cap = Number(settings.daily_max_minutes || 60);
  return {
    breaks_used: live.length,
    minutes_used: minutesUsed,
    breaks_left: Math.max(0, maxBreaks - live.length),
    minutes_left: Math.max(0, cap - minutesUsed),
    max_breaks: maxBreaks,
    daily_max_minutes: cap,
  };
}

// Two breaks only as 30 + 30 (a full hour); three in any mix up to what is left
// of the day's 60 minutes; one on its own is never a booking.
export function validateCombination(rows, left, settings = DEFAULTS, nowMinute = null) {
  const chosen = (rows || []).filter((r) => r.start_minute != null && r.duration_minutes);
  if (!chosen.length) return { ok: false, message: "Pick a start time for each break." };
  if (chosen.length === 1) {
    return { ok: false, message: "One break on its own is not a booking. Book two 30 minute " +
      "breaks, or all three." };
  }
  const total = chosen.reduce((sum, r) => sum + r.duration_minutes, 0);
  if (chosen.length === 2) {
    const bothThirty = chosen.every((r) => r.duration_minutes === 30);
    if (!bothThirty) {
      return { ok: false, message: "Two breaks are only allowed when both are 30 minutes, so " +
        "the total is exactly 60. You picked " + chosen.map((r) => r.duration_minutes).join(" and ") +
        " minutes (" + total + " in total) - book all three breaks instead." };
    }
  }
  if (total > left) {
    return { ok: false, message: "Those breaks make " + total + " minutes and only " + left +
      " are left today." };
  }
  if (nowMinute != null) {
    const started = chosen.filter((r) => r.start_minute < nowMinute);
    if (started.length) {
      return { ok: false, message: "The break at " + label(started[0].start_minute) +
        " has already started. Pick a later time." };
    }
  }
  const sorted = [...chosen].sort((a, b) => a.start_minute - b.start_minute);
  for (let i = 1; i < sorted.length; i += 1) {
    const prev = sorted[i - 1];
    if (overlaps(prev.start_minute, prev.duration_minutes, sorted[i].start_minute,
      sorted[i].duration_minutes)) {
      return { ok: false, message: "Break " + (i + 1) + " (" + label(sorted[i].start_minute) +
        ") overlaps the one before it (" + label(prev.start_minute) + ")." };
    }
  }
  return { ok: true, total, count: chosen.length };
}

// Yesterday's early window: a break booked before the shift started by five
// minutes, or inside the first five minutes of the shift, holds today's booking
// back until five minutes into today's shift.
export function bookedInEarlyWindow(yesterdayBreaks, yesterdayShiftStart, settings = DEFAULTS) {
  const window = Number(settings.early_window_minutes || 5);
  const limit = yesterdayShiftStart + window;
  return (yesterdayBreaks || []).some((b) => {
    if (!b.created_ts || b.status === "cancelled") return false;
    const at = new Date(b.created_ts);
    const bookedMinute = at.getHours() * 60 + at.getMinutes();
    return bookedMinute <= limit;
  });
}

export function bookingOpens({ shiftStart, settings = DEFAULTS, restricted = false }) {
  const lead = Number(settings.booking_lead_minutes || 5);
  const early = Number(settings.early_window_minutes || 5);
  return restricted ? shiftStart + early : shiftStart - lead;
}

export function bookingState({ shiftStart, settings, restricted, now = new Date() }) {
  const opens = bookingOpens({ shiftStart, settings, restricted });
  const nowMinute = minuteOfDay(now);
  return {
    opens_minute: opens,
    opens_label: label(opens),
    open: nowMinute >= opens,
    restricted,
    reason: restricted
      ? "You booked inside the early window yesterday, so today's booking opens at " +
        label(opens) + " - five minutes into your shift."
      : null,
  };
}

// Ten minutes into a shift with nothing booked is an absence. Only agents on the
// uploaded schedule can be absent.
export function absencesDue({ schedule = [], breaksToday = [], settings = DEFAULTS, now = new Date() }) {
  const wait = Number(settings.absent_after_minutes || 10);
  const nowMinute = minuteOfDay(now);
  const booked = new Set((breaksToday || [])
    .filter((b) => b.status !== "cancelled")
    .map((b) => b.account_id));
  return (schedule || []).filter((row) => {
    if (booked.has(row.account_id)) return false;
    return nowMinute >= row.start_minute + wait;
  }).map((row) => ({
    account_id: row.account_id,
    shift_start_minute: row.start_minute,
    due_minute: row.start_minute + wait,
  }));
}

export function shiftEnd(shiftStart, settings = DEFAULTS) {
  return Math.min(1439, shiftStart + Number(settings.shift_hours || 9) * 60);
}

// A break is never closed by force. Until the agent ends it, it keeps counting:
// the overrun is the real end against the planned end, and while the break is
// still running it is measured to now (or to the end of the shift).
// One minute over is enough for the single notice; how far over it ended up is
// only ever shown in the report.
export const OVERRUN_NOTICE_MINUTES = 1;

export function minuteOfDayExact(date = new Date()) {
  return date.getHours() * 60 + date.getMinutes() + date.getSeconds() / 60;
}

// capAtShiftEnd is for the report only: a break nobody ever closed is measured to
// the shift end there. A break still running keeps counting past it, uncapped,
// because the agent is still off the floor until he ends it himself.
export function breakOverrun(brk, { now = new Date(), shiftEndMinute = 1439,
  capAtShiftEnd = false } = {}) {
  const plannedEnd = brk.start_minute + brk.duration_minutes;
  const nowMinute = minuteOfDayExact(now);
  const out = {
    planned_end_minute: plannedEnd,
    ended_minute: null,
    overrun_minutes: 0,
    running: false,
    not_started: false,
    closed: !!brk.ended_ts,
    after_shift: false,
    closed_by_shift_end: false,
  };
  if (brk.status === "cancelled") return out;
  if (brk.ended_ts) {
    const ended = new Date(brk.ended_ts);
    const endedMinute = ended.getHours() * 60 + ended.getMinutes() + ended.getSeconds() / 60;
    out.ended_minute = Math.round(endedMinute);
    out.overrun_minutes = Math.max(0, Math.floor(endedMinute - plannedEnd));
    // closed after the shift ended: the report says so, it is not a normal break
    out.after_shift = endedMinute > shiftEndMinute;
    return out;
  }
  if (nowMinute < brk.start_minute) return out;         // window has not opened
  // Booked but never opened: the slot is due and nobody went on it yet.
  if (!brk.started_ts) { out.not_started = true; return out; }
  out.running = true;
  const until = capAtShiftEnd ? Math.min(nowMinute, shiftEndMinute) : nowMinute;
  out.closed_by_shift_end = capAtShiftEnd && nowMinute > shiftEndMinute;
  out.overrun_minutes = Math.max(0, Math.floor(until - plannedEnd));
  return out;
}

export function overrunNeedsNotice(brk, options = {}) {
  const over = breakOverrun(brk, options);
  return over.running && over.overrun_minutes >= OVERRUN_NOTICE_MINUTES;
}

// One line per agent for the leader's report: planned minutes, what actually
// happened, and the overrun that has to be accounted for.
export function dayReport({ schedule = [], breaks = [], people = [], settings = DEFAULTS,
  now = new Date() } = {}) {
  const names = {};
  (people || []).forEach((p) => { names[p.id] = p.name; });
  return (schedule || []).map((row) => {
    const mine = (breaks || []).filter((b) => b.account_id === row.account_id &&
      b.status !== "cancelled");
    const end = shiftEnd(row.start_minute, settings);
    const lines = mine.map((brk) => {
      const over = breakOverrun(brk, { now, shiftEndMinute: end, capAtShiftEnd: true });
      return {
        start_label: label(brk.start_minute),
        planned_minutes: brk.duration_minutes,
        planned_end_label: label(over.planned_end_minute),
        ended_label: over.ended_minute == null ? null : label(over.ended_minute),
        overrun_minutes: over.overrun_minutes,
        running: over.running,
        after_shift: over.after_shift,
        closed_by_shift_end: over.closed_by_shift_end,
      };
    });
    return {
      account_id: row.account_id,
      name: names[row.account_id] || "?",
      shift_label: label(row.start_minute),
      breaks: lines,
      planned_minutes: lines.reduce((sum, l) => sum + l.planned_minutes, 0),
      overrun_minutes: lines.reduce((sum, l) => sum + l.overrun_minutes, 0),
    };
  });
}
