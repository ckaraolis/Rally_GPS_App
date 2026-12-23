const map = L.map("map", { zoomControl: true }).setView([38.5, 23.5], 6);
L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}", {
  attribution: "Tiles &copy; Esri",
  maxZoom: 19,
}).addTo(map);

const markers = new Map();
const routeLayers = new Map();
const trailLayers = new Map();
const trailTimeLayers = new Map();
const visibleTrails = new Set();
const visibleTrailTimes = new Set();
const STAGE_TIME_MARK_MS = 10_000;
const STAGE_MATCH_M = 80;
const FINISH_PASS_RADIUS_M = 55;
const FINISH_PROGRESS_MIN = 0.85;
let fittedOnce = false;
let fittedRouteOnce = false;
let latestCars = [];
let liveRally = null;
let ralliesReady = true;
let viewingRallyId = null;
let historyCars = [];
let earthToken = "";
let selectedRallyId = sessionStorage.getItem("rallyRouteId") || null;
let rallyCache = [];
let lastRouteRallyId = null;

const STOPPED_SPEED_MPS = 0.7;
const MOTION_COLORS = {
  sos: "#ff1a1a",
  moving: "#22c55e",
  stopped: "#3d7dff",
};

function carMotion(car) {
  if (car.crewStatus?.status === "sos") return "sos";
  // Prefer server motion (stopped → blue, moving → green on road or stage).
  if (car.motion === "sos" || car.motion === "moving" || car.motion === "stopped") {
    return car.motion;
  }
  const speed = Number(car.last?.speed);
  if (Number.isFinite(speed) && speed > STOPPED_SPEED_MPS) return "moving";
  const glide = Number(car.last?.glide);
  if (Number.isFinite(glide) && glide > STOPPED_SPEED_MPS) return "moving";
  return "stopped";
}

function markerColor(car) {
  return MOTION_COLORS[carMotion(car)] || MOTION_COLORS.stopped;
}

function ageLabel(ts) {
  const t = Number(ts);
  if (!Number.isFinite(t)) return "no GPS yet";
  const sec = Math.max(0, Math.round((Date.now() - t) / 1000));
  if (sec < 5) return "just now";
  if (sec < 60) return `${sec}s ago`;
  const min = Math.round(sec / 60);
  if (min < 60) return `${min}m ago`;
  return `${Math.round(min / 60)}h ago`;
}

const copyBtn = document.getElementById("copyLink");
const routeFile = document.getElementById("routeFile");
const clearRoutes = document.getElementById("clearRoutes");
const routeStatus = document.getElementById("routeStatus");
const sectionList = document.getElementById("sectionList");
const refreshLostBtn = document.getElementById("refreshLostBtn");
const clearCarsBtn = document.getElementById("clearCarsBtn");
const rallyForm = document.getElementById("rallyForm");
const rallyStatus = document.getElementById("rallyStatus");
const mapModeHint = document.getElementById("mapModeHint");
const routeTarget = document.getElementById("routeTarget");
const pinIconPack = document.getElementById("pinIconPack");
const showStageStartFinishLabel = document.getElementById("showStageStartFinishLabel");
const showStageStartFinishInput = document.getElementById("showStageStartFinish");
const PIN_ICON_SLOTS = [
  { kind: "tc", label: "TC" },
  { kind: "start", label: "Start" },
  { kind: "finish", label: "Finish" },
  { kind: "stop", label: "Stop" },
  { kind: "refuel", label: "Refueling" },
];
const PIN_IMAGE_VER = "gepins2";
const DEFAULT_PIN_IMAGES = {
  tc: `/icons/pins/red-circle.svg?v=${PIN_IMAGE_VER}`,
  start: `/icons/pins/flag.svg?v=${PIN_IMAGE_VER}`,
  finish: `/icons/pins/flag.svg?v=${PIN_IMAGE_VER}`,
  stop: `/icons/pins/flag.svg?v=${PIN_IMAGE_VER}`,
  flag: `/icons/pins/flag.svg?v=${PIN_IMAGE_VER}`,
  refuel: `/icons/pins/gas.svg?v=${PIN_IMAGE_VER}`,
  pin: `/icons/pins/yellow-pin.svg?v=${PIN_IMAGE_VER}`,
};
let pinIcons = {};
let pinIconsRallyId = null;
const ROUTE_TAB_KEY = "rallyRouteTab";
const ROUTE_TABS = ["all", "stage", "road", "pins"];
const ROUTE_TAB_EMPTY = {
  all: "No route uploaded for this rally yet",
  stage: "No stages on this rally",
  road: "No road sections on this rally",
  pins: "No time controls on this rally",
};
let selectedRouteTab = sessionStorage.getItem(ROUTE_TAB_KEY) || "all";
if (!ROUTE_TABS.includes(selectedRouteTab)) selectedRouteTab = "all";
let allSections = [];
const routeTabs = document.querySelector(".route-tabs");

function persistSelectedRally(id) {
  selectedRallyId = id || null;
  if (selectedRallyId) sessionStorage.setItem("rallyRouteId", selectedRallyId);
  else sessionStorage.removeItem("rallyRouteId");
}

const CONTROL_PAGES = ["live", "entries", "setup"];

function currentControlPage() {
  const hash = String(location.hash || "").replace(/^#/, "");
  return CONTROL_PAGES.includes(hash) ? hash : "live";
}

function updateRallyHeadings() {
  const rally = routeRally();
  const liveName = document.getElementById("liveRallyName");
  const liveMeta = document.getElementById("liveRallyMeta");
  const entriesName = document.getElementById("entriesRallyName");
  const entriesMeta = document.getElementById("entriesRallyMeta");
  if (!rally) {
    if (liveName) liveName.textContent = "Live map";
    if (liveMeta) liveMeta.textContent = "Choose a rally in the top menu, then follow every car here.";
    if (entriesName) entriesName.textContent = "Join codes";
    if (entriesMeta) entriesMeta.textContent = "Choose a rally in the top menu, then issue join codes for its entries.";
    return;
  }
  const status = String(rally.status || "draft").toUpperCase();
  if (liveName) liveName.textContent = rally.name;
  if (liveMeta) liveMeta.textContent = `${status} · ${rallyDatesSafe(rally)}`;
  if (entriesName) entriesName.textContent = rally.name;
  if (entriesMeta) {
    entriesMeta.textContent = `Entries for this rally. Issue an 8-character code for each car. The driver types that code and sees the car number and name.`;
  }
}

function rallyDatesSafe(rally) {
  if (!rally) return "No dates";
  if (rally.startDate && rally.endDate) return `${rally.startDate} → ${rally.endDate}`;
  if (rally.startDate) return `From ${rally.startDate}`;
  if (rally.endDate) return `Until ${rally.endDate}`;
  return "No dates";
}

function renderRallyPicker() {
  const picker = document.getElementById("rallyPicker");
  if (!picker) return;
  const activeId = routeRallyId() || "";
  picker.innerHTML = "";
  if (!rallyCache.length) {
    const option = document.createElement("option");
    option.value = "";
    option.textContent = "No rally yet";
    picker.appendChild(option);
    picker.disabled = true;
    return;
  }
  picker.disabled = false;
  for (const rally of rallyCache) {
    const option = document.createElement("option");
    option.value = rally.id;
    option.textContent = `${rally.name} · ${String(rally.status || "draft").toUpperCase()}`;
    picker.appendChild(option);
  }
  picker.value = activeId;
}

async function syncSelectedRallyView() {
  const rally = routeRally();
  updateRallyHeadings();
  renderRallyPicker();
  if (!rally) {
    viewingRallyId = null;
    historyCars = [];
    return;
  }
  if (rally.status === "ended") {
    if (viewingRallyId !== rally.id) await viewRallyHistory(rally.id);
    return;
  }
  viewingRallyId = null;
  historyCars = [];
}

async function selectRally(id) {
  persistSelectedRally(id || null);
  showJoinCodeIssued(null);
  const status = document.getElementById("joinCodeStatus");
  if (status) status.textContent = "";
  await syncSelectedRallyView();
  await refresh();
  await refreshSections();
  await refreshJoinCodes();
  renderRallyList(rallyCache, liveRally);
}

function showControlPage(page) {
  const next = CONTROL_PAGES.includes(page) ? page : "live";
  document.body.dataset.page = next;
  for (const name of CONTROL_PAGES) {
    const el = document.getElementById(`page${name[0].toUpperCase()}${name.slice(1)}`);
    if (!el) continue;
    const on = name === next;
    el.hidden = !on;
    el.classList.toggle("hidden", !on);
  }
  for (const btn of document.querySelectorAll(".control-menu-btn")) {
    btn.classList.toggle("active", btn.getAttribute("data-page") === next);
  }
  if (location.hash.replace(/^#/, "") !== next) {
    history.replaceState(null, "", `#${next}`);
  }
  if (next === "live") scheduleMapResize();
  if (next === "entries") refreshJoinCodes();
}

function routeRallyId() {
  if (viewingRallyId) return viewingRallyId;
  if (selectedRallyId && rallyCache.some((rally) => rally.id === selectedRallyId)) return selectedRallyId;
  if (liveRally?.id) return liveRally.id;
  return rallyCache[0]?.id || null;
}

function routeRally() {
  const id = routeRallyId();
  return rallyCache.find((rally) => rally.id === id) || (liveRally?.id === id ? liveRally : null);
}

function updateRouteTarget() {
  const rally = routeRally();
  const fileBtn = routeFile?.closest(".file-btn");
  if (!rally) {
    if (routeTarget) routeTarget.textContent = "Create a rally first. The KMZ will belong only to that event.";
    if (routeFile) routeFile.disabled = true;
    if (clearRoutes) clearRoutes.disabled = true;
    fileBtn?.classList.add("disabled");
    pinIcons = {};
    pinIconsRallyId = null;
    renderPinIconSlots();
    syncShowStageStartFinishToggle(null);
    updateStopCodePanel();
    updateRallyHeadings();
    return;
  }
  if (routeFile) routeFile.disabled = false;
  if (clearRoutes) clearRoutes.disabled = false;
  fileBtn?.classList.remove("disabled");
  if (routeTarget) {
    routeTarget.textContent = `KMZ for ${rally.name} (${String(rally.status || "draft").toUpperCase()}). Other rallies keep their own routes.`;
  }
  renderPinIconSlots();
  syncShowStageStartFinishToggle(rally);
  updateStopCodePanel();
  updateRallyHeadings();
}

function syncShowStageStartFinishToggle(rally) {
  if (!showStageStartFinishLabel || !showStageStartFinishInput) return;
  if (!rally) {
    showStageStartFinishLabel.hidden = true;
    showStageStartFinishInput.checked = false;
    showStageStartFinishInput.disabled = true;
    return;
  }
  showStageStartFinishLabel.hidden = false;
  showStageStartFinishInput.disabled = false;
  showStageStartFinishInput.checked = rally.showStageStartFinish === true;
}

async function setShowStageStartFinish(enabled) {
  const rally = routeRally();
  if (!rally?.id) return;
  const res = await fetch(`/api/rallies/${encodeURIComponent(rally.id)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ showStageStartFinish: enabled === true }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Could not update map option");
  const idx = rallyCache.findIndex((r) => r.id === rally.id);
  if (idx >= 0) {
    rallyCache[idx] = { ...rallyCache[idx], showStageStartFinish: enabled === true };
  }
  if (liveRally?.id === rally.id) {
    liveRally = { ...liveRally, showStageStartFinish: enabled === true };
  }
  syncShowStageStartFinishToggle(routeRally());
  await refreshSections();
}

showStageStartFinishInput?.addEventListener("change", async () => {
  const enabled = showStageStartFinishInput.checked === true;
  try {
    await setShowStageStartFinish(enabled);
    if (routeStatus) {
      routeStatus.textContent = enabled
        ? "Stage Start / Finish pins shown on the map."
        : "Stage Start / Finish pins hidden.";
    }
  } catch (err) {
    showStageStartFinishInput.checked = !enabled;
    if (routeStatus) routeStatus.textContent = err.message || "Could not update map option.";
  }
});

copyBtn.addEventListener("click", async () => {
  const url = `${location.origin}/earth.kml${earthToken ? `?t=${encodeURIComponent(earthToken)}` : ""}`;
  try {
    await navigator.clipboard.writeText(url);
    copyBtn.textContent = "Copied";
    setTimeout(() => {
      copyBtn.textContent = "Copy live KML URL";
    }, 1600);
  } catch {
    prompt("Copy this URL into Google Earth as a network link:", url);
  }
});

routeFile.addEventListener("change", async () => {
  const file = routeFile.files?.[0];
  if (!file) return;
  const rallyId = routeRallyId();
  if (!rallyId) {
    routeStatus.textContent = "Create or select a rally first, then upload its KMZ.";
    routeFile.value = "";
    return;
  }
  routeStatus.textContent = `Uploading ${file.name} to this rally…`;
  try {
    const contentBase64 = await fileToBase64(file);
    const res = await fetch("/api/sections/upload", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        filename: file.name,
        contentBase64,
        replace: true,
        rallyId,
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Upload failed");
    routeStatus.textContent = `Loaded ${data.count} items for this rally (${data.stages} stages, ${data.roads} road, ${data.markers || 0} pins).`;
    await refreshSections();
  } catch (err) {
    routeStatus.textContent = err.message || "Upload failed";
  } finally {
    routeFile.value = "";
  }
});

clearRoutes.addEventListener("click", async () => {
  const rally = routeRally();
  if (!rally) {
    routeStatus.textContent = "Create or select a rally first.";
    return;
  }
  if (!confirm(`Clear the KMZ for ${rally.name}? Other rallies keep their routes.`)) return;
  const res = await fetch(`/api/sections?rallyId=${encodeURIComponent(rally.id)}`, { method: "DELETE" });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    routeStatus.textContent = data.error || "Could not clear route";
    return;
  }
  routeStatus.textContent = `Route cleared for ${rally.name}.`;
  await refreshSections();
});

clearCarsBtn.addEventListener("click", async () => {
  if (!confirm("Clear all rally cars from the live list? This cannot be undone.")) return;
  clearCarsBtn.disabled = true;
  try {
    const res = await fetch("/api/cars", { method: "DELETE" });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Could not clear cars");
    for (const id of [...markers.keys()]) {
      map.removeLayer(markers.get(id));
      markers.delete(id);
    }
    for (const id of [...visibleTrails]) hideCarTrail(id);
    await refresh();
  } catch (err) {
    alert(err.message || "Could not clear cars");
  }
  clearCarsBtn.disabled = false;
});

rallyForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const name = document.getElementById("rallyName").value.trim();
  const startDate = document.getElementById("rallyStart").value;
  const endDate = document.getElementById("rallyEnd").value;
  const startLive = document.getElementById("rallyStartLive").checked;
  rallyStatus.textContent = "Saving…";
  try {
    const res = await fetch("/api/rallies", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name,
        startDate,
        endDate,
        status: startLive ? "live" : "draft",
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Could not create rally");
    persistSelectedRally(data.rally?.id || null);
    rallyForm.reset();
    rallyStatus.textContent = startLive
      ? "Rally is LIVE. Cars will show on the map. Default stop lock is on (STOP LOCK)."
      : "Rally saved with default stop lock (STOP LOCK). Upload the KMZ for this event, or change the driver stop code below.";
    viewingRallyId = null;
    historyCars = [];
    await refreshRallies();
    await refresh();
    await refreshSections();
    await refreshJoinCodes();
  } catch (err) {
    rallyStatus.textContent = err.message || "Could not create rally";
  }
});

function updateStopCodePanel() {
  const status = document.getElementById("stopCodeStatus");
  const input = document.getElementById("stopCodeInput");
  const form = document.getElementById("stopCodeForm");
  const clearBtn = document.getElementById("clearStopCode");
  const saveBtn = form?.querySelector("button[type='submit']");
  const rally = routeRally();
  if (!status) return;
  if (!rally) {
    status.textContent = "Create a rally — a default stop lock is applied automatically. Change the PIN here anytime.";
    if (input) input.disabled = true;
    if (saveBtn) saveBtn.disabled = true;
    if (clearBtn) clearBtn.disabled = true;
    return;
  }
  if (input) input.disabled = false;
  if (saveBtn) saveBtn.disabled = false;
  if (clearBtn) clearBtn.disabled = !rally.driverStopLock;
  if (rally.driverStopLock && rally.status === "live") {
    status.textContent = `STOP LOCK on ${rally.name}. Driver phones must enter the organiser PIN to stop tracking while this rally is LIVE.`;
  } else if (rally.driverStopLock) {
    status.textContent = `STOP LOCK saved for ${rally.name}. It locks driver phones when this rally is LIVE. Change or clear the PIN below.`;
  } else {
    status.textContent = `No stop code on ${rally.name}. Drivers can stop freely. Set a 4–6 digit PIN, or go LIVE to re-apply the default lock.`;
  }
}

document.getElementById("stopCodeForm")?.addEventListener("submit", async (event) => {
  event.preventDefault();
  const status = document.getElementById("stopCodeStatus");
  const input = document.getElementById("stopCodeInput");
  const rally = routeRally();
  const code = String(input?.value || "").trim();
  if (!rally) {
    if (status) status.textContent = "Create a rally first.";
    return;
  }
  if (!/^\d{4,6}$/.test(code)) {
    if (status) status.textContent = "Use a 4–6 digit code. This is not the race control password.";
    return;
  }
  if (status) status.textContent = "Saving stop code…";
  try {
    const res = await fetch(`/api/rallies/${encodeURIComponent(rally.id)}/driver-stop-code`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Could not save the stop code");
    if (input) input.value = "";
    await refreshRallies();
  } catch (err) {
    if (status) status.textContent = err.message;
  }
});

document.getElementById("clearStopCode")?.addEventListener("click", async () => {
  const status = document.getElementById("stopCodeStatus");
  const rally = routeRally();
  if (!rally?.driverStopLock) return;
  if (!confirm(`Clear the stop code for ${rally.name}? Drivers will be able to stop tracking without a code.`)) return;
  if (status) status.textContent = "Clearing stop code…";
  try {
    const res = await fetch(`/api/rallies/${encodeURIComponent(rally.id)}/driver-stop-code`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clear: true }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Could not clear the stop code");
    const input = document.getElementById("stopCodeInput");
    if (input) input.value = "";
    await refreshRallies();
  } catch (err) {
    if (status) status.textContent = err.message;
  }
});

async function setRallyStatus(id, status) {
  const res = await fetch(`/api/rallies/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ status }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Could not update rally");
  return data.rally;
}

async function viewRallyHistory(id) {
  const res = await fetch(`/api/rallies/${encodeURIComponent(id)}`);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Could not load rally");
  viewingRallyId = id;
  persistSelectedRally(id);
  historyCars = Array.isArray(data.rally?.snapshot) ? data.rally.snapshot : [];
  mapModeHint.textContent = `History: ${data.rally?.name || "rally"} — map shows saved cars from this event.`;
  renderList(historyCars, { history: true });
  renderMap(historyCars);
  await refreshSections();
}

async function refreshRallies() {
  try {
    const res = await fetch("/api/rallies");
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Could not load rallies");
    ralliesReady = true;
    rallyCache = data.rallies || [];
    if (!selectedRallyId || !rallyCache.some((rally) => rally.id === selectedRallyId)) {
      persistSelectedRally(data.liveRally?.id || rallyCache[0]?.id || null);
    }
    liveRally = data.liveRally || liveRally;
    renderRallyList(rallyCache, data.liveRally || null);
    await syncSelectedRallyView();
    updateRouteTarget();
    renderRallyPicker();
  } catch (err) {
    ralliesReady = false;
    document.getElementById("rallyList").innerHTML =
      `<li class="empty">${escapeHtml(err.message || "Rallies table missing. Run supabase/schema_rallies.sql in Supabase.")}</li>`;
    rallyCache = [];
    updateRouteTarget();
  }
}

function rallyDates(rally) {
  if (rally.startDate && rally.endDate) return `${rally.startDate} → ${rally.endDate}`;
  if (rally.startDate) return `From ${rally.startDate}`;
  if (rally.endDate) return `Until ${rally.endDate}`;
  return "No dates";
}

function renderRallyList(rallies, live) {
  const list = document.getElementById("rallyList");
  if (!rallies.length) {
    list.innerHTML = '<li class="empty">No rallies yet</li>';
    updateRouteTarget();
    return;
  }
  const activeId = routeRallyId();
  list.innerHTML = rallies
    .map((rally) => {
      const viewing = viewingRallyId === rally.id;
      const selected = activeId === rally.id;
      const badge = viewing && rally.status !== "live" ? "history" : rally.status;
      const badgeLabel = viewing && rally.status !== "live" ? "VIEWING" : rally.status.toUpperCase();
      const kmzBadge = selected ? ` <span class="rally-badge route">KMZ</span>` : "";
      const lockBadge = rally.driverStopLock ? ` <span class="rally-badge lock">STOP LOCK</span>` : "";
      const actions =
        rally.status === "live"
          ? `<button type="button" class="mini-toggle" data-rally-status="ended" data-id="${rally.id}">End live</button>`
          : rally.status === "draft"
            ? `<button type="button" class="mini-toggle" data-rally-status="live" data-id="${rally.id}">Go live</button>
               <button type="button" class="mini-toggle" data-rally-delete="${rally.id}">Delete</button>`
            : `<button type="button" class="mini-toggle${viewing ? " active" : ""}" data-rally-view="${rally.id}">${
                viewing ? "Showing history" : "View history"
              }</button>
               <button type="button" class="mini-toggle" data-rally-status="live" data-id="${rally.id}">Go live again</button>
               <button type="button" class="mini-toggle" data-rally-delete="${rally.id}">Delete</button>`;
      const backLive =
        viewing && live
          ? `<button type="button" class="mini-toggle" data-rally-back="1">Back to live</button>`
          : viewing
            ? `<button type="button" class="mini-toggle" data-rally-back="1">Close history</button>`
            : "";
      return `<li class="car-row${selected ? " selected-rally" : ""}" data-rally="${rally.id}">
        <span class="dot" style="background:${rally.status === "live" ? "#22c55e" : rally.status === "ended" ? "#3d7dff" : "#9a917f"}"></span>
        <div>
          <strong>${escapeHtml(rally.name)} <span class="rally-badge ${badge}">${badgeLabel}</span>${kmzBadge}${lockBadge}</strong>
          <small>${escapeHtml(rallyDates(rally))}${rally.carCount ? ` · ${rally.carCount} cars saved` : ""}</small>
          <div class="car-actions">${actions}${backLive}</div>
        </div>
      </li>`;
    })
    .join("");

  for (const row of list.querySelectorAll("li[data-rally]")) {
    row.addEventListener("click", async () => {
      await selectRally(row.getAttribute("data-rally"));
    });
  }

  for (const btn of list.querySelectorAll("button[data-rally-status]")) {
    btn.addEventListener("click", async (event) => {
      event.stopPropagation();
      const id = btn.getAttribute("data-id");
      const nextStatus = btn.getAttribute("data-rally-status");
      const target = rallies.find((rally) => rally.id === id);
      if (nextStatus === "live" && live && live.id !== id) {
        if (
          !confirm(
            `${live.name} is LIVE. Ending it will save history, then ${target?.name || "this rally"} goes live. Continue?`
          )
        ) {
          return;
        }
      }
      try {
        await setRallyStatus(id, nextStatus);
        viewingRallyId = null;
        historyCars = [];
        persistSelectedRally(id);
        rallyStatus.textContent =
          nextStatus === "live"
            ? `${target?.name || "Rally"} is LIVE.`
            : nextStatus === "ended"
              ? `${target?.name || "Rally"} ended and was saved to history.`
              : "";
        await refreshRallies();
        await refresh();
        await refreshSections();
      } catch (err) {
        rallyStatus.textContent = err.message;
      }
    });
  }

  for (const btn of list.querySelectorAll("button[data-rally-view]")) {
    btn.addEventListener("click", async (event) => {
      event.stopPropagation();
      try {
        await viewRallyHistory(btn.getAttribute("data-rally-view"));
        await refreshRallies();
      } catch (err) {
        rallyStatus.textContent = err.message;
      }
    });
  }
  for (const btn of list.querySelectorAll("button[data-rally-back]")) {
    btn.addEventListener("click", async (event) => {
      event.stopPropagation();
      viewingRallyId = null;
      historyCars = [];
      if (live?.id) persistSelectedRally(live.id);
      await refreshRallies();
      await refresh();
      await refreshSections();
      await refreshJoinCodes();
    });
  }
  for (const btn of list.querySelectorAll("button[data-rally-delete]")) {
    btn.addEventListener("click", async (event) => {
      event.stopPropagation();
      if (!confirm("Delete this rally from history?")) return;
      const deletedId = btn.getAttribute("data-rally-delete");
      await fetch(`/api/rallies/${encodeURIComponent(deletedId)}`, {
        method: "DELETE",
      });
      if (viewingRallyId === deletedId) {
        viewingRallyId = null;
        historyCars = [];
      }
      if (selectedRallyId === deletedId) persistSelectedRally(null);
      await refreshRallies();
      await refresh();
      await refreshSections();
      await refreshJoinCodes();
    });
  }
}

refreshLostBtn.addEventListener("click", async () => {
  refreshLostBtn.disabled = true;
  refreshLostBtn.textContent = "Refreshing…";
  try {
    const res = await fetch("/api/refresh-lost", { method: "POST" });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Refresh failed");
    refreshLostBtn.textContent = data.count
      ? `Asked ${data.count} lost car${data.count === 1 ? "" : "s"} to reconnect`
      : "No lost cars";
    await refresh();
  } catch (err) {
    refreshLostBtn.textContent = err.message || "Refresh failed";
  }
  setTimeout(() => {
    refreshLostBtn.disabled = false;
    refreshLostBtn.textContent = "Refresh lost cars";
  }, 2500);
});

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || "");
      const base64 = result.includes(",") ? result.split(",")[1] : result;
      resolve(base64);
    };
    reader.onerror = () => reject(new Error("Could not read file"));
    reader.readAsDataURL(file);
  });
}

let refreshSeq = 0;
let refreshInFlight = null;

async function refresh() {
  // Never overlap polls — a slow /api/cars was canceling itself every 1.5s
  // so the car list stayed stuck on "Waiting for drivers…".
  if (refreshInFlight) return refreshInFlight;
  const seq = ++refreshSeq;
  refreshInFlight = (async () => {
  let res;
  let data;
  try {
    res = await fetch("/api/cars");
    data = await res.json().catch(() => ({}));
  } catch (err) {
    if (seq !== refreshSeq) return;
    mapModeHint.textContent = `Could not load cars: ${err.message || "network error"}`;
    return;
  }
  if (seq !== refreshSeq) return;
  if (!res.ok) {
    mapModeHint.textContent = data.error || `Could not load cars (${res.status}).`;
    return;
  }

  latestCars = data.cars || [];
  liveRally = data.liveRally || null;
  if (data.ralliesReady === false) ralliesReady = false;
  else if (data.ralliesReady === true) ralliesReady = true;

  const selected = routeRally();
  if (selected?.status === "ended" || viewingRallyId) {
    if (selected?.id && viewingRallyId !== selected.id) {
      await viewRallyHistory(selected.id);
    }
    renderList(historyCars, { history: true });
    renderMap(historyCars);
    mapModeHint.textContent = liveRally
      ? `History: ${selected?.name || "rally"}. ${liveRally.name} is still LIVE — choose it in the top menu to follow cars.`
      : `History: ${selected?.name || "rally"} — map shows saved cars from this event.`;
    return true;
  }

  if (selected && selected.status !== "live") {
    renderList([]);
    renderMap([]);
    mapModeHint.textContent = `${selected.name} is DRAFT. Go live on the Rallies page to track cars.`;
    return;
  }

  const showOnMap = data.mapOpen !== false;
  const withGps = latestCars.filter((car) => car.last).length;
  if (liveRally) {
    mapModeHint.textContent = `LIVE: ${liveRally.name} — ${latestCars.length} car(s), ${withGps} with GPS on the map.`;
  } else if (!ralliesReady) {
    mapModeHint.textContent = "Rallies table not ready. Cars still show on the map. Run supabase/schema_rallies.sql.";
  } else if (showOnMap) {
    mapModeHint.textContent = "Create a rally and tap Go live to start an official live session.";
  } else if (latestCars.length) {
    mapModeHint.textContent = `No LIVE rally — ${latestCars.length} car(s) are in the list but hidden on the map. Tap Go live.`;
  } else {
    mapModeHint.textContent = "No LIVE rally. Cars stay in the list but are hidden on the map until you go live.";
  }
  renderList(latestCars);
  // Stopped cars stay in the list as STOPPED but leave the live map.
  const mapCars = showOnMap ? latestCars.filter((car) => car.tracking && car.last) : [];
  renderMap(mapCars);
  // Do not await trails here — that blocked the next /api/cars poll and lagged markers.
  return showOnMap;
  })();
  try {
    const showOnMap = await refreshInFlight;
    if (showOnMap) void refreshVisibleTrails();
  } finally {
    refreshInFlight = null;
  }
}

async function refreshSections() {
  const rallyId = routeRallyId();
  updateRouteTarget();
  if (!rallyId) {
    renderSections([]);
    renderRouteLayers([]);
    return;
  }
  if (lastRouteRallyId !== rallyId) {
    lastRouteRallyId = rallyId;
    fittedRouteOnce = false;
  }
  const res = await fetch(`/api/sections?rallyId=${encodeURIComponent(rallyId)}`);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    renderSections([]);
    renderRouteLayers([]);
    if (routeStatus && !routeStatus.textContent) {
      routeStatus.textContent = data.error || "Could not load this rally’s route.";
    }
    return;
  }
  const sameRally = pinIconsRallyId === rallyId;
  pinIcons = data.pinIcons || {};
  pinIconsRallyId = rallyId;
  const showPins = data.showStageStartFinish === true;
  const idx = rallyCache.findIndex((r) => r.id === rallyId);
  if (idx >= 0) rallyCache[idx] = { ...rallyCache[idx], showStageStartFinish: showPins };
  if (liveRally?.id === rallyId) liveRally = { ...liveRally, showStageStartFinish: showPins };
  syncShowStageStartFinishToggle(routeRally());
  if (!sameRally) renderPinIconSlots();
  renderSections(data.sections || []);
  renderRouteLayers(data.sections || []);
}

function popupHtml(car) {
  const speed =
    car.last?.speed == null ? "—" : `${Math.round(car.last.speed * 3.6)} km/h`;
  const section = car.section?.label ? `<div>${escapeHtml(car.section.label)}</div>` : "";
  const crew = car.crewStatus?.status;
  const crewLine =
    crew === "sos"
      ? `<div style="color:#ff3b30;font-weight:800">RED SOS</div>`
      : crew === "ok"
        ? `<div style="color:#3ddc84;font-weight:800">GREEN OK</div>`
        : "";
  const motion = carMotion(car);
  const motionLine =
    motion === "sos"
      ? `<div style="color:#ff1a1a;font-weight:800">SOS</div>`
      : motion === "moving"
        ? `<div style="color:#15803d;font-weight:800">MOVING</div>`
        : `<div style="color:#1d4ed8;font-weight:800">STOPPED</div>`;
  return `<div class="car-popup">
    <strong>#${escapeHtml(car.carNumber)}</strong>
    <div>${escapeHtml(car.driverName)}</div>
    ${motionLine}
    <div>Speed: ${speed}</div>
    ${section}
    ${crewLine}
  </div>`;
}

function persistRouteTab(tab) {
  selectedRouteTab = tab;
  sessionStorage.setItem(ROUTE_TAB_KEY, tab);
}

function sectionCategory(section) {
  if (isKmzPin(section)) return "pins";
  if (section.type === "stage") return "stage";
  return "road";
}

function filterSectionsByTab(sections, tab) {
  if (tab === "all") return sections;
  return sections.filter((section) => sectionCategory(section) === tab);
}

function updateRouteTabs(sections) {
  const counts = { all: sections.length, stage: 0, road: 0, pins: 0 };
  for (const section of sections) counts[sectionCategory(section)] += 1;
  for (const btn of document.querySelectorAll("[data-route-tab]")) {
    const tab = btn.getAttribute("data-route-tab");
    const active = tab === selectedRouteTab;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-selected", active ? "true" : "false");
    const countEl = btn.querySelector(".route-tab-count");
    if (countEl) countEl.textContent = String(counts[tab] ?? 0);
  }
}

function renderSections(sections) {
  allSections = Array.isArray(sections) ? sections : [];
  updateRouteTabs(allSections);
  const filtered = filterSectionsByTab(allSections, selectedRouteTab);
  if (!allSections.length) {
    sectionList.innerHTML = `<li class="empty">${ROUTE_TAB_EMPTY.all}</li>`;
    return;
  }
  if (!filtered.length) {
    sectionList.innerHTML = `<li class="empty">${ROUTE_TAB_EMPTY[selectedRouteTab] || ROUTE_TAB_EMPTY.all}</li>`;
    return;
  }
  sectionList.innerHTML = filtered
    .map((section) => {
      const isPin = isKmzPin(section);
      const synthetic = section.synthetic === true;
      const kind = synthetic
        ? `${pinCaption(section).toUpperCase()} · ALGE`
        : isPin
          ? pinCaption(section).toUpperCase()
          : section.type === "stage"
            ? "STAGE"
            : "ROAD";
      const flag = section.flagStatus === "red" ? "red" : "green";
      const targetCount = Array.isArray(section.flagTargets) ? section.flagTargets.length : 0;
      const flagButtons =
        isPin || synthetic
          ? ""
          : section.type === "stage"
            ? `<div class="car-actions">
            <button type="button" class="mini-toggle${flag === "green" ? " active" : ""}" data-flag="green" data-id="${section.id}">Green flag</button>
            <button type="button" class="mini-toggle flag-red${flag === "red" ? " active" : ""}" data-flag="red" data-id="${section.id}">Red flag</button>
            <button type="button" class="mini-toggle" data-type="road" data-id="${section.id}">Make road</button>
          </div>`
            : `<button type="button" class="mini-toggle" data-type="stage" data-id="${section.id}">Make stage</button>`;
      const idHint =
        !isPin && !synthetic && section.type === "stage"
          ? `<small class="mono" title="Copy into Results → GPS section ID">id: ${escapeHtml(String(section.id))}</small>`
          : "";
      return `<li class="car-row" data-section="${section.id}">
        ${listIconHtml(section)}
        <div>
          <strong>${escapeHtml(section.name)}</strong>
          <small>${kind}${!isPin && !synthetic && section.type === "stage" ? ` · ${flag === "red" ? `RED FLAG${targetCount ? ` · ${targetCount} car${targetCount === 1 ? "" : "s"}` : ""}` : "GREEN FLAG"}` : ""}</small>
          ${idHint}
          ${flagButtons}
        </div>
      </li>`;
    })
    .join("");

  for (const btn of sectionList.querySelectorAll("button[data-type]")) {
    btn.addEventListener("click", async (event) => {
      event.stopPropagation();
      const id = btn.getAttribute("data-id");
      const type = btn.getAttribute("data-type");
      await fetch(`/api/sections/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type }),
      });
      await refreshSections();
    });
  }

  for (const btn of sectionList.querySelectorAll("button[data-flag]")) {
    btn.addEventListener("click", async (event) => {
      event.stopPropagation();
      const id = btn.getAttribute("data-id");
      const flagStatus = btn.getAttribute("data-flag");
      if (flagStatus === "red") {
        openRedFlagPicker(id);
        return;
      }
      await fetch(`/api/sections/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ flagStatus: "green" }),
      });
      await refreshSections();
    });
  }

  for (const row of sectionList.querySelectorAll("li[data-section]")) {
    row.addEventListener("click", () => {
      const section = allSections.find((s) => s.id === row.dataset.section);
      const layer = routeLayers.get(section?.id);
      if (!layer) return;
      if (typeof layer.getLatLng === "function") {
        map.setView(layer.getLatLng(), Math.max(map.getZoom(), 15));
      } else if (layer.getBounds) {
        map.fitBounds(layer.getBounds(), { padding: [40, 40] });
      }
    });
  }
}

const redFlagModal = document.getElementById("redFlagModal");
const redFlagCarList = document.getElementById("redFlagCarList");
const redFlagModalStage = document.getElementById("redFlagModalStage");
const redFlagModalError = document.getElementById("redFlagModalError");
const flagSelectBehindSos = document.getElementById("flagSelectBehindSos");
let pendingFlagSectionId = null;
let pendingFlagCandidates = [];

function haversineMetersClient(a, b) {
  const toRad = (d) => (d * Math.PI) / 180;
  const R = 6371000;
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

function progressAlongPathClient(point, coords, maxDistM = 200) {
  if (!point || !coords || coords.length < 2) return null;
  const segLens = [];
  let total = 0;
  for (let i = 0; i < coords.length - 1; i++) {
    const len = haversineMetersClient(coords[i], coords[i + 1]);
    segLens.push(len);
    total += len;
  }
  if (total < 1) return null;
  let bestDist = Infinity;
  let bestAlong = 0;
  let alongBase = 0;
  const toLocalXY = (lat, lon, refLat) => {
    const toRad = (d) => (d * Math.PI) / 180;
    return {
      x: toRad(lon) * Math.cos(toRad(refLat)) * 6371000,
      y: toRad(lat) * 6371000,
    };
  };
  for (let i = 0; i < coords.length - 1; i++) {
    const a = coords[i];
    const b = coords[i + 1];
    const P = toLocalXY(point.lat, point.lon, point.lat);
    const A = toLocalXY(a.lat, a.lon, point.lat);
    const B = toLocalXY(b.lat, b.lon, point.lat);
    const abx = B.x - A.x;
    const aby = B.y - A.y;
    const ab2 = abx * abx + aby * aby;
    let t = 0;
    if (ab2 >= 1e-6) {
      t = Math.max(0, Math.min(1, ((P.x - A.x) * abx + (P.y - A.y) * aby) / ab2));
    }
    const closest = {
      lat: a.lat + (b.lat - a.lat) * t,
      lon: a.lon + (b.lon - a.lon) * t,
    };
    const dist = haversineMetersClient(point, closest);
    if (dist < bestDist) {
      bestDist = dist;
      bestAlong = alongBase + segLens[i] * t;
    }
    alongBase += segLens[i];
  }
  if (bestDist > maxDistM) return null;
  return { fraction: bestAlong / total, alongM: Math.round(bestAlong) };
}

function carsOnStage(sectionId) {
  return (latestCars || []).filter(
    (car) => car.section?.id === sectionId && car.section?.type === "stage"
  );
}

function buildFlagCandidates(section) {
  const onStage = carsOnStage(section.id);
  const coords = Array.isArray(section.coordinates) ? section.coordinates : [];
  const sosCars = onStage.filter((car) => car.crewStatus?.status === "sos");
  const sosProgress = sosCars
    .map((car) => {
      if (!car.last) return null;
      return progressAlongPathClient(car.last, coords);
    })
    .filter(Boolean)
    .map((p) => p.fraction);
  const sosCut = sosProgress.length ? Math.min(...sosProgress) : null;
  const onStageIds = new Set(onStage.map((car) => car.id));

  const rows = onStage.map((car) => {
    const progress =
      car.last && coords.length >= 2 ? progressAlongPathClient(car.last, coords) : null;
    const aheadOfSos =
      sosCut != null && progress != null ? progress.fraction > sosCut + 0.02 : false;
    return {
      id: car.id,
      carNumber: car.carNumber,
      driverName: car.driverName,
      crewStatus: car.crewStatus?.status || null,
      progress,
      aheadOfSos,
      onStage: true,
      selected: !aheadOfSos,
    };
  });

  const others = (latestCars || []).filter(
    (car) => car.tracking && !onStageIds.has(car.id)
  );
  for (const car of others) {
    rows.push({
      id: car.id,
      carNumber: car.carNumber,
      driverName: car.driverName,
      crewStatus: car.crewStatus?.status || null,
      progress: null,
      aheadOfSos: false,
      onStage: false,
      selected: false,
    });
  }

  rows.sort((a, b) => {
    if (a.onStage !== b.onStage) return a.onStage ? -1 : 1;
    const pa = a.progress?.fraction;
    const pb = b.progress?.fraction;
    if (pa == null && pb == null) {
      return String(a.carNumber).localeCompare(String(b.carNumber), undefined, { numeric: true });
    }
    if (pa == null) return 1;
    if (pb == null) return -1;
    return pa - pb;
  });

  return { rows, hasSosCut: sosCut != null, sosCount: sosCars.length };
}

function setFlagModalError(message) {
  if (!redFlagModalError) return;
  if (!message) {
    redFlagModalError.hidden = true;
    redFlagModalError.textContent = "";
    return;
  }
  redFlagModalError.hidden = false;
  redFlagModalError.textContent = message;
}

function renderFlagCandidateList() {
  if (!redFlagCarList) return;
  if (!pendingFlagCandidates.length) {
    redFlagCarList.innerHTML = `<li class="empty">No tracking cars available to target.</li>`;
    return;
  }
  redFlagCarList.innerHTML = pendingFlagCandidates
    .map((row) => {
      const where = row.onStage
        ? row.progress != null
          ? `On stage · ~${Math.round(row.progress.fraction * 100)}%`
          : "On stage"
        : "Not on this stage";
      const crew =
        row.crewStatus === "sos" ? " · RED SOS" : row.crewStatus === "ok" ? " · GREEN OK" : "";
      const ahead = row.aheadOfSos ? " · ahead of SOS" : "";
      return `<li class="flag-target-row">
        <input type="checkbox" id="flagCar_${escapeHtml(row.id)}" data-car-id="${escapeHtml(
          row.id
        )}" ${row.selected ? "checked" : ""} />
        <label for="flagCar_${escapeHtml(row.id)}">
          <strong>#${escapeHtml(row.carNumber)} ${escapeHtml(row.driverName)}</strong>
          <small>${where}${crew}${ahead}</small>
        </label>
      </li>`;
    })
    .join("");

  for (const input of redFlagCarList.querySelectorAll("input[data-car-id]")) {
    input.addEventListener("change", () => {
      const id = input.getAttribute("data-car-id");
      const row = pendingFlagCandidates.find((c) => c.id === id);
      if (row) row.selected = input.checked;
      setFlagModalError("");
    });
  }
}

function openRedFlagPicker(sectionId) {
  const section = allSections.find((s) => s.id === sectionId);
  if (!section || section.type !== "stage") return;
  pendingFlagSectionId = sectionId;
  const built = buildFlagCandidates(section);
  pendingFlagCandidates = built.rows;
  const existingTargets = new Set(
    Array.isArray(section.flagTargets) ? section.flagTargets.map(String) : []
  );
  if (section.flagStatus === "red" && existingTargets.size) {
    pendingFlagCandidates.forEach((row) => {
      row.selected = existingTargets.has(String(row.id));
    });
  }
  if (redFlagModalStage) {
    redFlagModalStage.textContent = `${section.name || "Stage"} · choose which cars see RED FLAG`;
  }
  if (flagSelectBehindSos) {
    flagSelectBehindSos.hidden = !built.hasSosCut;
  }
  setFlagModalError("");
  renderFlagCandidateList();
  if (redFlagModal) {
    redFlagModal.hidden = false;
    redFlagModal.classList.remove("hidden");
  }
}

function closeRedFlagPicker() {
  pendingFlagSectionId = null;
  pendingFlagCandidates = [];
  if (redFlagModal) {
    redFlagModal.hidden = true;
    redFlagModal.classList.add("hidden");
  }
  setFlagModalError("");
}

async function confirmRedFlag() {
  if (!pendingFlagSectionId) return;
  const targets = pendingFlagCandidates.filter((c) => c.selected).map((c) => c.id);
  if (!targets.length) {
    setFlagModalError("Select at least one car, or cancel.");
    return;
  }
  const res = await fetch(`/api/sections/${pendingFlagSectionId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ flagStatus: "red", flagTargets: targets }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    setFlagModalError(data.error || "Could not set red flag.");
    return;
  }
  closeRedFlagPicker();
  await refreshSections();
  await refresh();
}

document.getElementById("redFlagCancel")?.addEventListener("click", closeRedFlagPicker);
document.getElementById("redFlagConfirm")?.addEventListener("click", () => {
  confirmRedFlag().catch(() => setFlagModalError("Could not set red flag."));
});
document.getElementById("flagSelectAll")?.addEventListener("click", () => {
  pendingFlagCandidates.forEach((c) => {
    c.selected = true;
  });
  renderFlagCandidateList();
  setFlagModalError("");
});
document.getElementById("flagSelectNone")?.addEventListener("click", () => {
  pendingFlagCandidates.forEach((c) => {
    c.selected = false;
  });
  renderFlagCandidateList();
});
flagSelectBehindSos?.addEventListener("click", () => {
  pendingFlagCandidates.forEach((c) => {
    c.selected = !c.aheadOfSos;
  });
  renderFlagCandidateList();
  setFlagModalError("");
});
redFlagModal?.addEventListener("click", (event) => {
  if (event.target === redFlagModal) closeRedFlagPicker();
});

function isKmzPin(section) {
  return (
    section.type === "marker" ||
    section.geometryType === "Point" ||
    (Array.isArray(section.coordinates) && section.coordinates.length === 1)
  );
}

function looksLikeRefuel(name, iconHref) {
  const n = String(name || "")
    .toLowerCase()
    .replace(/[_/]+/g, " ");
  const href = String(iconHref || "").toLowerCase();
  if (/gas_stations|gasoline|petrol|shapes\/gas|\bfuel/.test(href)) return true;
  if (/refuell?ing|re\s*fuel|refuel/.test(n)) return true;
  if (/\b(?:rz|rf)\s*[-.]?\s*\d*\b/.test(n)) return true;
  if (/\b(?:fuel(?:ing|ling)?|petrol|gas(?:oline)?(?:\s*stations?)?)\b/.test(n)) return true;
  if (/\bservice\s*(park|area|zone)\b/.test(n)) return true;
  return false;
}

function classifyPinKind(name, iconHref) {
  const n = String(name || "").toLowerCase();
  const href = String(iconHref || "").toLowerCase();
  if (looksLikeRefuel(name, iconHref)) return "refuel";
  if (/\bstart\b/.test(n)) return "start";
  if (/\bfinish\b/.test(n)) return "finish";
  if (/\bstop\b/.test(n)) return "stop";
  if (
    /\btc\s*\d|\btc\/|\btc\b|time\s*control/.test(n) ||
    /red-circle|wht-circle|grn-circle|paddle\/[^/]*circle|placemark_circle/.test(href)
  ) {
    return "tc";
  }
  if (/\/flag|shapes\/flag|triangle/.test(href)) return "start";
  if (/circle|paddle/.test(href)) return "tc";
  if (/^tc\d/i.test(String(name || "").replace(/\s+/g, ""))) return "tc";
  return "pin";
}

function pinKind(section) {
  const href = section.iconHref || section.coordinates?.[0]?.iconHref;
  const classified = classifyPinKind(section.name, href);
  // Old uploads stored iconKind as pin/tc/flag because refuel was not a kind yet.
  if (classified === "refuel") return "refuel";
  let kind = section.iconKind || section.coordinates?.[0]?.iconKind || classified;
  if (kind === "flag") kind = classified;
  return kind;
}

function pinCaption(section) {
  const kind = pinKind(section);
  if (kind === "tc") return "Time control";
  if (kind === "start") return "Start";
  if (kind === "finish") return "Finish";
  if (kind === "stop") return "Stop";
  if (kind === "refuel") return "Refueling";
  if (kind === "flag") return "Flag";
  return "Placemark";
}

function pinIconSrc(kind) {
  const entry = pinIcons[kind];
  if (!entry?.data) return "";
  return `data:${entry.mime || "image/png"};base64,${entry.data}`;
}

function safeIconSrc(href) {
  const raw = String(href || "").trim();
  if (raw.startsWith("data:image/")) return raw;
  if (raw.startsWith("/") && !raw.startsWith("//")) return raw;
  if (/^https?:\/\/[^\s"']+$/i.test(raw)) return raw.replace(/^http:\/\//i, "https://");
  return "";
}

function isGoogleMapfile(href) {
  return /maps\.google\.com\/mapfiles|maps\.gstatic\.com\/mapfiles/i.test(String(href || ""));
}

function pinImageSrc(section) {
  const kind = pinKind(section);
  const custom = pinIconSrc(kind);
  if (custom) return custom;
  const bundled = DEFAULT_PIN_IMAGES[kind];
  if (bundled && kind !== "pin") return bundled;
  const href = section.iconHref || section.coordinates?.[0]?.iconHref || "";
  const safe = safeIconSrc(href);
  if (safe.startsWith("data:image/")) return safe;
  if (safe && !isGoogleMapfile(safe)) return safe;
  return bundled || DEFAULT_PIN_IMAGES.pin;
}

function listIconHtml(section) {
  if (isKmzPin(section)) {
    const kind = pinKind(section);
    const src = pinImageSrc(section);
    if (src) return `<img class="kmz-list-icon custom" src="${src}" alt="${escapeHtml(pinCaption(section))}" />`;
    if (kind === "tc") return '<span class="kmz-list-icon tc" title="Time control"></span>';
    if (kind === "start" || kind === "finish" || kind === "stop" || kind === "flag") {
      return `<span class="kmz-list-icon flag" title="${escapeHtml(pinCaption(section))}"></span>`;
    }
    if (kind === "refuel") return '<span class="kmz-list-icon refuel" title="Refueling"></span>';
    return '<span class="kmz-list-icon pin" title="Placemark"></span>';
  }
  if (section.type === "stage") return '<span class="kmz-list-icon stage" title="Special stage"></span>';
  return '<span class="kmz-list-icon road" title="Road section"></span>';
}

function kmzLeafletIcon(section) {
  const kind = pinKind(section);
  const src = pinImageSrc(section);
  const isFlag = kind === "start" || kind === "finish" || kind === "stop" || kind === "flag";
  const isPin = kind === "pin";
  return L.icon({
    iconUrl: src,
    iconSize: [36, 36],
    iconAnchor: isFlag ? [8, 34] : isPin ? [18, 34] : [18, 18],
    className: "kmz-ge-icon",
  });
}

function bindKmzLabel(marker, section) {
  const name = section.name || "Pin";
  if (marker.getTooltip()) {
    marker.setTooltipContent(name);
    return marker;
  }
  return marker.bindTooltip(name, {
    permanent: true,
    direction: "left",
    offset: [-2, 0],
    className: "kmz-ge-label",
    opacity: 1,
  });
}

function kmzPinIcon(section) {
  return kmzLeafletIcon(section);
}

function renderPinIconSlots() {
  if (!pinIconPack) return;
  const rallyId = routeRallyId();
  if (!rallyId) {
    pinIconPack.hidden = true;
    pinIconPack.innerHTML = "";
    return;
  }
  pinIconPack.hidden = false;
  pinIconPack.innerHTML = PIN_ICON_SLOTS.map(({ kind, label }) => {
    const custom = pinIconSrc(kind);
    const src = custom || DEFAULT_PIN_IMAGES[kind];
    const preview = `<img src="${src}" alt="${escapeHtml(label)}" />`;
    return `<label class="pin-icon-slot">
      <span class="pin-icon-preview">${preview}</span>
      <span class="pin-icon-meta">
        <strong>${escapeHtml(label)}</strong>
        <small>${custom ? "Custom image" : "Google Earth icon · upload to replace"}</small>
        <span class="pin-icon-actions">
          <span class="pin-icon-upload">Upload
            <input type="file" accept="image/png,image/jpeg,image/webp,image/svg+xml,image/gif" data-pin-kind="${kind}" hidden />
          </span>
          ${custom ? `<button type="button" class="mini-toggle" data-pin-clear="${kind}">Clear</button>` : ""}
        </span>
      </span>
    </label>`;
  }).join("");

  for (const input of pinIconPack.querySelectorAll("input[data-pin-kind]")) {
    input.addEventListener("change", async () => {
      const file = input.files?.[0];
      input.value = "";
      if (!file) return;
      await uploadPinIcon(input.getAttribute("data-pin-kind"), file);
    });
  }
  for (const btn of pinIconPack.querySelectorAll("button[data-pin-clear]")) {
    btn.addEventListener("click", async (event) => {
      event.preventDefault();
      event.stopPropagation();
      await clearPinIcon(btn.getAttribute("data-pin-clear"));
    });
  }
}

async function uploadPinIcon(kind, file) {
  const rallyId = routeRallyId();
  if (!rallyId) return;
  routeStatus.textContent = `Saving ${kind} image…`;
  try {
    const contentBase64 = await fileToBase64(file);
    const res = await fetch(`/api/rallies/${encodeURIComponent(rallyId)}/pin-icons`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        kind,
        filename: file.name,
        mime: file.type,
        contentBase64,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Could not save image");
    pinIcons = data.pinIcons || pinIcons;
    routeStatus.textContent = `${kind.toUpperCase()} image saved. Matching KMZ placemarks use it on the map.`;
    renderPinIconSlots();
    await refreshSections();
  } catch (err) {
    routeStatus.textContent = err.message || "Could not save image";
  }
}

async function clearPinIcon(kind) {
  const rallyId = routeRallyId();
  if (!rallyId) return;
  const res = await fetch(`/api/rallies/${encodeURIComponent(rallyId)}/pin-icons/${encodeURIComponent(kind)}`, {
    method: "DELETE",
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    routeStatus.textContent = data.error || "Could not clear image";
    return;
  }
  pinIcons = data.pinIcons || {};
  routeStatus.textContent = `${kind.toUpperCase()} image cleared.`;
  renderPinIconSlots();
  await refreshSections();
}

function renderRouteLayers(sections) {
  const seen = new Set();
  const bounds = [];
  for (const section of sections) {
    if (!section.coordinates?.length) continue;
    seen.add(section.id);
    const latlngs = section.coordinates.map((p) => [p.lat, p.lon]);
    latlngs.forEach((ll) => bounds.push(ll));
    const existing = routeLayers.get(section.id);
    if (isKmzPin(section)) {
      const latlng = latlngs[0];
      const isPinMarker =
        existing && typeof existing.getLatLng === "function" && typeof existing.getLatLngs !== "function";
      if (isPinMarker) {
        existing.setLatLng(latlng);
        existing.setIcon?.(kmzLeafletIcon(section));
        bindKmzLabel(existing, section);
        existing.setPopupContent?.(`<strong>${escapeHtml(section.name)}</strong>`);
      } else {
        if (existing) {
          map.removeLayer(existing);
          routeLayers.delete(section.id);
        }
        const marker = bindKmzLabel(
          L.marker(latlng, {
            icon: kmzLeafletIcon(section),
            zIndexOffset: -200,
            keyboard: false,
          }).bindPopup(`<strong>${escapeHtml(section.name)}</strong>`),
          section
        ).addTo(map);
        routeLayers.set(section.id, marker);
      }
      continue;
    }
    // Blue = road, red = stage (same as KMZ convention)
    const color = section.type === "stage" ? "#ff3b30" : "#3d7dff";
    const weight = section.type === "stage" ? 5 : 3;
    if (existing && existing.setLatLngs) {
      existing.setLatLngs(latlngs);
      existing.setStyle?.({ color, weight });
    } else {
      if (existing) {
        map.removeLayer(existing);
        routeLayers.delete(section.id);
      }
      if (section.geometryType === "Polygon") {
        routeLayers.set(
          section.id,
          L.polygon(latlngs, { color, weight: 2, fillOpacity: 0.15 }).addTo(map)
        );
      } else {
        routeLayers.set(section.id, L.polyline(latlngs, { color, weight, opacity: 0.9 }).addTo(map));
      }
    }
  }
  for (const [id, layer] of routeLayers) {
    if (!seen.has(id)) {
      map.removeLayer(layer);
      routeLayers.delete(id);
    }
  }
  if (!fittedRouteOnce && bounds.length) {
    map.fitBounds(bounds, { padding: [40, 40], maxZoom: 13 });
    fittedRouteOnce = true;
  }
}

let listCars = [];
let listHistory = false;
let carListBound = false;

function carHasTrail(car) {
  return (car.trailCount || 0) > 1 || (Array.isArray(car.trail) && car.trail.length > 1);
}

function carStateLabel(car) {
  const held = Boolean(car.reconnectRequested);
  if (car.live) return held ? "LIVE · LAST GPS" : "LIVE";
  if (car.tracking) return "NO SIGNAL · LAST GPS";
  return "STOPPED";
}

function carStatusHtml(car) {
  const speed = car.last?.speed == null ? "—" : `${Math.round(car.last.speed * 3.6)} km/h`;
  const crew = car.crewStatus?.status;
  const crewLabel = crew === "sos" ? "RED SOS" : crew === "ok" ? "GREEN OK" : "";
  const flagLabel =
    car.flagStatus === "red"
      ? car.flagAcked
        ? ' · <span class="flag-acked">RED FLAG ACKED</span>'
        : ' · <span class="flag-waiting">RED FLAG WAITING</span>'
      : "";
  const motionLabel =
    carMotion(car) === "sos" ? "SOS" : carMotion(car) === "moving" ? "MOVING" : "STOPPED";
  return `${carStateLabel(car)} · ${motionLabel} · ${speed} · ${ageLabel(car.last?.ts)}${
    crewLabel ? ` · ${crewLabel}` : ""
  }${flagLabel}`;
}

function ensureCarRow(list, car) {
  const id = String(car.id);
  let row = list.querySelector(`li.car-row[data-id="${CSS.escape(id)}"]`);
  if (row) return row;
  row = document.createElement("li");
  row.className = "car-row";
  row.dataset.id = id;
  row.innerHTML = `<span class="dot"></span>
    <div>
      <strong></strong>
      <small class="car-status"></small>
      <small class="section-line"></small>
      <div class="car-actions">
        <button type="button" class="mini-toggle" data-route="${escapeHtml(id)}">Show route</button>
        <button type="button" class="mini-toggle" data-times="${escapeHtml(id)}" hidden>Times</button>
        <a class="mini-toggle gpx-link" download hidden>GPX</a>
        <button type="button" class="mini-toggle" data-refresh="${escapeHtml(id)}" hidden>Refresh</button>
      </div>
    </div>`;
  list.appendChild(row);
  return row;
}

function updateCarRow(row, car, history) {
  const hasTrail = carHasTrail(car);
  const showing = visibleTrails.has(car.id);
  const color = markerColor(car);
  const dot = row.querySelector(".dot");
  const title = row.querySelector("strong");
  const status = row.querySelector(".car-status");
  const section = row.querySelector(".section-line");
  const routeBtn = row.querySelector("button[data-route]");
  let timesBtn = row.querySelector("button[data-times]");
  const gpx = row.querySelector(".gpx-link");
  const refreshBtn = row.querySelector("button[data-refresh]");
  if (!timesBtn) {
    const actions = row.querySelector(".car-actions");
    if (actions) {
      timesBtn = document.createElement("button");
      timesBtn.type = "button";
      timesBtn.className = "mini-toggle";
      timesBtn.setAttribute("data-times", String(car.id));
      timesBtn.hidden = true;
      timesBtn.textContent = "Times";
      if (routeBtn?.nextSibling) actions.insertBefore(timesBtn, routeBtn.nextSibling);
      else actions.appendChild(timesBtn);
    }
  }
  if (dot) dot.style.background = color;
  if (title) title.textContent = `#${car.carNumber} ${car.driverName}`;
  if (status) status.innerHTML = carStatusHtml(car);
  if (section) section.textContent = car.section?.label || "Off route";
  if (routeBtn) {
    routeBtn.disabled = !hasTrail;
    routeBtn.classList.toggle("active", showing);
    routeBtn.textContent = showing ? "Hide route" : "Show route";
  }
  if (timesBtn) {
    const showingTimes = visibleTrailTimes.has(car.id);
    timesBtn.hidden = !hasTrail;
    timesBtn.disabled = !hasTrail;
    timesBtn.classList.toggle("active", showingTimes);
    timesBtn.textContent = showingTimes ? "Hide times" : "Times";
  }
  if (gpx) {
    const showGpx = hasTrail && !history;
    gpx.hidden = !showGpx;
    if (showGpx) gpx.href = `/api/cars/${encodeURIComponent(car.id)}/track.gpx`;
  }
  if (refreshBtn) {
    const showRefresh = Boolean(car.tracking) && !history;
    refreshBtn.hidden = !showRefresh;
    if (showRefresh && !refreshBtn.disabled) refreshBtn.textContent = "Refresh";
  }
}

function bindCarList() {
  const list = document.getElementById("carList");
  if (!list || carListBound) return;
  carListBound = true;
  list.addEventListener("click", async (event) => {
    const routeBtn = event.target.closest("button[data-route]");
    if (routeBtn && list.contains(routeBtn)) {
      event.stopPropagation();
      if (routeBtn.disabled) return;
      const id = routeBtn.getAttribute("data-route");
      try {
        if (visibleTrails.has(id)) hideCarTrail(id);
        else if (listHistory) {
          visibleTrails.add(id);
          const car = listCars.find((c) => c.id === id);
          if (car) drawCarTrail(car, { fit: true });
        } else {
          await showCarTrail(id, { fit: true });
        }
      } catch (err) {
        routeBtn.textContent = err.message || "Route failed";
        return;
      }
      renderList(listCars, { history: listHistory });
      return;
    }

    const timesBtn = event.target.closest("button[data-times]");
    if (timesBtn && list.contains(timesBtn)) {
      event.stopPropagation();
      if (timesBtn.disabled) return;
      const id = timesBtn.getAttribute("data-times");
      try {
        if (visibleTrailTimes.has(id)) hideTrailTimes(id);
        else await showTrailTimes(id);
      } catch (err) {
        timesBtn.textContent = err.message || "Times failed";
        return;
      }
      renderList(listCars, { history: listHistory });
      return;
    }

    const refreshBtn = event.target.closest("button[data-refresh]");
    if (refreshBtn && list.contains(refreshBtn)) {
      event.stopPropagation();
      const id = refreshBtn.getAttribute("data-refresh");
      refreshBtn.disabled = true;
      refreshBtn.textContent = "Sending…";
      try {
        const res = await fetch(`/api/cars/${encodeURIComponent(id)}/refresh`, { method: "POST" });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || "Refresh failed");
        refreshBtn.textContent = "Refresh sent";
        const car = latestCars.find((c) => c.id === id);
        if (car) car.reconnectRequested = true;
        await refresh();
        const updated = latestCars.find((c) => c.id === id);
        if (updated?.last) {
          map.flyTo([updated.last.lat, updated.last.lon], 14);
          markers.get(id)?.openPopup();
        }
      } catch (err) {
        refreshBtn.disabled = false;
        refreshBtn.textContent = err.message || "Failed";
      } finally {
        refreshBtn.disabled = false;
      }
      return;
    }

    if (event.target.closest("a, button")) return;
    const row = event.target.closest("li[data-id]");
    if (!row || !list.contains(row)) return;
    const car = listCars.find((c) => c.id === row.dataset.id);
    if (!car?.last) return;
    map.flyTo([car.last.lat, car.last.lon], 14);
    markers.get(car.id)?.openPopup();
  });
}

function renderList(cars, { history = false } = {}) {
  const list = document.getElementById("carList");
  if (!list) return;
  bindCarList();
  listCars = Array.isArray(cars) ? cars : [];
  listHistory = Boolean(history);
  if (!listCars.length) {
    list.innerHTML = '<li class="empty">Waiting for drivers to start tracking…</li>';
    return;
  }
  list.querySelector("li.empty")?.remove();
  const seen = new Set();
  for (const car of listCars) {
    seen.add(String(car.id));
    updateCarRow(ensureCarRow(list, car), car, listHistory);
  }
  for (const row of [...list.querySelectorAll("li.car-row[data-id]")]) {
    if (!seen.has(row.dataset.id)) row.remove();
  }
}

function hideTrailTimes(id) {
  visibleTrailTimes.delete(id);
  const layer = trailTimeLayers.get(id);
  if (layer) {
    layer.eachLayer((child) => {
      child.closeTooltip?.();
      child.unbindTooltip?.();
    });
    map.removeLayer(layer);
    trailTimeLayers.delete(id);
  }
}

function hideCarTrail(id) {
  visibleTrails.delete(id);
  hideTrailTimes(id);
  const layer = trailLayers.get(id);
  if (layer) {
    map.removeLayer(layer);
    trailLayers.delete(id);
  }
}

function toRad(d) {
  return (d * Math.PI) / 180;
}

function trailHaversineMeters(a, b) {
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.min(1, Math.sqrt(h)));
}

function trailLocalXY(lat, lon, refLat) {
  return {
    x: toRad(lon) * Math.cos(toRad(refLat)) * 6371000,
    y: toRad(lat) * 6371000,
  };
}

function trailDistToSegmentMeters(p, a, b) {
  const P = trailLocalXY(p.lat, p.lon, p.lat);
  const A = trailLocalXY(a.lat, a.lon, p.lat);
  const B = trailLocalXY(b.lat, b.lon, p.lat);
  const abx = B.x - A.x;
  const aby = B.y - A.y;
  const apx = P.x - A.x;
  const apy = P.y - A.y;
  const ab2 = abx * abx + aby * aby;
  if (ab2 < 1e-6) return trailHaversineMeters(p, a);
  let t = (apx * abx + apy * aby) / ab2;
  t = Math.max(0, Math.min(1, t));
  return trailHaversineMeters(p, {
    lat: a.lat + (b.lat - a.lat) * t,
    lon: a.lon + (b.lon - a.lon) * t,
  });
}

function trailDistanceToLineMeters(point, coords) {
  if (!coords || coords.length < 2) return Infinity;
  let min = Infinity;
  for (let i = 0; i < coords.length - 1; i++) {
    const d = trailDistToSegmentMeters(point, coords[i], coords[i + 1]);
    if (d < min) min = d;
  }
  return min;
}

function trailProgressAlongPath(point, coords, maxDistM = 120) {
  if (!point || !coords || coords.length < 2) return null;
  const segLens = [];
  let total = 0;
  for (let i = 0; i < coords.length - 1; i++) {
    const len = trailHaversineMeters(coords[i], coords[i + 1]);
    segLens.push(len);
    total += len;
  }
  if (total < 1) return null;
  let bestDist = Infinity;
  let bestAlong = 0;
  let alongBase = 0;
  for (let i = 0; i < coords.length - 1; i++) {
    const a = coords[i];
    const b = coords[i + 1];
    const P = trailLocalXY(point.lat, point.lon, point.lat);
    const A = trailLocalXY(a.lat, a.lon, point.lat);
    const B = trailLocalXY(b.lat, b.lon, point.lat);
    const abx = B.x - A.x;
    const aby = B.y - A.y;
    const ab2 = abx * abx + aby * aby;
    let t = 0;
    if (ab2 >= 1e-6) {
      t = Math.max(0, Math.min(1, ((P.x - A.x) * abx + (P.y - A.y) * aby) / ab2));
    }
    const closest = {
      lat: a.lat + (b.lat - a.lat) * t,
      lon: a.lon + (b.lon - a.lon) * t,
    };
    const dist = trailHaversineMeters(point, closest);
    if (dist < bestDist) {
      bestDist = dist;
      bestAlong = alongBase + segLens[i] * t;
    }
    alongBase += segLens[i];
  }
  if (bestDist > maxDistM) return null;
  return { fraction: bestAlong / total, nearestDistM: bestDist };
}

function rallyStages() {
  return (allSections || []).filter(
    (section) =>
      section &&
      section.type === "stage" &&
      section.active !== false &&
      !section.synthetic &&
      section.geometryType !== "Polygon" &&
      Array.isArray(section.coordinates) &&
      section.coordinates.length >= 2
  );
}

function stageForTrailPoint(point) {
  let best = null;
  let bestDist = Infinity;
  for (const stage of rallyStages()) {
    const dist = trailDistanceToLineMeters(point, stage.coordinates);
    if (dist <= STAGE_MATCH_M && dist < bestDist) {
      best = stage;
      bestDist = dist;
    }
  }
  return best;
}

function officialTrailMs(ts) {
  const t = Number(ts);
  if (!Number.isFinite(t)) return null;
  return t + (officialTimeSynced ? officialTimeCorrectionMs : 0);
}

function formatTrailTime(ts, { tenths = false } = {}) {
  const ms = officialTrailMs(ts);
  if (ms == null) return "—";
  const clock = formatOfficialHms(ms);
  if (!tenths) return clock;
  const tenth = Math.floor((((ms % 1000) + 1000) % 1000) / 100);
  return `${clock}.${tenth}`;
}

function closestApproachOnSegment(a, b, target) {
  const P = trailLocalXY(target.lat, target.lon, target.lat);
  const A = trailLocalXY(a.lat, a.lon, target.lat);
  const B = trailLocalXY(b.lat, b.lon, target.lat);
  const abx = B.x - A.x;
  const aby = B.y - A.y;
  const ab2 = abx * abx + aby * aby;
  let t = 0;
  if (ab2 >= 1e-6) {
    t = Math.max(0, Math.min(1, ((P.x - A.x) * abx + (P.y - A.y) * aby) / ab2));
  }
  const point = {
    lat: a.lat + (b.lat - a.lat) * t,
    lon: a.lon + (b.lon - a.lon) * t,
  };
  const tsA = Number(a.ts);
  const tsB = Number(b.ts);
  const ts =
    Number.isFinite(tsA) && Number.isFinite(tsB) ? tsA + (tsB - tsA) * t : tsB || tsA;
  return { t, point, dist: trailHaversineMeters(point, target), ts };
}

function findStageFinishPasses(trail) {
  const passes = [];
  for (const stage of rallyStages()) {
    const coords = stage.coordinates;
    const finish = coords[coords.length - 1];
    let best = null;
    let lastOnStage = null;
    for (let i = 0; i < trail.length; i++) {
      const point = trail[i];
      const progress = trailProgressAlongPath(point, coords, 120);
      if (progress) lastOnStage = { point, progress, index: i };
      if (i === 0) continue;
      const prev = trail[i - 1];
      const prevProgress = trailProgressAlongPath(prev, coords, 120);
      const maxFrac = Math.max(progress?.fraction || 0, prevProgress?.fraction || 0);
      if (maxFrac < FINISH_PROGRESS_MIN) continue;
      const hit = closestApproachOnSegment(prev, point, finish);
      if (hit.dist > FINISH_PASS_RADIUS_M) continue;
      if (!best || hit.dist < best.dist) {
        best = {
          stage,
          finish,
          dist: hit.dist,
          ts: hit.ts,
          lat: finish.lat,
          lon: finish.lon,
        };
      }
    }
    if (!best && lastOnStage && lastOnStage.progress.fraction >= 0.92) {
      const dist = trailHaversineMeters(lastOnStage.point, finish);
      if (dist <= 90) {
        best = {
          stage,
          finish,
          dist,
          ts: lastOnStage.point.ts,
          lat: finish.lat,
          lon: finish.lon,
        };
      }
    }
    if (best && Number.isFinite(Number(best.ts))) passes.push(best);
  }
  return passes;
}

function drawTrailTimes(car) {
  const id = car.id;
  hideTrailTimes(id);
  visibleTrailTimes.add(id);
  const trail = Array.isArray(car.trail) ? car.trail : [];
  if (trail.length < 2) return;
  const group = L.layerGroup();
  const color = markerColor(car) || car.color || "#3d7dff";
  let lastMarkTs = null;
  let lastStageId = null;
  for (const point of trail) {
    const ts = Number(point.ts);
    if (!Number.isFinite(ts)) continue;
    const stage = stageForTrailPoint(point);
    if (!stage) {
      lastStageId = null;
      lastMarkTs = null;
      continue;
    }
    const entered = stage.id !== lastStageId;
    const due = lastMarkTs == null || ts - lastMarkTs >= STAGE_TIME_MARK_MS;
    if (!entered && !due) continue;
    lastStageId = stage.id;
    lastMarkTs = ts;
    const label = formatTrailTime(ts);
    L.circleMarker([point.lat, point.lon], {
      radius: 4,
      color: "#10110f",
      weight: 1,
      fillColor: color,
      fillOpacity: 0.95,
    })
      .bindTooltip(label, {
        permanent: true,
        direction: "top",
        offset: [0, -6],
        className: "trail-time-tip",
      })
      .addTo(group);
  }
  for (const pass of findStageFinishPasses(trail)) {
    const stageName = pass.stage.label || pass.stage.name || "Stage";
    const label = `FINISH ${formatTrailTime(pass.ts, { tenths: true })}`;
    L.circleMarker([pass.lat, pass.lon], {
      radius: 8,
      color: "#10110f",
      weight: 2,
      fillColor: "#ffc14a",
      fillOpacity: 1,
    })
      .bindTooltip(`${escapeHtml(stageName)}<br>${label}`, {
        permanent: true,
        direction: "right",
        offset: [8, 0],
        className: "trail-finish-tip",
      })
      .addTo(group);
  }
  if (!group.getLayers().length) {
    visibleTrailTimes.delete(id);
    return;
  }
  group.addTo(map);
  trailTimeLayers.set(id, group);
}

async function loadCarTrail(id) {
  if (listHistory) {
    const car = listCars.find((c) => c.id === id);
    if (!car) throw new Error("Car not found");
    return car;
  }
  const res = await fetch(`/api/cars/${encodeURIComponent(id)}`);
  const car = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(car.error || "Could not load car route");
  return car;
}

async function showTrailTimes(id) {
  if (!rallyStages().length) await refreshSections();
  const car = await loadCarTrail(id);
  if (!visibleTrails.has(id)) {
    visibleTrails.add(id);
    drawCarTrail(car, { fit: true });
    if (!trailLayers.has(id)) {
      visibleTrails.delete(id);
      throw new Error("No route points yet");
    }
  }
  drawTrailTimes(car);
  if (!trailTimeLayers.has(id)) {
    visibleTrailTimes.delete(id);
    throw new Error("No stage times yet");
  }
}

function drawCarTrail(car, { fit = false } = {}) {
  const trail = Array.isArray(car.trail) ? car.trail : [];
  if (trail.length < 2) return;
  const latlngs = trail.map((p) => [p.lat, p.lon]);
  const color = markerColor(car) || car.color || "#3d7dff";
  if (trailLayers.has(car.id)) {
    trailLayers.get(car.id).setLatLngs(latlngs).setStyle({ color });
  } else {
    trailLayers.set(
      car.id,
      L.polyline(latlngs, { color, weight: 4, opacity: 0.85 }).addTo(map)
    );
  }
  if (fit) {
    map.fitBounds(trailLayers.get(car.id).getBounds(), { padding: [40, 40], maxZoom: 15 });
  }
  if (visibleTrailTimes.has(car.id)) drawTrailTimes(car);
}

async function showCarTrail(id, { fit = false } = {}) {
  const res = await fetch(`/api/cars/${encodeURIComponent(id)}`);
  const car = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(car.error || "Could not load car route");
  visibleTrails.add(id);
  drawCarTrail(car, { fit });
  if (!trailLayers.has(id)) {
    visibleTrails.delete(id);
    throw new Error("No route points yet");
  }
}

async function refreshVisibleTrails() {
  for (const id of [...visibleTrails]) {
    try {
      await showCarTrail(id);
    } catch {
      /* keep last drawn path */
    }
  }
}

function renderMap(cars) {
  const seen = new Set();
  const bounds = [];

  for (const car of cars) {
    if (!car.last) continue;
    let lat = Number(car.last.lat);
    let lon = Number(car.last.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const ts = Number(car.last.ts) || 0;
    seen.add(car.id);

    const color = markerColor(car);
    const html = `<div class="leaflet-marker-num" style="background:${color}">${escapeHtml(
      car.carNumber
    )}</div>`;
    const icon = L.divIcon({ className: "", html, iconSize: [36, 36], iconAnchor: [18, 18] });

    if (markers.has(car.id)) {
      const marker = markers.get(car.id);
      const prev = marker.getLatLng();
      const prevTs = Number(marker._rallyTs) || 0;
      // Skip only clearly-stale or sub-3m stopped wobble — never hold a real move.
      if (ts && prevTs && ts + 300 < prevTs) {
        lat = prev.lat;
        lon = prev.lng;
      } else if (prev && map) {
        const distM = map.distance(prev, L.latLng(lat, lon));
        const speed = Number(car.last.speed);
        const glide = Number(car.last.glide);
        const moving =
          (Number.isFinite(speed) && speed > 0.5) ||
          (Number.isFinite(glide) && glide > 0.5);
        if (!moving && distM < 3) {
          lat = prev.lat;
          lon = prev.lng;
          if (ts > prevTs) marker._rallyTs = ts;
        } else {
          marker._rallyTs = ts || prevTs;
        }
      } else if (ts) {
        marker._rallyTs = ts;
      }
      marker.setLatLng([lat, lon]).setIcon(icon);
      marker.setPopupContent(popupHtml(car));
    } else {
      const marker = L.marker([lat, lon], {
        icon,
        title: `#${car.carNumber}`,
      }).addTo(map);
      marker._rallyTs = ts;
      marker.bindPopup(popupHtml(car), { closeButton: true, offset: [0, -8] });
      markers.set(car.id, marker);
    }
    bounds.push([lat, lon]);
  }

  for (const [id, marker] of markers) {
    if (!seen.has(id)) {
      map.removeLayer(marker);
      markers.delete(id);
    }
  }

  if (bounds.length) {
    if (!fittedOnce) {
      map.fitBounds(bounds, { padding: [40, 40], maxZoom: 14 });
      fittedOnce = true;
    }
  } else {
    // Allow the next car that appears to re-center the map.
    fittedOnce = false;
  }
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

async function ensureControlAuth() {
  const res = await fetch("/api/me");
  if (res.status === 401) {
    location.replace("/control-login.html");
    return false;
  }
  const data = await res.json().catch(() => ({}));
  if (data.mustChangePassword) {
    location.replace("/control-login.html?change=1");
    return false;
  }
  earthToken = data.earthToken || "";
  return true;
}

document.getElementById("logoutBtn")?.addEventListener("click", async () => {
  await fetch("/api/logout", { method: "POST" });
  location.replace("/control-login.html");
});

routeTabs?.addEventListener("click", (event) => {
  const btn = event.target.closest("[data-route-tab]");
  if (!btn || !routeTabs.contains(btn)) return;
  const tab = btn.getAttribute("data-route-tab");
  if (!ROUTE_TABS.includes(tab) || tab === selectedRouteTab) return;
  persistRouteTab(tab);
  renderSections(allSections);
});
updateRouteTabs(allSections);

function resizeMap() {
  if (!map) return;
  map.invalidateSize({ animate: false });
}

function scheduleMapResize() {
  resizeMap();
  requestAnimationFrame(resizeMap);
  setTimeout(resizeMap, 0);
  setTimeout(resizeMap, 200);
}

function showJoinCodeIssued(row) {
  const box = document.getElementById("joinCodeIssued");
  if (!box) return;
  if (!row?.code) {
    box.hidden = true;
    box.classList.add("hidden");
    box.textContent = "";
    return;
  }
  box.hidden = false;
  box.classList.remove("hidden");
  box.innerHTML = "";
  const car = document.createElement("small");
  car.textContent = `#${row.carNumber} ${row.driverName}`;
  const code = document.createElement("strong");
  code.textContent = row.code;
  const hint = document.createElement("span");
  hint.textContent = "Give this code to the driver.";
  box.append(car, code, hint);
}

async function refreshJoinCodes() {
  const list = document.getElementById("joinCodeList");
  const status = document.getElementById("joinCodeStatus");
  if (!list) return;
  try {
    const rallyId = routeRallyId();
    const form = document.getElementById("joinCodeForm");
    if (form) {
      for (const field of form.querySelectorAll("input,button")) field.disabled = !rallyId;
    }
    if (!rallyId) {
      list.innerHTML = '<li class="empty">Choose a rally in the top menu</li>';
      if (status) status.textContent = "Create or choose a rally first.";
      showJoinCodeIssued(null);
      return;
    }
    if (status && /choose a rally/i.test(status.textContent || "")) status.textContent = "";
    const res = await fetch(`/api/join-codes?rallyId=${encodeURIComponent(rallyId)}`);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Could not load join codes");
    const codes = Array.isArray(data.codes) ? data.codes : [];
    list.innerHTML = "";
    if (!codes.length) {
      const empty = document.createElement("li");
      empty.className = "empty";
      empty.textContent = "No join codes yet";
      list.appendChild(empty);
      if (status && !status.textContent) status.textContent = "No join codes yet for this rally.";
      return;
    }
    for (const row of codes) {
      const item = document.createElement("li");
      const info = document.createElement("div");
      const title = document.createElement("strong");
      title.textContent = `#${row.carNumber} ${row.driverName}`;
      const code = document.createElement("span");
      code.className = "join-code-value";
      code.textContent = row.code;
      info.append(title, code);
      const actions = document.createElement("div");
      actions.className = "join-code-actions";
      const copyBtnRow = document.createElement("button");
      copyBtnRow.type = "button";
      copyBtnRow.className = "mini-toggle";
      copyBtnRow.textContent = "Copy";
      copyBtnRow.addEventListener("click", async () => {
        try {
          await navigator.clipboard.writeText(row.code);
          copyBtnRow.textContent = "Copied";
          setTimeout(() => {
            copyBtnRow.textContent = "Copy";
          }, 1400);
        } catch {
          prompt("Copy this join code:", row.code);
        }
      });
      const againBtn = document.createElement("button");
      againBtn.type = "button";
      againBtn.className = "mini-toggle";
      againBtn.textContent = "New code";
      againBtn.addEventListener("click", async () => {
        await generateJoinCodeFor(row.carNumber, row.driverName);
      });
      const deleteBtn = document.createElement("button");
      deleteBtn.type = "button";
      deleteBtn.className = "mini-toggle";
      deleteBtn.textContent = "Delete";
      deleteBtn.addEventListener("click", async () => {
        if (!confirm(`Delete the join code for #${row.carNumber}?`)) return;
        try {
          const del = await fetch(`/api/join-codes/${encodeURIComponent(row.code)}`, { method: "DELETE" });
          const delData = await del.json().catch(() => ({}));
          if (!del.ok) throw new Error(delData.error || "Could not delete join code");
          if (status) status.textContent = `Deleted code for #${row.carNumber}.`;
          await refreshJoinCodes();
        } catch (err) {
          if (status) status.textContent = err.message;
        }
      });
      actions.append(copyBtnRow, againBtn, deleteBtn);
      item.append(info, actions);
      list.appendChild(item);
    }
    if (status && !status.textContent) status.textContent = `${codes.length} join code${codes.length === 1 ? "" : "s"} issued.`;
  } catch (err) {
    list.innerHTML = '<li class="empty">Join codes unavailable</li>';
    if (status) status.textContent = err.message;
  }
}

async function generateJoinCodeFor(carNumber, driverName) {
  const status = document.getElementById("joinCodeStatus");
  const rallyId = routeRallyId();
  if (!rallyId) {
    if (status) status.textContent = "Choose a rally first.";
    throw new Error("Choose a rally first.");
  }
  if (status) status.textContent = "Generating code…";
  try {
    const res = await fetch("/api/join-codes", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rallyId, carNumber, driverName }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Could not generate join code");
    showJoinCodeIssued(data);
    if (status) status.textContent = `Code ${data.code} issued for #${data.carNumber} ${data.driverName}.`;
    await refreshJoinCodes();
    return data;
  } catch (err) {
    if (status) status.textContent = err.message;
    throw err;
  }
}

document.getElementById("joinCodeForm")?.addEventListener("submit", async (event) => {
  event.preventDefault();
  const carNumber = document.getElementById("joinCarNumber")?.value.trim() || "";
  const driverName = document.getElementById("joinDriverName")?.value.trim() || "";
  const status = document.getElementById("joinCodeStatus");
  if (!carNumber || !driverName) {
    if (status) status.textContent = "Car number and driver name are required.";
    return;
  }
  try {
    await generateJoinCodeFor(carNumber, driverName);
    document.getElementById("joinCodeForm")?.reset();
  } catch {
    /* status already set */
  }
});

document.getElementById("rallyPicker")?.addEventListener("change", async (event) => {
  await selectRally(event.target.value);
});

for (const btn of document.querySelectorAll(".control-menu-btn")) {
  btn.addEventListener("click", () => {
    showControlPage(btn.getAttribute("data-page"));
  });
}

window.addEventListener("hashchange", () => {
  showControlPage(currentControlPage());
});

const OFFICIAL_TIME_ZONE = "Asia/Nicosia";
let officialTimeCorrectionMs = 0;
let officialTimeSynced = false;

function formatOfficialHms(ms) {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: OFFICIAL_TIME_ZONE,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(new Date(ms));
}

function renderOfficialTime() {
  const el = document.getElementById("officialTimeHq");
  if (!el) return;
  el.textContent = officialTimeSynced
    ? formatOfficialHms(Date.now() + officialTimeCorrectionMs)
    : "--:--:--";
}

async function syncOfficialTime() {
  try {
    const clientBefore = Date.now();
    const res = await fetch("/api/official-time", { cache: "no-store" });
    if (!res.ok) return;
    const data = await res.json().catch(() => ({}));
    const clientAfter = Date.now();
    const serverNow = Number(data.serverNowMs);
    const algeOffset = Number.isFinite(Number(data.algeOffsetMs)) ? Number(data.algeOffsetMs) : 0;
    if (!Number.isFinite(serverNow)) return;
    const clientMid = clientBefore + (clientAfter - clientBefore) / 2;
    officialTimeCorrectionMs = serverNow + algeOffset - clientMid;
    officialTimeSynced = true;
    renderOfficialTime();
  } catch {
    /* keep last correction */
  }
}

ensureControlAuth().then(async (ok) => {
  if (!ok) return;
  showControlPage(currentControlPage());
  renderOfficialTime();
  void syncOfficialTime();
  setInterval(renderOfficialTime, 250);
  setInterval(() => {
    void syncOfficialTime();
  }, 30000);
  await refreshRallies();
  refresh();
  refreshSections();
  refreshJoinCodes();
  scheduleMapResize();
  setInterval(refresh, 500);
  setInterval(refreshSections, 4000);
  setInterval(refreshRallies, 8000);
});

window.addEventListener("resize", resizeMap);
window.addEventListener("orientationchange", () => {
  setTimeout(resizeMap, 250);
});
window.addEventListener("load", scheduleMapResize);
document.fonts?.ready?.then(scheduleMapResize);
const mapEl = document.getElementById("map");
if (mapEl && typeof ResizeObserver !== "undefined") {
  new ResizeObserver(() => resizeMap()).observe(mapEl);
}
scheduleMapResize();
