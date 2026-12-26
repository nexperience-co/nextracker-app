// The always-on piece, moved out of the extension's background service worker
// and into the page itself: the same one-minute tick, now a setInterval that
// runs while the app is open in a tab.
//
// It carries the break reminders for the signed-in agent and the absence check
// for leaders and shift wizards. The notification text is the extension's text,
// unchanged; a browser notification is used when the page has permission for
// one, and the same title and message are also pushed into the page as a toast
// so nothing is lost when notifications are blocked.
import { db, getSession, myAccount, settings as loadSettings } from "./sb.js";
import {
  absencesDue, breakOverrun, label, minuteOfDay, nearestFree, overrunNeedsNotice,
  shiftEnd, todayISO,
} from "./rules.js";

const SENT_KEY = "nx.sent-notifications";
const TICK_MS = 60 * 1000;

let handle = null;
let running = false;

export function requestNotifyPermission() {
  try {
    if ("Notification" in window && Notification.permission === "default") {
      Notification.requestPermission().catch(() => {});
    }
  } catch { /* browsers without notifications simply get the toast */ }
}

function notify(title, message) {
  try {
    if ("Notification" in window && Notification.permission === "granted") {
      const note = new Notification(title, { body: message, icon: "icon128.png", tag: title + "|" + message });
      note.onclick = () => { window.focus(); note.close(); };
    }
  } catch { /* the toast below still carries it */ }
  window.dispatchEvent(new CustomEvent("nx-notify", { detail: { title, message } }));
}

function sentMap() {
  try {
    return JSON.parse(localStorage.getItem(SENT_KEY) || "{}");
  } catch {
    return {};
  }
}

function markSent(key) {
  const sent = sentMap();
  const cutoff = Date.now() - 36 * 60 * 60 * 1000;
  Object.keys(sent).forEach((k) => { if (sent[k] < cutoff) delete sent[k]; });
  sent[key] = Date.now();
  try { localStorage.setItem(SENT_KEY, JSON.stringify(sent)); } catch { /* quota */ }
}

function notifyOnce(key, title, message) {
  const sent = sentMap();
  if (sent[key]) return false;
  notify(title, message);
  markSent(key);
  return true;
}

async function todayShifts(date) {
  return db.select("shifts", "date=eq." + date + "&select=*");
}

async function todayBreaks(date) {
  return db.select("breaks", "date=eq." + date + "&select=*");
}

async function runAbsenceCheck(account, settings, date) {
  const [shifts, breaks, known] = await Promise.all([
    todayShifts(date),
    todayBreaks(date),
    db.select("absences", "date=eq." + date + "&select=*"),
  ]);
  const already = new Set((known || []).map((a) => a.account_id));
  const due = absencesDue({ schedule: shifts || [], breaksToday: breaks || [], settings })
    .filter((row) => !already.has(row.account_id));
  if (!due.length) return [];

  const names = {};
  const ids = due.map((row) => row.account_id);
  const people = await db.select("accounts",
    "id=in.(" + ids.join(",") + ")&select=id,name");
  (people || []).forEach((p) => { names[p.id] = p.name; });

  const rows = due.map((row) => ({
    date,
    account_id: row.account_id,
    shift_start_minute: row.shift_start_minute,
    detected_ts: new Date().toISOString(),
  }));
  let inserted = [];
  try {
    inserted = await db.insert("absences", rows);
  } catch (err) {
    // 409 = another staff browser recorded the same absence a moment earlier
    if (!/duplicate|409/i.test(err.message)) throw err;
  }
  for (const row of inserted || []) {
    const name = names[row.account_id] || "An agent";
    notifyOnce("absent:" + date + ":" + row.account_id,
      "Absent: " + name,
      name + " started at " + label(row.shift_start_minute) + " and has booked no breaks.");
  }
  return inserted || [];
}

// One minute over is enough: the agent and the wizard on duty hear about it once.
// How far over it ended up is recorded and shown in the report, with no further
// alerts at any longer interval. A break is never closed by force.
async function runOverrunWatch(account, settings, date) {
  const breaks = await db.select("breaks",
    "date=eq." + date + "&status=eq.waiting&ended_ts=is.null&select=*");
  if (!(breaks || []).length) return;
  const shifts = await todayShifts(date);
  const starts = {};
  (shifts || []).forEach((row) => { starts[row.account_id] = row.start_minute; });
  const names = {};
  if (account.role === "wizard") {
    const ids = [...new Set(breaks.map((b) => b.account_id))];
    const people = await db.select("accounts", "id=in.(" + ids.join(",") + ")&select=id,name");
    (people || []).forEach((p) => { names[p.id] = p.name; });
  }
  for (const brk of breaks) {
    const end = shiftEnd(starts[brk.account_id] ?? brk.start_minute, settings);
    if (!overrunNeedsNotice(brk, { shiftEndMinute: end })) continue;
    const over = breakOverrun(brk, { shiftEndMinute: end });
    if (brk.account_id === account.id) {
      notifyOnce("over:" + brk.id, "Your break ran over",
        "Your break ended at " + label(over.planned_end_minute) + " and you are still on it. " +
        "End it when you are back.");
    } else if (account.role === "wizard") {
      const name = names[brk.account_id] || "An agent";
      notifyOnce("over-staff:" + brk.id, "Overrun: " + name,
        name + "'s break ended at " + label(over.planned_end_minute) +
        " and has not been ended.");
    }
  }
}

// Two things a break can miss, both swept every minute:
//  - never opened by its start + auto_move_minutes: it goes to the next free
//    slot once, and the shift wizard is told the agent did not go.
//  - opened but not ended by its planned end: it closes itself there.
// A leader's or wizard's open app sweeps the whole day, so a closed phone does
// not stall anyone.
async function sweepBreaks(account, date, settings, isStaff) {
  const grace = Number(settings.auto_move_minutes || 0);
  const now = minuteOfDay();
  const filter = isStaff ? "" : "&account_id=eq." + account.id;
  const rows = await db.select("breaks",
    "date=eq." + date + "&status=eq.waiting" + filter + "&select=*");
  if (!rows || !rows.length) return;

  let names = null;
  const nameOf = async (id) => {
    if (!names) {
      const people = await db.select("accounts", "select=id,name");
      names = {};
      (people || []).forEach((p) => { names[p.id] = p.name; });
    }
    return names[id] || "An agent";
  };

  let all = null;
  for (const brk of rows) {
    const mine = brk.account_id === account.id;
    const plannedEnd = Math.min(1439, brk.start_minute + brk.duration_minutes);

    if (brk.started_ts) {
      if (now >= plannedEnd) {
        const at = new Date();
        at.setHours(Math.floor(plannedEnd / 60), plannedEnd % 60, 0, 0);
        try {
          await db.update("breaks", "id=eq." + brk.id,
            { ended_ts: at.toISOString(), status: "done" });
        } catch (err) { continue; }
        if (mine) {
          notifyOnce("closed:" + brk.id, "Break closed",
            "Your " + label(brk.start_minute) + " break was closed at " + label(plannedEnd) + ".");
        }
      }
      continue;
    }

    // Not opened. The wizard hears about it whether or not the slot moves.
    if (isStaff && !mine && (brk.moved_ts || now >= brk.start_minute + grace)) {
      const who = await nameOf(brk.account_id);
      notifyOnce("late:" + brk.id, "Not on break: " + who,
        who + " did not take the " + label(brk.start_minute) + " break.");
    }

    if (grace <= 0 || brk.moved_ts) continue;
    if (now < brk.start_minute + grace) continue;
    if (now >= brk.start_minute + brk.duration_minutes + 120) continue;

    if (!all) all = await db.select("breaks", "date=eq." + date + "&select=*");
    // Keep the moved slot inside the bookable window: never the first or the
    // last hour of the person's shift.
    const sh = await db.select("shifts",
      "date=eq." + date + "&account_id=eq." + brk.account_id + "&select=*");
    const shiftStart = (sh && sh[0]) ? sh[0].start_minute : null;
    const winStart = shiftStart == null ? now : Math.max(now, shiftStart + 60);
    const winEnd = shiftStart == null ? 1439 : Math.min(1439, shiftEnd(shiftStart, settings) - 60);
    const to = nearestFree({
      breaks: (all || []).filter((b) => b.id !== brk.id && b.status !== "cancelled"),
      from: now, duration: brk.duration_minutes, dayStart: winStart, dayEnd: winEnd,
    });
    if (to == null) {
      try {
        await db.update("breaks", "id=eq." + brk.id, { status: "missed" });
      } catch (err) { continue; }
      if (mine) {
        notifyOnce("missed:" + brk.id, "Break time passed",
          "Your " + label(brk.start_minute) + " break passed and there was no free slot left today.");
      }
      continue;
    }
    try {
      await db.update("breaks", "id=eq." + brk.id,
        { start_minute: to, moved_ts: new Date().toISOString() });
    } catch (err) { continue; }
    if (mine) {
      notifyOnce("moved:" + brk.id, "Break time passed",
        "Your " + label(brk.start_minute) + " break was moved to " + label(to) + ".");
    }
  }
}

async function runReminders(account, date) {
  const breaks = await db.select("breaks",
    "date=eq." + date + "&account_id=eq." + account.id + "&status=eq.waiting&select=*");
  const settings = await loadSettings();
  const warn = Number(settings.warning_minutes || 5);
  const now = minuteOfDay();
  for (const brk of breaks || []) {
    if (now >= brk.start_minute - warn && now < brk.start_minute) {
      notifyOnce("warn:" + brk.id,
        "Break at " + label(brk.start_minute),
        "Five minutes to wrap up. Your break opens at " + label(brk.start_minute) + ".");
    }
    if (now >= brk.start_minute && now < brk.start_minute + 1) {
      notifyOnce("start:" + brk.id,
        "Your break starts now",
        "Go at " + label(brk.start_minute) + " for " + brk.duration_minutes + " minutes.");
    }
    // no force-close at the planned end: the break keeps counting, and the
    // overrun is what the report and the one-minute notice are about
  }
}

export // The sweep needs breaks.started_ts. Until that column is added, skip it and
// leave the app on the old behaviour.
async function hasStartedColumn() {
  try {
    await db.select("breaks", "select=id,started_ts&limit=1");
    return true;
  } catch (err) {
    return false;
  }
}

async function tick() {
  const session = await getSession();
  if (!session) return;
  let account;
  try {
    account = await myAccount();
  } catch (err) {
    return; // signed out, offline, or the token is gone
  }
  if (!account || !account.active) return;
  const date = todayISO();
  try {
    const settings = await loadSettings();
    if (account.role === "leader" || account.role === "wizard") {
      await runAbsenceCheck(account, settings, date);
    }
    await runOverrunWatch(account, settings, date);
    if (await hasStartedColumn()) {
      await sweepBreaks(account, date, settings, account.role === "leader" || account.role === "wizard");
    }
    await runReminders(account, date);
  } catch (err) {
    console.warn("Nextracker tick failed:", err.message);
  }
}

async function guardedTick() {
  if (running) return;
  running = true;
  try {
    await tick();
  } catch (err) {
    // signing out mid-tick is not an error worth surfacing
    console.warn("Nextracker tick failed:", err.message);
  } finally {
    running = false;
  }
}

// The page asks for a fresh tick as soon as it is signed in and again every
// minute, which is what the extension's one-minute alarm did.
export function startTick() {
  stopTick();
  guardedTick();
  handle = setInterval(() => {
    if (document.hidden) return;
    guardedTick();
  }, TICK_MS);
}

export function stopTick() {
  if (handle) {
    clearInterval(handle);
    handle = null;
  }
}
