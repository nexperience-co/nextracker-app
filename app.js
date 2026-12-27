// Nextracker web app — luminous break ring edition, adapted from the 3.0.6
// Chrome extension popup. Same markup ids, same rules, same Supabase tables,
// no server: chrome.storage becomes localStorage and the background service
// worker's one-minute alarm becomes the setInterval tick in tick.js.
import {
  db, getConfig, getSession, myAccount, request, saveConfig, settings as loadSettings,
  signIn, signOut,
} from "./sb.js?v=16";
import {
  DEFAULTS, addDays, allowance, blockedOf, bookedInEarlyWindow, bookingState, breakOverrun,
  dayReport, freeStarts, label, minuteOfDay, nearestFree, pad, shiftEnd, todayISO,
  validateCombination,
} from "./rules.js?v=16";
import { requestNotifyPermission, startTick, stopTick } from "./tick.js?v=16";

const el = (id) => document.getElementById(id);
const RING_CIRC = 2 * Math.PI * 110;
const ACCENT_CIRC = 2 * Math.PI * 121;

const state = {
  me: null,
  settings: DEFAULTS,
  date: todayISO(),
  shift: null,
  myBreaks: [],
  busy: [],
  announcements: [],
  reads: [],
  restricted: false,
  rows: null,
  image: null,
  activeTab: "home",
  drawerOpen: false,
  chimeOn: false,
  timerHandle: null,
};

function banner(message, isError) {
  const box = el("banner");
  if (!message) { box.hidden = true; return; }
  box.textContent = message;
  box.className = "banner" + (isError ? " error" : "");
  box.hidden = false;
  clearTimeout(box._t);
  if (!isError) box._t = setTimeout(() => { box.hidden = true; }, 6000);
}

function esc(text) {
  return String(text == null ? "" : text).replace(/[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function playChime() {
  if (!state.chimeOn) return;
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "sine";
    osc.frequency.setValueAtTime(587.33, ctx.currentTime);
    osc.frequency.exponentialRampToValueAtTime(880, ctx.currentTime + 0.14);
    gain.gain.setValueAtTime(0.08, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.45);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.45);
  } catch { /* ignore autoplay limits */ }
}

function formatMMSS(totalSeconds) {
  const s = Math.max(0, Math.floor(totalSeconds));
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  if (hrs > 0) return hrs + ":" + pad(mins) + ":" + pad(secs);
  return pad(mins) + ":" + pad(secs);
}

// ------------------------------------------------------------------- session
async function boot() {
  state.chimeOn = localStorage.getItem("nx.chimeOn") === "1";
  el("navChimeLabel").textContent = "Chime: " + (state.chimeOn ? "On" : "Off");

  const cfg = await getConfig();
  const session = await getSession();
  if (!cfg.url || !cfg.anon || cfg.anon === "PASTE_THE_ANON_KEY_HERE") {
    showAuthView("setup");
    el("inUrl").value = cfg.url || "";
    return;
  }
  if (!session) {
    showAuthView("login");
    return;
  }
  try {
    await refresh();
  } catch (err) {
    if (/sign in|401|token/i.test(err.message)) {
      await signOut();
      showAuthView("login");
      el("loginErr").textContent = "Your session ended. Sign in again.";
      el("loginErr").hidden = false;
      return;
    }
    banner(err.message, true);
  }
}

function showAuthView(which) {
  stopTimer();
  stopTick();
  el("setup").hidden = which !== "setup";
  el("login").hidden = which !== "login";
  el("main").hidden = true;
  el("statusChip").hidden = true;
  el("btnSignOut").hidden = true;
}

// started_ts arrived with the Start-break button. Until that column exists in
// the database the app behaves exactly as before, so nothing depends on it.
async function probeStarted() {
  try {
    await db.select("breaks", "select=id,started_ts&limit=1");
    return true;
  } catch (err) {
    return false;
  }
}

async function refresh() {
  const me = await myAccount();
  if (!me) throw new Error("Sign in again");
  if (!me.active) throw new Error("This account is deactivated. Ask your leader.");
  state.me = me;
  state.settings = await loadSettings();
  state.date = todayISO();
  const yesterday = addDays(state.date, -1);

  el("setup").hidden = true;
  el("login").hidden = true;
  el("main").hidden = false;
  el("statusChip").hidden = false;
  el("btnSignOut").hidden = false;

  el("whoName").textContent = me.name;
  el("whoRole").textContent = me.role === "leader" ? "Leader"
    : me.role === "wizard" ? "Shift wizard" + (me.wiz_slot ? " · " + me.wiz_slot : "")
    : "Agent";

  const isStaff = me.role === "leader" || me.role === "wizard";
  el("tabBoard").hidden = !isStaff;
  el("tabReport").hidden = me.role !== "leader";
  el("tabSchedule").hidden = me.role !== "leader";
  el("tabTeam").hidden = me.role !== "leader";
  el("leaderAnnounce").hidden = me.role !== "leader";

  const day = state.date;
  const [shifts, breaks, busy, anns, reads, yShifts, yBreaks] = await Promise.all([
    db.select("shifts", "date=eq." + day + "&account_id=eq." + me.id + "&select=*"),
    db.select("breaks", "date=eq." + day + "&account_id=eq." + me.id + "&select=*&order=start_minute"),
    request("/rest/v1/rpc/busy_ranges", { method: "POST", body: { day } }),
    db.select("announcements", "select=*&order=created_ts.desc"),
    db.select("announcement_reads", "account_id=eq." + me.id + "&select=announcement_id"),
    db.select("shifts", "date=eq." + yesterday + "&account_id=eq." + me.id + "&select=*"),
    db.select("breaks", "date=eq." + yesterday + "&account_id=eq." + me.id + "&select=*"),
  ]);

  state.hasStarted = await probeStarted();
  state.shift = (shifts && shifts[0]) || null;
  state.myBreaks = breaks || [];
  state.busy = busy || [];
  state.announcements = anns || [];
  state.reads = reads || [];

  // Fixed in v3.0.4: evaluate yesterday's early-window booking directly.
  state.restricted = (yShifts && yShifts[0])
    ? bookedInEarlyWindow(yBreaks || [], yShifts[0].start_minute, state.settings)
    : false;

  el("navShiftLabel").textContent = state.shift ? "Shift: " + label(state.shift.start_minute) : "Shift: --:--";

  renderHero();
  renderPicker();
  renderBreaks();
  renderAnnouncements();
  if (isStaff) await renderStaff();
  if (me.role === "leader") {
    await renderSchedule();
    await renderReport();
    await renderTeam();
  }
  applyTabView();
  startTimer();
  startTick();
}

// ----------------------------------------------------------------- tab router
function setTab(tab) {
  state.activeTab = tab;
  state.drawerOpen = tab !== "home";
  applyTabView();
  // The popup re-read the day every time it was opened; a page that stays open
  // does the same whenever a tab is opened, so the board and the free slots are
  // never stale.
  if (state.me && tab !== "home") {
    refresh().catch((err) => banner(err.message, true));
  }
}

function applyTabView() {
  const showBar = state.drawerOpen || state.activeTab !== "home";
  el("tabBar").hidden = !showBar;
  el("navDashboard").classList.toggle("active", showBar);
  el("navDashboardLabel").textContent = showBar ? "Timer" : "Dashboard";

  const map = {
    home: "viewHome",
    book: "viewBook",
    breaks: "viewBreaks",
    alerts: "viewAlerts",
    board: "viewBoard",
    report: "viewReport",
    team: "viewTeam",
    schedule: "viewSchedule",
  };
  Object.entries(map).forEach(([key, id]) => {
    el(id).hidden = state.activeTab !== key;
  });
  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.tab === state.activeTab);
  });
}

// ---------------------------------------------------------------------- hero
function isLeader() {
  return !!(state.me && state.me.role === "leader");
}

function shiftBounds() {
  if (!state.shift) return null;
  const start = state.shift.start_minute;
  return { start, end: shiftEnd(start, state.settings) };
}

// Where a break may be booked. A leader has no fixed shift, so the rest of the
// day is open to them and booking never waits on a shift start.
function bookBounds() {
  const shift = shiftBounds();
  // No breaks in the first hour or the last hour of a shift.
  if (shift) return { start: shift.start + 60, end: shift.end - 60 };
  if (!isLeader()) return null;
  const now = minuteOfDay();
  return { start: now, end: 1439, open: true };
}

function gateAnnouncement() {
  const readIds = new Set(state.reads.map((r) => r.announcement_id));
  return state.announcements.find((a) => a.mandatory && !readIds.has(a.id)) || null;
}

function setRing(progressRatio, stateClass) {
  const clamped = Math.max(0.03, Math.min(1, progressRatio));
  el("ringProgress").style.strokeDashoffset = String(RING_CIRC * (1 - clamped));
  el("ringAccentArc").style.strokeDashoffset = String(ACCENT_CIRC * (1 - clamped * 0.65));
  const stage = el("ringStage");
  stage.classList.remove("on-break", "overrun");
  if (stateClass) stage.classList.add(stateClass);
}

function renderStatusChip(text, mode) {
  el("statusChipText").textContent = text;
  el("statusChip").className = "status-chip" + (mode ? " " + mode : "");
}

function renderHero() {
  const now = new Date();
  const nowSecs = now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds();
  const bounds = shiftBounds();
  const left = allowance(state.myBreaks, state.settings);
  const gate = gateAnnouncement();

  // Summary card 1: Daily Goal + connected node track
  el("goalText").textContent =
    left.breaks_used + " of " + left.max_breaks + " breaks · " +
    left.minutes_used + "/" + left.daily_max_minutes + " min";
  const nodesBox = el("goalNodes");
  const doneCount = state.myBreaks.filter((b) => b.status === "done" || b.ended_ts).length;
  const bookedCount = left.breaks_used;
  const totalSlots = left.max_breaks;
  const pct = totalSlots > 1 ? Math.max(0, Math.min(1, (Math.max(bookedCount, 1) - 1) / (totalSlots - 1))) : 0;
  let nodesHtml = bookedCount > 0 ? '<div class="node-fill" style="width:' + Math.round(pct * 92) + '%"></div>' : "";
  for (let i = 0; i < totalSlots; i += 1) {
    const cls = i < doneCount ? "node-dot done" : i < bookedCount ? "node-dot booked" : "node-dot";
    nodesHtml += '<span class="' + cls + '"></span>';
  }
  nodesBox.innerHTML = nodesHtml;

  // Find active or next break
  const startedOf = (b) => (state.hasStarted ? !!b.started_ts : true);
  const active = state.myBreaks.find((b) => b.status === "waiting" && !b.ended_ts &&
    startedOf(b) && nowSecs >= b.start_minute * 60);
  // Due but not opened: the person has not started it, so it can still move.
  const due = state.myBreaks.find((b) => b.status === "waiting" && !b.ended_ts &&
    !startedOf(b) && nowSecs >= b.start_minute * 60);
  const upcoming = state.myBreaks.find((b) => b.status === "waiting" && !b.ended_ts &&
    nowSecs < b.start_minute * 60);

  // Summary card 2: Upcoming Break
  if (gate) {
    el("upcomingTitle").textContent = "Read required";
    el("upcomingSub").textContent = gate.title;
  } else if (due) {
    el("upcomingTitle").textContent = label(due.start_minute) + " (" + due.duration_minutes + "m)";
    el("upcomingSub").textContent = "Ready to start";
  } else if (active) {
    el("upcomingTitle").textContent = label(active.start_minute) + " (" + active.duration_minutes + "m)";
    el("upcomingSub").textContent = "Planned end " + label(active.start_minute + active.duration_minutes);
  } else if (upcoming) {
    el("upcomingTitle").textContent = label(upcoming.start_minute) + " (" + upcoming.duration_minutes + "m)";
    el("upcomingSub").textContent = "Team exclusive · 1 at a time";
  } else if (bounds) {
    el("upcomingTitle").textContent = left.breaks_left > 0 ? "None booked" : "All complete";
    el("upcomingSub").textContent = "Shift " + label(bounds.start) + " – " + label(bounds.end);
  } else {
    el("upcomingTitle").textContent = "Off schedule";
    el("upcomingSub").textContent = "Ask leader to assign shift";
  }

  const secondary = el("ringSecondary");
  secondary.innerHTML = "";
  const primary = el("ringPrimary");
  primary.disabled = false;

  if (gate) {
    renderStatusChip("Action", "bad");
    el("ringLabel").textContent = "Mandatory alert";
    el("ringClock").textContent = "Blocked";
    el("ringSub").textContent = "Read announcement to book";
    primary.textContent = "Read Alert";
    primary.onclick = () => setTab("alerts");
    setRing(1, "overrun");
    return;
  }

  if (due) {
    renderStatusChip("On time", "warn");
    el("ringLabel").textContent = "Break ready";
    el("ringClock").textContent = label(due.start_minute);
    el("ringSub").textContent = "Tap start, or it moves to the next free slot";
    primary.textContent = "Start break";
    primary.onclick = () => startBreak(due);
    setRing(0.3, "on-break");
    return;
  }

  if (!bounds && !active) {
    renderStatusChip("Standby", "warn");
    const lead = isLeader();
    el("ringLabel").textContent = "Today's shift";
    el("ringClock").textContent = "--:--";
    el("ringSub").textContent = lead ? "No shift today · breaks stay open" : "Not on today's schedule";
    primary.textContent = lead ? "Book a break" : "Open Alerts";
    primary.onclick = () => setTab(lead ? "book" : "alerts");
    setRing(0.18, "");
    return;
  }

  if (active) {
    const plannedEndSecs = (active.start_minute + active.duration_minutes) * 60;
    const totalSecs = active.duration_minutes * 60;
    if (nowSecs > plannedEndSecs) {
      const overSecs = nowSecs - plannedEndSecs;
      renderStatusChip("Overrun", "bad");
      el("ringLabel").textContent = "Overrun by";
      el("ringClock").textContent = "+" + formatMMSS(overSecs);
      el("ringSub").textContent = "Ended at " + label(active.start_minute + active.duration_minutes) + " · still running";
      primary.textContent = "End Break";
      primary.onclick = () => endBreak(active);
      setRing(1, "overrun");
    } else {
      const rem = plannedEndSecs - nowSecs;
      renderStatusChip("On Break", "");
      el("ringLabel").textContent = "Break ends in";
      el("ringClock").textContent = formatMMSS(rem);
      el("ringSub").textContent = active.duration_minutes + " min break · " +
        label(active.start_minute) + "–" + label(active.start_minute + active.duration_minutes);
      primary.textContent = "End Break";
      primary.onclick = () => endBreak(active);
      setRing(1 - rem / totalSecs, "on-break");
    }
    return;
  }

  if (upcoming) {
    const startSecs = upcoming.start_minute * 60;
    const rem = Math.max(0, startSecs - nowSecs);
    const windowRef = Math.max(rem, 3600);
    renderStatusChip("Active", "");
    el("ringLabel").textContent = "Next break in";
    el("ringClock").textContent = formatMMSS(rem);
    el("ringSub").textContent = "Work Session · " + upcoming.duration_minutes + " min next";
    primary.textContent = "Start Early? View";
    primary.onclick = () => setTab("breaks");
    const postBtn = document.createElement("button");
    postBtn.type = "button";
    postBtn.textContent = "Postpone";
    postBtn.onclick = () => postponeBreak(upcoming);
    const dot = document.createElement("span");
    dot.textContent = "·";
    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.textContent = "Cancel";
    cancelBtn.onclick = () => cancelBreak(upcoming);
    secondary.append(postBtn, dot, cancelBtn);
    setRing(1 - rem / windowRef, "");
    return;
  }

  const open = bookingState({
    shiftStart: bounds.start, settings: state.settings, restricted: state.restricted, now,
  });
  if (!open.open && left.breaks_left > 0) {
    const rem = Math.max(0, open.opens_minute * 60 - nowSecs);
    renderStatusChip("Waiting", "warn");
    el("ringLabel").textContent = "Booking opens in";
    el("ringClock").textContent = formatMMSS(rem);
    el("ringSub").textContent = state.restricted ? "Early window · opens " + open.opens_label : "Opens at " + open.opens_label;
    primary.textContent = "View Schedule";
    primary.onclick = () => setTab("book");
    setRing(0.28, "");
    return;
  }

  if (left.breaks_left > 0) {
    renderStatusChip("Active", "");
    el("ringLabel").textContent = "Shift active";
    el("ringClock").textContent = left.minutes_left + "m";
    el("ringSub").textContent = "Available today · book 2×30 or 3";
    primary.textContent = "Book Breaks";
    primary.onclick = () => setTab("book");
    setRing(Math.max(0.2, left.minutes_used / left.daily_max_minutes), "");
    return;
  }

  renderStatusChip("Complete", "");
  el("ringLabel").textContent = "Day complete";
  el("ringClock").textContent = left.minutes_used + "m";
  el("ringSub").textContent = "All breaks completed today";
  primary.textContent = "View Summary";
  primary.onclick = () => setTab("breaks");
  setRing(1, "on-break");
}

function startTimer() {
  stopTimer();
  state.timerHandle = setInterval(() => {
    if (!state.me || state.activeTab !== "home") return;
    renderHero();
  }, 1000);
}

function stopTimer() {
  if (state.timerHandle) {
    clearInterval(state.timerHandle);
    state.timerHandle = null;
  }
}

// ------------------------------------------------------------------- actions
async function startBreak(brk) {
  try {
    await db.update("breaks", "id=eq." + brk.id,
      { started_ts: new Date().toISOString() });
    playChime();
    banner("Break started");
    await refresh();
  } catch (err) { banner(err.message, true); }
}

async function endBreak(brk) {
  try {
    await db.update("breaks", "id=eq." + brk.id,
      { ended_ts: new Date().toISOString(), status: "done" });
    playChime();
    banner("Break ended");
    await refresh();
  } catch (err) { banner(err.message, true); }
}

async function postponeBreak(brk) {
  const bounds = bookBounds();
  if (!bounds) return;
  const to = nearestFree({
    breaks: state.busy.filter((b) => !(b.start_minute === brk.start_minute &&
      b.duration_minutes === brk.duration_minutes)),
    from: minuteOfDay(), duration: brk.duration_minutes,
    dayStart: bounds.start, dayEnd: bounds.end,
    blocked: blockedOf(state.settings),
  });
  if (to == null) { banner("No free slot left today.", true); return; }
  try {
    await db.update("breaks", "id=eq." + brk.id, {
      start_minute: to, moved_by: state.me.id, moved_ts: new Date().toISOString(),
    });
    banner("Moved to " + label(to));
    await refresh();
  } catch (err) { banner(err.message, true); }
}

async function cancelBreak(brk) {
  try {
    await db.update("breaks", "id=eq." + brk.id, { status: "cancelled" });
    banner("Break cancelled");
    await refresh();
  } catch (err) { banner(err.message, true); }
}

// -------------------------------------------------------------------- picker
function renderPicker() {
  const bounds = bookBounds();
  const note = el("bookGateNote");
  const rowsBox = el("bookRows");
  const actionRow = el("bookRow");
  const left = allowance(state.myBreaks, state.settings);
  el("bookCap").textContent = left.minutes_left + " of " + left.daily_max_minutes + " min left";
  rowsBox.innerHTML = "";
  actionRow.innerHTML = "";

  const gate = gateAnnouncement();
  if (gate) {
    note.hidden = false;
    note.textContent = "Read the mandatory announcement in Alerts before booking.";
    return;
  }
  if (!bounds) {
    note.hidden = false;
    note.textContent = "You are not on today's schedule yet.";
    return;
  }
  const open = bounds.open
    ? { open: true, reason: null, opens_label: "" }
    : bookingState({
      shiftStart: bounds.start, settings: state.settings, restricted: state.restricted,
    });
  if (!open.open) {
    note.hidden = false;
    note.textContent = open.reason || ("Booking opens at " + open.opens_label + ".");
    return;
  }
  if (left.breaks_left <= 0) {
    note.hidden = false;
    note.textContent = "All breaks for today are already booked.";
    return;
  }
  note.hidden = true;

  const durations = [15, 30];
  if (!state.rows || state.rows.length !== 3) state.rows = [{}, {}, {}];

  state.rows.forEach((row, index) => {
    const wrap = document.createElement("div");
    wrap.className = "book-item";
    const startSel = document.createElement("select");
    const empty = document.createElement("option");
    empty.value = "";
    empty.textContent = index === 2 ? "No third break" : "Pick a time";
    startSel.appendChild(empty);
    const starts = freeStarts({
      breaks: state.busy, dayStart: bounds.start, dayEnd: bounds.end,
      duration: row.duration_minutes || 15, notBefore: minuteOfDay(),
      blocked: blockedOf(state.settings),
    });
    if (!starts.length) {
      startSel.disabled = true;
      if (index === 0) {
        note.hidden = false;
        note.textContent = "No break times left in today's shift. Ask your leader to check your shift start.";
      }
    }
    starts.forEach((minute) => {
      const opt = document.createElement("option");
      opt.value = String(minute);
      opt.textContent = label(minute);
      startSel.appendChild(opt);
    });
    startSel.value = row.start_minute == null ? "" : String(row.start_minute);
    startSel.onchange = () => {
      row.start_minute = startSel.value === "" ? null : Number(startSel.value);
      if (row.start_minute != null && !row.duration_minutes) row.duration_minutes = 15;
      renderPicker();
    };
    const durSel = document.createElement("select");
    durations.forEach((minutes) => {
      const opt = document.createElement("option");
      opt.value = String(minutes);
      opt.textContent = minutes + " min";
      durSel.appendChild(opt);
    });
    if (!row.duration_minutes) row.duration_minutes = 15;
    durSel.value = String(row.duration_minutes);
    durSel.disabled = row.start_minute == null;
    durSel.onchange = () => { row.duration_minutes = Number(durSel.value); renderPicker(); };
    wrap.append(startSel, durSel);
    rowsBox.appendChild(wrap);
  });

  const chosen = state.rows.filter((r) => r.start_minute != null);
  const check = validateCombination(chosen, left.minutes_left, state.settings, minuteOfDay());
  const hint = document.createElement("span");
  const btn = document.createElement("button");
  btn.className = "primary wide";
  const twoOfThirty = chosen.length === 2 && chosen.every((r) => r.duration_minutes === 30);
  if (check.ok) {
    hint.textContent = chosen.length === 3 ? "All three breaks ready" : "Two breaks of 30 minutes";
    btn.textContent = "Book " + chosen.length + " breaks — " + check.total + " min";
    btn.onclick = () => book(chosen);
  } else {
    hint.textContent = check.message;
    btn.textContent = chosen.length === 2 && !twoOfThirty ? "Pick a third break" : "Book breaks";
    btn.disabled = true;
  }
  actionRow.append(hint, btn);
}

async function book(chosen) {
  el("resultCard").hidden = true;
  const rows = chosen.map((r) => ({
    date: state.date, account_id: state.me.id,
    start_minute: r.start_minute, duration_minutes: r.duration_minutes, status: "waiting",
  }));
  try {
    await db.insert("breaks", rows);
    showResult(rows.map((r) => "Booked " + label(r.start_minute) + "–" +
      label(r.start_minute + r.duration_minutes) + " (" + r.duration_minutes + " min)"));
    state.rows = null;
    playChime();
    await refresh();
  } catch (err) {
    const taken = /exclusion|duplicate|conflict|409|23P01/i.test(err.message);
    showResult([taken ? "One of those times was taken a moment ago. Pick another slot." : err.message], true);
    await refresh();
  }
}

function showResult(lines, isError) {
  const box = el("resultCard");
  box.innerHTML = lines.map((line) => '<div class="' + (isError ? "bad" : "ok") + '">' +
    esc(line) + "</div>").join("");
  box.hidden = false;
}

// -------------------------------------------------------------------- breaks
function renderBreaks() {
  const list = el("breaksList");
  const left = allowance(state.myBreaks, state.settings);
  el("allowanceText").textContent = left.minutes_used + "/" + left.daily_max_minutes + " min";
  list.innerHTML = "";
  if (!state.myBreaks.length) {
    list.innerHTML = '<li class="muted">No breaks booked yet.</li>';
    return;
  }
  const bounds = shiftBounds();
  state.myBreaks.forEach((brk) => {
    const li = document.createElement("li");
    li.className = "break-item";
    const info = document.createElement("div");
    const over = breakOverrun(brk, { shiftEndMinute: bounds ? bounds.end : 1439 });
    let tail = esc(brk.status);
    if (over.not_started && state.hasStarted) tail = "not started";
    else if (over.running && over.overrun_minutes > 0) tail = "over by " + over.overrun_minutes + " min";
    else if (over.running) tail = "on break";
    else if (brk.ended_ts && over.overrun_minutes > 0) tail = "ended " + label(over.ended_minute) + " · +" + over.overrun_minutes + "m";
    else if (brk.ended_ts) tail = "ended " + label(over.ended_minute) + " · on time";
    info.innerHTML = "<strong>" + label(brk.start_minute) + "–" +
      label(brk.start_minute + brk.duration_minutes) + "</strong> · " + brk.duration_minutes + " min<br><span class=\"muted\">" + tail + "</span>";
    li.appendChild(info);

    const actions = document.createElement("div");
    actions.className = "break-actions";
    if (!brk.ended_ts && brk.status === "waiting" && bounds && minuteOfDay() >= brk.start_minute) {
      const endBtn = document.createElement("button");
      endBtn.className = "text-btn";
      endBtn.textContent = "End break";
      endBtn.onclick = () => endBreak(brk);
      actions.appendChild(endBtn);
    }
    if (brk.status === "waiting" && bounds) {
      const postpone = document.createElement("button");
      postpone.className = "text-btn";
      postpone.textContent = "Postpone";
      postpone.onclick = () => postponeBreak(brk);
      const cancel = document.createElement("button");
      cancel.className = "text-btn";
      cancel.textContent = "Cancel";
      cancel.onclick = () => cancelBreak(brk);
      actions.append(postpone, cancel);
    }
    li.appendChild(actions);
    list.appendChild(li);
  });
}

// ------------------------------------------------------------- announcements
async function deleteAnnouncement(a) {
  if (!window.confirm('Delete "' + (a.title || "this announcement") + '"?')) return;
  try {
    await db.remove("announcements", "id=eq." + a.id);
    state.announcements = state.announcements.filter((x) => x.id !== a.id);
    el("overlay").hidden = true;
    banner("Announcement deleted");
    await refresh();
  } catch (err) { banner(err.message, true); }
}

// Tap any announcement to read it again, full size.
function openAnnouncement(a) {
  const ov = el("overlay");
  if (!ov) return;
  el("ovTitle").textContent = a.title || "";
  el("ovBody").textContent = a.body || "";
  el("ovMeta").textContent = (a.mandatory ? "Mandatory" : "Info") + " · " +
    new Date(a.created_ts).toLocaleString();
  const img = el("ovImage");
  img.hidden = true;
  img.removeAttribute("src");
  if (a.image_path) {
    signedImageUrl(a.image_path).then((url) => {
      if (url) { img.src = url; img.hidden = false; }
    });
  }
  const btn = el("ovRead");
  btn.textContent = "Close";
  btn.onclick = () => { ov.hidden = true; };
  ov.onclick = (e) => { if (e.target === ov) ov.hidden = true; };
  ov.hidden = false;
}

function renderAnnouncements() {
  const gate = gateAnnouncement();
  const card = el("gateCard");
  if (!gate) {
    card.hidden = true;
  } else {
    card.hidden = false;
    el("gateTitle").textContent = gate.title;
    el("gateBody").textContent = gate.body || "";
    el("gateMeta").textContent = "From " + new Date(gate.created_ts).toLocaleString();
    const img = el("gateImage");
    if (gate.image_path) {
      signedImageUrl(gate.image_path).then((url) => { if (url) { img.src = url; img.hidden = false; } });
    } else { img.hidden = true; }
  }

  const list = el("annsList");
  const readIds = new Set(state.reads.map((r) => r.announcement_id));
  const unread = state.announcements.filter((a) => !readIds.has(a.id)).length;
  el("annCount").textContent = unread ? unread + " unread" : "All read";
  list.innerHTML = "";
  if (!state.announcements.length) {
    list.innerHTML = '<li class="muted">No announcements yet.</li>';
    return;
  }
  state.announcements.slice(0, 8).forEach((a) => {
    const li = document.createElement("li");
    li.innerHTML = '<div class="atitle">' + esc(a.title) + "</div>" +
      '<div class="ameta">' + (a.mandatory ? "Mandatory" : "Info") + " · " +
      new Date(a.created_ts).toLocaleString() + (readIds.has(a.id) ? " · read" : " · unread") + "</div>";
    // The text stays after it is read: an announcement has to be re-readable,
    // otherwise the message disappears the moment someone taps it.
    const body = document.createElement("div");
    body.className = "abody";
    body.textContent = a.body || "";
    li.appendChild(body);
    if (a.image_path) {
      const img = document.createElement("img");
      img.className = "aimg";
      img.alt = "Announcement picture";
      signedImageUrl(a.image_path).then((url) => { if (url) img.src = url; });
      li.appendChild(img);
    }
    li.classList.add("aopen");
    li.addEventListener("click", () => openAnnouncement(a));
    // Any leader can take an announcement down, not only whoever wrote it.
    if (isLeader()) {
      const del = document.createElement("button");
      del.type = "button";
      del.className = "ann-del";
      del.textContent = "\u00d7";
      del.title = "Delete announcement";
      del.setAttribute("aria-label", "Delete announcement");
      del.addEventListener("click", (e) => {
        e.stopPropagation();
        deleteAnnouncement(a);
      });
      li.appendChild(del);
    }
    list.appendChild(li);
  });
}

// --------------------------------------------------------------- staff views
// A leader or wizard taps a break on the board to move it to another free slot.
function openMovePicker(btn, breakId) {
  const brk = (state.boardBreaks || []).find((b) => Number(b.id) === breakId);
  if (!brk) return;
  const others = (state.boardBreaks || [])
    .filter((b) => Number(b.id) !== breakId && b.status !== "cancelled");
  const shift = (state.boardShifts || []).find((s) => s.account_id === brk.account_id);
  const dayStart = shift ? shift.start_minute + 60 : 0;
  const dayEnd = shift ? Math.min(1439, shiftEnd(shift.start_minute, state.settings) - 60) : 1439;
  const slots = freeStarts({
    breaks: others, dayStart, dayEnd, duration: brk.duration_minutes,
    blocked: blockedOf(state.settings),
  });
  if (!slots.length) { banner("No free slot left that day.", true); return; }
  if (!slots.includes(brk.start_minute)) slots.unshift(brk.start_minute);
  const sel = document.createElement("select");
  slots.forEach((m) => {
    const o = document.createElement("option");
    o.value = String(m);
    o.textContent = label(m);
    sel.appendChild(o);
  });
  sel.value = String(brk.start_minute);
  sel.onchange = async () => {
    const to = Number(sel.value);
    if (to === brk.start_minute) return;
    try {
      await db.update("breaks", "id=eq." + brk.id, {
        start_minute: to, moved_by: state.me.id, moved_ts: new Date().toISOString(),
      });
      banner("Moved to " + label(to));
      await refresh();
    } catch (err) { banner(err.message, true); }
  };
  btn.replaceWith(sel);
}

async function renderStaff() {
  const [shifts, breaks, people, absences] = await Promise.all([
    db.select("shifts", "date=eq." + state.date + "&select=*"),
    db.select("breaks", "date=eq." + state.date + "&select=*&order=start_minute"),
    db.select("accounts", "select=id,name,role,active"),
    db.select("absences", "date=eq." + state.date + "&select=*"),
  ]);
  const names = {};
  (people || []).forEach((p) => { names[p.id] = p.name; });
  el("boardDate").textContent = state.date;
  state.boardShifts = shifts || [];
  state.boardBreaks = breaks || [];
  const byAgent = {};
  (breaks || []).forEach((b) => { (byAgent[b.account_id] = byAgent[b.account_id] || []).push(b); });
  el("boardRows").innerHTML = (shifts || []).length
    ? shifts.map((row) => {
      const list = (byAgent[row.account_id] || []).filter((b) => b.status !== "cancelled");
      const chips = list.length
        ? list.map((b) => '<button type="button" class="board-chip" data-break="' + b.id + '">' +
            label(b.start_minute) + " (" + b.duration_minutes + ")</button>").join(" ")
        : '<span class="muted">none booked</span>';
      return '<div class="board-row"><div class="board-name">' + esc(names[row.account_id] || "?") +
        '<span class="board-sub">' + label(row.start_minute) + "</span></div><div>" + chips + "</div></div>";
    }).join("")
    : '<p class="muted">No schedule for today yet.</p>';
  // An absence only means something while that person is still on the schedule:
  // when the day's shifts are cleared or re-imported, the old absence rows must
  // not keep the board red.
  const onToday = new Set((shifts || []).map((row) => row.account_id));
  const absentNow = (absences || []).filter((a) => onToday.has(a.account_id));
  el("absentList").innerHTML = absentNow.length
    ? absentNow.map((a) => "<li>" + esc(names[a.account_id] || "?") + " · started " +
      label(a.shift_start_minute) + " · no breaks</li>").join("")
    : '<li class="muted">Nobody absent.</li>';
}

// One row per person, one column per break, so the file opens straight in Excel.
function exportReport() {
  const rows = state.reportRows || [];
  if (!rows.length) { banner("Nothing to export for this day.", true); return; }
  const cell = (v) => {
    const text = String(v == null ? "" : v);
    return /[",\n]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
  };
  const head = ["Name", "Shift start", "Break 1", "Break 2", "Break 3",
    "Breaks", "Planned minutes", "Overrun minutes"];
  const body = rows.map((row) => {
    const slots = row.breaks.map((b) => b.start_label + "-" + b.planned_end_label +
      (b.overrun_minutes ? " (+" + b.overrun_minutes + "m)" : ""));
    return [row.name, row.shift_label, slots[0] || "", slots[1] || "", slots[2] || "",
      row.breaks.length, row.planned_minutes, row.overrun_minutes];
  });
  const csv = [head, ...body].map((line) => line.map(cell).join(",")).join("\r\n");
  // The BOM is what makes Excel read the Arabic names correctly.
  const blob = new Blob(["\ufeff" + csv], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "nextracker-report-" + reportDay() + ".csv";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
  banner("Report exported for " + reportDay());
}

// The report keeps its own day, so a finished day can still be read and exported.
function reportDay() {
  if (!state.reportDate) state.reportDate = state.date;
  return state.reportDate;
}

async function renderReport() {
  const day = reportDay();
  const pick = el("reportDay");
  if (pick && pick.value !== day) pick.value = day;
  const [shifts, breaks, people] = await Promise.all([
    db.select("shifts", "date=eq." + day + "&select=*"),
    db.select("breaks", "date=eq." + day + "&select=*"),
    db.select("accounts", "select=id,name"),
  ]);
  const rows = dayReport({ schedule: shifts || [], breaks: breaks || [],
    people: people || [], settings: state.settings });
  state.reportRows = rows;
  el("reportRows").innerHTML = rows.length ? rows.map((row) => {
    const detail = row.breaks.length
      ? row.breaks.map((b) => b.start_label + "–" + b.planned_end_label +
        (b.ended_label ? " ended " + b.ended_label + (b.after_shift ? " (after shift)" : "") : " running") +
        (b.closed_by_shift_end ? " (shift end cap)" : "") +
        (b.overrun_minutes ? " (+" + b.overrun_minutes + "m)" : "")).join(" · ")
      : '<span class="muted">no breaks</span>';
    return '<div class="board-row"><div><div class="board-name">' + esc(row.name) +
      '<span class="board-sub">starts ' + row.shift_label + '</span></div><div class="muted" style="font-size:11px;margin-top:2px;">' +
      detail + (row.overrun_minutes ? " · <strong>" + row.overrun_minutes + "m over</strong>" : "") + "</div></div></div>";
  }).join("") : '<p class="muted">No schedule for today.</p>';
}

// The schedule tab is for planning, so it opens on tomorrow. It keeps its own
// day, so filling tomorrow never touches today's board and report.
function schedDay() {
  if (!state.schedDate) state.schedDate = addDays(state.date, 1);
  return state.schedDate;
}

async function renderSchedule() {
  const day = schedDay();
  const pick = el("schedDate");
  if (pick && pick.value !== day) pick.value = day;
  renderBlocked();
  const [people, shifts] = await Promise.all([
    db.select("accounts", "active=eq.true&select=id,name,role,email&order=name"),
    db.select("shifts", "date=eq." + day + "&select=*"),
  ]);
  state.people = people || [];
  const start = {};
  (shifts || []).forEach((row) => { start[row.account_id] = row.start_minute; });
  el("scheduleRows").innerHTML = (people || []).map((p) => {
    const value = start[p.id] == null ? "" : label(start[p.id]);
    return '<div class="board-row"><div class="board-name">' + esc(p.name) +
      '</div><input class="sched-time" data-account="' + p.id + '" type="time" value="' + value + '" /></div>';
  }).join("");
}

async function saveSchedule() {
  const day = schedDay();
  const rows = [...document.querySelectorAll(".sched-time")]
    .filter((input) => input.value)
    .map((input) => {
      const [h, m] = input.value.split(":").map(Number);
      return { date: day, account_id: input.dataset.account, start_minute: h * 60 + m };
    });
  if (!rows.length) { banner("Pick at least one start time.", true); return; }
  try {
    await request("/rest/v1/shifts?on_conflict=date,account_id", {
      method: "POST", body: rows,
      prefer: "resolution=merge-duplicates,return=minimal",
    });
    banner("Schedule saved for " + day);
    await refresh();
  } catch (err) { banner(err.message, true); }
}

// ---------------------------------------------------------- blocked hours
function renderBlocked() {
  const box = el("blockList");
  if (!box) return;
  const ranges = blockedOf(state.settings);
  box.innerHTML = ranges.length
    ? ranges.map((r, i) => '<div style="display:flex;justify-content:space-between;align-items:center;padding:4px 0;">' +
      '<span>' + label(r.from) + " \u2013 " + label(r.to) + "</span>" +
      '<button type="button" class="block-del" data-i="' + i + '" style="border:1px solid rgba(255,255,255,0.2);background:rgba(255,255,255,0.08);color:#fff;border-radius:8px;padding:2px 10px;font-size:12px;cursor:pointer;">\u00d7</button>' +
      "</div>").join("")
    : "No blocked hours. Breaks can be booked all day.";
  box.querySelectorAll(".block-del").forEach((btn) => {
    btn.onclick = () => removeBlock(Number(btn.dataset.i));
  });
}

async function saveBlocks(ranges) {
  await request("/rest/v1/settings?on_conflict=key", {
    method: "POST", body: { key: "blocked_ranges", value: ranges },
    prefer: "resolution=merge-duplicates,return=minimal",
  });
  state.settings = await loadSettings();
  renderBlocked();
}

async function addBlock() {
  const from = el("blockFrom").value;
  const to = el("blockTo").value;
  if (!from || !to) { banner("Pick both times.", true); return; }
  const [fh, fm] = from.split(":").map(Number);
  const [th, tm] = to.split(":").map(Number);
  const a = fh * 60 + fm;
  const b = th * 60 + tm;
  if (b <= a) { banner("The end time has to be after the start.", true); return; }
  const ranges = blockedOf(state.settings).map((r) => [r.from, r.to]);
  ranges.push([a, b]);
  ranges.sort((x, y) => x[0] - y[0]);
  try {
    await saveBlocks(ranges);
    banner("Blocked " + label(a) + " to " + label(b));
  } catch (err) { banner(err.message, true); }
}

async function removeBlock(index) {
  const ranges = blockedOf(state.settings).map((r) => [r.from, r.to]);
  ranges.splice(index, 1);
  try { await saveBlocks(ranges); } catch (err) { banner(err.message, true); }
}

// ---------------------------------------------------------- schedule import
// Paste a day however it comes: one person per line, the start time anywhere in
// the line, a name or an email. Handles "AHMED GABR 09:00", "09:00 AHMED GABR",
// "5:00 pm IMAN JAMAL", "9ص احمد", a pasted spreadsheet row "AHMED GABR\t09:00",
// numbered lists, bullets, time ranges ("09:00-17:00"), "0900", a bare "9", and
// an explicit "AHMED GABR off".

const AR_DIGITS = /[\u0660-\u0669\u06F0-\u06F9]/g;

function toLatinDigits(s) {
  return String(s || "").replace(AR_DIGITS, (d) => {
    const c = d.charCodeAt(0);
    return String(c - (c >= 0x06f0 ? 0x06f0 : 0x0660));
  });
}

function buildTime(text, m, hour, minute, mark) {
  const suffix = String(mark || "").toLowerCase().replace(/\./g, "").trim();
  const isPm = /^(pm|م|مساء|مساءً|ظهرا|ظهراً)$/.test(suffix);
  const isAm = /^(am|ص|صباحا|صباحاً|صباح)$/.test(suffix);
  if (isPm && hour < 12) hour += 12;
  if (isAm && hour === 12) hour = 0;
  if (!(hour >= 0 && hour <= 23) || !(minute >= 0 && minute <= 59)) return null;
  const rest = text.slice(0, m.index) + " " + text.slice(m.index + m[0].length);
  return { start: hour * 60 + minute, rest };
}

// Pull a start time out of one line. Returns {start, rest} or null.
function readTime(text) {
  let m;

  // 9:00 · 9.00 · 09:00:00 · 9h00 · 09:00-17:00
  m = text.match(/(\d{1,2})\s*[:.h\u066B\u066C]\s*(\d{2})(?:\s*[:.]\s*\d{2})?\s*([ap]\.?m\.?|ص|م|صباحا|صباحاً|مساء|مساءً|صباح|ظهرا|ظهراً)?/i);
  if (m) return buildTime(text, m, Number(m[1]), Number(m[2]), m[3]);

  // 5 pm · 9ص
  m = text.match(/(\d{1,2})\s*(am|pm|a\.?m\.?|p\.?m\.?|ص|م|صباحا|صباحاً|مساء|مساءً|صباح|ظهرا|ظهراً)/i);
  if (m) return buildTime(text, m, Number(m[1]), 0, m[2]);

  // 0900 · 1700
  m = text.match(/(?:^|[^\d])([01]\d|2[0-3])([0-5]\d)(?![\d])/);
  if (m) return buildTime(text, m, Number(m[1]), Number(m[2]), "");

  // a bare 9
  m = text.match(/(?:^|[^\d])(\d{1,2})(?![\d:])/);
  if (m && Number(m[1]) <= 23) return buildTime(text, m, Number(m[1]), 0, "");

  return null;
}

const OFF_WORDS = /^(off|offduty|dayoff|rest|leave|vacation|اجازة|أجازة|أجازه|اجازه|راحة|اوف|أوف)$/i;

function cleanName(s) {
  return String(s || "")
    .replace(/^[\s\-–—•*·>]+/, "")
    .replace(/^\d{1,2}\s*[).\-–—]\s+/, "")
    .replace(/[,;|\t]+/g, " ")
    .replace(/[\-–—:]+\s*$/, "")
    .replace(/\s+/g, " ")
    .trim();
}

function parseShiftLine(line) {
  const raw = toLatinDigits(line).replace(/[\u00a0]/g, " ").trim();
  if (!raw) return null;
  const text = raw.replace(/^[\-–—•*·>\s]+/, "").replace(/^\d{1,2}\s*[).\-–—]\s+/, "");

  // a name marked off for the day: "ADEL ABDELAZIZ off", "off - adel@..."
  const tokens = text.split(/[\s,;|\t]+/).filter(Boolean);
  const offAt = tokens.findIndex((t) => OFF_WORDS.test(t.replace(/[^\p{L}]/gu, "")));
  if (offAt >= 0) {
    const name = cleanName(tokens.filter((_, i) => i !== offAt).join(" "));
    if (name) return { name, off: true };
  }

  const hit = readTime(text);
  if (!hit) return null;
  const name = cleanName(hit.rest);
  if (!name) return null;
  return { name, start: hit.start };
}

function matchPerson(name, people) {
  const norm = (s) => String(s || "").toLowerCase()
    .replace(/[^\p{L}\p{N}@. ]+/gu, " ").replace(/\s+/g, " ").trim();
  const want = norm(name);
  if (!want) return null;
  const pool = people.map((p) => ({ p, n: norm(p.name), e: String(p.email || "").toLowerCase() }));
  const exact = pool.find((x) => x.n === want);
  if (exact) return exact.p;
  const email = pool.find((x) => x.e && x.e === want);
  if (email) return email.p;
  const local = pool.find((x) => x.e && x.e.split("@")[0] === want);
  if (local) return local.p;
  // every word they typed appears in one name, or the name is contained in what
  // they typed. Ambiguous hits stay unmatched rather than guessing.
  const words = want.split(" ").filter(Boolean);
  const scored = pool.map((x) => {
    const nw = x.n.split(" ").filter(Boolean);
    const hits = words.filter((w) => nw.includes(w) || x.n.includes(w)).length;
    const ok = words.every((w) => x.n.includes(w)) || nw.every((w) => want.includes(w));
    return { x, hits, ok };
  }).filter((r) => r.ok).sort((a, b) => b.hits - a.hits);
  if (scored.length === 1) return scored[0].x.p;
  if (scored.length > 1 && scored[0].hits > scored[1].hits) return scored[0].x.p;
  return null;
}

async function importSchedule() {
  const box = el("importBox");
  const out = el("importResult");
  const people = state.people || [];
  const day = schedDay();
  if (!people.length) { out.textContent = "The team list has not loaded yet."; return; }
  const rows = [];
  const missed = [];
  const seen = new Set();
  String(box.value || "").split(/\r?\n/).forEach((line) => {
    if (!line.trim()) return;
    const parsed = parseShiftLine(line);
    if (!parsed) { missed.push(line.trim()); return; }
    const person = matchPerson(parsed.name, people);
    if (!person) { missed.push(parsed.name); return; }
    if (seen.has(person.id)) return;
    seen.add(person.id);
    if (parsed.off) return;
    rows.push({ date: day, account_id: person.id, start_minute: parsed.start });
  });
  if (!rows.length) {
    out.textContent = "Nothing to import: no line had a name and a time.";
    return;
  }
  // The list is the whole day: anyone not named in it is off. That delete only
  // runs when every line matched, because one misspelled name would otherwise
  // silently take someone off the schedule.
  const gone = missed.length ? 0 : people.filter((p) => !seen.has(p.id)).length;
  try {
    await request("/rest/v1/shifts?on_conflict=date,account_id", {
      method: "POST", body: rows,
      prefer: "resolution=merge-duplicates,return=minimal",
    });
    if (!missed.length) {
      const keep = rows.map((r) => r.account_id).join(",");
      await request("/rest/v1/shifts?date=eq." + day + "&account_id=not.in.(" + keep + ")", {
        method: "DELETE",
      });
    }
    let msg = "Imported " + rows.length + " shifts for " + day;
    if (missed.length) {
      msg += " · not matched, so nobody was set to off: " + missed.join(", ");
    } else if (gone) {
      msg += " · " + gone + " set to off";
    }
    out.textContent = msg;
    box.value = "";
    await refresh();
  } catch (err) {
    out.textContent = err.message || String(err);
  }
}

// -------------------------------------------------------- announcement image
async function signedImageUrl(path) {
  if (!path) return "";
  try {
    const cfg = await getConfig();
    const res = await request("/storage/v1/object/sign/announcement-images/" + path, {
      method: "POST", body: { expiresIn: 3600 },
    });
    if (!res || !res.signedURL) return "";
    return cfg.url + "/storage/v1" + res.signedURL;
  } catch { return ""; }
}

async function uploadImage() {
  if (!state.image) return null;
  const cfg = await getConfig();
  const path = crypto.randomUUID() + (state.image.type === "image/png" ? ".png" : ".jpg");
  const session = await getSession();
  const res = await fetch(cfg.url + "/storage/v1/object/announcement-images/" + path, {
    method: "POST",
    headers: {
      apikey: cfg.anon,
      Authorization: "Bearer " + session.access_token,
      "Content-Type": state.image.type,
      "x-upsert": "true",
    },
    body: state.image,
  });
  if (!res.ok) throw new Error("The picture could not be uploaded (" + res.status + ")");
  return path;
}

async function postAnnouncement() {
  const title = el("annTitle").value.trim();
  const body = el("annBody").value.trim();
  if (!title) { banner("Give the announcement a title", true); return; }
  try {
    const imagePath = await uploadImage();
    await db.insert("announcements", [{
      title, body, mandatory: el("annMandatory").checked,
      image_path: imagePath, created_by: state.me.id,
    }]);
    el("annTitle").value = "";
    el("annBody").value = "";
    clearImage();
    banner("Announcement posted");
    await refresh();
  } catch (err) { banner(err.message, true); }
}

function clearImage() {
  state.image = null;
  el("annImage").value = "";
  el("annImageThumb").removeAttribute("src");
  el("annImagePick").hidden = true;
}

// ---------------------------------------------------------------------- team
async function renderTeam() {
  const people = await db.select("accounts", "select=id,name,email,role,wiz_slot&order=name");
  el("teamRows").innerHTML = (people || []).map((p) => {
    const roleOpts = ["agent", "wizard", "leader"].map((r) =>
      '<option value="' + r + '"' + (p.role === r ? " selected" : "") + ">" + r + "</option>").join("");
    const slotOpts = ["", "morning", "afternoon", "night"].map((s) =>
      '<option value="' + s + '"' + ((p.wiz_slot || "") === s ? " selected" : "") + ">" +
      (s || "no slot") + "</option>").join("");
    return '<div class="board-row"><div class="board-name">' + esc(p.name) +
      '</div><select class="team-role" data-account="' + p.id + '">' + roleOpts + "</select>" +
      '<select class="team-slot" data-account="' + p.id + '">' + slotOpts + "</select></div>";
  }).join("");
}

async function saveTeam() {
  const rows = [...document.querySelectorAll("#teamRows .board-row")];
  if (!rows.length) return;
  try {
    for (const row of rows) {
      const roleSel = row.querySelector(".team-role");
      const slotSel = row.querySelector(".team-slot");
      const role = roleSel.value;
      await db.update("accounts", "id=eq." + roleSel.dataset.account, {
        role, wiz_slot: role === "wizard" ? (slotSel.value || null) : null,
      });
    }
    banner("Team updated");
    await refresh();
  } catch (err) {
    banner(err.message || String(err), true);
  }
}

// -------------------------------------------------------------------- events
document.querySelectorAll(".tab-btn").forEach((btn) => {
  btn.addEventListener("click", () => setTab(btn.dataset.tab));
});
el("navDashboard").addEventListener("click", () => {
  if (state.activeTab === "home" && !state.drawerOpen) {
    state.drawerOpen = true;
    state.activeTab = "book";
  } else {
    state.drawerOpen = false;
    state.activeTab = "home";
  }
  applyTabView();
  if (state.activeTab === "home") renderHero();
});
el("navChime").addEventListener("click", async () => {
  state.chimeOn = !state.chimeOn;
  localStorage.setItem("nx.chimeOn", state.chimeOn ? "1" : "0");
  el("navChimeLabel").textContent = "Chime: " + (state.chimeOn ? "On" : "Off");
  if (state.chimeOn) playChime();
});
el("navShift").addEventListener("click", () => {
  if (state.me && state.me.role === "leader") setTab("schedule");
  else setTab("breaks");
});

el("btnSaveSetup").addEventListener("click", async () => {
  const url = el("inUrl").value.trim();
  const anon = el("inAnon").value.trim();
  if (!url || !anon) { banner("Both values are needed", true); return; }
  await saveConfig({ url, anon });
  await boot();
});
el("btnSetup").addEventListener("click", async () => {
  const cfg = await getConfig();
  el("inUrl").value = cfg.url;
  showAuthView("setup");
});
el("btnLogin").addEventListener("click", async () => {
  el("loginErr").hidden = true;
  requestNotifyPermission();
  try {
    await signIn(el("inEmail").value, el("inPassword").value);
    await refresh();
  } catch (err) {
    el("loginErr").textContent = err.message;
    el("loginErr").hidden = false;
  }
});
el("inPassword").addEventListener("keydown", (e) => { if (e.key === "Enter") el("btnLogin").click(); });
el("btnSignOut").addEventListener("click", async () => { await signOut(); await boot(); });
el("gateRead").addEventListener("click", async () => {
  const gate = gateAnnouncement();
  if (!gate) return;
  try {
    await db.insert("announcement_reads", [{ announcement_id: gate.id, account_id: state.me.id }]);
    await refresh();
  } catch (err) { banner(err.message, true); }
});
el("btnSaveSchedule").addEventListener("click", saveSchedule);
el("btnImport").addEventListener("click", importSchedule);
el("btnAddBlock").addEventListener("click", addBlock);
el("boardRows").addEventListener("click", (e) => {
  const btn = e.target.closest(".board-chip");
  if (!btn) return;
  openMovePicker(btn, Number(btn.dataset.break));
});
el("btnExport").addEventListener("click", exportReport);
el("reportDay").addEventListener("change", (e) => {
  if (!e.target.value) return;
  state.reportDate = e.target.value;
  renderReport();
});
el("schedDate").addEventListener("change", (e) => {
  if (!e.target.value) return;
  state.schedDate = e.target.value;
  el("importResult").textContent = "";
  renderSchedule();
});
el("btnSaveTeam").addEventListener("click", saveTeam);
el("btnPostAnn").addEventListener("click", postAnnouncement);
el("annImage").addEventListener("change", () => {
  const file = el("annImage").files && el("annImage").files[0];
  if (!file) { clearImage(); return; }
  if (!["image/png", "image/jpeg"].includes(file.type)) {
    banner("Only PNG and JPEG pictures", true);
    clearImage();
    return;
  }
  if (file.size > 5 * 1024 * 1024) { banner("The limit is 5 MB", true); clearImage(); return; }
  state.image = file;
  el("annImageThumb").src = URL.createObjectURL(file);
  el("annImagePick").hidden = false;
});
el("annImageRemove").addEventListener("click", clearImage);

// ------------------------------------------------------- notifications in page
const TOAST_MS = 8000;
function showToast(title, message) {
  const box = el("toast");
  if (!box) return;
  el("toastTitle").textContent = title;
  el("toastBody").textContent = message;
  box.hidden = false;
  clearTimeout(box._t);
  box._t = setTimeout(() => { box.hidden = true; }, TOAST_MS);
}

window.addEventListener("nx-notify", (event) => {
  const detail = event.detail || {};
  showToast(detail.title || "Nextracker", detail.message || "");
  playChime();
});

el("toastClose").addEventListener("click", () => { el("toast").hidden = true; });

// Coming back to the tab is the web app's version of opening the popup.
document.addEventListener("visibilitychange", () => {
  if (document.hidden || !state.me) return;
  refresh().catch((err) => banner(err.message, true));
});

boot();
