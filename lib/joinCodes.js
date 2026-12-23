const crypto = require("crypto");

/** Letters and digits, skipping lookalikes (0/O, 1/I) so radio-read codes stay clear. */
const JOIN_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const JOIN_CODE_LENGTH = 8;

function normalizeJoinCode(value) {
  return String(value || "")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .slice(0, JOIN_CODE_LENGTH);
}

function isJoinCode(value) {
  return /^[A-Z0-9]{8}$/.test(String(value || ""));
}

function generateJoinCode() {
  for (let attempt = 0; attempt < 24; attempt += 1) {
    let out = "";
    for (let i = 0; i < JOIN_CODE_LENGTH; i += 1) {
      out += JOIN_CODE_ALPHABET[crypto.randomInt(JOIN_CODE_ALPHABET.length)];
    }
    if (/[A-Z]/.test(out) && /[0-9]/.test(out)) return out;
  }
  return "RALLY2K7";
}

function toJoinCode(row) {
  if (!row) return null;
  return {
    code: String(row.code || "").toUpperCase(),
    rallyId: row.rallyId || row.rally_id || null,
    carNumber: String(row.carNumber || row.car_number || "").trim(),
    driverName: String(row.driverName || row.driver_name || "").trim(),
    createdAt: row.createdAt || row.created_at || null,
  };
}

function sortJoinCodes(list) {
  return [...list].sort((a, b) =>
    String(a.carNumber).localeCompare(String(b.carNumber), undefined, { numeric: true, sensitivity: "base" })
  );
}

module.exports = {
  JOIN_CODE_ALPHABET,
  JOIN_CODE_LENGTH,
  normalizeJoinCode,
  isJoinCode,
  generateJoinCode,
  toJoinCode,
  sortJoinCodes,
};
