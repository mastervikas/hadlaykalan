/**
 * services/mandiAgmarknetCron.js
 *
 * Pulls daily mandi prices from the Government's Agmarknet data on data.gov.in
 * ("Current Daily Price of Various Commodities from Various Markets (Mandi)")
 * and saves them as MandiRate rows, so the app's mandi section stays current
 * without volunteers typing rates.
 *
 * Needs env DATA_GOV_IN_KEY (free key from data.gov.in → My Account). Without
 * it the job logs a warning and does nothing.
 *
 * Runs at 11:30 AM and 6:30 PM IST. Mandis upload late, so each run takes the
 * latest date the API has for every market, and only saves dates it has not
 * saved before.
 */

const cron = require('node-cron');
const { MandiRate, MandiMarket } = require('../models/Farmer');

const RESOURCE_ID = '9ef84268-d588-465a-a308-a864a43d0070';
const API_URL = `https://api.data.gov.in/resource/${RESOURCE_ID}`;
const STATE = 'Madhya Pradesh';
const KEEP_DAYS = 10; // older auto rates are deleted so the app list stays short

// Markets shown in the app. `match` lists spellings Agmarknet may use.
const MARKETS = [
  { name: 'Shujalpur',   district: 'Shajapur', match: ['shujalpur'] },
  { name: 'Akodia',      district: 'Shajapur', match: ['akodiya', 'akodia'] },
  { name: 'Polay Kalan', district: 'Shajapur', match: ['polaykalan', 'polaykala', 'polay'] },
  { name: 'Ashta',       district: 'Sehore',   match: ['ashta'] },
  { name: 'Indore',      district: 'Indore',   match: ['indore'] },
  { name: 'Mandsaur',    district: 'Mandsaur', match: ['mandsaur'] },
];

// Agmarknet commodity name (lower case, starts with) → name shown in the app.
const CROPS = [
  ['soyabean', 'सोयाबीन'],
  ['wheat', 'गेहूं'],
  ['bengal gram', 'चना'],
  ['gram raw', 'चना'],
  ['maize', 'मक्का'],
  ['garlic', 'लहसुन'],
  ['onion', 'प्याज़'],
  ['mustard', 'सरसों'],
  ['lentil', 'मसूर'],
  ['masur', 'मसूर'],
  ['coriander seed', 'धनिया'],
  ['black gram', 'उड़द'],
  ['arhar', 'तुअर'],
  ['red gram', 'तुअर'],
  ['green gram', 'मूंग'],
  ['methi seed', 'मेथी'],
  ['potato', 'आलू'],
];

// Crops listed first in the push notification body.
const NOTIFY_CROPS = ['सोयाबीन', 'गेहूं', 'चना', 'लहसुन', 'प्याज़'];
const NOTIFY_MARKET = 'Shujalpur';

const norm = (s) => String(s || '').toLowerCase().replace(/\(.*?\)/g, ' ').replace(/apmc|f&v|mandi/g, ' ').replace(/[^a-z]/g, '');

function cropName(commodity) {
  const c = String(commodity || '').toLowerCase().trim();
  const hit = CROPS.find(([k]) => c.startsWith(k));
  return hit ? hit[1] : null;
}

function marketFor(row) {
  // "Shujalpur(F&V) APMC" (vegetable yard) counts as Shujalpur: garlic, onion
  // and potato are mostly reported there.
  const m = norm(row.market);
  return MARKETS.find((mk) => mk.match.some((k) => m.startsWith(k))) || null;
}

// "23/12/2026" → Date at local midnight UTC.
function parseDate(s) {
  const [d, mo, y] = String(s || '').split('/').map(Number);
  if (!d || !mo || !y) return null;
  return new Date(Date.UTC(y, mo - 1, d));
}

async function fetchDistrict(district, key) {
  const rows = [];
  const limit = 1000;
  for (let offset = 0; offset < 5000; offset += limit) {
    const qs = new URLSearchParams({ 'api-key': key, format: 'json', limit: String(limit), offset: String(offset) });
    qs.append('filters[state.keyword]', STATE);
    qs.append('filters[district]', district);
    const res = await fetch(`${API_URL}?${qs}`, { signal: AbortSignal.timeout(20000) });
    if (!res.ok) throw new Error(`data.gov.in ${res.status} for ${district}`);
    const json = await res.json();
    const recs = json.records || [];
    rows.push(...recs);
    if (recs.length < limit) break;
  }
  return rows;
}

/**
 * Fetch, group and save. Returns a summary for logs and the admin trigger.
 * With dryRun it saves nothing and also lists every market name the API has,
 * which helps fix a spelling in MARKETS.
 */
async function syncMandiRates({ dryRun = false, notify = true } = {}) {
  const key = process.env.DATA_GOV_IN_KEY;
  if (!key) return { ok: false, error: 'DATA_GOV_IN_KEY is not set' };

  const districts = [...new Set(MARKETS.map((m) => m.district))];
  const seenMarkets = {};
  // groups[market][crop] = { date, prices: [modal], mins, maxs }
  const groups = {};

  for (const district of districts) {
    let rows;
    try {
      rows = await fetchDistrict(district, key);
    } catch (err) {
      console.error('[MandiCron]', err.message);
      continue;
    }
    for (const r of rows) {
      seenMarkets[r.market] = district;
      const mk = marketFor(r);
      const crop = cropName(r.commodity);
      const date = parseDate(r.arrival_date);
      const modal = Number(r.modal_price);
      if (!mk || mk.district !== district || !crop || !date || !(modal > 0)) continue;
      const byCrop = (groups[mk.name] ||= {});
      const g = byCrop[crop];
      if (!g || date > g.date) byCrop[crop] = { date, prices: [modal], mins: [Number(r.min_price)], maxs: [Number(r.max_price)] };
      else if (+date === +g.date) { g.prices.push(modal); g.mins.push(Number(r.min_price)); g.maxs.push(Number(r.max_price)); }
    }
  }

  const avg = (a) => Math.round(a.filter((x) => x > 0).reduce((s, x) => s + x, 0) / Math.max(1, a.filter((x) => x > 0).length));
  const found = [];
  for (const [market, byCrop] of Object.entries(groups)) {
    for (const [crop, g] of Object.entries(byCrop)) {
      found.push({ market, crop, date: g.date, price: avg(g.prices), minPrice: avg(g.mins), maxPrice: avg(g.maxs) });
    }
  }

  const missing = MARKETS.map((m) => m.name).filter((n) => !groups[n]);
  if (dryRun) return { ok: true, dryRun: true, rates: found, missingMarkets: missing, apiMarkets: seenMarkets };

  let saved = 0;
  const newRates = [];
  for (const f of found) {
    const exists = await MandiRate.findOne({ crop: f.crop, market: f.market, date: f.date, source: 'agmarknet' });
    if (exists) continue;
    const prev = await MandiRate.findOne({ crop: f.crop, market: f.market, date: { $lt: f.date } }).sort({ date: -1 });
    let trend = 'stable';
    if (prev && prev.price > 0) {
      const change = (f.price - prev.price) / prev.price;
      if (change > 0.01) trend = 'up';
      else if (change < -0.01) trend = 'down';
    }
    const rate = await MandiRate.create({
      crop: f.crop, price: f.price, minPrice: f.minPrice, maxPrice: f.maxPrice,
      unit: 'प्रति क्विंटल', market: f.market, trend, date: f.date, source: 'agmarknet',
    });
    newRates.push(rate);
    saved++;
  }

  // Keep the market dropdown in step with the auto markets.
  for (const m of MARKETS) {
    if (groups[m.name]) {
      await MandiMarket.updateOne({ name: m.name }, { $setOnInsert: { name: m.name, location: m.district } }, { upsert: true });
    }
  }

  const cutoff = new Date(Date.now() - KEEP_DAYS * 86400000);
  const { deletedCount } = await MandiRate.deleteMany({ source: 'agmarknet', date: { $lt: cutoff } });

  if (notify && newRates.length) await notifyNewRates(newRates);

  const summary = { ok: true, saved, skippedExisting: found.length - saved, deletedOld: deletedCount, missingMarkets: missing };
  console.log('[MandiCron] sync done:', JSON.stringify(summary));
  return summary;
}

async function notifyNewRates(rates) {
  try {
    const pool = rates.filter((r) => r.market === NOTIFY_MARKET);
    const list = pool.length ? pool : rates;
    const market = list[0].market;
    const ordered = [...list].sort((a, b) => {
      const ia = NOTIFY_CROPS.indexOf(a.crop), ib = NOTIFY_CROPS.indexOf(b.crop);
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
    });
    const body = ordered.slice(0, 4).map((r) => `${r.crop} ₹${r.price.toLocaleString('en-IN')}`).join(' · ');
    const day = list[0].date.toLocaleDateString('hi-IN', { day: 'numeric', month: 'long', timeZone: 'UTC' });
    const { broadcast } = require('./notificationService');
    await broadcast({
      title: `🌾 मंडी भाव (${day}) - ${market}`,
      body: `${body} (प्रति क्विंटल) · सभी मंडियों के भाव देखें`,
      type: 'farmer', targetPage: 'farmer', source: 'auto',
    });
  } catch (err) {
    console.error('[MandiCron] notify error:', err.message);
  }
}

function startMandiCron() {
  if (!process.env.DATA_GOV_IN_KEY) {
    console.warn('[MandiCron] DATA_GOV_IN_KEY not set — automatic mandi rates disabled');
    return;
  }
  // 11:30 AM IST = 06:00 UTC, 6:30 PM IST = 13:00 UTC
  cron.schedule('0 6 * * *', () => syncMandiRates().catch((e) => console.error('[MandiCron]', e.message)), { timezone: 'UTC' });
  cron.schedule('0 13 * * *', () => syncMandiRates().catch((e) => console.error('[MandiCron]', e.message)), { timezone: 'UTC' });
  console.log('[MandiCron] Scheduled: 11:30 AM and 6:30 PM IST');
}

module.exports = { startMandiCron, syncMandiRates, _test: { norm, cropName, marketFor, parseDate } };
