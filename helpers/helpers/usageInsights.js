// Shared helpers for the admin usage dashboards (website visitors and Android devices).
// Days are counted in India time so "today" matches what the admin sees.

const TZ = 'Asia/Kolkata';
const IST_OFFSET_MS = 330 * 60 * 1000;

// Allowed ranges for the dashboard filter; anything else falls back to 30 days.
function parseDays(value) {
  const n = parseInt(value, 10);
  return [1, 7, 30, 90].includes(n) ? n : 30;
}

// Start of the IST day `daysBack` days ago, as a UTC Date.
function istDayStart(daysBack = 0) {
  const nowIst = new Date(Date.now() + IST_OFFSET_MS);
  const midnightIst = Date.UTC(nowIst.getUTCFullYear(), nowIst.getUTCMonth(), nowIst.getUTCDate());
  return new Date(midnightIst - IST_OFFSET_MS - daysBack * 86400000);
}

// 'YYYY-MM-DD' keys for every IST day in the range, oldest first.
function dayKeys(days) {
  const keys = [];
  for (let i = days - 1; i >= 0; i--) {
    keys.push(new Date(istDayStart(i).getTime() + IST_OFFSET_MS).toISOString().slice(0, 10));
  }
  return keys;
}

function dayExpr(field) {
  return { $dateToString: { format: '%Y-%m-%d', date: field, timezone: TZ } };
}

function hourExpr(field) {
  return { $hour: { date: field, timezone: TZ } };
}

// [{_id, count}] → [{label, count}], dropping empty labels into "Unknown".
function toBreakdown(rows, limit = 8) {
  const merged = {};
  rows.forEach((r) => {
    const label = r._id === null || r._id === undefined || r._id === '' ? 'Unknown' : String(r._id);
    merged[label] = (merged[label] || 0) + r.count;
  });
  return Object.entries(merged)
    .map(([label, count]) => ({ label, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, limit);
}

// Unique ids per day from several [{_id:{day,id}}] lists → counts per day key.
function uniquePerDay(keys, ...lists) {
  const sets = Object.fromEntries(keys.map((k) => [k, new Set()]));
  lists.flat().forEach((r) => {
    if (r && r._id && sets[r._id.day]) sets[r._id.day].add(String(r._id.id));
  });
  return keys.map((k) => sets[k].size);
}

function countPerDay(keys, rows) {
  const map = Object.fromEntries(rows.map((r) => [r._id, r.count]));
  return keys.map((k) => map[k] || 0);
}

function hourHistogram(rows) {
  const hours = new Array(24).fill(0);
  rows.forEach((r) => { if (r._id >= 0 && r._id < 24) hours[r._id] = r.count; });
  return hours;
}

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').slice(0, 60);
}

module.exports = {
  parseDays, istDayStart, dayKeys, dayExpr, hourExpr,
  toBreakdown, uniquePerDay, countPerDay, hourHistogram, escapeRegex,
};
