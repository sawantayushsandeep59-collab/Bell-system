/* global mqtt, SCHOOL_BELL_CONFIG */
"use strict";

(() => {
  const CONFIG = window.SCHOOL_BELL_CONFIG || { host: "", protocol: "wss", port: 8084, path: "/mqtt", deviceId: "school1" };
  const MOCK = new URLSearchParams(location.search).get("ayushprotocol") === "1";
  const DAY_NAMES = ["", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
  const WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
  const STORAGE = { session: "schoolbell.session", prefs: "schoolbell.preferences", log: "schoolbell.activity", presets: "schoolbell.presets" };
  const $ = (id) => document.getElementById(id);
  const state = {
    client: null, connected: false, online: false, status: null, statusAt: 0,
    bells: null, holidays: null, bellsVersion: 0, holidaysVersion: 0,
    pending: new Map(), selectedBells: new Set(), busy: false, mock: MOCK,
    importRows: { bells: [], holidays: [] }, importStop: false, presetStop: false, session: null
  };

  function safeText(value, max = 180) {
    return String(value == null ? "" : value).replace(/[\u0000-\u001f\u007f]/g, "").slice(0, max);
  }
  function jsonParse(payload) {
    try { return JSON.parse(typeof payload === "string" ? payload : new TextDecoder().decode(payload)); }
    catch (error) { throw new Error(`Invalid JSON payload: ${error.message}`); }
  }
  function setText(id, value) { $(id).textContent = safeText(value); }
  function showToast(message, type = "info", duration = 4200) {
    const node = document.createElement("div");
    node.className = `toast ${type}`;
    node.textContent = safeText(message, 300);
    $("toastRegion").append(node);
    window.setTimeout(() => node.remove(), duration);
  }
  function setBadge(text, className = "") {
    const badge = $("connectionBadge");
    badge.textContent = text;
    badge.className = `connection-badge ${className}`.trim();
  }
  function logActivity(type, message, result = "") {
    const entries = readArray(STORAGE.log);
    entries.unshift({ at: new Date().toISOString(), type, message: safeText(message, 200), result: safeText(result, 160) });
    writeJson(STORAGE.log, entries.slice(0, 200));
    renderHistory();
  }
  function readArray(key) {
    try {
      const value = JSON.parse(localStorage.getItem(key) || "[]");
      return Array.isArray(value) ? value : [];
    } catch (error) {
      console.error(`Could not read ${key} from local storage`, error);
      return [];
    }
  }
  function writeJson(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); }
    catch (error) { showToast(`Could not save browser settings: ${error.message}`, "error"); }
  }
  function readPreferences() {
    try {
      const value = JSON.parse(localStorage.getItem(STORAGE.prefs) || "{}");
      return value && typeof value === "object" ? value : {};
    } catch (error) {
      console.error("Could not read browser preferences", error);
      return {};
    }
  }
  function setTheme(theme) {
    document.documentElement.dataset.theme = ["light", "dark", "system"].includes(theme) ? theme : "system";
  }
  function setBusy(button, busy, label) {
    if (!button) return;
    button.disabled = busy;
    if (busy) {
      button.dataset.originalText = button.textContent;
      button.textContent = label || "Working…";
      button.setAttribute("aria-busy", "true");
    } else {
      button.textContent = button.dataset.originalText || button.textContent;
      button.removeAttribute("aria-busy");
      delete button.dataset.originalText;
    }
  }
  function validateDeviceId(value) {
    const id = String(value || "").trim();
    return /^[A-Za-z0-9_-]{1,48}$/.test(id) ? id : "";
  }
  function validateBell(raw) {
    const b = {
      day: Number(raw.day), h: Number(raw.h), m: Number(raw.m), pat: Number(raw.pat),
      dur: Number(raw.dur), pul: Number(raw.pul), pms: Number(raw.pms), name: String(raw.name || "")
    };
    if (![0, 1, 2, 3, 4, 5, 6, 7, 8].includes(b.day)) throw new Error("Choose a valid day.");
    if (!Number.isInteger(b.h) || b.h < 0 || b.h > 23 || !Number.isInteger(b.m) || b.m < 0 || b.m > 59) throw new Error("Choose a valid time from 00:00 to 23:59.");
    if (!/^[A-Za-z0-9 ]{1,8}$/.test(b.name)) throw new Error("Bell name must be 1–8 letters, digits or spaces.");
    if (![0, 1].includes(b.pat)) throw new Error("Choose a valid bell pattern.");
    if (b.pat === 0 && (!Number.isInteger(b.dur) || b.dur < 1 || b.dur > 255)) throw new Error("Continuous duration must be from 1 to 255 seconds.");
    if (b.pat === 1 && (!Number.isInteger(b.pul) || b.pul < 1 || b.pul > 20 || !Number.isInteger(b.pms) || b.pms < 50 || b.pms > 5000)) throw new Error("Pulsed bells need 1–20 pulses and an ON time of 50–5000 ms.");
    return b;
  }
  function validateBellsPayload(value) {
    if (!Array.isArray(value) || value.length > 105) throw new Error("Bell schedule must be an array of at most 105 entries.");
    const counts = new Map();
    return value.map((raw, index) => {
      if (!raw || typeof raw !== "object") throw new Error(`Bell ${index + 1} is not an object.`);
      const b = validateBell(raw);
      const count = (counts.get(b.day) || 0) + 1;
      if (count > 15) throw new Error(`Day code ${b.day} exceeds the 15-bell limit.`);
      counts.set(b.day, count);
      return { i: index, ...b };
    });
  }
  function validateHolidaysPayload(value) {
    if (!Array.isArray(value) || value.length > 10) throw new Error("Holiday list must be an array of at most 10 entries.");
    return value.map((raw, index) => {
      const d = Number(raw && raw.d), m = Number(raw && raw.m);
      if (!Number.isInteger(d) || !Number.isInteger(m) || m < 1 || m > 12 || d < 1 || d > new Date(Date.UTC(2024, m, 0)).getUTCDate()) {
        throw new Error(`Holiday ${index + 1} has an invalid day or month.`);
      }
      return { i: index, d, m };
    });
  }
  function dayLabel(day) { return day === 0 ? "Every day" : day === 8 ? "Mon–Sat" : DAY_NAMES[day] || "Unknown"; }
  function timeText(h, m) {
    const format = readPreferences().timeFormat || "24";
    const date = new Date(2000, 0, 1, h, m);
    return new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", hour12: format === "12" }).format(date);
  }
  function bellTimeValue(b) { return `${String(b.h).padStart(2, "0")}:${String(b.m).padStart(2, "0")}`; }
  function currentDeviceDate() {
    if (!state.status) return null;
    const parts = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(state.status.d || "");
    const clock = /^(\d{2}):(\d{2}):(\d{2})$/.exec(state.status.t || "");
    if (!parts || !clock) return null;
    const [day, month, year] = [Number(parts[1]), Number(parts[2]), Number(parts[3])];
    const calendarDate = new Date(year, month - 1, day);
    if (calendarDate.getFullYear() !== year || calendarDate.getMonth() !== month - 1 || calendarDate.getDate() !== day) return null;
    return new Date(Number(parts[3]), Number(parts[2]) - 1, Number(parts[1]), Number(clock[1]), Number(clock[2]), Number(clock[3]));
  }
  function effectiveDeviceNow() {
    const date = currentDeviceDate();
    return date ? new Date(date.getTime() + Math.max(0, Date.now() - state.statusAt)) : null;
  }
  function belongsToDay(bell, dow) {
    if (bell.day === 0) return true;
    if (bell.day === 8) return dow >= 1 && dow <= 6;
    return bell.day === dow;
  }
  function renderDashboard() {
    const online = state.online;
    $("deviceStatusPip").className = `status-pip ${online ? "online" : "offline"}`;
    $("offlineNotice").hidden = !state.session || (state.connected && online);
    if (state.connected) setBadge(online ? "Broker connected · Device online" : "Broker connected · Device offline", online ? "broker-up" : "device-down");
    else if (state.session) setBadge("Connecting to broker…");
    const status = state.status;
    if (!status) {
      setText("deviceSummary", state.session ? "Waiting for device status…" : "Waiting for the device…");
      setText("lastSeen", "Waiting for status");
      return;
    }
    setText("deviceSummary", `Device ${state.session.deviceId} · ${state.bells ? state.bells.length : "—"} bells · ${state.holidays ? state.holidays.length : "—"} holidays`);
    const elapsed = Math.max(0, Math.floor((Date.now() - state.statusAt) / 1000));
    setText("lastSeen", `Last seen ${elapsed} seconds ago`);
    $("noBellsBanner").hidden = status.hol !== true;
    setText("weekday", WEEKDAYS[status.dow - 1] || "Unknown weekday");
    setText("deviceDate", safeText(status.d, 20));
    const now = effectiveDeviceNow();
    if (now) setText("deviceClock", new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: readPreferences().timeFormat === "12" }).format(now));
    const todays = status.dow === 7 ? [] : (state.bells || []).filter((bell) => belongsToDay(bell, status.dow)).sort((a, b) => a.h * 60 + a.m - (b.h * 60 + b.m));
    const next = now && todays.find((bell) => bell.h * 60 + bell.m > now.getHours() * 60 + now.getMinutes() || (bell.h * 60 + bell.m === now.getHours() * 60 + now.getMinutes() && now.getSeconds() === 0));
    if (status.hol === true || status.dow === 7) setText("nextBell", "No bells scheduled today");
    else if (next) setText("nextBell", `${safeText(next.name, 8)} · ${timeText(next.h, next.m)}`);
    else setText("nextBell", "No more bells today");
    setText("wifiSignal", Number.isFinite(Number(status.rssi)) ? `${status.rssi} dBm` : "—");
    setText("wifiQuality", Number.isFinite(Number(status.rssi)) ? (status.rssi >= -60 ? "Strong signal" : status.rssi >= -75 ? "Fair signal" : "Weak signal") : "Signal unavailable");
    setText("uptime", formatUptime(status.up));
    setText("firmware", `Firmware ${safeText(status.fw || "unknown", 30)}`);
  }
  function formatUptime(value) {
    const seconds = Number(value);
    if (!Number.isFinite(seconds) || seconds < 0) return "—";
    const days = Math.floor(seconds / 86400), hours = Math.floor(seconds % 86400 / 3600), mins = Math.floor(seconds % 3600 / 60);
    return days ? `${days}d ${hours}h` : hours ? `${hours}h ${mins}m` : `${mins}m`;
  }
  function makeButton(text, className, handler, label) {
    const button = document.createElement("button");
    button.type = "button"; button.className = className; button.textContent = text;
    if (label) button.setAttribute("aria-label", label);
    button.addEventListener("click", handler);
    return button;
  }
  function renderBells() {
    const body = $("bellsTableBody");
    body.replaceChildren();
    $("bellCount").textContent = state.bells ? `${state.bells.length}/105` : "—";
    if (!state.bells) {
      const row = body.insertRow(); const cell = row.insertCell(); cell.colSpan = 6; cell.className = "empty-state"; cell.textContent = "Waiting for retained bell schedule…"; renderWeekly(); return;
    }
    const filter = $("dayFilter").value, search = $("bellSearch").value.trim().toLowerCase();
    const bells = state.bells.map((bell, index) => ({ ...bell, index })).sort((a, b) => a.h * 60 + a.m - (b.h * 60 + b.m) || a.day - b.day || a.index - b.index)
      .filter((bell) => (filter === "all" || String(bell.day) === filter) && (!search || `${bell.name} ${bellTimeValue(bell)} ${dayLabel(bell.day)}`.toLowerCase().includes(search)));
    if (!bells.length) {
      const row = body.insertRow(); const cell = row.insertCell(); cell.colSpan = 6; cell.className = "empty-state"; cell.textContent = state.bells.length ? "No bells match these filters." : "No bells configured."; renderWeekly(); return;
    }
    bells.forEach((bell) => {
      const row = body.insertRow();
      const checkboxCell = row.insertCell();
      const checkbox = document.createElement("input"); checkbox.type = "checkbox"; checkbox.checked = state.selectedBells.has(bell.index);
      checkbox.setAttribute("aria-label", `Select ${bell.name} ${dayLabel(bell.day)}`);
      checkbox.addEventListener("change", () => { checkbox.checked ? state.selectedBells.add(bell.index) : state.selectedBells.delete(bell.index); updateBulkButton(); });
      checkboxCell.append(checkbox);
      row.insertCell().textContent = dayLabel(bell.day);
      row.insertCell().textContent = timeText(bell.h, bell.m);
      row.insertCell().textContent = safeText(bell.name, 8);
      row.insertCell().textContent = bell.pat === 0 ? `Continuous · ${bell.dur}s` : `${bell.pul} pulses · ${bell.pms}ms ON`;
      const actions = row.insertCell(); actions.className = "row-actions";
      const editable = (state.connected && state.online) || state.mock;
      const edit = makeButton("Edit", "button button-secondary", (event) => openBellDialog(bell.index, null, event.currentTarget), `Edit ${bell.name}`);
      const remove = makeButton("Delete", "button button-quiet", (event) => deleteBell(bell.index, event.currentTarget), `Delete ${bell.name}`);
      const test = makeButton("Test ring", "button button-quiet", (event) => ringBellTest(bell, event.currentTarget), `Test ring ${bell.name}`);
      const duplicate = makeButton("Duplicate", "button button-quiet", (event) => duplicateBell(bell, event.currentTarget), `Duplicate ${bell.name} to other days`);
      [edit, remove, test, duplicate].forEach((button) => { button.disabled = !editable; });
      actions.append(edit, remove, test, duplicate);
    });
    updateBulkButton();
    renderWeekly();
  }
  function renderWeekly() {
    const container = $("weeklyView"); container.replaceChildren();
    if (!state.bells) { const p = document.createElement("p"); p.className = "empty-state"; p.textContent = "Waiting for schedule…"; container.append(p); return; }
    WEEKDAYS.forEach((name, dayIndex) => {
      const day = dayIndex + 1, column = document.createElement("div"); column.className = "week-day";
      const heading = document.createElement("h3"); heading.textContent = name; column.append(heading);
      const matches = state.bells.filter((bell) => belongsToDay(bell, day)).sort((a, b) => a.h * 60 + a.m - (b.h * 60 + b.m));
      matches.forEach((bell) => { const item = document.createElement("div"); item.className = "week-bell"; item.textContent = `${timeText(bell.h, bell.m)} `;
        const label = document.createElement("small"); label.textContent = safeText(bell.name, 8); item.append(label); column.append(item); });
      if (!matches.length) { const empty = document.createElement("small"); empty.textContent = "No bells"; column.append(empty); }
      if (day === 7) { const hint = document.createElement("small"); hint.textContent = "Sunday is a holiday"; column.append(hint); }
      container.append(column);
    });
  }
  function updateBulkButton() {
    const count = state.selectedBells.size, enabled = (state.connected && state.online) || state.mock;
    $("bulkDeleteButton").disabled = !enabled || !count;
    $("bulkDeleteButton").textContent = count ? `Delete selected (${count})` : "Delete selected";
  }
  function renderHolidays() {
    $("holidayCount").textContent = state.holidays ? `${state.holidays.length}/10` : "—";
    const list = $("holidayList"); list.replaceChildren();
    if (!state.holidays) { const p = document.createElement("p"); p.className = "empty-state"; p.textContent = "Waiting for retained holiday list…"; list.append(p); return; }
    if (!state.holidays.length) { const p = document.createElement("p"); p.className = "empty-state"; p.textContent = "No holidays configured."; list.append(p); return; }
    state.holidays.map((holiday, index) => ({ ...holiday, index })).sort((a, b) => a.m - b.m || a.d - b.d).forEach((holiday) => {
      const item = document.createElement("div"); item.className = "holiday-item";
      const text = document.createElement("span"); text.textContent = `${new Intl.DateTimeFormat(undefined, { month: "long", day: "numeric" }).format(new Date(2024, holiday.m - 1, holiday.d))} · repeats yearly`;
      const remove = makeButton("Delete", "button button-quiet", () => deleteHoliday(holiday.index), `Delete holiday ${holiday.d}/${holiday.m}`);
      remove.disabled = !(state.connected && state.online) && !state.mock;
      item.append(text, remove); list.append(item);
    });
  }
  function renderHistory() {
    if (!$("historyBody")) return;
    const body = $("historyBody"); body.replaceChildren();
    const filter = $("historyFilter").value;
    const entries = readArray(STORAGE.log).filter((entry) => filter === "all" || entry.type === filter);
    if (!entries.length) { const row = body.insertRow(); const cell = row.insertCell(); cell.colSpan = 4; cell.className = "empty-state"; cell.textContent = "No local activity yet."; return; }
    entries.forEach((entry) => {
      const row = body.insertRow();
      const date = new Date(entry.at);
      row.insertCell().textContent = Number.isNaN(date.getTime()) ? "Unknown" : date.toLocaleString();
      row.insertCell().textContent = safeText(entry.type, 30);
      row.insertCell().textContent = safeText(entry.message, 200);
      row.insertCell().textContent = safeText(entry.result || "—", 160);
    });
  }
  function applyOnlineControls() {
    const enabled = (state.connected && state.online) || state.mock;
    ["ringButton", "ringSeconds", "stopButton", "syncTimeButton", "refreshButton", "addBellButton", "bulkDeleteButton", "applyPresetButton", "clearAllButton", "clearConfirmation", "holidayDate", "rangeStart", "rangeEnd"].forEach((id) => { if ($(id)) $(id).disabled = !enabled; });
    document.querySelectorAll("#holidayForm button, #holidayRangeForm button").forEach((button) => { button.disabled = !enabled; });
    document.querySelectorAll(".row-actions button, .holiday-item button").forEach((button) => { button.disabled = !enabled; });
    if ($("startImportButton") && $("importProgress").hidden) $("startImportButton").disabled = !(state.importRows.bells.length || state.importRows.holidays.length) || !enabled;
    updateBulkButton();
  }
  function parseStatus(value) {
    if (!value || typeof value !== "object" || typeof value.t !== "string" || typeof value.d !== "string" || !Number.isInteger(Number(value.dow)) || Number(value.dow) < 1 || Number(value.dow) > 7) throw new Error("Status message is missing a valid device date, time or weekday.");
    if (!/^([01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(value.t) || !/^\d{2}\/\d{2}\/\d{4}$/.test(value.d)) throw new Error("Status contains an invalid date or time.");
    const [day, month, year] = value.d.split("/").map(Number);
    const date = new Date(year, month - 1, day);
    if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) throw new Error("Status contains an invalid calendar date.");
    return { ...value, dow: Number(value.dow), rssi: Number(value.rssi), up: Number(value.up), hol: value.hol === true, fw: safeText(value.fw || "unknown", 30) };
  }
  function topic(suffix) { return `schoolbell/${state.session.deviceId}/${suffix}`; }
  function updateConnection() {
    renderDashboard(); applyOnlineControls();
  }
  function onMqttMessage(topicName, payload) {
    const text = typeof payload === "string" ? payload : new TextDecoder().decode(payload);
    const suffix = topicName.slice(topic(state.session.deviceId).length);
    try {
      if (suffix === "online") {
        if (text.trim() !== "online" && text.trim() !== "offline") throw new Error("online state must be online or offline.");
        state.online = text.trim() === "online"; logActivity("connection", "Device state", state.online ? "Online" : "Offline"); updateConnection();
      } else if (suffix === "status") {
        state.status = parseStatus(jsonParse(text)); state.statusAt = Date.now(); renderDashboard();
      } else if (suffix === "bells") {
        state.bells = validateBellsPayload(jsonParse(text)); state.bellsVersion++; renderBells(); renderDashboard(); applyOnlineControls();
      } else if (suffix === "holidays") {
        state.holidays = validateHolidaysPayload(jsonParse(text)); state.holidaysVersion++; renderHolidays(); renderDashboard();
      } else if (suffix === "resp") {
        const response = jsonParse(text);
        if (!response || typeof response.id !== "string" || typeof response.ok !== "boolean") throw new Error("Response message requires id and boolean ok.");
        const waiter = state.pending.get(response.id);
        if (waiter) {
          window.clearTimeout(waiter.timer); state.pending.delete(response.id);
          response.ok ? waiter.resolve(response) : waiter.reject(new Error(safeText(response.err || "Device rejected the command.", 200)));
        }
      }
    } catch (error) {
      console.error(`Rejected MQTT message on ${safeText(topicName, 140)}`, error);
      showToast(`Could not use device message: ${error.message}`, "error");
    }
  }
  function connectBroker(session) {
    if (!window.mqtt || typeof mqtt.connect !== "function") {
      $("loginError").textContent = "MQTT.js could not load. Check your internet connection and reload.";
      $("loginError").hidden = false; setBusy($("connectButton"), false); return;
    }
    state.session = session;
    const protocol = CONFIG.protocol === "wss" ? "wss" : "";
    const port = Number(CONFIG.port);
    const path = typeof CONFIG.path === "string" && CONFIG.path.startsWith("/") ? CONFIG.path : `/${String(CONFIG.path || "mqtt").replace(/^\/+/, "")}`;
    if (!protocol || !Number.isInteger(port) || port < 1 || port > 65535) {
      state.session = null;
      $("loginError").textContent = "Broker connection defaults in config.js are invalid. Expected WSS, a valid port, and a WebSocket path.";
      $("loginError").hidden = false; setBusy($("connectButton"), false); return;
    }
    const url = `${protocol}://${session.host}:${port}${path}`;
    setBadge("Connecting to broker…");
    let connectedOnce = false;
    try {
      state.client = mqtt.connect(url, {
        username: session.username, password: session.password,
        clean: true, reconnectPeriod: 2500, connectTimeout: 10000, keepalive: 30,
        clientId: `schoolbell_web_${Math.random().toString(16).slice(2, 10)}`
      });
    } catch (error) {
      state.client = null; state.session = null; sessionStorage.removeItem(STORAGE.session);
      setBusy($("connectButton"), false);
      $("loginError").textContent = `Could not start MQTT connection: ${safeText(error.message, 180)}`;
      $("loginError").hidden = false; setBadge("Not connected");
      return;
    }
    state.client.on("connect", () => {
      state.connected = true;
      const subs = ["online", "status", "bells", "holidays", "resp"].map(topic);
      state.client.subscribe(subs, { qos: 1 }, (error) => {
        if (error) { showToast(`Subscription failed: ${error.message}`, "error"); return; }
        setBusy($("connectButton"), false);
        $("loginPanel").hidden = true; $("application").hidden = false; $("logoutButton").hidden = false;
        if (!connectedOnce) { connectedOnce = true; logActivity("connection", "Broker connected", "Connected"); }
        else logActivity("connection", "Broker reconnected", "Connected");
        updateConnection();
        $("settingsDeviceId").value = session.deviceId;
      });
    });
    state.client.on("reconnect", () => { state.connected = false; setBadge("Reconnecting…"); updateConnection(); });
    state.client.on("offline", () => { state.connected = false; setBadge("Broker offline"); logActivity("connection", "Broker connection lost", "Offline"); updateConnection(); });
    state.client.on("close", () => { state.connected = false; updateConnection(); });
    state.client.on("error", (error) => {
      console.error("MQTT connection error", error);
      const denied = /not authorized|bad user name|bad username|credentials|authentication|password|username/i.test(error.message);
      const message = denied ? "Broker rejected the username or password. Check your credentials and broker access rules." :
        `Broker connection error: ${safeText(error.message, 180)}`;
      if (denied && $("application").hidden) {
        const failedClient = state.client;
        state.client = null; state.connected = false; state.online = false; state.session = null;
        sessionStorage.removeItem(STORAGE.session);
        $("brokerPassword").value = "";
        if (failedClient) failedClient.end(true);
        setBusy($("connectButton"), false); $("loginError").textContent = message; $("loginError").hidden = false;
        setBadge("Not connected");
      } else if (!$("application").hidden) showToast(message, "error");
      else { $("loginError").textContent = message; $("loginError").hidden = false; }
    });
    state.client.on("message", onMqttMessage);
  }
  function disconnect() {
    for (const [id, waiter] of state.pending) { window.clearTimeout(waiter.timer); waiter.reject(new Error("Logged out")); state.pending.delete(id); }
    if (state.client) { try { state.client.end(true); } catch (error) { console.error("MQTT disconnect failed", error); } }
    state.client = null; state.connected = false; state.online = false; state.status = null; state.bells = null; state.holidays = null; state.session = null; state.mock = false;
    sessionStorage.removeItem(STORAGE.session);
    $("application").hidden = true; $("loginPanel").hidden = false; $("logoutButton").hidden = true;
    $("mockNotice").hidden = true; setBusy($("connectButton"), false, "Connect securely");
    setBadge("Not connected"); setText("loginError", ""); $("loginError").hidden = true;
  }
  function commandId() { return `${Date.now().toString(36)}-${crypto.getRandomValues(new Uint32Array(2)).join("-")}`; }
  function sendCommand(cmd, args = {}, options = {}) {
    if (state.mock) return mockCommand(cmd, args, options);
    if (!state.client || !state.connected || !state.online) return Promise.reject(new Error("The broker or device is offline."));
    const id = commandId(), message = JSON.stringify({ id, cmd, args });
    const bellVersion = state.bellsVersion, holidayVersion = state.holidaysVersion;
    const responsePromise = new Promise((resolve, reject) => {
      const timer = window.setTimeout(() => { state.pending.delete(id); reject(new Error("Device did not respond within 6 seconds.")); }, 6000);
      state.pending.set(id, { resolve, reject, timer });
    });
    state.client.publish(topic("cmd"), message, { qos: 1, retain: false }, (error) => {
      if (error) { const item = state.pending.get(id); if (item) { clearTimeout(item.timer); state.pending.delete(id); item.reject(new Error(`Publish failed: ${error.message}`)); } }
    });
    logActivity("command", cmd, "Sent");
    return responsePromise.then(async (response) => {
      logActivity("command", cmd, "Success");
      if (options.refresh === "bells") await waitForVersion("bells", bellVersion);
      if (options.refresh === "holidays") await waitForVersion("holidays", holidayVersion);
      if (options.refresh === "both") {
        await waitForVersion("bells", bellVersion);
        await waitForVersion("holidays", holidayVersion);
      }
      return response;
    }).catch((error) => { logActivity("command", cmd, `Failed: ${error.message}`); throw error; });
  }
  function waitForVersion(kind, previous) {
    const key = kind === "bells" ? "bellsVersion" : "holidaysVersion";
    if (state[key] > previous) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const started = Date.now();
      const interval = window.setInterval(() => {
        if (state[key] > previous) { clearInterval(interval); resolve(); }
        else if (Date.now() - started > 6000) { clearInterval(interval); reject(new Error(`No updated retained ${kind} message arrived within 6 seconds.`)); }
      }, 100);
    });
  }
  function mockCommand(cmd, args, options = {}) {
    if (options.refresh === "bells" || options.refresh === "both") {
      if (cmd === "add") {
        const b = validateBell(args); state.bells.push({ i: state.bells.length, ...b });
      } else if (cmd === "del") state.bells.splice(Number(args.i), 1);
      else if (cmd === "clear") state.bells = [];
      state.bells = state.bells.map((bell, i) => ({ ...bell, i })); state.bellsVersion++; renderBells();
    }
    if (options.refresh === "holidays" || options.refresh === "both") {
      if (cmd === "hadd") state.holidays.push({ i: state.holidays.length, d: Number(args.d), m: Number(args.m) });
      else if (cmd === "hdel") state.holidays.splice(Number(args.i), 1);
      else if (cmd === "clear") state.holidays = [];
      state.holidays = state.holidays.map((holiday, i) => ({ ...holiday, i })); state.holidaysVersion++; renderHolidays();
    }
    if (cmd === "refresh") { state.bellsVersion++; state.holidaysVersion++; }
    return new Promise((resolve) => window.setTimeout(() => resolve({ id: commandId(), ok: true, err: "" }), 160));
  }
  async function withButton(button, label, action) {
    if (button && button.disabled) return;
    setBusy(button, true, label);
    try { await action(); }
    catch (error) { showToast(error.message || "Command failed.", "error"); }
    finally { setBusy(button, false); applyOnlineControls(); }
  }
  function confirmAction(title, message, acceptLabel = "Continue") {
    $("confirmTitle").textContent = title; $("confirmMessage").textContent = message; $("confirmAccept").textContent = acceptLabel;
    const dialog = $("confirmDialog");
    return new Promise((resolve) => {
      const done = () => { dialog.removeEventListener("close", done); resolve(dialog.returnValue === "confirm"); };
      dialog.addEventListener("close", done); dialog.showModal();
    });
  }
  function openBellDialog(index = null, forcedDay = null, button = null) {
    if (button && button.disabled) return;
    if (!state.bells || !(state.connected && state.online) && !state.mock) return showToast("Bell schedule is unavailable while the device is offline.", "error");
    const editing = index !== null, bell = editing ? state.bells[index] : null;
    $("bellDialogTitle").textContent = editing ? "Edit bell" : "Add bell";
    $("bellIndex").value = editing ? String(index) : "";
    $("bellDay").value = String(forcedDay !== null ? forcedDay : bell ? bell.day : 0);
    $("bellTime").value = bell ? bellTimeValue(bell) : "09:00";
    $("bellName").value = bell ? safeText(bell.name, 8) : "";
    $("bellPattern").value = String(bell ? bell.pat : 0);
    $("bellDuration").value = bell ? String(bell.dur) : "5";
    $("bellPulses").value = bell ? String(bell.pul || 3) : "3";
    $("bellPulseMs").value = bell ? String(bell.pms || 500) : "500";
    $("bellFormError").hidden = true;
    updatePatternFields(); updateSundayWarning();
    $("bellDialog").showModal();
  }
  function updatePatternFields() {
    const pulsed = $("bellPattern").value === "1";
    $("continuousFields").hidden = pulsed; $("pulsedFields").hidden = !pulsed;
    $("bellDuration").disabled = pulsed; $("bellPulses").disabled = !pulsed; $("bellPulseMs").disabled = !pulsed;
  }
  function updateSundayWarning() { $("sundayWarning").hidden = $("bellDay").value !== "7"; }
  function bellFormValue() {
    const [h, m] = $("bellTime").value.split(":").map(Number);
    return validateBell({ day: $("bellDay").value, h, m, name: $("bellName").value, pat: $("bellPattern").value,
      dur: $("bellDuration").value, pul: $("bellPulses").value, pms: $("bellPulseMs").value });
  }
  async function submitBell(event) {
    event.preventDefault();
    const saveButton = $("saveBellButton");
    if (saveButton.disabled) return;
    try {
      const bell = bellFormValue(), indexText = $("bellIndex").value;
      const editing = indexText !== "";
      const counts = new Map(); state.bells.forEach((entry) => counts.set(entry.day, (counts.get(entry.day) || 0) + 1));
      const total = state.bells.length - (editing ? 1 : 0);
      if (total >= 105) throw new Error("Maximum schedule size is 105 bells.");
      const dayCount = (counts.get(bell.day) || 0) - (editing && state.bells[Number(indexText)].day === bell.day ? 1 : 0);
      if (dayCount >= 15) throw new Error("Maximum is 15 bells for this day code.");
      $("bellFormError").hidden = true; setBusy(saveButton, true, editing ? "Updating…" : "Adding…");
      $("bellDialog").close();
      if (editing) {
        await sendCommand("del", { i: Number(indexText) }, { refresh: "both" });
        await sendCommand("add", bell, { refresh: "both" });
      } else await sendCommand("add", bell, { refresh: "both" });
      showToast(editing ? "Bell updated from the device schedule." : "Bell added to the device schedule.", "success");
    } catch (error) {
      $("bellFormError").textContent = error.message; $("bellFormError").hidden = false;
      if (!$("bellDialog").open) $("bellDialog").showModal();
    } finally { setBusy(saveButton, false); }
  }
  async function deleteBell(index, button = null) {
    if (!await confirmAction("Delete this bell?", "The bell will be removed from the device schedule.")) return;
    await withButton(button, "Deleting…", async () => { await sendCommand("del", { i: index }, { refresh: "both" }); state.selectedBells.clear(); renderBells(); showToast("Bell deleted.", "success"); });
  }
  async function ringBellTest(bell, button = null) {
    await withButton(button, "Ringing…", async () => {
      const seconds = bell.pat === 0 ? bell.dur : Math.min(255, Math.max(1, Math.ceil(bell.pul * bell.pms / 1000)));
      await sendCommand("ring", { sec: seconds }); showToast(`Test ring requested for ${seconds} seconds.`, "success");
    });
  }
  async function duplicateBell(bell, button = null) {
    const choices = WEEKDAYS.map((day, i) => `${i + 1}: ${day}`).join("\n");
    const chosen = window.prompt(`Enter target day number (1–7). Existing bell values are copied.\n${choices}`);
    if (chosen === null) return;
    const day = Number(chosen);
    if (!Number.isInteger(day) || day < 1 || day > 7) return showToast("Enter a day number from 1 to 7.", "error");
    const copy = { ...bell, day }; delete copy.i;
    try { validateBell(copy); if (state.bells.length >= 105 || state.bells.filter((b) => b.day === day).length >= 15) throw new Error("Schedule capacity limit reached for that day.");
      await withButton(button, "Duplicating…", async () => { await sendCommand("add", copy, { refresh: "both" }); showToast(`Bell duplicated to ${dayLabel(day)}.`, "success"); });
    } catch (error) { showToast(error.message, "error"); }
  }
  async function bulkDelete() {
    if (!state.selectedBells.size) return;
    if (!await confirmAction("Delete selected bells?", `${state.selectedBells.size} bells will be deleted from the controller.`)) return;
    await withButton($("bulkDeleteButton"), "Deleting…", async () => {
      const indexes = [...state.selectedBells].sort((a, b) => b - a);
      for (const index of indexes) await sendCommand("del", { i: index }, { refresh: "both" });
      state.selectedBells.clear(); renderBells(); showToast("Selected bells deleted.", "success");
    });
  }
  async function submitHoliday(event) {
    event.preventDefault();
    const date = $("holidayDate").value;
    if (!date) return;
    const [, year, month, day] = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date) || [];
    if (!day || !month) return showToast("Choose a valid date.", "error");
    await withButton(event.submitter, "Adding…", async () => {
      if (!state.holidays || state.holidays.length >= 10) throw new Error("Maximum is 10 holidays.");
      const d = Number(day), m = Number(month);
      if (state.holidays.some((h) => h.d === d && h.m === m)) throw new Error("That annual holiday already exists.");
      await sendCommand("hadd", { d, m }, { refresh: "both" }); $("holidayDate").value = ""; showToast("Holiday added.", "success");
    });
  }
  async function submitHolidayRange(event) {
    event.preventDefault();
    const start = new Date(`${$("rangeStart").value}T00:00:00`), end = new Date(`${$("rangeEnd").value}T00:00:00`);
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || start > end) return showToast("Choose a valid date range with the start on or before the end.", "error");
    const days = Math.round((end - start) / 86400000) + 1;
    if (days > 31) return showToast("Date range helper is limited to 31 days per operation.", "error");
    if (!await confirmAction("Add annual date range?", `This will add ${days} separate recurring holiday entries. There are ${Math.max(0, 10 - (state.holidays || []).length)} slots left; the operation will stop if the limit is reached.`)) return;
    await withButton(event.submitter, "Adding…", async () => {
      const dates = []; for (let n = 0; n < days; n++) { const d = new Date(start); d.setDate(start.getDate() + n); dates.push({ d: d.getDate(), m: d.getMonth() + 1 }); }
      const unique = dates.filter((date, index) => dates.findIndex((other) => other.d === date.d && other.m === date.m) === index);
      for (const date of unique) {
        if (state.holidays.length >= 10) throw new Error("Holiday limit reached. Some dates may not have been added.");
        if (!state.holidays.some((h) => h.d === date.d && h.m === date.m)) await sendCommand("hadd", date, { refresh: "both" });
      }
      showToast("Date range added as recurring annual holidays.", "success");
    });
  }
  async function deleteHoliday(index) {
    if (!await confirmAction("Delete this holiday?", "This annual holiday will be removed from the controller.")) return;
    try { await sendCommand("hdel", { i: index }, { refresh: "both" }); showToast("Holiday deleted.", "success"); }
    catch (error) { showToast(error.message, "error"); }
  }
  function download(filename, content, type) {
    const blob = new Blob([content], { type }), url = URL.createObjectURL(blob), anchor = document.createElement("a");
    anchor.href = url; anchor.download = filename; document.body.append(anchor); anchor.click(); anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  function exportJson() {
    if (!state.bells || !state.holidays) return showToast("Wait for retained bells and holidays before exporting.", "error");
    download("school-bell-schedule.json", JSON.stringify({ version: 1, bells: state.bells, holidays: state.holidays }, null, 2), "application/json");
  }
  function csvEscape(value) { const text = String(value); return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text; }
  function exportCsv() {
    if (!state.bells || !state.holidays) return showToast("Wait for retained bells and holidays before exporting.", "error");
    const rows = [["type", "day", "h", "m", "pat", "dur", "pul", "pms", "name", "d", "month"],
      ...state.bells.map(({ day, h, m, pat, dur, pul, pms, name }) => ["bell", day, h, m, pat, dur, pul, pms, name, "", ""]),
      ...state.holidays.map(({ d, m }) => ["holiday", "", "", "", "", "", "", "", "", d, m])];
    download("school-bell-schedule.csv", rows.map((row) => row.map(csvEscape).join(",")).join("\r\n"), "text/csv");
  }
  function parseCsv(text) {
    const rows = []; let row = [], value = "", quoted = false;
    for (let i = 0; i < text.length; i++) {
      const char = text[i];
      if (quoted) { if (char === '"' && text[i + 1] === '"') { value += '"'; i++; } else if (char === '"') quoted = false; else value += char; }
      else if (char === '"') quoted = true;
      else if (char === ",") { row.push(value); value = ""; }
      else if (char === "\n") { row.push(value.replace(/\r$/, "")); rows.push(row); row = []; value = ""; }
      else value += char;
    }
    if (quoted) throw new Error("CSV contains an unclosed quoted field.");
    if (row.length || value) { row.push(value.replace(/\r$/, "")); rows.push(row); }
    if (!rows.length) throw new Error("CSV file is empty.");
    const header = rows.shift().map((cell) => cell.trim().toLowerCase());
    const data = rows.filter((cells) => cells.some((cell) => cell.trim() !== ""));
    const bells = [], holidays = [];
    if (header.includes("type")) {
      if (!["type", "day", "h", "m", "pat", "dur", "pul", "pms", "name", "d", "month"].every((key) => header.includes(key))) {
        throw new Error("CSV header must include type, day, h, m, pat, dur, pul, pms, name, d and month.");
      }
      data.forEach((cells, index) => {
        const obj = {}; header.forEach((key, i) => obj[key] = cells[i] ?? "");
        try {
          if (obj.type.trim().toLowerCase() === "bell") bells.push(validateBell(obj));
          else if (obj.type.trim().toLowerCase() === "holiday") holidays.push({ d: Number(obj.d), m: Number(obj.month) });
          else throw new Error("record type must be bell or holiday.");
        } catch (error) { throw new Error(`CSV row ${index + 2}: ${error.message}`); }
      });
    } else {
      const required = ["day", "h", "m", "pat", "dur", "pul", "pms", "name"];
      if (!required.every((key) => header.includes(key))) throw new Error(`CSV header must include: ${required.join(", ")}.`);
      data.forEach((cells, index) => {
        const obj = {}; header.forEach((key, i) => obj[key] = cells[i] ?? "");
        try { bells.push(validateBell(obj)); } catch (error) { throw new Error(`CSV row ${index + 2}: ${error.message}`); }
      });
    }
    return { bells: validateBellsPayload(bells), holidays: validateHolidaysPayload(holidays) };
  }
  function parseImportContent(filename, text) {
    if (filename.toLowerCase().endsWith(".csv")) return parseCsv(text);
    const parsed = jsonParse(text);
    const bells = Array.isArray(parsed) ? parsed : parsed.bells;
    if (!Array.isArray(bells)) throw new Error("JSON must contain a bells array or be an array of bells.");
    const holidays = Array.isArray(parsed) ? [] : validateHolidaysPayload(parsed.holidays || []);
    return { bells: validateBellsPayload(bells).map(({ day, h, m, pat, dur, pul, pms, name }) => ({ day, h, m, pat, dur, pul, pms, name })), holidays: holidays.map(({ d, m }) => ({ d, m })) };
  }
  async function loadImportFile(file) {
    state.importRows = { bells: [], holidays: [] }; $("startImportButton").disabled = true;
    if (!file) return;
    try {
      if (file.size > 1024 * 1024) throw new Error("Import files must be smaller than 1 MB.");
      const rows = parseImportContent(file.name, await file.text());
      const counts = new Map(); rows.bells.forEach((b) => counts.set(b.day, (counts.get(b.day) || 0) + 1));
      if (rows.bells.length > 105 || rows.holidays.length > 10 || [...counts.values()].some((count) => count > 15)) throw new Error("Import exceeds the 105-bell, 15-per-day or 10-holiday limit.");
      state.importRows = rows;
      const preview = [...rows.bells.slice(0, 6).map((b) => `Bell · ${dayLabel(b.day)} · ${bellTimeValue(b)} · ${b.name}`),
        ...rows.holidays.slice(0, 6).map((h) => `Holiday · ${h.d}/${h.m} (annual)`) ];
      const total = rows.bells.length + rows.holidays.length;
      $("importPreview").textContent = `${rows.bells.length} bell${rows.bells.length === 1 ? "" : "s"} and ${rows.holidays.length} holiday${rows.holidays.length === 1 ? "" : "s"} ready to import.\n\n${preview.join("\n")}${total > preview.length ? "\n…" : ""}`;
      $("startImportButton").disabled = total === 0 || !((state.connected && state.online) || state.mock);
      $("importError").hidden = true;
    } catch (error) {
      $("importPreview").textContent = "No valid import preview."; $("importError").textContent = error.message; $("importError").hidden = false;
    }
  }
  function setProgress(id, current, total, message) {
    const row = $(id); row.hidden = false; const progress = row.querySelector("progress");
    progress.value = total ? Math.round(current / total * 100) : 0; row.querySelector("span").textContent = message;
  }
  async function importSchedule() {
    const { bells, holidays } = state.importRows;
    if (!bells.length && !holidays.length) return;
    if (!state.bells || !state.holidays || bells.length + state.bells.length > 105) return showToast("Import would exceed the 105-bell capacity or retained data is not loaded.", "error");
    const counts = new Map(); state.bells.forEach((b) => counts.set(b.day, (counts.get(b.day) || 0) + 1));
    for (const bell of bells) { const count = (counts.get(bell.day) || 0) + 1; if (count > 15) return showToast(`Import would exceed the 15-bell limit for ${dayLabel(bell.day)}.`, "error"); counts.set(bell.day, count); }
    const seenHolidays = new Set(state.holidays.map((holiday) => `${holiday.d}/${holiday.m}`));
    const newHolidays = holidays.filter((holiday) => {
      const key = `${holiday.d}/${holiday.m}`;
      if (seenHolidays.has(key)) return false;
      seenHolidays.add(key);
      return true;
    });
    if (state.holidays.length + newHolidays.length > 10) return showToast("Import would exceed the 10-holiday limit.", "error");
    if (!await confirmAction("Import schedule?", `${bells.length} bells and ${newHolidays.length} new holidays will be added to the existing device schedule. Processing stops on the first error.`)) return;
    state.importStop = false; $("startImportButton").disabled = true;
    try {
      const total = bells.length + newHolidays.length;
      let completed = 0;
      for (let i = 0; i < bells.length; i++) {
        if (state.importStop) break;
        setProgress("importProgress", completed, total, `Adding bell ${i + 1} of ${bells.length}`);
        await sendCommand("add", bells[i], { refresh: "both" }); completed++;
      }
      for (let i = 0; i < newHolidays.length && !state.importStop; i++) {
        setProgress("importProgress", completed, total, `Adding holiday ${i + 1} of ${newHolidays.length}`);
        await sendCommand("hadd", newHolidays[i], { refresh: "both" }); completed++;
      }
      if (state.importStop) showToast("Import stopped. Successfully added entries remain on the device.", "info");
      else showToast("Import completed.", "success");
    } catch (error) { showToast(`Import stopped: ${error.message}`, "error"); }
    finally {
      $("startImportButton").disabled = false; $("importProgress").hidden = true;
      if ($("importDialog").open) $("importDialog").close();
    }
  }
  function renderPresets() {
    const select = $("presetSelect"), selected = select.value; select.replaceChildren(new Option("Choose a preset", ""));
    readArray(STORAGE.presets).forEach((preset) => select.add(new Option(safeText(preset.name, 40), String(preset.id))));
    if ([...select.options].some((option) => option.value === selected)) select.value = selected;
  }
  async function applyPreset() {
    const applyButton = $("applyPresetButton");
    if (applyButton.disabled) return;
    const preset = readArray(STORAGE.presets).find((item) => String(item.id) === $("presetSelect").value);
    if (!preset) return showToast("Choose a saved preset.", "error");
    const presetHolidays = preset.holidays || [];
    if (!await confirmAction("Replace device schedule?", `This clears all bells and holidays, then adds ${preset.bells.length} bells and ${presetHolidays.length} holidays from “${safeText(preset.name, 40)}”. This cannot be undone.`)) return;
    if (preset.bells.length > 105 || presetHolidays.length > 10) return showToast("Preset exceeds bell or holiday capacity.", "error");
    const counts = new Map(); preset.bells.forEach((b) => counts.set(b.day, (counts.get(b.day) || 0) + 1));
    if ([...counts.values()].some((count) => count > 15)) return showToast("Preset exceeds 15 bells for a day code.", "error");
    state.presetStop = false;
    setBusy(applyButton, true, "Applying…");
    try {
      const total = preset.bells.length + presetHolidays.length + 1;
      setProgress("presetProgress", 0, total, "Clearing current schedule");
      await sendCommand("clear", {}, { refresh: "both" });
      for (let i = 0; i < preset.bells.length; i++) {
        if (state.presetStop) break;
        setProgress("presetProgress", i + 1, total, `Adding bell ${i + 1} of ${preset.bells.length}`);
        const { day, h, m, pat, dur, pul, pms, name } = validateBell(preset.bells[i]);
        await sendCommand("add", { day, h, m, pat, dur, pul, pms, name }, { refresh: "both" });
      }
      for (let i = 0; i < presetHolidays.length && !state.presetStop; i++) {
        setProgress("presetProgress", preset.bells.length + i + 1, total, `Adding holiday ${i + 1} of ${presetHolidays.length}`);
        await sendCommand("hadd", presetHolidays[i], { refresh: "both" });
      }
      showToast(state.presetStop ? "Preset application stopped. Partial schedule remains." : "Preset applied.", state.presetStop ? "info" : "success");
    } catch (error) { showToast(`Preset stopped: ${error.message}`, "error"); }
    finally { $("presetProgress").hidden = true; setBusy(applyButton, false); applyOnlineControls(); }
  }
  function exportHistory() { download("school-bell-activity.json", JSON.stringify(readArray(STORAGE.log), null, 2), "application/json"); }
  function initializeMock() {
    state.session = { deviceId: validateDeviceId(new URLSearchParams(location.search).get("device") || CONFIG.deviceId) || "school1" };
    state.connected = true; state.online = true; state.mock = true;
    const now = new Date();
    state.status = { t: now.toTimeString().slice(0, 8), d: `${String(now.getDate()).padStart(2, "0")}/${String(now.getMonth() + 1).padStart(2, "0")}/${now.getFullYear()}`, dow: now.getDay() || 7, nb: 5, nh: 2, hol: false, rssi: -60, up: 12345, fw: "mock-1.0" };
    state.statusAt = Date.now();
    state.bells = validateBellsPayload([
      { i: 0, day: 8, h: 9, m: 0, pat: 0, dur: 5, pul: 0, pms: 0, name: "Morning" },
      { i: 1, day: 0, h: 10, m: 30, pat: 1, dur: 0, pul: 3, pms: 500, name: "Recess" },
      { i: 2, day: 1, h: 12, m: 0, pat: 0, dur: 8, pul: 0, pms: 0, name: "Lunch" },
      { i: 3, day: 5, h: 15, m: 0, pat: 0, dur: 10, pul: 0, pms: 0, name: "Dismiss" },
      { i: 4, day: 7, h: 8, m: 45, pat: 0, dur: 5, pul: 0, pms: 0, name: "Sunday" }
    ]);
    state.holidays = [{ i: 0, d: 1, m: 1 }, { i: 1, d: 25, m: 12 }];
    state.bellsVersion = 1; state.holidaysVersion = 1;
    $("settingsDeviceId").value = state.session.deviceId;
    $("loginPanel").hidden = true; $("application").hidden = false; $("logoutButton").hidden = false; $("mockNotice").hidden = false;
    setBadge("Broker connected · Device online", "broker-up"); renderDashboard(); renderBells(); renderHolidays(); applyOnlineControls();
    logActivity("connection", "Mock device started", "Simulated");
  }
  function wireEvents() {
    $("loginForm").addEventListener("submit", (event) => {
      event.preventDefault(); $("loginError").hidden = true;
      const host = $("brokerHost").value.trim().toLowerCase();
      const deviceId = validateDeviceId($("deviceIdInput").value);
      if (!/^(?=.{1,253}$)[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(host) || host.includes("..") || !deviceId) {
        $("loginError").textContent = "Enter a valid broker hostname only (no protocol, port or path), and a device ID (letters, digits, _ or -)."; $("loginError").hidden = false; return;
      }
      const session = { host, deviceId, username: $("brokerUsername").value.trim(), password: $("brokerPassword").value };
      if (!session.username || !session.password) { $("loginError").textContent = "Username and password are required."; $("loginError").hidden = false; return; }
      try { sessionStorage.setItem(STORAGE.session, JSON.stringify(session)); }
      catch (error) { $("loginError").textContent = `Could not store this tab's session: ${error.message}`; $("loginError").hidden = false; return; }
      if ($("rememberDevice").checked) localStorage.setItem("schoolbell.deviceId", deviceId); else localStorage.removeItem("schoolbell.deviceId");
      setBusy($("connectButton"), true, "Connecting…"); connectBroker(session);
    });
    $("logoutButton").addEventListener("click", disconnect);
    $("ringForm").addEventListener("submit", (event) => { event.preventDefault(); const sec = Number($("ringSeconds").value); if (!Number.isInteger(sec) || sec < 1 || sec > 255) return showToast("Ring duration must be 1–255 seconds.", "error"); withButton($("ringButton"), "Ringing…", async () => { await sendCommand("ring", { sec }); showToast("Ring command accepted.", "success"); }); });
    $("stopButton").addEventListener("click", () => withButton($("stopButton"), "Stopping…", async () => { await sendCommand("stop"); showToast("Stop command accepted.", "success"); }));
    $("syncTimeButton").addEventListener("click", async () => {
      if (!await confirmAction("Sync device time?", "The device clock will be set to this browser’s current local date and time.")) return;
      await withButton($("syncTimeButton"), "Syncing…", async () => { const d = new Date(); await sendCommand("time", { y: d.getFullYear(), mo: d.getMonth() + 1, d: d.getDate(), h: d.getHours(), mi: d.getMinutes(), s: d.getSeconds() }); showToast("Device time synchronized.", "success"); });
    });
    $("refreshButton").addEventListener("click", () => withButton($("refreshButton"), "Refreshing…", async () => { await sendCommand("refresh"); showToast("Refresh requested.", "success"); }));
    $("addBellButton").addEventListener("click", () => openBellDialog());
    $("bellForm").addEventListener("submit", submitBell);
    $("bellPattern").addEventListener("change", updatePatternFields); $("bellDay").addEventListener("change", updateSundayWarning);
    $("dayFilter").addEventListener("change", renderBells); $("bellSearch").addEventListener("input", renderBells);
    $("bulkDeleteButton").addEventListener("click", bulkDelete);
    $("holidayForm").addEventListener("submit", submitHoliday); $("holidayRangeForm").addEventListener("submit", submitHolidayRange);
    $("importButton").addEventListener("click", () => $("importDialog").showModal());
    $("exportButton").addEventListener("click", () => $("exportDialog").showModal());
    $("exportJsonButton").addEventListener("click", exportJson); $("exportCsvButton").addEventListener("click", exportCsv);
    $("importFile").addEventListener("change", () => loadImportFile($("importFile").files[0]));
    $("startImportButton").addEventListener("click", importSchedule);
    document.querySelectorAll("[data-stop='import']").forEach((button) => button.addEventListener("click", () => { state.importStop = true; }));
    document.querySelectorAll("[data-stop='preset']").forEach((button) => button.addEventListener("click", () => { state.presetStop = true; }));
    $("savePresetButton").addEventListener("click", () => {
      const name = $("presetName").value.trim();
      if (!name || !state.bells) return showToast("Enter a name and wait for the bell schedule.", "error");
      const presets = readArray(STORAGE.presets); if (presets.some((item) => item.name.toLowerCase() === name.toLowerCase())) return showToast("A preset with that name already exists.", "error");
      if (!state.holidays) return showToast("Wait for the retained holiday list before saving a preset.", "error");
      presets.push({ id: `${Date.now()}`, name: safeText(name, 40), bells: state.bells.map(({ day, h, m, pat, dur, pul, pms, name: bellName }) => ({ day, h, m, pat, dur, pul, pms, name: bellName })), holidays: state.holidays.map(({ d, m }) => ({ d, m })) });
      writeJson(STORAGE.presets, presets); renderPresets(); $("presetName").value = ""; showToast("Preset saved in this browser.", "success");
    });
    $("applyPresetButton").addEventListener("click", applyPreset);
    $("deletePresetButton").addEventListener("click", () => {
      const id = $("presetSelect").value; if (!id) return showToast("Choose a preset first.", "error");
      writeJson(STORAGE.presets, readArray(STORAGE.presets).filter((preset) => String(preset.id) !== id)); renderPresets(); showToast("Preset deleted.", "success");
    });
    $("historyFilter").addEventListener("change", renderHistory); $("exportHistoryButton").addEventListener("click", exportHistory);
    $("clearHistoryButton").addEventListener("click", async () => { if (await confirmAction("Clear activity log?", "This removes the activity log stored in this browser.")) { localStorage.removeItem(STORAGE.log); renderHistory(); } });
    $("settingsForm").addEventListener("submit", (event) => {
      event.preventDefault(); const id = validateDeviceId($("settingsDeviceId").value);
      if (!id) return showToast("Device ID may contain only letters, digits, underscores and hyphens.", "error");
      const prefs = readPreferences(); prefs.theme = $("themeSelect").value; prefs.timeFormat = $("timeFormat").value; writeJson(STORAGE.prefs, prefs); setTheme(prefs.theme);
      if (state.session && state.session.deviceId !== id) {
        const updatedSession = { ...state.session, deviceId: id };
        try { sessionStorage.setItem(STORAGE.session, JSON.stringify(updatedSession)); }
        catch (error) { showToast(`Could not store the updated session: ${error.message}`, "error"); return; }
        if (state.client) state.client.end(true);
        state.client = null; state.connected = false; state.online = false; state.status = null; state.bells = null; state.holidays = null;
        connectBroker(updatedSession);
      } else showToast("Settings saved.", "success");
      renderDashboard(); renderBells(); renderWeekly();
    });
    $("clearAllForm").addEventListener("submit", async (event) => {
      event.preventDefault(); if ($("clearConfirmation").value !== "CLEAR") return showToast("Type CLEAR exactly to confirm.", "error");
      if (!await confirmAction("Clear all device data?", "All bells and holidays will be erased from the controller.", "Clear everything")) return;
      await withButton(event.submitter, "Clearing…", async () => { await sendCommand("clear", {}, { refresh: "both" }); $("clearConfirmation").value = ""; showToast("Device schedule cleared.", "success"); });
    });
    document.querySelectorAll(".tab-button").forEach((button) => button.addEventListener("click", () => {
      document.querySelectorAll(".tab-button").forEach((item) => item.classList.toggle("active", item === button));
      document.querySelectorAll(".tab-panel").forEach((panel) => { panel.hidden = panel.id !== `tab-${button.dataset.tab}`; });
      if (button.dataset.tab === "history") renderHistory();
    }));
    window.setInterval(() => { if (state.status) renderDashboard(); }, 1000);
  }
  function initialize() {
    const prefs = readPreferences(); setTheme(prefs.theme || "system");
    $("themeSelect").value = prefs.theme || "system"; $("timeFormat").value = prefs.timeFormat || "24";
    const remembered = localStorage.getItem("schoolbell.deviceId") || CONFIG.deviceId;
    $("brokerHost").value = CONFIG.host || ""; $("deviceIdInput").value = remembered;
    $("rememberDevice").checked = Boolean(localStorage.getItem("schoolbell.deviceId"));
    renderPresets(); renderHistory(); wireEvents();
    if (MOCK) { initializeMock(); return; }
    try {
      const saved = JSON.parse(sessionStorage.getItem(STORAGE.session) || "null");
      if (saved && saved.host && saved.username && saved.password && validateDeviceId(saved.deviceId)) {
        $("brokerHost").value = saved.host;
        $("deviceIdInput").value = saved.deviceId; $("brokerUsername").value = saved.username; $("brokerPassword").value = saved.password;
        connectBroker(saved);
      }
    } catch (error) {
      sessionStorage.removeItem(STORAGE.session); console.error("Could not restore MQTT session", error);
    }
  }
  initialize();
})();
