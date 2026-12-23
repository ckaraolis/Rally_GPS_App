const crypto = require("crypto");
const { createClient } = require("@supabase/supabase-js");
const { toJoinCode, sortJoinCodes } = require("./joinCodes");

const PALETTE = [
  "#ff7a18",
  "#3dc2ff",
  "#c8f542",
  "#ff4d6d",
  "#a78bfa",
  "#ffe566",
  "#5dffc2",
  "#ff9f43",
  "#f472b6",
  "#38bdf8",
];

function hasSupabase() {
  return Boolean(
    process.env.SUPABASE_URL &&
      (process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY)
  );
}

function normalizeFlagTargets(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map((id) => String(id || "").trim()).filter(Boolean))];
}

function toCar(row) {
  if (!row) return null;
  const rawLast = row.last && typeof row.last === "object" ? { ...row.last } : null;
  const reconnectRequested =
    Number(row.reconnect_requested) || Number(rawLast?._reconnect) || null;
  if (rawLast) delete rawLast._reconnect;
  const lat = rawLast != null ? Number(rawLast.lat) : NaN;
  const lon = rawLast != null ? Number(rawLast.lon) : NaN;
  const last =
    rawLast && Number.isFinite(lat) && Number.isFinite(lon)
      ? {
          ...rawLast,
          lat,
          lon,
          heading: Number.isFinite(Number(rawLast.heading)) ? Number(rawLast.heading) : null,
          speed: Number.isFinite(Number(rawLast.speed)) ? Number(rawLast.speed) : null,
          accuracy: Number.isFinite(Number(rawLast.accuracy)) ? Number(rawLast.accuracy) : null,
          ts: Number.isFinite(Number(rawLast.ts)) ? Number(rawLast.ts) : null,
        }
      : null;
  const trail = Array.isArray(row.trail) ? row.trail : [];
  const trailCount = Number.isFinite(Number(row.trail_count))
    ? Number(row.trail_count)
    : trail.length;
  return {
    id: row.id,
    token: row.token,
    carNumber: row.car_number,
    driverName: row.driver_name,
    color: row.color,
    tracking: Boolean(row.tracking),
    last,
    trail,
    trailCount,
    section: row.section || null,
    crewStatus: row.crew_status || null,
    flagAck: row.flag_ack || null,
    reconnectRequested: reconnectRequested || null,
  };
}

function lastForRow(car) {
  const last = car.last && typeof car.last === "object" ? { ...car.last } : {};
  if (car.reconnectRequested) last._reconnect = Number(car.reconnectRequested);
  else delete last._reconnect;
  if (last.lat == null && last.lon == null && last._reconnect == null) return car.last || null;
  return last;
}

function toRow(car) {
  const trail = Array.isArray(car.trail) ? car.trail : [];
  return {
    id: car.id,
    token: car.token,
    car_number: car.carNumber,
    driver_name: car.driverName,
    color: car.color,
    tracking: Boolean(car.tracking),
    last: lastForRow(car),
    trail,
    trail_count: trail.length,
    section: car.section || null,
    crew_status: car.crewStatus || null,
    flag_ack: car.flagAck || null,
    updated_at: new Date().toISOString(),
  };
}

function missingRallyIdColumn(error) {
  const msg = String(error?.message || error || "");
  return /rally_id/i.test(msg);
}

function joinCodeSchemaError(error) {
  const msg = String(error?.message || error || "");
  if (/rally_join_codes/i.test(msg) && /does not exist|schema cache|could not find|undefined table/i.test(msg)) {
    return new Error("Run supabase/schema_join_codes.sql so race control can issue driver join codes.");
  }
  if (/rally_id/i.test(msg) && /rally_join_codes|column|schema cache|could not find/i.test(msg)) {
    return new Error("Re-run supabase/schema_join_codes.sql so each rally can keep its own join codes.");
  }
  return error;
}

function rallyRouteSchemaError(error) {
  if (missingRallyIdColumn(error)) {
    return new Error(
      "Run supabase/schema_rallies.sql so each rally can have its own KMZ (adds rally_id to rally_sections)."
    );
  }
  const msg = String(error?.message || error || "");
  if (/geometry_type|type.*check|check constraint/i.test(msg)) {
    return new Error(
      "Run supabase/schema_routes.sql so KMZ point placemarks can be stored (Point / marker)."
    );
  }
  return error;
}

function toSection(row) {
  if (!row) return null;
  const coordinates = Array.isArray(row.coordinates) ? row.coordinates : [];
  const firstPoint = coordinates[0] || null;
  return {
    id: row.id,
    name: row.name,
    type:
      row.type === "stage" || row.type === "road" || row.type === "marker"
        ? row.type
        : row.geometry_type === "Point"
          ? "marker"
          : "road",
    label: row.label,
    geometryType: row.geometry_type,
    coordinates,
    sourceFile: row.source_file || null,
    sortOrder: row.sort_order || 0,
    active: row.active !== false,
    flagStatus: row.flag_status === "red" ? "red" : "green",
    flagTs: Number(row.flag_ts) || 0,
    flagTargets: normalizeFlagTargets(row.flag_targets),
    rallyId: row.rally_id || null,
    iconKind: firstPoint?.iconKind || null,
    iconHref: firstPoint?.iconHref || null,
  };
}

function toSectionRow(section) {
  return {
    id: section.id,
    name: section.name,
    type: section.type,
    label: section.label,
    geometry_type: section.geometryType,
    coordinates: section.coordinates,
    source_file: section.sourceFile || null,
    sort_order: section.sortOrder || 0,
    active: section.active !== false,
    flag_status: section.flagStatus === "red" ? "red" : "green",
    flag_ts: Number(section.flagTs) || 0,
    flag_targets: normalizeFlagTargets(section.flagTargets),
    rally_id: section.rallyId || null,
  };
}

function toRally(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    startDate: row.start_date || null,
    endDate: row.end_date || null,
    status: row.status === "live" || row.status === "ended" ? row.status : "draft",
    snapshot: Array.isArray(row.snapshot)
      ? row.snapshot
      : Object.prototype.hasOwnProperty.call(row, "snapshot")
        ? null
        : undefined,
    pinIcons:
      row.pin_icons && typeof row.pin_icons === "object" && !Array.isArray(row.pin_icons)
        ? row.pin_icons
        : Object.prototype.hasOwnProperty.call(row, "pin_icons")
          ? {}
          : undefined,
    /** When true, map/KML show Start+Finish at each stage line ends (ALGE timing points). */
    showStageStartFinish: Object.prototype.hasOwnProperty.call(row, "show_stage_start_finish")
      ? row.show_stage_start_finish === true
      : undefined,
    driverStopSalt: Object.prototype.hasOwnProperty.call(row, "driver_stop_salt")
      ? row.driver_stop_salt || null
      : undefined,
    driverStopHash: Object.prototype.hasOwnProperty.call(row, "driver_stop_hash")
      ? row.driver_stop_hash || null
      : undefined,
    driverStopOffline: Object.prototype.hasOwnProperty.call(row, "driver_stop_offline")
      ? row.driver_stop_offline || null
      : undefined,
    carCount: Number(row.car_count) || (Array.isArray(row.snapshot) ? row.snapshot.length : 0),
    createdAt: row.created_at || null,
    updatedAt: row.updated_at || null,
  };
}

function toRallyRow(rally) {
  const row = {
    id: rally.id,
    name: rally.name,
    start_date: rally.startDate || null,
    end_date: rally.endDate || null,
    status: rally.status,
    car_count: Number(rally.carCount) || 0,
    updated_at: new Date().toISOString(),
  };
  if (rally.snapshot !== undefined) row.snapshot = rally.snapshot;
  if (rally.pinIcons !== undefined) row.pin_icons = rally.pinIcons || {};
  if (rally.showStageStartFinish !== undefined) {
    row.show_stage_start_finish = rally.showStageStartFinish === true;
  }
  if (rally.driverStopSalt !== undefined) row.driver_stop_salt = rally.driverStopSalt || null;
  if (rally.driverStopHash !== undefined) row.driver_stop_hash = rally.driverStopHash || null;
  if (rally.driverStopOffline !== undefined) row.driver_stop_offline = rally.driverStopOffline || null;
  return row;
}

function rallySummary(rally) {
  if (!rally) return null;
  const { snapshot, pinIcons, driverStopSalt, driverStopHash, driverStopOffline, ...rest } = rally;
  const icons = pinIcons && typeof pinIcons === "object" ? pinIcons : {};
  const pinIconSlots = {
    tc: Boolean(icons.tc?.data),
    start: Boolean(icons.start?.data),
    finish: Boolean(icons.finish?.data),
    stop: Boolean(icons.stop?.data),
    refuel: Boolean(icons.refuel?.data),
  };
  return {
    ...rest,
    showStageStartFinish: rally.showStageStartFinish === true,
    pinIconSlots,
    driverStopLock: Boolean(driverStopHash),
  };
}

function createMemoryStore() {
  /** @type {Map<string, object>} */
  const cars = new Map();
  /** @type {Map<string, object>} */
  const sections = new Map();

  /** @type {Map<string, object>} */
  const rallies = new Map();
  /** @type {Map<string, object>} */
  const joinCodes = new Map();
  let controlUser = null;

  return {
    mode: "memory",
    async listCars(opts = {}) {
      const includeTrail = Boolean(opts.includeTrail);
      return [...cars.values()].map((car) => {
        const trail = Array.isArray(car.trail) ? car.trail : [];
        return {
          ...car,
          trail: includeTrail ? trail : [],
          trailCount: trail.length,
        };
      });
    },
    async getCar(id) {
      return cars.get(id) || null;
    },
    async findByCarNumber(carNumber) {
      const key = carNumber.toLowerCase();
      for (const car of cars.values()) {
        if (car.carNumber.toLowerCase() === key) return car;
      }
      return null;
    },
    async saveCar(car, _opts = {}) {
      cars.set(car.id, car);
      return car;
    },
    async clearCars() {
      const count = cars.size;
      cars.clear();
      return count;
    },
    async nextColorIndex() {
      return cars.size;
    },
    async listRallies() {
      return [...rallies.values()].sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
    },
    async getRally(id) {
      return rallies.get(id) || null;
    },
    async getLiveRally() {
      return [...rallies.values()].find((r) => r.status === "live") || null;
    },
    async saveRally(rally) {
      rallies.set(rally.id, rally);
      return rally;
    },
    async deleteRally(id) {
      for (const [sectionId, section] of [...sections]) {
        if (section.rallyId === id) sections.delete(sectionId);
      }
      return rallies.delete(id);
    },
    async getControlUser(username) {
      return controlUser && controlUser.username === username ? controlUser : null;
    },
    async saveControlUser(user) {
      controlUser = user;
      return user;
    },
    async listSections(rallyId) {
      let list = [...sections.values()];
      if (rallyId) list = list.filter((section) => section.rallyId === rallyId);
      return list
        .map((section) => ({
          ...section,
          flagTargets: normalizeFlagTargets(section.flagTargets),
        }))
        .sort((a, b) => a.sortOrder - b.sortOrder);
    },
    async getSection(id) {
      const section = sections.get(id) || null;
      if (!section) return null;
      return {
        ...section,
        flagTargets: normalizeFlagTargets(section.flagTargets),
      };
    },
    async replaceSections(list, rallyId) {
      if (!rallyId) throw new Error("Select a rally first, then upload its KMZ.");
      for (const [id, section] of [...sections]) {
        if (section.rallyId === rallyId) sections.delete(id);
      }
      for (const section of list) {
        sections.set(section.id, { ...section, rallyId });
      }
      return [...sections.values()]
        .filter((section) => section.rallyId === rallyId)
        .sort((a, b) => a.sortOrder - b.sortOrder);
    },
    async clearSections(rallyId) {
      if (!rallyId) throw new Error("Select a rally first, then clear its KMZ.");
      for (const [id, section] of [...sections]) {
        if (section.rallyId === rallyId) sections.delete(id);
      }
    },
    async updateSection(id, patch) {
      const current = sections.get(id);
      if (!current) return null;
      const next = { ...current, ...patch, id, rallyId: current.rallyId };
      if (Object.prototype.hasOwnProperty.call(patch, "flagTargets")) {
        next.flagTargets = normalizeFlagTargets(patch.flagTargets);
      } else if (!Array.isArray(next.flagTargets)) {
        next.flagTargets = [];
      }
      sections.set(id, next);
      return next;
    },
    async deleteSection(id) {
      return sections.delete(id);
    },
    async listJoinCodes(rallyId) {
      let list = [...joinCodes.values()].map(toJoinCode);
      if (rallyId) list = list.filter((row) => row.rallyId === rallyId);
      return sortJoinCodes(list);
    },
    async findJoinCode(code) {
      return toJoinCode(joinCodes.get(String(code || "").toUpperCase()) || null);
    },
    async findJoinCodeByCar(carNumber, rallyId) {
      const want = String(carNumber || "").trim().toLowerCase();
      return (
        [...joinCodes.values()]
          .map(toJoinCode)
          .find((row) => row.carNumber.toLowerCase() === want && (!rallyId || row.rallyId === rallyId)) || null
      );
    },
    async saveJoinCode(row) {
      const next = toJoinCode(row);
      if (!next?.code) throw new Error("Join code is required.");
      joinCodes.set(next.code, next);
      return next;
    },
    async deleteJoinCodesForCar(carNumber, rallyId) {
      const want = String(carNumber || "").trim().toLowerCase();
      let deleted = 0;
      for (const [code, row] of [...joinCodes]) {
        if (String(row.carNumber || "").trim().toLowerCase() !== want) continue;
        if (rallyId && row.rallyId !== rallyId) continue;
        joinCodes.delete(code);
        deleted += 1;
      }
      return deleted;
    },
    async deleteJoinCodesForRally(rallyId) {
      let deleted = 0;
      for (const [code, row] of [...joinCodes]) {
        if (row.rallyId === rallyId) {
          joinCodes.delete(code);
          deleted += 1;
        }
      }
      return deleted;
    },
    async deleteJoinCode(code) {
      return joinCodes.delete(String(code || "").toUpperCase());
    },
  };
}

function createSupabaseStore() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY;
  const supabase = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const CAR_LIST_COLS =
    "id,token,car_number,driver_name,color,tracking,last,section,crew_status,flag_ack,reconnect_requested,updated_at,trail_count";

  // Keep live cars in memory so HQ reads / pings don't wait on rewriting huge trails.
  const hotCars = new Map();
  const trailFlushTimers = new Map();
  const TRAIL_FLUSH_MS = 4000;

  function rememberCar(car) {
    if (car?.id) hotCars.set(car.id, car);
    return car;
  }

  /** Prefer the GPS tip with the newer timestamp (Vercel instances can disagree). */
  function newerLast(a, b) {
    if (!a) return b || null;
    if (!b) return a;
    const ta = Number(a.ts);
    const tb = Number(b.ts);
    if (!Number.isFinite(ta)) return b;
    if (!Number.isFinite(tb)) return a;
    return tb >= ta ? b : a;
  }

  function mergeHot(car, includeTrail) {
    if (!car) return null;
    const hot = hotCars.get(car.id);
    if (!hot) {
      return includeTrail ? car : { ...car, trail: [] };
    }
    // Sync hot from DB so a Stop on another instance cannot leave this one
    // forever "tracking" / pinned on an old tip with a fresher timestamp.
    const last = newerLast(hot.last, car.last);
    if (last) hot.last = last;
    hot.tracking = Boolean(car.tracking);
    if (!car.tracking) hot.reconnectRequested = null;
    else if (car.reconnectRequested) hot.reconnectRequested = car.reconnectRequested;
    if (car.section && !hot.section) hot.section = car.section;
    if (car.crewStatus) hot.crewStatus = car.crewStatus;
    if (car.flagAck) hot.flagAck = car.flagAck;

    // Tracking always trusts DB (Stop on another instance). Live tip uses the
    // newer of hot vs DB so a fresh /api/ping on this instance is not hidden.
    if (!includeTrail) {
      return {
        ...car,
        tracking: Boolean(car.tracking),
        last,
        section: car.section || hot.section,
        crewStatus: car.crewStatus || hot.crewStatus,
        flagAck: car.flagAck || hot.flagAck,
        reconnectRequested: car.tracking
          ? car.reconnectRequested || hot.reconnectRequested
          : null,
        trailCount: car.trailCount,
        trail: [],
      };
    }
    return {
      ...car,
      tracking: Boolean(car.tracking),
      last,
      section: hot.section || car.section,
      crewStatus: hot.crewStatus || car.crewStatus,
      flagAck: hot.flagAck || car.flagAck,
      reconnectRequested: car.tracking
        ? hot.reconnectRequested || car.reconnectRequested
        : null,
      trailCount: Array.isArray(hot.trail) ? hot.trail.length : car.trailCount,
      trail: Array.isArray(hot.trail) ? hot.trail : car.trail || [],
    };
  }

  function lastFromDbRow(rawLast) {
    if (!rawLast || typeof rawLast !== "object") return null;
    return toCar({
      id: "_",
      token: "_",
      car_number: "_",
      driver_name: "_",
      color: "#000",
      tracking: false,
      last: rawLast,
      trail: [],
    })?.last || null;
  }

  async function persistCarLight(car, opts = {}) {
    const trailLen = Array.isArray(car.trail) ? car.trail.length : 0;
    const patch = {
      tracking: Boolean(car.tracking),
      trail_count: trailLen,
      section: car.section || null,
      crew_status: car.crewStatus || null,
      flag_ack: car.flagAck || null,
      updated_at: new Date().toISOString(),
    };
    // Trail-only catch-up must not rewrite last — on Vercel another instance may
    // hold a fresher live tip, and writing stale hot.last yanked the HQ pin back.
    if (!opts.skipLast) {
      patch.last = lastForRow(car);
    }
    let { error } = await supabase.from("rally_cars").update(patch).eq("id", car.id);
    if (error && /trail_count/i.test(error.message || "")) {
      delete patch.trail_count;
      ({ error } = await supabase.from("rally_cars").update(patch).eq("id", car.id));
    }
    if (error) throw error;
  }

  async function persistCarFull(car) {
    // Never let a deferred trail upsert clobber a newer live tip from another instance.
    const { data: existing } = await supabase
      .from("rally_cars")
      .select("last")
      .eq("id", car.id)
      .maybeSingle();
    if (existing?.last) {
      car.last = newerLast(car.last, lastFromDbRow(existing.last));
    }
    const row = toRow(car);
    let { error } = await supabase.from("rally_cars").upsert(row, {
      onConflict: "id",
    });
    if (error && /trail_count/i.test(error.message || "")) {
      delete row.trail_count;
      ({ error } = await supabase.from("rally_cars").upsert(row, { onConflict: "id" }));
    }
    if (error) throw error;
  }

  function scheduleTrailFlush(carId) {
    if (!carId || trailFlushTimers.has(carId)) return;
    const timer = setTimeout(async () => {
      trailFlushTimers.delete(carId);
      const car = hotCars.get(carId);
      if (!car) return;
      try {
        await persistCarFull(car);
      } catch (err) {
        console.error("trail flush failed", carId, err.message || err);
      }
    }, TRAIL_FLUSH_MS);
    if (typeof timer.unref === "function") timer.unref();
    trailFlushTimers.set(carId, timer);
  }

  return {
    mode: "supabase",
    async listCars(opts = {}) {
      const includeTrail = Boolean(opts.includeTrail);
      if (includeTrail) {
        const { data, error } = await supabase.from("rally_cars").select("*");
        if (error) throw error;
        return (data || []).map((row) => {
          const car = toCar(row);
          const hot = hotCars.get(car.id);
          if (!hot) rememberCar(car);
          return mergeHot(car, true);
        });
      }
      // Keep HQ/map polls light — full trails made /api/cars too large to load.
      let result = await supabase.from("rally_cars").select(CAR_LIST_COLS);
      if (result.error && /trail_count/i.test(result.error.message || "")) {
        result = await supabase
          .from("rally_cars")
          .select(
            "id,token,car_number,driver_name,color,tracking,last,section,crew_status,flag_ack,reconnect_requested,updated_at"
          );
      }
      if (result.error) throw result.error;
      return (result.data || []).map((row) => mergeHot(toCar({ ...row, trail: [] }), false));
    },
    async getCar(id) {
      const hot = hotCars.get(id);
      if (hot) {
        // Refresh tracking + last from DB. Trail-only batches on a cold instance
        // used to keep a stale hot.last and then light-save it over a fresher tip.
        const { data, error } = await supabase
          .from("rally_cars")
          .select("tracking,last")
          .eq("id", id)
          .maybeSingle();
        if (!error && data) {
          hot.tracking = Boolean(data.tracking);
          if (!hot.tracking) hot.reconnectRequested = null;
          hot.last = newerLast(hot.last, lastFromDbRow(data.last));
        }
        const hotTrailLen = Array.isArray(hot.trail) ? hot.trail.length : 0;
        if (hotTrailLen < 2) {
          const trailResult = await supabase
            .from("rally_cars")
            .select("trail,trail_count")
            .eq("id", id)
            .maybeSingle();
          const dbTrail = Array.isArray(trailResult.data?.trail) ? trailResult.data.trail : [];
          if (dbTrail.length > hotTrailLen) {
            hot.trail = dbTrail;
            hot.trailCount = dbTrail.length;
          }
        }
        return hot;
      }
      const { data, error } = await supabase
        .from("rally_cars")
        .select("*")
        .eq("id", id)
        .maybeSingle();
      if (error) throw error;
      return rememberCar(toCar(data));
    },
    async findByCarNumber(carNumber) {
      const { data, error } = await supabase
        .from("rally_cars")
        .select("*")
        .ilike("car_number", carNumber)
        .maybeSingle();
      if (error) throw error;
      const car = toCar(data);
      if (!car) return null;
      return hotCars.get(car.id) || rememberCar(car);
    },
    async saveCar(car, opts = {}) {
      rememberCar(car);
      if (opts.light) {
        // Live GPS path: write last/section now; defer huge trail rewrite.
        // trailOnly catch-up passes skipLast so it cannot yank the HQ pin.
        await persistCarLight(car, { skipLast: Boolean(opts.skipLast) });
        scheduleTrailFlush(car.id);
        return car;
      }
      const timer = trailFlushTimers.get(car.id);
      if (timer) {
        clearTimeout(timer);
        trailFlushTimers.delete(car.id);
      }
      await persistCarFull(car);
      return car;
    },
    async clearCars() {
      for (const timer of trailFlushTimers.values()) clearTimeout(timer);
      trailFlushTimers.clear();
      hotCars.clear();
      const { data, error: countError } = await supabase.from("rally_cars").select("id");
      if (countError) throw countError;
      const count = (data || []).length;
      const { error } = await supabase
        .from("rally_cars")
        .delete()
        .neq("id", "00000000-0000-0000-0000-000000000000");
      if (error) throw error;
      return count;
    },
    async nextColorIndex() {
      const { count, error } = await supabase
        .from("rally_cars")
        .select("*", { count: "exact", head: true });
      if (error) throw error;
      return count || 0;
    },
    async listSections(rallyId) {
      let query = supabase.from("rally_sections").select("*").order("sort_order", { ascending: true });
      if (rallyId) query = query.eq("rally_id", rallyId);
      const { data, error } = await query;
      if (error) throw rallyRouteSchemaError(error);
      return (data || []).map(toSection);
    },
    async getSection(id) {
      const { data, error } = await supabase
        .from("rally_sections")
        .select("*")
        .eq("id", id)
        .maybeSingle();
      if (error) throw error;
      return toSection(data);
    },
    async replaceSections(list, rallyId) {
      if (!rallyId) throw new Error("Select a rally first, then upload its KMZ.");
      const { error: delError } = await supabase.from("rally_sections").delete().eq("rally_id", rallyId);
      if (delError) throw rallyRouteSchemaError(delError);
      if (!list.length) return [];
      const { data, error } = await supabase
        .from("rally_sections")
        .insert(list.map((section) => toSectionRow({ ...section, rallyId })))
        .select("*");
      if (error) throw rallyRouteSchemaError(error);
      return (data || []).map(toSection);
    },
    async clearSections(rallyId) {
      if (!rallyId) throw new Error("Select a rally first, then clear its KMZ.");
      const { error } = await supabase.from("rally_sections").delete().eq("rally_id", rallyId);
      if (error) throw rallyRouteSchemaError(error);
    },
    async updateSection(id, patch) {
      const rowPatch = {};
      if (patch.name != null) rowPatch.name = patch.name;
      if (patch.type != null) rowPatch.type = patch.type;
      if (patch.label != null) rowPatch.label = patch.label;
      if (patch.active != null) rowPatch.active = patch.active;
      if (patch.sortOrder != null) rowPatch.sort_order = patch.sortOrder;
      if (patch.flagStatus != null) rowPatch.flag_status = patch.flagStatus;
      if (patch.flagTs != null) rowPatch.flag_ts = patch.flagTs;
      if (Object.prototype.hasOwnProperty.call(patch, "flagTargets")) {
        rowPatch.flag_targets = normalizeFlagTargets(patch.flagTargets);
      }
      const { data, error } = await supabase
        .from("rally_sections")
        .update(rowPatch)
        .eq("id", id)
        .select("*")
        .maybeSingle();
      if (error) {
        if (rowPatch.flag_targets !== undefined && /flag_targets/i.test(error.message || "")) {
          throw new Error(
            "Run supabase/schema_routes.sql so selective red-flag targets can be stored (adds flag_targets)."
          );
        }
        throw error;
      }
      return toSection(data);
    },
    async deleteSection(id) {
      const { error } = await supabase.from("rally_sections").delete().eq("id", id);
      if (error) throw error;
      return true;
    },
    async listRallies() {
      const base = "id,name,start_date,end_date,status,car_count,created_at,updated_at";
      let result = await supabase
        .from("rally_events")
        .select(`${base},driver_stop_hash`)
        .order("created_at", { ascending: false });
      if (result.error && /driver_stop_hash/i.test(result.error.message || "")) {
        result = await supabase.from("rally_events").select(base).order("created_at", { ascending: false });
      }
      if (result.error) throw result.error;
      return (result.data || []).map(toRally);
    },
    async getRally(id) {
      const { data, error } = await supabase
        .from("rally_events")
        .select("*")
        .eq("id", id)
        .maybeSingle();
      if (error) throw error;
      return toRally(data);
    },
    async getLiveRally() {
      const base = "id,name,start_date,end_date,status,car_count,created_at,updated_at";
      let result = await supabase
        .from("rally_events")
        .select(`${base},driver_stop_salt,driver_stop_hash`)
        .eq("status", "live")
        .maybeSingle();
      if (result.error && /driver_stop_(salt|hash)/i.test(result.error.message || "")) {
        result = await supabase.from("rally_events").select(base).eq("status", "live").maybeSingle();
      }
      if (result.error) throw result.error;
      return toRally(result.data);
    },
    async saveRally(rally) {
      const row = toRallyRow(rally);
      if (!rally.createdAt) row.created_at = new Date().toISOString();
      const { error } = await supabase.from("rally_events").upsert(row, { onConflict: "id" });
      if (
        error &&
        /driver_stop_(salt|hash|offline)/i.test(error.message || "") &&
        (row.driver_stop_salt !== undefined ||
          row.driver_stop_hash !== undefined ||
          row.driver_stop_offline !== undefined)
      ) {
        // Columns missing: still save the rally; caller keeps salt/hash in memory.
        delete row.driver_stop_salt;
        delete row.driver_stop_hash;
        delete row.driver_stop_offline;
        const retry = await supabase.from("rally_events").upsert(row, { onConflict: "id" });
        if (retry.error) throw retry.error;
        rally.stopLockDbMissing = true;
        return rally;
      }
      if (error && /pin_icons/i.test(error.message || "") && row.pin_icons !== undefined) {
        delete row.pin_icons;
        const retry = await supabase.from("rally_events").upsert(row, { onConflict: "id" });
        if (retry.error) throw retry.error;
        if (rally.pinIcons && Object.keys(rally.pinIcons).length) {
          throw new Error(
            "Run supabase/schema_rallies.sql so TC/Start/Finish/Stop/Refueling images can be stored (adds pin_icons)."
          );
        }
        return rally;
      }
      if (
        error &&
        /show_stage_start_finish/i.test(error.message || "") &&
        row.show_stage_start_finish !== undefined
      ) {
        delete row.show_stage_start_finish;
        const retry = await supabase.from("rally_events").upsert(row, { onConflict: "id" });
        if (retry.error) throw retry.error;
        return rally;
      }
      if (error) throw error;
      return rally;
    },
    async deleteRally(id) {
      const { error: sectionError } = await supabase.from("rally_sections").delete().eq("rally_id", id);
      if (sectionError && !missingRallyIdColumn(sectionError)) throw sectionError;
      const { error } = await supabase.from("rally_events").delete().eq("id", id);
      if (error) throw error;
      return true;
    },
    async getControlUser(username) {
      const { data, error } = await supabase
        .from("rally_control_users")
        .select("*")
        .eq("username", username)
        .maybeSingle();
      if (error) throw error;
      if (!data) return null;
      return {
        username: data.username,
        salt: data.password_salt,
        hash: data.password_hash,
        mustChangePassword: data.must_change !== false,
      };
    },
    async saveControlUser(user) {
      const { error } = await supabase.from("rally_control_users").upsert(
        {
          username: user.username,
          password_salt: user.salt,
          password_hash: user.hash,
          must_change: Boolean(user.mustChangePassword),
          updated_at: new Date().toISOString(),
        },
        { onConflict: "username" }
      );
      if (error) throw error;
      return user;
    },
    async listJoinCodes(rallyId) {
      let query = supabase
        .from("rally_join_codes")
        .select("code,rally_id,car_number,driver_name,created_at")
        .order("car_number", { ascending: true });
      if (rallyId) query = query.eq("rally_id", rallyId);
      const { data, error } = await query;
      if (error) throw joinCodeSchemaError(error);
      return sortJoinCodes((data || []).map(toJoinCode));
    },
    async findJoinCode(code) {
      const { data, error } = await supabase
        .from("rally_join_codes")
        .select("code,rally_id,car_number,driver_name,created_at")
        .eq("code", String(code || "").toUpperCase())
        .maybeSingle();
      if (error) throw joinCodeSchemaError(error);
      return toJoinCode(data);
    },
    async findJoinCodeByCar(carNumber, rallyId) {
      let query = supabase
        .from("rally_join_codes")
        .select("code,rally_id,car_number,driver_name,created_at")
        .ilike("car_number", String(carNumber || "").trim());
      if (rallyId) query = query.eq("rally_id", rallyId);
      const { data, error } = await query.maybeSingle();
      if (error) throw joinCodeSchemaError(error);
      return toJoinCode(data);
    },
    async saveJoinCode(row) {
      const next = toJoinCode(row);
      const payload = {
        code: next.code,
        rally_id: next.rallyId,
        car_number: next.carNumber,
        driver_name: next.driverName,
        created_at: next.createdAt || new Date().toISOString(),
      };
      const { data, error } = await supabase
        .from("rally_join_codes")
        .insert(payload)
        .select("code,rally_id,car_number,driver_name,created_at")
        .maybeSingle();
      if (error) throw joinCodeSchemaError(error);
      return toJoinCode(data || payload);
    },
    async deleteJoinCodesForCar(carNumber, rallyId) {
      let query = supabase
        .from("rally_join_codes")
        .delete()
        .ilike("car_number", String(carNumber || "").trim());
      if (rallyId) query = query.eq("rally_id", rallyId);
      const { data, error } = await query.select("code");
      if (error) throw joinCodeSchemaError(error);
      return (data || []).length;
    },
    async deleteJoinCodesForRally(rallyId) {
      const { data, error } = await supabase
        .from("rally_join_codes")
        .delete()
        .eq("rally_id", rallyId)
        .select("code");
      if (error) throw joinCodeSchemaError(error);
      return (data || []).length;
    },
    async deleteJoinCode(code) {
      const { error } = await supabase
        .from("rally_join_codes")
        .delete()
        .eq("code", String(code || "").toUpperCase());
      if (error) throw joinCodeSchemaError(error);
      return true;
    },
  };
}

function getStore() {
  if (hasSupabase()) return createSupabaseStore();
  return createMemoryStore();
}

function pickColor(index) {
  return PALETTE[index % PALETTE.length];
}

function newToken() {
  return crypto.randomBytes(16).toString("hex");
}

module.exports = {
  PALETTE,
  getStore,
  hasSupabase,
  hasUpstash: hasSupabase,
  pickColor,
  newToken,
  toRally,
  rallySummary,
  normalizeFlagTargets,
};
