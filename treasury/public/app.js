/* Spectrum Treasury - demo treasury management system (TMS)
   Modules: Transaction manager (FX spot/fwd/swap, MM deposit/loan, FX options), Portfolio manager,
   Risk analyzer (MTM, FX exposure, VaR, PV01, Greeks, stress tests, limits, liquidity ladder),
   Settlements (payment instructions from SSIs, ISO 20022 pain.001.001.09), Counterparties & SSIs, Market data, Audit.
   Persistence: Node server JSON file (server.js) when available, otherwise browser localStorage. */
'use strict';
{
/* ---------------- constants & helpers ---------------- */
const CCYS = ['EUR', 'USD', 'GBP', 'CHF', 'JPY', 'SEK', 'NOK'];
const BASE = 'EUR';
const dp = c => (c === 'JPY' ? 0 : 2);
const TYPES = { FXSPOT: 'FX spot', FXFWD: 'FX forward', FXSWAP: 'FX swap', MMDEP: 'MM deposit', MMLOAN: 'MM loan', FXOPT: 'FX option' };
const FLOW = ['CAPTURED', 'VERIFIED', 'CONFIRMED', 'SETTLED'];
const USERS = [
  { id: 'amei', name: 'Anna Meier', role: 'Trader' },
  { id: 'skay', name: 'Sven Kaya', role: 'Back office' },
  { id: 'lroth', name: 'Lena Roth', role: 'Head of Treasury' },
];
const $ = s => document.querySelector(s);
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (n, d = 2) => (Number.isFinite(n) ? n.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d }) : '–');
const fmtC = (n, c) => fmt(n, dp(c));
const big = n => { const a = Math.abs(n), s = n < 0 ? '-' : ''; return a >= 1e9 ? s + fmt(a / 1e9, 2) + 'bn' : a >= 1e6 ? s + fmt(a / 1e6, 2) + 'm' : a >= 1e3 ? s + fmt(a / 1e3, 1) + 'k' : s + fmt(a, 0); };
const eur = n => (n < -0.5 ? '−€' + big(-n) : '€' + big(Math.abs(n) < 0.5 ? 0 : n));
const sgn = n => (n > 0.005 ? 'pos' : n < -0.005 ? 'neg' : '');
const rateFmt = (r, b, q) => fmt(r, (q === 'JPY' || b === 'JPY') && r > 20 ? 3 : 5);
const user = () => USERS.find(u => u.id === S.user) || USERS[0];

/* dates (UTC, ISO strings) */
const P = s => new Date(s + 'T00:00:00Z');
const iso = d => d.toISOString().slice(0, 10);
const TODAY = (() => { const d = new Date(); return iso(new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()))); })();
const addD = (s, n) => iso(new Date(P(s).getTime() + n * 864e5));
const isWE = s => { const w = P(s).getUTCDay(); return w === 0 || w === 6; };
const adjBD = s => { let d = s; while (isWE(d)) d = addD(d, 1); return d; };
const addBD = (s, n) => { let d = s, k = 0; const st = n < 0 ? -1 : 1; while (k < Math.abs(n)) { d = addD(d, st); if (!isWE(d)) k++; } return d; };
const addM = (s, m) => { const d = P(s); d.setUTCMonth(d.getUTCMonth() + m); return adjBD(iso(d)); };
const days = (a, b) => Math.round((P(b) - P(a)) / 864e5);
const yf = (a, b) => days(a, b) / 365;
const dfmt = s => (s ? P(s).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit', timeZone: 'UTC' }) : '');
const spotDate = (t = TODAY) => addBD(t, 2);

/* IBAN / BIC */
function ibanCheck(country, bban) {
  const s = (bban + country + '00').toUpperCase().replace(/[A-Z]/g, c => c.charCodeAt(0) - 55);
  let r = 0; for (const ch of s) r = (r * 10 + +ch) % 97;
  return String(98 - r).padStart(2, '0');
}
const mkIban = (cc, bban) => cc + ibanCheck(cc, bban) + bban;
function ibanValid(iban) {
  const s = String(iban || '').replace(/\s/g, '').toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{10,30}$/.test(s)) return false;
  const r = (s.slice(4) + s.slice(0, 4)).replace(/[A-Z]/g, c => c.charCodeAt(0) - 55);
  let m = 0; for (const ch of r) m = (m * 10 + +ch) % 97; return m === 1;
}
const bicValid = b => /^[A-Z]{4}[A-Z]{2}[A-Z0-9]{2}([A-Z0-9]{3})?$/.test(String(b || ''));
const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => { const r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 3 | 8)).toString(16); }));

/* ---------------- maths & pricing ---------------- */
const npdf = x => Math.exp(-x * x / 2) / Math.sqrt(2 * Math.PI);
function ncdf(x) { const t = 1 / (1 + 0.2316419 * Math.abs(x)); const y = 1 - npdf(x) * t * (0.319381530 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429)))); return x >= 0 ? y : 1 - y; }
const df = (m, c, date) => Math.exp(-m.rates[c] * Math.max(0, yf(m.asOf, date)));
const pair = (m, b, q) => m.spot[q] / m.spot[b];                 // units of q per 1 b
const fwd = (m, b, q, date) => pair(m, b, q) * df(m, b, date) / df(m, q, date);
const pairVol = (m, b, q) => { const vb = m.vols[b] || 0, vq = m.vols[q] || 0; return Math.sqrt(Math.max(1e-6, vb * vb + vq * vq - 2 * (b === BASE || q === BASE ? 0 : m.corr) * vb * vq)); };
const toEur = (m, c, amt) => amt / m.spot[c];

function gk(S, K, T, rd, rf, v, call) {
  if (T <= 0) { const iv = Math.max(0, call ? S - K : K - S); return { price: iv, delta: iv > 0 ? (call ? 1 : -1) : 0, gamma: 0, vega: 0 }; }
  const sq = v * Math.sqrt(T), d1 = (Math.log(S / K) + (rd - rf + v * v / 2) * T) / sq, d2 = d1 - sq;
  const ef = Math.exp(-rf * T), ed = Math.exp(-rd * T);
  const price = call ? S * ef * ncdf(d1) - K * ed * ncdf(d2) : K * ed * ncdf(-d2) - S * ef * ncdf(-d1);
  return { price, delta: call ? ef * ncdf(d1) : -ef * ncdf(-d1), gamma: ef * npdf(d1) / (S * sq), vega: S * ef * npdf(d1) * Math.sqrt(T) / 100, d1, d2 };
}
function optVal(d, m) {
  const T = Math.max(0, yf(m.asOf, d.expiry)), S = pair(m, d.base, d.quote), v = pairVol(m, d.base, d.quote);
  const g = gk(S, d.strike, T, m.rates[d.quote], m.rates[d.base], v, d.pc === 'CALL');
  const g2 = gk(S, d.strike, Math.max(0, T - 1 / 365), m.rates[d.quote], m.rates[d.base], v, d.pc === 'CALL');
  return { ...g, S, T, vol: v, theta: g2.price - g.price };
}

/* cash flows of a deal: [{date, ccy, amt (+receive/-pay), leg}] */
function cashflows(d) {
  if (d.status === 'CANCELLED') return [];
  const s = d.dir === 'BUY' ? 1 : -1;
  switch (d.type) {
    case 'FXSPOT': case 'FXFWD':
      return [{ date: d.valueDate, ccy: d.base, amt: s * d.amount, leg: 'Base' }, { date: d.valueDate, ccy: d.quote, amt: -s * d.amount * d.rate, leg: 'Counter' }];
    case 'FXSWAP':
      return [
        { date: d.nearDate, ccy: d.base, amt: s * d.amount, leg: 'Near base' }, { date: d.nearDate, ccy: d.quote, amt: -s * d.amount * d.nearRate, leg: 'Near counter' },
        { date: d.farDate, ccy: d.base, amt: -s * d.amount, leg: 'Far base' }, { date: d.farDate, ccy: d.quote, amt: s * d.amount * d.farRate, leg: 'Far counter' }];
    case 'MMDEP': case 'MMLOAN': {
      const k = d.type === 'MMDEP' ? 1 : -1, int = d.principal * d.rate / 100 * days(d.start, d.maturity) / (d.basis || 360);
      return [{ date: d.start, ccy: d.ccy, amt: -k * d.principal, leg: 'Principal' }, { date: d.maturity, ccy: d.ccy, amt: k * (d.principal + int), leg: 'Principal + interest' }];
    }
    case 'FXOPT':
      return d.premium ? [{ date: d.premiumDate, ccy: d.quote, amt: -s * d.premium, leg: 'Premium' }] : [];
  }
  return [];
}
/* present value (EUR) of remaining flows + option value */
function pv(d, m) {
  let v = 0;
  for (const cf of cashflows(d)) if (cf.date >= m.asOf) v += toEur(m, cf.ccy, cf.amt * df(m, cf.ccy, cf.date));
  if (d.type === 'FXOPT' && d.status !== 'CANCELLED' && d.expiry >= m.asOf) v += (d.dir === 'BUY' ? 1 : -1) * toEur(m, d.quote, optVal(d, m).price * d.notional);
  return v;
}
/* unrealised P&L (EUR): PV less accrued book value for running money-market deals */
function pnl(d, m) {
  let v = pv(d, m);
  if ((d.type === 'MMDEP' || d.type === 'MMLOAN') && d.status !== 'CANCELLED' && d.start < m.asOf && d.maturity >= m.asOf) {
    const k = d.type === 'MMDEP' ? 1 : -1;
    v -= toEur(m, d.ccy, k * d.principal * (1 + d.rate / 100 * days(d.start, m.asOf) / (d.basis || 360)));
  }
  return v;
}
/* FX exposure by currency (PV in currency units); options delta-adjusted */
function exposure(d, m) {
  const e = {};
  for (const cf of cashflows(d)) if (cf.date >= m.asOf) e[cf.ccy] = (e[cf.ccy] || 0) + cf.amt * df(m, cf.ccy, cf.date);
  if (d.type === 'FXOPT' && d.status !== 'CANCELLED' && d.expiry >= m.asOf) {
    const o = optVal(d, m), s = d.dir === 'BUY' ? 1 : -1;
    e[d.base] = (e[d.base] || 0) + s * o.delta * d.notional;
    e[d.quote] = (e[d.quote] || 0) - s * o.delta * d.notional * o.S;
  }
  return e;
}
const live = d => d.status !== 'CANCELLED' && maturity(d) >= TODAY;
function maturity(d) { return d.type === 'FXSWAP' ? d.farDate : d.type === 'FXOPT' ? d.deliveryDate : d.type.startsWith('MM') ? d.maturity : d.valueDate; }
function notionalEur(d, m) { return d.type.startsWith('MM') ? toEur(m, d.ccy, d.principal) : toEur(m, d.base, d.type === 'FXOPT' ? d.notional : d.amount); }
function dealCcys(d) { return d.type.startsWith('MM') ? d.ccy : d.base + d.quote; }
function sumExp(deals, m) { const e = {}; for (const d of deals) for (const [c, v] of Object.entries(exposure(d, m))) e[c] = (e[c] || 0) + v; return e; }

/* parametric VaR (variance-covariance, FX only), EUR */
function VaR(exp, m, h = 1, z = 2.326) {
  const cs = CCYS.filter(c => c !== BASE), w = cs.map(c => toEur(m, c, exp[c] || 0)), sg = cs.map(c => m.vols[c] / Math.sqrt(252));
  const Sw = cs.map((_, i) => cs.reduce((a, _, j) => a + (i === j ? 1 : m.corr) * sg[i] * sg[j] * w[j], 0));
  const vr = w.reduce((a, wi, i) => a + wi * Sw[i], 0), sd = Math.sqrt(Math.max(vr, 0));
  const k = z * Math.sqrt(h);
  return { total: k * sd, comp: Object.fromEntries(cs.map((c, i) => [c, sd ? k * w[i] * Sw[i] / sd : 0])), w: Object.fromEntries(cs.map((c, i) => [c, w[i]])) };
}
const totalPv = (deals, m) => deals.reduce((a, d) => a + pv(d, m), 0);
const cloneM = m => JSON.parse(JSON.stringify(m));

/* ---------------- state & persistence ---------------- */
let S = null, mode = 'local', saveTimer = null, liveTimer = null;
const LSKEY = 'spectrum-treasury-v1';
const audit = (action, ref = '') => { S.audit.unshift({ ts: new Date().toISOString(), user: user().name, action, ref }); if (S.audit.length > 500) S.audit.length = 500; };
const nextId = (k, pre) => { S.seq[k] = (S.seq[k] || 0) + 1; return pre + String(S.seq[k]).padStart(6, '0'); };

async function load() {
  try {
    const r = await fetch('api/state', { cache: 'no-store' });
    if (r.ok && (r.headers.get('content-type') || '').includes('json')) { S = await r.json(); mode = 'server'; }
  } catch (e) { /* static hosting */ }
  if (!S && mode === 'local') { try { const t = localStorage.getItem(LSKEY); if (t) S = JSON.parse(t); } catch (e) { } }
  if (!S || S.version !== 1) { S = seed(); audit('Demo data initialised'); }
  S.market.asOf = TODAY;
  save(true);
}
function save(now) {
  clearTimeout(saveTimer);
  const go = async () => {
    const txt = JSON.stringify(S);
    if (mode === 'server') {
      try { const r = await fetch('api/state', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: txt }); if (!r.ok) throw 0; setSave('Saved to server · data/db.json'); return; }
      catch (e) { setSave('Server unreachable – kept in browser'); }
    }
    try { localStorage.setItem(LSKEY, txt); if (mode !== 'server') setSave('Saved in this browser'); } catch (e) { setSave('Not saved (storage blocked) – use Export'); }
  };
  if (now) go(); else saveTimer = setTimeout(go, 400);
}
const setSave = t => { const el = $('#saveState'); if (el) el.textContent = t + ' · ' + new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' }); };
function commit(msg, ref) { if (msg) audit(msg, ref); save(); render(); }

/* ---------------- seed data ---------------- */
function seed() {
  const m = {
    asOf: TODAY,
    spot: { EUR: 1, USD: 1.0850, GBP: 0.8420, CHF: 0.9380, JPY: 162.40, SEK: 11.420, NOK: 11.680 },
    rates: { EUR: 0.0225, USD: 0.0410, GBP: 0.0420, CHF: 0.0075, JPY: 0.0050, SEK: 0.0250, NOK: 0.0400 },
    vols: { EUR: 0, USD: 0.075, GBP: 0.055, CHF: 0.050, JPY: 0.105, SEK: 0.060, NOK: 0.080 },
    corr: 0.35,
  };
  const banks = {
    RHHB: { name: 'Rhein Handelsbank AG', bic: 'RHHBDEFFXXX', cc: 'DE', city: 'Frankfurt' },
    NBBK: { name: 'Northbridge Bank plc', bic: 'NBBKGB2LXXX', cc: 'GB', city: 'London' },
    HUTC: { name: 'Hudson Trust Company', bic: 'HUTCUS33XXX', cc: 'US', city: 'New York' },
    ACBK: { name: 'Alpine Commerce Bank', bic: 'ACBKCHZZXXX', cc: 'CH', city: 'Zurich' },
    NSPB: { name: 'Nordic Sparbank AB', bic: 'NSPBSESSXXX', cc: 'SE', city: 'Stockholm' },
    FJBK: { name: 'Fjordbank ASA', bic: 'FJBKNOKKXXX', cc: 'NO', city: 'Oslo' },
    SKPB: { name: 'Sakura Pacific Bank', bic: 'SKPBJPJTXXX', cc: 'JP', city: 'Tokyo' },
  };
  // correspondent (account-servicing bank) per currency
  const corr = { EUR: 'RHHB', USD: 'HUTC', GBP: 'NBBK', CHF: 'ACBK', JPY: 'SKPB', SEK: 'NSPB', NOK: 'FJBK' };
  let n = 1000;
  const acct = (ccy, holder) => {
    const b = banks[corr[ccy]]; n += 7;
    const num = String(n * 7919 + holder.length * 131).padStart(10, '0');
    const iban = { DE: () => mkIban('DE', '50070010' + num), GB: () => mkIban('GB', 'NBBK' + '601613' + num.slice(2)), CH: () => mkIban('CH', '08390' + num + '00'), SE: () => mkIban('SE', '500' + num + '0000000'.slice(0, 7)), NO: () => mkIban('NO', '1503' + num.slice(3)) }[b.cc];
    return { bank: b.name, bic: b.bic, account: iban ? iban() : (b.cc === 'US' ? '400' + num.slice(3) : '0' + num.slice(2)), isIban: !!iban };
  };
  const ent = { name: 'Acme Industries AG', lei: '5299000ACMEDEMO00012', country: 'DE', city: 'Mannheim' };
  const accounts = CCYS.map((c, i) => ({ id: 'A' + (i + 1), ccy: c, name: ent.name + ' ' + c + ' operating', ...acct(c, ent.name) }));
  const cpDefs = [
    ['RHHB', 'A+', 150e6, '529900RHEINDEMO00031'], ['NBBK', 'AA-', 120e6, '213800NORTHDEMO00045'], ['HUTC', 'A', 30e6, '549300HUDSONDEMO0027'],
    ['ACBK', 'AA', 80e6, '506700ALPINEDEMO0019'], ['NSPB', 'AA-', 12e6, '549300NORDICDEMO0058'],
  ];
  let ssiN = 0;
  const counterparties = cpDefs.map(([k, rating, limit, lei], i) => {
    const b = banks[k];
    return {
      id: 'C' + (i + 1), short: k, name: b.name, bic: b.bic, lei, country: b.cc, city: b.city, rating, limit,
      ssis: CCYS.filter(c => !(k === 'NSPB' && c === 'JPY')).map(c => { const a = acct(c, b.name); ssiN++; return { id: 'S' + ssiN, ccy: c, bankBic: a.bic, bankName: a.bank, account: a.account, intermediaryBic: c === 'USD' && b.cc !== 'US' ? '' : '', active: true }; }),
    };
  });
  const portfolios = [
    { id: 'P1', name: 'Operational FX hedging', strategy: 'Hedge forecast USD/GBP/JPY sales and Nordic costs, 12-month rolling layer', owner: 'Anna Meier' },
    { id: 'P2', name: 'Liquidity management', strategy: 'Short-term deposits and funding, max tenor 6 months', owner: 'Lena Roth' },
    { id: 'P3', name: 'Strategic options', strategy: 'Option collars on budget rates for 2027 planning', owner: 'Anna Meier' },
    { id: 'P4', name: 'Balance sheet hedge', strategy: 'Net investment hedge of Swiss subsidiary (CHF)', owner: 'Lena Roth' },
  ];
  const st = { version: 1, entity: ent, accounts, counterparties, portfolios, market: m, deals: [], payments: [], files: [], audit: [], history: [], seq: { FX: 120, MM: 40, OP: 15, PAY: 300, FILE: 12 }, user: 'amei' };
  S = st;
  const cp = k => counterparties.find(c => c.short === k).id;
  const fx = (type, dir, b, q, amt, vd, cpk, pf, status, off, ago) => {
    const td = addBD(TODAY, -ago);
    return { type, dir, base: b, quote: q, amount: amt, valueDate: vd, rate: +(fwd(m, b, q, vd) * (1 + off)).toFixed(q === 'JPY' ? 3 : 5), cpty: cp(cpk), portfolio: pf, status, tradeDate: td };
  };
  const D = [
    fx('FXFWD', 'BUY', 'EUR', 'USD', 10e6, addM(TODAY, 3), 'HUTC', 'P1', 'CONFIRMED', -0.006, 21),
    fx('FXFWD', 'BUY', 'EUR', 'USD', 15e6, addM(TODAY, 6), 'RHHB', 'P1', 'CONFIRMED', 0.004, 34),
    fx('FXFWD', 'BUY', 'EUR', 'GBP', 8e6, addM(TODAY, 2), 'NBBK', 'P1', 'CONFIRMED', -0.003, 15),
    fx('FXFWD', 'BUY', 'EUR', 'GBP', 5e6, addM(TODAY, 9), 'NBBK', 'P1', 'VERIFIED', 0.001, 1),
    fx('FXSPOT', 'SELL', 'EUR', 'USD', 2.5e6, spotDate(addBD(TODAY, -1)), 'HUTC', 'P1', 'CONFIRMED', 0.0015, 1),
    fx('FXSPOT', 'SELL', 'EUR', 'CHF', 4e6, addBD(TODAY, -3), 'ACBK', 'P4', 'SETTLED', 0.002, 5),
    fx('FXFWD', 'BUY', 'EUR', 'JPY', 4e6, addM(TODAY, 4), 'RHHB', 'P1', 'CONFIRMED', -0.008, 12),
    fx('FXFWD', 'SELL', 'EUR', 'SEK', 3e6, addM(TODAY, 3), 'NSPB', 'P1', 'CONFIRMED', 0.005, 9),
    fx('FXFWD', 'SELL', 'EUR', 'NOK', 2e6, addM(TODAY, 5), 'NSPB', 'P1', 'CAPTURED', 0, 0),
    fx('FXFWD', 'BUY', 'EUR', 'USD', 7e6, addM(TODAY, 12), 'RHHB', 'P1', 'CONFIRMED', -0.002, 40),
    fx('FXFWD', 'SELL', 'EUR', 'CHF', 10e6, addM(TODAY, 18), 'ACBK', 'P4', 'CONFIRMED', 0.007, 55),
    { type: 'FXSWAP', dir: 'SELL', base: 'EUR', quote: 'CHF', amount: 20e6, nearDate: addD(TODAY, -20), farDate: addM(TODAY, 2), nearRate: +(pair(m, 'EUR', 'CHF') * 1.004).toFixed(5), farRate: +(fwd(m, 'EUR', 'CHF', addM(TODAY, 2)) * 1.0035).toFixed(5), cpty: cp('ACBK'), portfolio: 'P4', status: 'CONFIRMED', tradeDate: addBD(addD(TODAY, -20), -2) },
    { type: 'FXSWAP', dir: 'BUY', base: 'EUR', quote: 'USD', amount: 12e6, nearDate: spotDate(), farDate: addM(spotDate(), 1), nearRate: +pair(m, 'EUR', 'USD').toFixed(5), farRate: +fwd(m, 'EUR', 'USD', addM(spotDate(), 1)).toFixed(5), cpty: cp('HUTC'), portfolio: 'P2', status: 'CAPTURED', tradeDate: TODAY },
    { type: 'MMDEP', ccy: 'EUR', principal: 25e6, rate: 2.30, start: addD(TODAY, -30), maturity: adjBD(addD(TODAY, 60)), basis: 360, cpty: cp('RHHB'), portfolio: 'P2', status: 'CONFIRMED', tradeDate: addBD(addD(TODAY, -30), -2) },
    { type: 'MMDEP', ccy: 'USD', principal: 10e6, rate: 4.25, start: addD(TODAY, -10), maturity: adjBD(addD(TODAY, 80)), basis: 360, cpty: cp('HUTC'), portfolio: 'P2', status: 'CONFIRMED', tradeDate: addBD(addD(TODAY, -10), -2) },
    { type: 'MMLOAN', ccy: 'EUR', principal: 15e6, rate: 2.85, start: addD(TODAY, -60), maturity: adjBD(addD(TODAY, 120)), basis: 360, cpty: cp('NBBK'), portfolio: 'P2', status: 'CONFIRMED', tradeDate: addBD(addD(TODAY, -60), -2) },
    { type: 'MMDEP', ccy: 'CHF', principal: 8e6, rate: 0.80, start: spotDate(), maturity: addM(spotDate(), 3), basis: 360, cpty: cp('ACBK'), portfolio: 'P2', status: 'CAPTURED', tradeDate: TODAY },
    { type: 'MMLOAN', ccy: 'GBP', principal: 5e6, rate: 4.55, start: addD(TODAY, -15), maturity: adjBD(addD(TODAY, 45)), basis: 365, cpty: cp('NBBK'), portfolio: 'P2', status: 'CONFIRMED', tradeDate: addBD(addD(TODAY, -15), -2) },
  ];
  const opt = (dir, pc, b, q, notional, mo, kMult, cpk, status, ago) => {
    const td = addBD(TODAY, -ago), expiry = addM(TODAY, mo), deliveryDate = addBD(expiry, 2), strike = +(fwd(m, b, q, expiry) * kMult).toFixed(q === 'JPY' ? 2 : 4);
    const o = { type: 'FXOPT', dir, pc, base: b, quote: q, notional, strike, expiry, deliveryDate, cpty: cp(cpk), portfolio: 'P3', status, tradeDate: td, premiumDate: spotDate(td) };
    o.premium = Math.round(optVal(o, m).price * notional * (dir === 'BUY' ? 1.03 : 0.97));
    return o;
  };
  D.push(opt('BUY', 'CALL', 'EUR', 'USD', 10e6, 6, 1.02, 'RHHB', 'CONFIRMED', 8), opt('SELL', 'CALL', 'EUR', 'USD', 10e6, 6, 1.06, 'HUTC', 'VERIFIED', 8),
    opt('BUY', 'PUT', 'EUR', 'GBP', 6e6, 3, 0.985, 'NBBK', 'CONFIRMED', 6), opt('BUY', 'CALL', 'EUR', 'JPY', 5e6, 9, 1.03, 'RHHB', 'CAPTURED', 0));
  const users = ['amei', 'amei', 'lroth'];
  D.forEach((d, i) => {
    d.id = nextId(d.type.startsWith('MM') ? 'MM' : d.type === 'FXOPT' ? 'OP' : 'FX', d.type.startsWith('MM') ? 'MM' : d.type === 'FXOPT' ? 'OP' : 'FX');
    d.trader = USERS.find(u => u.id === users[i % 3]).name;
    d.capturedBy = d.trader; d.created = d.tradeDate;
    if (d.status !== 'CAPTURED') { d.verifiedBy = 'Sven Kaya'; }
    if (d.status === 'CONFIRMED' || d.status === 'SETTLED') { d.confirmedBy = 'Sven Kaya'; d.confirmRef = 'MT300/' + (480000 + i * 37); }
    st.deals.push(d);
    if (d.status === 'CONFIRMED' || d.status === 'SETTLED') genPayments(d, true);
  });
  // release the payments due within the next 3 business days
  st.payments.filter(p => p.status === 'PENDING' && p.date <= addBD(TODAY, 3)).forEach(p => { p.status = 'RELEASED'; p.releasedBy = 'Lena Roth'; });
  // simulated market history (random walk ending at current market)
  simulateHistory(st, 48);
  return st;
}
function simulateHistory(st, n) {
  let r = 7; const rnd = () => (r = r * 16807 % 2147483647) / 2147483647;
  const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd());
  const path = [cloneM(st.market)];
  for (let i = 1; i < n; i++) { const m = cloneM(path[0]); shock(m, gauss); path.unshift(m); }
  st.history = path.map((m, i) => ({ t: i - n + 1, pnl: st.deals.filter(live).reduce((a, d) => a + pnl(d, m), 0), var: VaR(sumExp(st.deals.filter(live), m), m).total, eurusd: m.spot.USD }));
}
function shock(m, gauss) {
  const Z = gauss(), dt = 1 / 252 / 8; // intraday tick
  for (const c of CCYS) if (c !== BASE) { const z = Math.sqrt(m.corr) * Z + Math.sqrt(1 - m.corr) * gauss(); m.spot[c] *= Math.exp(m.vols[c] * Math.sqrt(dt) * z); }
  for (const c of CCYS) m.rates[c] = Math.max(-0.01, m.rates[c] + gauss() * 0.0002);
}

/* ---------------- lifecycle ---------------- */
function genPayments(d, seeding) {
  const cp = S.counterparties.find(c => c.id === d.cpty);
  for (const cf of cashflows(d)) {
    const ssi = cp.ssis.find(s => s.ccy === cf.ccy && s.active);
    const past = cf.date < TODAY;
    const p = { id: nextId('PAY', 'PI'), dealId: d.id, leg: cf.leg, date: cf.date, ccy: cf.ccy, amount: Math.abs(+cf.amt.toFixed(dp(cf.ccy))), dir: cf.amt < 0 ? 'PAY' : 'RECEIVE', cpty: d.cpty, ssiId: ssi?.id || null };
    if (p.dir === 'PAY') p.status = past && seeding ? 'SENT' : ssi ? 'PENDING' : 'REPAIR';
    else p.status = past && seeding ? 'MATCHED' : 'EXPECTED';
    S.payments.push(p);
  }
}
function can(action, d) {
  const u = user();
  if (action === 'capture') return u.role !== 'Back office' || 'Back office users cannot capture deals (segregation of duties).';
  if (action === 'verify') { if (u.role === 'Trader') return 'Traders cannot verify deals – switch to Sven Kaya (Back office).'; if (d.capturedBy === u.name) return 'Four-eyes rule: the person who captured the deal cannot verify it.'; return true; }
  if (action === 'confirm') return u.role === 'Back office' || 'Only Back office can match confirmations – switch to Sven Kaya.';
  if (action === 'release') return u.role !== 'Trader' || 'Traders cannot release payments – switch to Back office or Head of Treasury.';
  if (action === 'file') return u.role !== 'Trader' || 'Traders cannot create payment files.';
  return true;
}
function act(action, d, fn) { const ok = can(action, d); if (ok !== true) { toast(ok, true); return false; } fn(); return true; }

/* ---------------- pain.001.001.09 ---------------- */
function xmlEsc(s) { return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c])); }
function buildPain001(pays) {
  const now = new Date(), stamp = now.toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const msgId = 'SPT' + stamp + String((S.seq.FILE || 0) + 1).padStart(4, '0');
  const groups = {};
  for (const p of pays) { const a = S.accounts.find(x => x.ccy === p.ccy); const k = a.id + '|' + p.date; (groups[k] ||= { a, date: p.date, items: [] }).items.push(p); }
  const amt = (p) => p.amount.toFixed(dp(p.ccy));
  const ctrl = list => list.reduce((s, p) => s + p.amount, 0).toFixed(2);
  const e = S.entity;
  const acctXml = (acc, isIban) => isIban ? `<Id><IBAN>${xmlEsc(acc)}</IBAN></Id>` : `<Id><Othr><Id>${xmlEsc(acc)}</Id></Othr></Id>`;
  let i = 0, x = [];
  x.push('<?xml version="1.0" encoding="UTF-8"?>');
  x.push('<Document xmlns="urn:iso:std:iso:20022:tech:xsd:pain.001.001.09" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">');
  x.push('  <CstmrCdtTrfInitn>');
  x.push('    <GrpHdr>', `      <MsgId>${msgId}</MsgId>`, `      <CreDtTm>${now.toISOString().slice(0, 19)}</CreDtTm>`, `      <NbOfTxs>${pays.length}</NbOfTxs>`, `      <CtrlSum>${ctrl(pays)}</CtrlSum>`,
    `      <InitgPty>`, `        <Nm>${xmlEsc(e.name)}</Nm>`, `        <Id><OrgId><LEI>${e.lei}</LEI></OrgId></Id>`, `      </InitgPty>`, '    </GrpHdr>');
  for (const g of Object.values(groups)) {
    i++;
    const sepa = g.a.ccy === 'EUR';
    x.push('    <PmtInf>', `      <PmtInfId>${msgId}-${String(i).padStart(3, '0')}</PmtInfId>`, '      <PmtMtd>TRF</PmtMtd>', '      <BtchBookg>false</BtchBookg>',
      `      <NbOfTxs>${g.items.length}</NbOfTxs>`, `      <CtrlSum>${ctrl(g.items)}</CtrlSum>`,
      '      <PmtTpInf>', `        <InstrPrty>${sepa ? 'NORM' : 'HIGH'}</InstrPrty>`, `        <SvcLvl><Cd>${sepa ? 'SEPA' : 'URGP'}</Cd></SvcLvl>`, '        <CtgyPurp><Cd>TREA</Cd></CtgyPurp>', '      </PmtTpInf>',
      `      <ReqdExctnDt><Dt>${g.date < TODAY ? TODAY : g.date}</Dt></ReqdExctnDt>`,
      '      <Dbtr>', `        <Nm>${xmlEsc(e.name)}</Nm>`, `        <PstlAdr><TwnNm>${xmlEsc(e.city)}</TwnNm><Ctry>${e.country}</Ctry></PstlAdr>`, `        <Id><OrgId><LEI>${e.lei}</LEI></OrgId></Id>`, '      </Dbtr>',
      `      <DbtrAcct>${acctXml(g.a.account, g.a.isIban)}<Ccy>${g.a.ccy}</Ccy></DbtrAcct>`,
      `      <DbtrAgt><FinInstnId><BICFI>${g.a.bic}</BICFI></FinInstnId></DbtrAgt>`,
      `      <ChrgBr>${sepa ? 'SLEV' : 'SHAR'}</ChrgBr>`);
    for (const p of g.items) {
      const cp = S.counterparties.find(c => c.id === p.cpty), ssi = cp.ssis.find(s => s.id === p.ssiId), d = S.deals.find(z => z.id === p.dealId);
      p.uetr = p.uetr || uuid();
      x.push('      <CdtTrfTxInf>', `        <PmtId><InstrId>${p.id}</InstrId><EndToEndId>${d.id}-${p.id}</EndToEndId><UETR>${p.uetr}</UETR></PmtId>`,
        `        <Amt><InstdAmt Ccy="${p.ccy}">${amt(p)}</InstdAmt></Amt>`);
      if (ssi.intermediaryBic) x.push(`        <IntrmyAgt1><FinInstnId><BICFI>${ssi.intermediaryBic}</BICFI></FinInstnId></IntrmyAgt1>`);
      x.push(`        <CdtrAgt><FinInstnId><BICFI>${ssi.bankBic}</BICFI></FinInstnId></CdtrAgt>`,
        '        <Cdtr>', `          <Nm>${xmlEsc(cp.name)}</Nm>`, `          <PstlAdr><TwnNm>${xmlEsc(cp.city)}</TwnNm><Ctry>${cp.country}</Ctry></PstlAdr>`, `          <Id><OrgId><AnyBIC>${cp.bic}</AnyBIC><LEI>${cp.lei}</LEI></OrgId></Id>`, '        </Cdtr>',
        `        <CdtrAcct>${acctXml(ssi.account, ibanValid(ssi.account))}</CdtrAcct>`,
        '        <Purp><Cd>TREA</Cd></Purp>',
        `        <RmtInf><Ustrd>${xmlEsc(`${TYPES[d.type]} ${d.id} ${p.leg}${d.confirmRef ? ' conf ' + d.confirmRef : ''}`).slice(0, 140)}</Ustrd></RmtInf>`, '      </CdtTrfTxInf>');
    }
    x.push('    </PmtInf>');
  }
  x.push('  </CstmrCdtTrfInitn>', '</Document>');
  return { msgId, xml: x.join('\n'), groups: Object.keys(groups).length };
}
function validatePays(pays) {
  const res = [];
  for (const p of pays) {
    const cp = S.counterparties.find(c => c.id === p.cpty), ssi = cp?.ssis.find(s => s.id === p.ssiId), a = S.accounts.find(x => x.ccy === p.ccy);
    if (!ssi) res.push([false, `${p.id}: no active SSI for ${cp?.name} in ${p.ccy}`]);
    else {
      if (!bicValid(ssi.bankBic)) res.push([false, `${p.id}: beneficiary bank BIC ${ssi.bankBic} invalid`]);
      if (/^[A-Z]{2}\d{2}/.test(ssi.account) && !ibanValid(ssi.account)) res.push([false, `${p.id}: beneficiary IBAN checksum fails`]);
    }
    if (!a) res.push([false, `${p.id}: no own account in ${p.ccy}`]);
    if (!(p.amount > 0)) res.push([false, `${p.id}: amount must be positive`]);
  }
  return res;
}

/* ---------------- UI infrastructure ---------------- */
function toast(msg, err) { const box = $('#toasts'), host = dlg().open ? dlg() : document.body; if (box.parentNode !== host) host.append(box); const t = document.createElement('div'); t.className = 'toast' + (err ? ' err' : ''); t.textContent = msg; box.append(t); while (box.children.length > 3) box.firstChild.remove(); setTimeout(() => t.remove(), err ? 5200 : 3200); }
const dlg = () => $('#dlg');
function openDlg(title, body, foot = '') {
  $('#dlgBody').innerHTML = `<div class="dh"><h2>${esc(title)}</h2><button class="sm" data-act="close">Close</button></div><div class="db">${body}</div>${foot ? `<div class="df">${foot}</div>` : ''}`;
  if (!dlg().open) dlg().showModal();
}
const closeDlg = () => dlg().open && dlg().close();
const cpName = id => S.counterparties.find(c => c.id === id)?.name || id;
const cpShort = id => S.counterparties.find(c => c.id === id)?.short || id;
const pfName = id => S.portfolios.find(p => p.id === id)?.name || '—';
const chip = s => `<span class="chip ${esc(s)}">${esc(s.charAt(0) + s.slice(1).toLowerCase())}</span>`;
const money = (v, cls = true) => `<span class="num ${cls ? sgn(v) : ''}">${fmt(v, 0)}</span>`;
const opts = (list, sel) => list.map(([v, l]) => `<option value="${esc(v)}"${String(v) === String(sel) ? ' selected' : ''}>${esc(l)}</option>`).join('');
const ccyOpts = sel => opts(CCYS.map(c => [c, c]), sel);
function describe(d) {
  if (d.type.startsWith('MM')) return `${d.ccy} ${big(d.principal)} @ ${fmt(d.rate, 2)}%`;
  if (d.type === 'FXOPT') return `${d.dir === 'BUY' ? 'Long' : 'Short'} ${d.base} ${d.pc.toLowerCase()} ${big(d.notional)} K ${rateFmt(d.strike, d.base, d.quote)}`;
  if (d.type === 'FXSWAP') return `${d.dir === 'BUY' ? 'B/S' : 'S/B'} ${d.base} ${big(d.amount)} ${d.base}${d.quote} ${rateFmt(d.farRate, d.base, d.quote)}`;
  return `${d.dir === 'BUY' ? 'Buy' : 'Sell'} ${d.base} ${big(d.amount)} vs ${d.quote} @ ${rateFmt(d.rate, d.base, d.quote)}`;
}
const charts = [];
function chart(id, draw) { charts.push([id, draw]); }
function mountCharts() {
  for (const [id, draw] of charts.splice(0)) {
    const host = document.getElementById(id); if (!host) continue;
    const svg = host.querySelector('svg'); const run = () => { const W = host.clientWidth, H = host.clientHeight; if (W > 0) svg.innerHTML = draw(W, H); };
    const ro = new ResizeObserver(run); ro.observe(host); run();
  }
}
const niceTicks = (lo, hi, n = 5) => { const span = hi - lo || 1, step0 = span / n, mag = 10 ** Math.floor(Math.log10(step0)), step = [1, 2, 2.5, 5, 10].map(k => k * mag).find(s => span / s <= n) || mag * 10; const t = []; for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-9; v += step) t.push(+v.toFixed(10)); return t; };

/* line chart for history */
function lineSvg(W, H, pts, key, label) {
  const L = 62, R = 74, T = 14, B = 26, vals = pts.map(p => p[key]);
  let lo = Math.min(...vals, 0), hi = Math.max(...vals, 0); const pad = (hi - lo) * 0.1 || 1; lo -= pad; hi += pad;
  const x = i => L + (W - L - R) * (i / Math.max(1, pts.length - 1)), y = v => T + (H - T - B) * (1 - (v - lo) / (hi - lo));
  const ticks = niceTicks(lo, hi, H < 240 ? 3 : 5);
  let s = ticks.map(t => `<line x1="${L}" x2="${W - R}" y1="${y(t)}" y2="${y(t)}" stroke="var(--line)" stroke-width="${t === 0 ? 1.5 : 1}" ${t === 0 ? 'stroke="var(--ink)"' : ''}/><text x="${L - 8}" y="${y(t) + 4}" text-anchor="end">${eur(t)}</text>`).join('');
  const line = pts.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p[key]).toFixed(1)}`).join('');
  s += `<path d="${line}L${x(pts.length - 1)},${y(0)}L${x(0)},${y(0)}Z" fill="var(--em)" opacity=".16"/><path d="${line}" fill="none" stroke="var(--em)" stroke-width="2.5" stroke-linejoin="round"/>`;
  const lv = vals[vals.length - 1];
  s += `<circle cx="${x(pts.length - 1)}" cy="${y(lv)}" r="4.5" fill="var(--em)"/><text class="strong" x="${x(pts.length - 1) + 9}" y="${y(lv) + 4}">${eur(lv)}</text>`;
  const step = Math.ceil(pts.length / (W < 520 ? 4 : 8));
  s += pts.map((p, i) => (i % step === 0 || i === pts.length - 1) ? `<text x="${x(i)}" y="${H - 6}" text-anchor="middle">${i === pts.length - 1 ? 'now' : p.t}</text>` : '').join('');
  return s + (label ? `<text x="${L + 6}" y="${T + 12}">${esc(label)}</text>` : '');
}
/* liquidity ladder (inflows up, outflows down, net dot) */
function ladderSvg(W, H, rows) {
  const L = 60, R = 12, T = 14, B = 30;
  let hi = Math.max(1, ...rows.map(r => r.in)), lo = Math.min(-1, ...rows.map(r => r.out)); const pad = (hi - lo) * 0.08; hi += pad; lo -= pad;
  const y = v => T + (H - T - B) * (1 - (v - lo) / (hi - lo)), bw = (W - L - R) / rows.length;
  let s = niceTicks(lo, hi, 4).map(t => `<line x1="${L}" x2="${W - R}" y1="${y(t)}" y2="${y(t)}" stroke="${t === 0 ? 'var(--ink)' : 'var(--line)'}"/><text x="${L - 8}" y="${y(t) + 4}" text-anchor="end">${eur(t)}</text>`).join('');
  rows.forEach((r, i) => {
    const cx = L + bw * i + bw / 2, w = Math.min(46, bw * 0.55);
    s += `<rect x="${cx - w / 2}" y="${y(r.in)}" width="${w}" height="${y(0) - y(r.in)}" fill="var(--em)"/><rect x="${cx - w / 2}" y="${y(0)}" width="${w}" height="${y(r.out) - y(0)}" fill="var(--neg)" opacity=".8"/>`;
    s += `<circle cx="${cx}" cy="${y(r.in + r.out)}" r="5" fill="var(--bg)" stroke="var(--ink)" stroke-width="2"/><text x="${cx}" y="${H - 8}" text-anchor="middle">${r.label}</text>`;
  });
  return s;
}
function divBars(map, unit = eur) {
  const ents = Object.entries(map).filter(([, v]) => Math.abs(v) > 1);
  const mx = Math.max(1, ...ents.map(([, v]) => Math.abs(v)));
  return `<div class="bars">${ents.sort((a, b) => b[1] - a[1]).map(([k, v]) => `<div class="bar"><span class="lab">${esc(k)}</span><span class="lt">${v < 0 ? `<i style="width:${Math.abs(v) / mx * 100}%"></i>` : ''}</span><span class="rt">${v > 0 ? `<i style="width:${v / mx * 100}%"></i>` : ''}</span><span class="val num ${sgn(v)}">${unit(v)}</span></div>`).join('') || '<p class="muted">No open positions.</p>'}</div>`;
}
const BUCKETS = [['≤7d', 7], ['8–30d', 30], ['1–3m', 91], ['3–6m', 182], ['6–12m', 365], ['>1y', 1e9]];
function ladder(deals, m, ccy) {
  const rows = BUCKETS.map(([label]) => ({ label, in: 0, out: 0 }));
  for (const d of deals) for (const cf of cashflows(d)) if (cf.date >= TODAY && (!ccy || cf.ccy === ccy)) {
    const n = days(TODAY, cf.date), i = BUCKETS.findIndex(([, lim]) => n <= lim), v = toEur(m, cf.ccy, cf.amt);
    if (v > 0) rows[i].in += v; else rows[i].out += v;
  }
  return rows;
}
function cpExposure(m) {
  return S.counterparties.map(c => {
    const ds = S.deals.filter(d => d.cpty === c.id && live(d));
    const mtm = ds.reduce((a, d) => a + pv(d, m), 0);
    const addon = ds.reduce((a, d) => { if (d.type === 'MMLOAN') return a; if (d.type === 'MMDEP') return a; const t = yf(TODAY, maturity(d)); return a + notionalEur(d, m) * (t <= 1 ? 0.01 : 0.05) * (d.type === 'FXOPT' && d.dir === 'SELL' ? 0 : 1); }, 0);
    const exp = Math.max(0, mtm) + addon;
    return { c, n: ds.length, mtm, addon, exp, util: exp / c.limit };
  });
}

/* ---------------- views ---------------- */
const VIEWS = {};
let route = 'dashboard';
const ui = { dealType: 'ALL', dealStatus: 'OPEN', dealQ: '', pf: 'P1', payDir: 'PAY', payStatus: 'OPEN', horizon: 1, ladderCcy: '', selPays: new Set(), cpSel: 'C1' };

VIEWS.dashboard = () => {
  const m = S.market, ds = S.deals.filter(live);
  const P_ = ds.reduce((a, d) => a + pnl(d, m), 0), ex = sumExp(ds, m), v = VaR(ex, m);
  const gross = ds.reduce((a, d) => a + notionalEur(d, m), 0);
  const due = S.payments.filter(p => p.dir === 'PAY' && ['PENDING', 'RELEASED', 'REPAIR'].includes(p.status) && p.date <= addBD(TODAY, 5));
  const breaches = cpExposure(m).filter(x => x.util > 0.9);
  const toVerify = S.deals.filter(d => d.status === 'CAPTURED').length, toConfirm = S.deals.filter(d => d.status === 'VERIFIED').length;
  const h = S.history, prev = h.length > 1 ? h[h.length - 2].pnl : P_;
  const fxE = Object.fromEntries(CCYS.filter(c => c !== BASE).map(c => [c, toEur(m, c, ex[c] || 0)]));
  chart('fMtm', (W, H) => lineSvg(W, H, h, 'pnl'));
  const lad = ladder(ds, m);
  chart('fLad', (W, H) => ladderSvg(W, H, lad));
  const ups = S.payments.filter(p => p.date >= TODAY && !['SENT', 'MATCHED', 'CANCELLED'].includes(p.status)).sort((a, b) => a.date.localeCompare(b.date)).slice(0, 7);
  const cpx = cpExposure(m).sort((a, b) => b.util - a.util);
  const big1 = Object.entries(fxE).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]))[0];
  return `
  <div class="vhead"><div><h1>Book ${P_ >= 0 ? 'up' : 'down'} ${eur(Math.abs(P_))}; FX VaR ${eur(v.total)} at 99%</h1>
  <p>${ds.length} live deals across ${S.portfolios.length} portfolios, valued ${dfmt(TODAY)} against the market data screen. Largest open FX position: ${big1 ? `${esc(big1[0])} ${eur(big1[1])}` : 'none'}.</p></div>
  <div class="actions"><button class="pri" data-act="newDeal">New deal</button><button data-act="tick">Market tick</button></div></div>
  <div class="kpis">
    <div class="kpi"><div class="l">Unrealised P&amp;L</div><div class="v ${sgn(P_)}">${eur(P_)}</div><div class="s">${P_ - prev >= 0 ? '+' : ''}${eur(P_ - prev)} last tick</div></div>
    <div class="kpi"><div class="l">1-day VaR 99%</div><div class="v">${eur(v.total)}</div><div class="s">10-day ${eur(v.total * Math.sqrt(10))}</div></div>
    <div class="kpi"><div class="l">Gross notional</div><div class="v">${eur(gross)}</div><div class="s">${ds.length} live deals</div></div>
    <div class="kpi ${due.some(p => p.status === 'REPAIR') ? 'alert' : ''}"><div class="l">Payments next 5 days</div><div class="v">${due.length}</div><div class="s">${eur(due.reduce((a, p) => a + toEur(m, p.ccy, p.amount), 0))} outgoing</div></div>
    <div class="kpi ${toVerify + toConfirm ? 'alert' : ''}"><div class="l">Workflow queue</div><div class="v">${toVerify + toConfirm}</div><div class="s">${toVerify} to verify · ${toConfirm} to confirm</div></div>
    <div class="kpi ${breaches.length ? 'alert' : ''}"><div class="l">Limits above 90%</div><div class="v">${breaches.length}</div><div class="s">of ${S.counterparties.length} counterparties</div></div>
  </div>
  <div class="grid2">
    <section class="panel"><h2>Unrealised P&amp;L across market ticks</h2><p class="sub">Full revaluation of every live deal at each tick. Press “Live market” in the header to stream ticks.</p><div class="fig" id="fMtm"><svg></svg></div></section>
    <section class="panel"><h2>Net FX exposure</h2><p class="sub">Present value per currency in EUR, options delta-adjusted. Long right, short left.</p>${divBars(fxE)}
      <div class="legend"><span>VaR contribution: ${Object.entries(v.comp).filter(([, x]) => Math.abs(x) > 1).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([c, x]) => `${c} ${eur(x)}`).join(' · ') || '—'}</span></div></section>
  </div>
  <div class="grid3">
    <section class="panel"><h2>Liquidity ladder</h2><p class="sub">All currencies in EUR; dot = net flow per bucket.</p><div class="fig short" id="fLad"><svg></svg></div>
      <div class="legend"><span><i style="background:var(--em)"></i>Inflows</span><span><i style="background:var(--neg)"></i>Outflows</span></div></section>
    <section class="panel"><h2>Upcoming settlements</h2><p class="sub">Next payment instructions by value date.</p><div class="scroll"><table><tbody>${ups.map(p => `<tr class="click" data-act="openDeal" data-id="${p.dealId}"><td class="num">${dfmt(p.date)}</td><td>${esc(cpShort(p.cpty))}</td><td class="r num ${p.dir === 'PAY' ? 'neg' : 'pos'}">${p.dir === 'PAY' ? '−' : '+'}${big(p.amount)} ${p.ccy}</td><td>${chip(p.status)}</td></tr>`).join('')}</tbody></table></div></section>
    <section class="panel"><h2>Counterparty limits</h2><p class="sub">Exposure = positive MTM + add-on, against approved limit.</p>${cpx.map(x => `<div class="hbar"><span>${esc(x.c.name)}</span><span class="track"><i class="${x.util > 1 ? 'bad' : x.util > 0.75 ? 'warn' : ''}" style="width:${Math.min(100, x.util * 100)}%"></i></span><span class="num">${fmt(x.util * 100, 0)}%</span></div>`).join('')}</section>
  </div>`;
};

VIEWS.deals = () => {
  const m = S.market, q = ui.dealQ.toLowerCase();
  const list = S.deals.filter(d => (ui.dealType === 'ALL' || (ui.dealType === 'FX' ? ['FXSPOT', 'FXFWD', 'FXSWAP'].includes(d.type) : ui.dealType === 'MM' ? d.type.startsWith('MM') : d.type === 'FXOPT'))
    && (ui.dealStatus === 'ALL' || (ui.dealStatus === 'OPEN' ? live(d) : d.status === ui.dealStatus))
    && (!q || [d.id, cpName(d.cpty), describe(d), pfName(d.portfolio), d.trader].join(' ').toLowerCase().includes(q))).sort((a, b) => b.tradeDate.localeCompare(a.tradeDate) || b.id.localeCompare(a.id));
  const tot = list.reduce((a, d) => a + pnl(d, m), 0);
  const seg = (k, vals) => `<span class="seg">${vals.map(([v, l]) => `<button data-act="ui" data-k="${k}" data-v="${v}" aria-pressed="${ui[k] === v}">${l}</button>`).join('')}</span>`;
  return `<div class="vhead"><div><h1>Transaction manager</h1><p>Capture, verify and confirm FX, money-market and option deals. Four-eyes control: the capturer cannot verify; only back office confirms.</p></div>
  <div class="actions"><button class="pri" data-act="newDeal">New deal</button></div></div>
  <div class="filters">${seg('dealType', [['ALL', 'All'], ['FX', 'FX'], ['MM', 'Money market'], ['OPT', 'Options']])}
  <select id="fStatus" aria-label="Status">${opts([['OPEN', 'Live deals'], ['ALL', 'All statuses'], ...FLOW.map(s => [s, s.charAt(0) + s.slice(1).toLowerCase()]), ['CANCELLED', 'Cancelled']], ui.dealStatus)}</select>
  <input id="fQ" type="search" placeholder="Search id, counterparty, trader…" value="${esc(ui.dealQ)}" style="min-width:220px"></div>
  <div class="scroll"><table class="stack"><thead><tr><th>Deal</th><th>Type</th><th>Trade</th><th>Counterparty</th><th>Details</th><th>Maturity</th><th>Portfolio</th><th class="r">P&amp;L (EUR)</th><th>Status</th><th>Payment file</th></tr></thead><tbody>
  ${list.map(d => `<tr class="click" data-act="openDeal" data-id="${d.id}"><td data-l="Deal" class="mono">${d.id}</td><td data-l="Type">${TYPES[d.type]}</td><td data-l="Trade" class="num">${dfmt(d.tradeDate)}</td><td data-l="Counterparty">${esc(cpShort(d.cpty))}</td><td data-l="Details">${esc(describe(d))}</td><td data-l="Maturity" class="num">${dfmt(maturity(d))}</td><td data-l="Portfolio">${esc(pfName(d.portfolio))}</td><td data-l="P&L" class="r">${money(pnl(d, m))}</td><td data-l="Status">${chip(d.status)}</td><td data-l="Payment file"><button class="sm ghost" data-act="dealXml" data-id="${d.id}">XML</button></td></tr>`).join('') || '<tr><td colspan="10" class="muted">No deals match these filters.</td></tr>'}
  </tbody><tfoot><tr><td colspan="7" data-l="Total">${list.length} deals</td><td class="r" data-l="P&L">${money(tot)}</td><td colspan="2"></td></tr></tfoot></table></div>`;
};

VIEWS.portfolios = () => {
  const m = S.market;
  const stats = S.portfolios.map(p => { const ds = S.deals.filter(d => d.portfolio === p.id && live(d)); const ex = sumExp(ds, m); return { p, ds, pnl: ds.reduce((a, d) => a + pnl(d, m), 0), pv: totalPv(ds, m), gross: ds.reduce((a, d) => a + notionalEur(d, m), 0), var: VaR(ex, m).total, ex }; });
  const sel = stats.find(s => s.p.id === ui.pf) || stats[0]; if (!sel) return '<p>No portfolios.</p>';
  const prod = {}; sel.ds.forEach(d => { prod[TYPES[d.type]] = (prod[TYPES[d.type]] || 0) + notionalEur(d, m); });
  const pmx = Math.max(1, ...Object.values(prod));
  const fxE = Object.fromEntries(CCYS.filter(c => c !== BASE).map(c => [c, toEur(m, c, sel.ex[c] || 0)]));
  const tenor = BUCKETS.map(([l, lim], i) => [l, sel.ds.filter(d => { const n = days(TODAY, maturity(d)); return n <= lim && (i === 0 || n > BUCKETS[i - 1][1]); }).reduce((a, d) => a + notionalEur(d, m), 0)]);
  const tmx = Math.max(1, ...tenor.map(t => t[1]));
  const divers = stats.reduce((a, s) => a + s.var, 0), totVar = VaR(sumExp(S.deals.filter(live), m), m).total;
  return `<div class="vhead"><div><h1>Portfolio manager</h1><p>Books by strategy. Diversification: stand-alone VaRs add up to ${eur(divers)}, the combined book runs ${eur(totVar)}, a benefit of ${eur(divers - totVar)}.</p></div>
  <div class="actions"><button data-act="newPf">New portfolio</button></div></div>
  <div class="grid2" style="grid-template-columns:minmax(0,1fr) minmax(0,2.2fr)">
    <div class="pf">${stats.map(s => `<button class="pfcard" data-act="ui" data-k="pf" data-v="${s.p.id}" aria-pressed="${s.p.id === sel.p.id}"><div class="t">${esc(s.p.name)}</div><div class="m"><span>${s.ds.length} deals</span><span>P&amp;L <b class="${sgn(s.pnl)}">${eur(s.pnl)}</b></span><span>VaR ${eur(s.var)}</span></div></button>`).join('')}</div>
    <div class="panel">
      <div class="vhead" style="margin-bottom:8px"><div><h2>${esc(sel.p.name)}</h2><p>${esc(sel.p.strategy)} · Owner ${esc(sel.p.owner)}</p></div></div>
      <div class="kpis" style="margin-bottom:16px">
        <div class="kpi"><div class="l">Unrealised P&amp;L</div><div class="v ${sgn(sel.pnl)}">${eur(sel.pnl)}</div></div>
        <div class="kpi"><div class="l">Market value</div><div class="v">${eur(sel.pv)}</div></div>
        <div class="kpi"><div class="l">Gross notional</div><div class="v">${eur(sel.gross)}</div></div>
        <div class="kpi"><div class="l">VaR 1d 99%</div><div class="v">${eur(sel.var)}</div></div>
      </div>
      <div class="grid3" style="margin-bottom:12px">
        <div><h3>FX exposure</h3><p class="sub">EUR equivalent</p>${divBars(fxE)}</div>
        <div><h3>Product mix</h3><p class="sub">Notional EUR</p>${Object.entries(prod).map(([k, v]) => `<div class="hbar" style="grid-template-columns:7.5em minmax(0,1fr) max-content"><span>${k}</span><span class="track"><i style="width:${v / pmx * 100}%"></i></span><span class="num">${eur(v)}</span></div>`).join('') || '<p class="muted">Empty</p>'}</div>
        <div><h3>Maturity profile</h3><p class="sub">Notional EUR by remaining tenor</p>${tenor.map(([k, v]) => `<div class="hbar" style="grid-template-columns:4.5em minmax(0,1fr) max-content"><span>${k}</span><span class="track"><i style="width:${v / tmx * 100}%"></i></span><span class="num">${eur(v)}</span></div>`).join('')}</div>
      </div>
      <div class="scroll"><table class="stack"><thead><tr><th>Deal</th><th>Details</th><th>Counterparty</th><th>Maturity</th><th class="r">P&amp;L</th><th>Status</th></tr></thead><tbody>
      ${sel.ds.map(d => `<tr class="click" data-act="openDeal" data-id="${d.id}"><td data-l="Deal" class="mono">${d.id}</td><td data-l="Details">${esc(describe(d))}</td><td data-l="Counterparty">${esc(cpShort(d.cpty))}</td><td data-l="Maturity" class="num">${dfmt(maturity(d))}</td><td data-l="P&L" class="r">${money(pnl(d, m))}</td><td data-l="Status">${chip(d.status)}</td></tr>`).join('') || '<tr><td colspan="6" class="muted">No live deals. Assign deals from the deal ticket.</td></tr>'}
      </tbody></table></div>
    </div>
  </div>`;
};

const SCEN = [
  ['EUR +10% vs all', m => { for (const c of CCYS) if (c !== BASE) m.spot[c] *= 1.10; }],
  ['EUR −10% vs all', m => { for (const c of CCYS) if (c !== BASE) m.spot[c] *= 0.90; }],
  ['USD −10% (EURUSD up)', m => { m.spot.USD *= 1.10; }],
  ['GBP −8% (Brexit-style)', m => { m.spot.GBP *= 1.08; }],
  ['CHF +7% safe-haven', m => { m.spot.CHF *= 0.93; }],
  ['JPY +12% carry unwind', m => { m.spot.JPY *= 0.88; }],
  ['Rates +100 bp parallel', m => { for (const c of CCYS) m.rates[c] += 0.01; }],
  ['Rates −100 bp parallel', m => { for (const c of CCYS) m.rates[c] -= 0.01; }],
  ['Vols +5 pts', m => { for (const c of CCYS) if (c !== BASE) m.vols[c] += 0.05; }],
  ['Risk-off combo', m => { m.spot.USD *= 0.95; m.spot.CHF *= 0.94; m.spot.JPY *= 0.92; m.spot.GBP *= 1.04; m.spot.SEK *= 1.06; m.spot.NOK *= 1.07; for (const c of CCYS) if (c !== BASE) m.vols[c] += 0.04; }],
];
VIEWS.risk = () => {
  const m = S.market, ds = S.deals.filter(live), ex = sumExp(ds, m), v = VaR(ex, m, ui.horizon), base = totalPv(ds, m);
  const scen = SCEN.map(([n, f]) => { const mm = cloneM(m); f(mm); return [n, totalPv(ds, mm) - base]; });
  const smx = Math.max(1, ...scen.map(s => Math.abs(s[1])));
  const pv01 = CCYS.map(c => { const mm = cloneM(m); mm.rates[c] += 0.0001; return [c, totalPv(ds, mm) - base]; }).filter(x => Math.abs(x[1]) > 0.5);
  const optsL = ds.filter(d => d.type === 'FXOPT').map(d => { const o = optVal(d, m), s = d.dir === 'BUY' ? 1 : -1; return { d, o, s }; });
  const cs = CCYS.filter(c => c !== BASE);
  const cpx = cpExposure(m);
  const lad = ladder(ds, m, ui.ladderCcy);
  chart('fLad2', (W, H) => ladderSvg(W, H, lad));
  const seg = (k, vals) => `<span class="seg">${vals.map(([vv, l]) => `<button data-act="ui" data-k="${k}" data-v="${vv}" aria-pressed="${String(ui[k]) === String(vv)}">${l}</button>`).join('')}</span>`;
  const worst = scen.slice().sort((a, b) => a[1] - b[1])[0];
  return `<div class="vhead"><div><h1>Risk analyzer</h1><p>Worst stress scenario: <b>${esc(worst[0])}</b> at ${eur(worst[1])}. VaR is variance-covariance on FX positions (vol and correlation from Market data); stresses are full revaluations.</p></div>
  <div class="actions">${seg('horizon', [[1, '1-day'], [10, '10-day']])}</div></div>
  <div class="grid2e">
    <section class="panel"><h2>Value at Risk ${ui.horizon}-day, 99%: ${eur(v.total)}</h2><p class="sub">Position, volatility and component VaR per currency (components sum to total).</p>
      <div class="scroll"><table class="stack"><thead><tr><th>Ccy</th><th class="r">Position EUR</th><th class="r">Vol</th><th class="r">Spot</th><th class="r">Comp. VaR</th><th class="r">Share</th></tr></thead><tbody>
      ${cs.map(c => `<tr><td data-l="Ccy"><b>${c}</b></td><td class="r" data-l="Position">${money(v.w[c])}</td><td class="r num" data-l="Vol">${fmt(m.vols[c] * 100, 1)}%</td><td class="r num" data-l="Spot">${fmt(m.spot[c], 4)}</td><td class="r num" data-l="Comp. VaR">${fmt(v.comp[c], 0)}</td><td class="r num" data-l="Share">${v.total ? fmt(v.comp[c] / v.total * 100, 0) : 0}%</td></tr>`).join('')}
      </tbody><tfoot><tr><td data-l="Total">Total</td><td class="r" data-l="Net">${money(Object.values(v.w).reduce((a, b) => a + b, 0))}</td><td></td><td></td><td class="r num" data-l="VaR">${fmt(v.total, 0)}</td><td class="r" data-l="">100%</td></tr></tfoot></table></div></section>
    <section class="panel"><h2>Stress tests</h2><p class="sub">Change in book value (EUR) after full revaluation of all live deals.</p>
      ${scen.map(([n, d]) => `<div class="bar" style="grid-template-columns:minmax(9em,13em) minmax(0,1fr) minmax(0,1fr) max-content"><span>${esc(n)}</span><span class="lt">${d < 0 ? `<i style="width:${-d / smx * 100}%"></i>` : ''}</span><span class="rt">${d > 0 ? `<i style="width:${d / smx * 100}%"></i>` : ''}</span><span class="val num ${sgn(d)}">${eur(d)}</span></div>`).join('')}
      <form id="customShock" class="filters" style="margin-top:14px"><b>Custom:</b><select name="c" aria-label="Currency">${opts(cs.map(c => [c, c]), 'USD')}</select><select name="k" aria-label="Move">${opts([['spot', 'spot % (ccy weakens +)'], ['rate', 'rate bp'], ['vol', 'vol pts']], 'spot')}</select><input name="x" type="number" step="any" value="5" style="width:90px" aria-label="Size"><button class="sm">Run</button><span id="customOut" class="num"></span></form></section>
  </div>
  <div class="grid2e">
    <section class="panel"><h2>Interest-rate sensitivity (PV01)</h2><p class="sub">Change in book value for +1 bp per currency curve.</p>
      <div class="scroll"><table><thead><tr><th>Ccy</th><th class="r">PV01 (EUR)</th><th class="r">+100 bp approx.</th><th class="r">Rate</th></tr></thead><tbody>${pv01.map(([c, x]) => `<tr><td><b>${c}</b></td><td class="r">${money(x)}</td><td class="r">${money(x * 100)}</td><td class="r num">${fmt(m.rates[c] * 100, 2)}%</td></tr>`).join('')}</tbody></table></div></section>
    <section class="panel"><h2>Liquidity gap</h2><p class="sub">Contractual cash flows by bucket.</p>
      <div class="filters">${seg('ladderCcy', [['', 'All (EUR eq.)'], ...CCYS.slice(0, 4).map(c => [c, c])])}</div><div class="fig short" id="fLad2"><svg></svg></div></section>
  </div>
  <section class="panel" style="margin-bottom:20px"><h2>Option Greeks</h2><p class="sub">Garman-Kohlhagen. Delta in base currency, vega per vol point, theta per day, all position-signed.</p>
    <div class="scroll"><table class="stack"><thead><tr><th>Deal</th><th>Option</th><th class="r">Spot</th><th class="r">Strike</th><th class="r">Vol</th><th class="r">Days</th><th class="r">Value EUR</th><th class="r">Delta</th><th class="r">Gamma (1%)</th><th class="r">Vega EUR</th><th class="r">Theta EUR</th></tr></thead><tbody>
    ${optsL.map(({ d, o, s }) => `<tr class="click" data-act="openDeal" data-id="${d.id}"><td data-l="Deal" class="mono">${d.id}</td><td data-l="Option">${esc(describe(d))}</td><td class="r num" data-l="Spot">${rateFmt(o.S, d.base, d.quote)}</td><td class="r num" data-l="Strike">${rateFmt(d.strike, d.base, d.quote)}</td><td class="r num" data-l="Vol">${fmt(o.vol * 100, 1)}%</td><td class="r num" data-l="Days">${Math.round(o.T * 365)}</td><td class="r" data-l="Value">${money(s * toEur(m, d.quote, o.price * d.notional))}</td><td class="r" data-l="Delta">${money(s * o.delta * d.notional)}</td><td class="r" data-l="Gamma">${money(s * o.gamma * d.notional * o.S * 0.01)}</td><td class="r" data-l="Vega">${money(s * toEur(m, d.quote, o.vega * d.notional))}</td><td class="r" data-l="Theta">${money(s * toEur(m, d.quote, o.theta * d.notional))}</td></tr>`).join('') || '<tr><td colspan="11" class="muted">No live options.</td></tr>'}
    </tbody></table></div></section>
  <section class="panel"><h2>Counterparty credit exposure</h2><p class="sub">Net MTM (floored at zero) plus add-on of 1% (≤1y) or 5% (&gt;1y) of FX notional; deposits count at present value.</p>
    <div class="scroll"><table class="stack"><thead><tr><th>Counterparty</th><th>Rating</th><th class="r">Deals</th><th class="r">Net MTM</th><th class="r">Add-on</th><th class="r">Exposure</th><th class="r">Limit</th><th>Utilisation</th></tr></thead><tbody>
    ${cpx.map(x => `<tr><td data-l="Counterparty">${esc(x.c.name)}</td><td data-l="Rating">${esc(x.c.rating)}</td><td class="r num" data-l="Deals">${x.n}</td><td class="r" data-l="Net MTM">${money(x.mtm)}</td><td class="r num" data-l="Add-on">${fmt(x.addon, 0)}</td><td class="r num" data-l="Exposure">${fmt(x.exp, 0)}</td><td class="r num" data-l="Limit">${eur(x.c.limit)}</td><td data-l="Utilisation" style="min-width:140px"><div class="hbar" style="grid-template-columns:minmax(0,1fr) max-content;margin:0"><span class="track"><i class="${x.util > 1 ? 'bad' : x.util > 0.75 ? 'warn' : ''}" style="width:${Math.min(100, x.util * 100)}%"></i></span><span class="num">${fmt(x.util * 100, 0)}%</span></div></td></tr>`).join('')}
    </tbody></table></div></section>`;
};

VIEWS.settlements = () => {
  const m = S.market;
  const list = S.payments.filter(p => p.dir === ui.payDir && (ui.payStatus === 'ALL' || (ui.payStatus === 'OPEN' ? !['SENT', 'MATCHED', 'CANCELLED'].includes(p.status) : p.status === ui.payStatus))).sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
  for (const id of [...ui.selPays]) if (!list.some(p => p.id === id)) ui.selPays.delete(id);
  const sel = list.filter(p => ui.selPays.has(p.id));
  const seg = (k, vals) => `<span class="seg">${vals.map(([vv, l]) => `<button data-act="ui" data-k="${k}" data-v="${vv}" aria-pressed="${ui[k] === vv}">${l}</button>`).join('')}</span>`;
  const repair = S.payments.filter(p => p.status === 'REPAIR').length;
  const rel = S.payments.filter(p => p.status === 'RELEASED');
  return `<div class="vhead"><div><h1>Settlements</h1><p>Payment instructions are generated from confirmed deals using each counterparty's standard settlement instructions. Released payments go out as an ISO 20022 <b>pain.001.001.09</b> customer credit transfer file.</p></div>
  <div class="actions"><button class="pri" data-act="genFile" ${rel.length ? '' : 'disabled'}>Create pain.001 (${rel.length} released)</button></div></div>
  ${repair ? `<p class="note">${repair} payment${repair > 1 ? 's are' : ' is'} in repair: no active SSI for that currency. Add the SSI under Counterparties, then press “Re-enrich”.</p>` : ''}
  <div class="filters" style="margin-top:12px">${seg('payDir', [['PAY', 'Outgoing'], ['RECEIVE', 'Incoming']])}
  <select id="fPay" aria-label="Status">${opts([['OPEN', 'Open'], ['ALL', 'All'], ...(ui.payDir === 'PAY' ? ['PENDING', 'REPAIR', 'RELEASED', 'SENT'] : ['EXPECTED', 'MATCHED']).map(s => [s, s.charAt(0) + s.slice(1).toLowerCase()])], ui.payStatus)}</select>
  ${ui.payDir === 'PAY' ? `<button class="sm" data-act="release" ${sel.some(p => p.status === 'PENDING') ? '' : 'disabled'}>Release selected (${sel.filter(p => p.status === 'PENDING').length})</button><button class="sm ghost" data-act="unrelease" ${sel.some(p => p.status === 'RELEASED') ? '' : 'disabled'}>Un-release</button><button class="sm ghost" data-act="reenrich">Re-enrich SSIs</button>`
      : `<button class="sm" data-act="match" ${sel.some(p => p.status === 'EXPECTED') ? '' : 'disabled'}>Match receipts (${sel.filter(p => p.status === 'EXPECTED').length})</button>`}</div>
  <div class="scroll"><table class="stack"><thead><tr><th><input type="checkbox" id="selAll" aria-label="Select all" style="width:auto" ${list.length && sel.length === list.length ? 'checked' : ''}></th><th>Instruction</th><th>Value date</th><th>Deal</th><th>Counterparty</th><th class="r">Amount</th><th>Ccy</th><th>Beneficiary bank / account</th><th>Status</th></tr></thead><tbody>
  ${list.map(p => { const cp = S.counterparties.find(c => c.id === p.cpty), ssi = cp?.ssis.find(s => s.id === p.ssiId); return `<tr><td data-l="Select"><input type="checkbox" data-sel="${p.id}" ${ui.selPays.has(p.id) ? 'checked' : ''} style="width:auto" aria-label="Select ${p.id}"></td><td data-l="Instruction" class="mono">${p.id}</td><td data-l="Value date" class="num">${dfmt(p.date)}</td><td data-l="Deal"><a href="#deals" data-act="openDeal" data-id="${p.dealId}" class="mono">${p.dealId}</a> <span class="muted">${esc(p.leg)}</span></td><td data-l="Counterparty">${esc(cp?.short)}</td><td data-l="Amount" class="r num">${fmtC(p.amount, p.ccy)}</td><td data-l="Ccy">${p.ccy}</td><td data-l="Beneficiary" class="mono">${ssi ? esc(ssi.bankBic + ' · ' + ssi.account) : '<span class="neg">missing SSI</span>'}</td><td data-l="Status">${chip(p.status)}</td></tr>`; }).join('') || '<tr><td colspan="9" class="muted">Nothing here.</td></tr>'}
  </tbody><tfoot><tr><td colspan="5" data-l="Selected">${sel.length} of ${list.length} selected</td><td class="r num" data-l="EUR eq.">${eur(sel.reduce((a, p) => a + toEur(m, p.ccy, p.amount), 0))}</td><td colspan="3"></td></tr></tfoot></table></div>
  <h2 style="margin:28px 0 10px">Payment files</h2>
  <div class="scroll"><table class="stack"><thead><tr><th>Message id</th><th>Created</th><th>By</th><th class="r">Transactions</th><th class="r">Control sum</th><th>Batches</th><th></th></tr></thead><tbody>
  ${S.files.map(f => `<tr><td data-l="Message id" class="mono">${f.msgId}</td><td data-l="Created" class="num">${new Date(f.created).toLocaleString('en-GB')}</td><td data-l="By">${esc(f.by)}</td><td class="r num" data-l="Transactions">${f.nb}</td><td class="r num" data-l="Control sum">${fmt(+f.ctrl, 2)}</td><td data-l="Batches">${f.groups}</td><td data-l=""><button class="sm" data-act="viewFile" data-id="${f.msgId}">View XML</button></td></tr>`).join('') || '<tr><td colspan="7" class="muted">No files yet. Select pending payments, release them, then create a pain.001 file.</td></tr>'}
  </tbody></table></div>`;
};

VIEWS.counterparties = () => {
  const c = S.counterparties.find(x => x.id === ui.cpSel) || S.counterparties[0];
  const nDeals = id => S.deals.filter(d => d.cpty === id && live(d)).length;
  return `<div class="vhead"><div><h1>Counterparties &amp; SSIs</h1><p>Banks you trade with, their credit limits and standard settlement instructions per currency. IBANs and BICs are validated on entry.</p></div>
  <div class="actions"><button data-act="editCp" data-id="">New counterparty</button></div></div>
  <div class="scroll"><table class="stack"><thead><tr><th>Name</th><th>BIC</th><th>LEI</th><th>Country</th><th>Rating</th><th class="r">Limit</th><th class="r">Live deals</th><th class="r">SSIs</th><th></th></tr></thead><tbody>
  ${S.counterparties.map(x => `<tr class="click" data-act="ui" data-k="cpSel" data-v="${x.id}" ${x.id === c.id ? 'style="background:var(--em-soft)"' : ''}><td data-l="Name"><b>${esc(x.name)}</b></td><td data-l="BIC" class="mono">${esc(x.bic)}</td><td data-l="LEI" class="mono">${esc(x.lei)}</td><td data-l="Country">${esc(x.country)}</td><td data-l="Rating">${esc(x.rating)}</td><td class="r num" data-l="Limit">${eur(x.limit)}</td><td class="r num" data-l="Live deals">${nDeals(x.id)}</td><td class="r num" data-l="SSIs">${x.ssis.filter(s => s.active).length}</td><td data-l=""><button class="sm ghost" data-act="editCp" data-id="${x.id}">Edit</button></td></tr>`).join('')}
  </tbody></table></div>
  <div class="vhead" style="margin-top:26px"><div><h2>SSIs: ${esc(c.name)}</h2><p>Used to enrich payment instructions. Missing currencies: ${CCYS.filter(cc => !c.ssis.some(s => s.ccy === cc && s.active)).join(', ') || 'none'}.</p></div><div class="actions"><button class="pri" data-act="editSsi" data-cp="${c.id}" data-id="">Add SSI</button></div></div>
  <div class="scroll"><table class="stack"><thead><tr><th>Ccy</th><th>Beneficiary bank</th><th>BIC</th><th>Account / IBAN</th><th>Intermediary</th><th>Check</th><th>Status</th><th></th></tr></thead><tbody>
  ${c.ssis.map(s => { const isI = /^[A-Z]{2}\d{2}/.test(s.account); return `<tr><td data-l="Ccy"><b>${s.ccy}</b></td><td data-l="Bank">${esc(s.bankName)}</td><td data-l="BIC" class="mono">${esc(s.bankBic)}</td><td data-l="Account" class="mono">${esc(s.account)}</td><td data-l="Intermediary" class="mono">${esc(s.intermediaryBic || '—')}</td><td data-l="Check">${bicValid(s.bankBic) && (!isI || ibanValid(s.account)) ? '<span class="pos">Valid</span>' : '<span class="neg">Invalid</span>'}</td><td data-l="Status">${s.active ? chip('CONFIRMED').replace('Confirmed', 'Active') : chip('CANCELLED').replace('Cancelled', 'Inactive')}</td><td data-l=""><button class="sm ghost" data-act="editSsi" data-cp="${c.id}" data-id="${s.id}">Edit</button></td></tr>`; }).join('')}
  </tbody></table></div>
  <h2 style="margin:28px 0 10px">Own accounts (debtor side of pain.001)</h2>
  <div class="scroll"><table class="stack"><thead><tr><th>Ccy</th><th>Account name</th><th>Bank</th><th>BIC</th><th>Account / IBAN</th></tr></thead><tbody>
  ${S.accounts.map(a => `<tr><td data-l="Ccy"><b>${a.ccy}</b></td><td data-l="Name">${esc(a.name)}</td><td data-l="Bank">${esc(a.bank)}</td><td data-l="BIC" class="mono">${esc(a.bic)}</td><td data-l="Account" class="mono">${esc(a.account)}</td></tr>`).join('')}
  </tbody></table></div>`;
};

VIEWS.market = () => {
  const m = S.market;
  return `<div class="vhead"><div><h1>Market data</h1><p>Spot is quoted as units per 1 EUR; rates are flat continuously compounded zero rates; vols are annual FX vols against EUR. Every number on every screen revalues from this table.</p></div>
  <div class="actions"><button data-act="tick">Market tick</button><button class="ghost" data-act="resetMkt">Reset to seed</button></div></div>
  <form id="mktForm"><div class="scroll"><table><thead><tr><th>Ccy</th><th class="r">Spot (per EUR)</th><th class="r">EURxxx 3M fwd</th><th class="r">Fwd points</th><th class="r">Zero rate %</th><th class="r">Vol %</th></tr></thead><tbody>
  ${CCYS.map(c => { const f = fwd(m, BASE, c, addM(spotDate(), 3)), pts = (f - pair(m, BASE, c)) * (c === 'JPY' ? 100 : 10000); return `<tr><td><b>${c}</b></td><td class="r">${c === BASE ? '1' : `<input name="spot_${c}" type="number" step="any" value="${+m.spot[c].toFixed(6)}" style="width:120px;text-align:right">`}</td><td class="r num">${c === BASE ? '—' : rateFmt(f, BASE, c)}</td><td class="r num ${sgn(pts)}">${c === BASE ? '—' : fmt(pts, 1)}</td><td class="r"><input name="rate_${c}" type="number" step="0.01" value="${+(m.rates[c] * 100).toFixed(4)}" style="width:100px;text-align:right"></td><td class="r">${c === BASE ? '—' : `<input name="vol_${c}" type="number" step="0.1" value="${+(m.vols[c] * 100).toFixed(3)}" style="width:90px;text-align:right">`}</td></tr>`; }).join('')}
  </tbody></table></div>
  <div class="filters" style="margin-top:12px"><label class="f" style="display:flex;align-items:center;gap:8px">Cross-currency correlation <input name="corr" type="number" step="0.05" min="-1" max="1" value="${m.corr}" style="width:90px"></label><button class="pri">Apply &amp; revalue</button></div></form>
  <h2 style="margin:26px 0 10px">Cross rates</h2>
  <div class="scroll"><table><thead><tr><th></th>${CCYS.map(c => `<th class="r">${c}</th>`).join('')}</tr></thead><tbody>
  ${CCYS.map(b => `<tr><td><b>${b}</b></td>${CCYS.map(q => `<td class="r num">${b === q ? '—' : rateFmt(pair(m, b, q), b, q)}</td>`).join('')}</tr>`).join('')}
  </tbody></table></div>`;
};

VIEWS.audit = () => `<div class="vhead"><div><h1>Audit trail &amp; data</h1><p>Every action is logged with user and time. Data is stored ${mode === 'server' ? 'by the Node server in <span class="mono">treasury/data/db.json</span> (pain.001 files in <span class="mono">data/outbox/</span>)' : 'in this browser. Run <span class="mono">node server.js</span> to store it in a JSON file instead'}.</p></div>
  <div class="actions"><button data-act="export">Export JSON</button><label class="btn" style="display:inline-flex;align-items:center;position:relative">Import JSON<input type="file" id="importFile" accept="application/json,.json" style="position:absolute;inset:0;opacity:0;cursor:pointer"></label><button class="danger" data-act="reset">Reset demo data</button></div></div>
  <div class="scroll"><table class="stack"><thead><tr><th>Time</th><th>User</th><th>Action</th><th>Reference</th></tr></thead><tbody>
  ${S.audit.slice(0, 200).map(a => `<tr><td data-l="Time" class="num">${new Date(a.ts).toLocaleString('en-GB')}</td><td data-l="User">${esc(a.user)}</td><td data-l="Action">${esc(a.action)}</td><td data-l="Ref" class="mono">${esc(a.ref)}</td></tr>`).join('')}
  </tbody></table></div>`;

function render() {
  const r = location.hash.slice(1);
  route = VIEWS[r] ? r : 'dashboard';
  document.querySelectorAll('#nav a').forEach(a => { if (a.getAttribute('href') === '#' + route) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current'); });
  charts.length = 0;
  const y = window.scrollY;
  $('#main').innerHTML = VIEWS[route]();
  window.scrollTo(0, y);
  mountCharts();
  $('#entityName').textContent = S.entity.name + ' · reporting in EUR · ' + dfmt(TODAY);
}

/* ---------------- deal ticket ---------------- */
function ticketHtml(t) {
  const m = S.market, cpO = opts(S.counterparties.map(c => [c.id, c.name]), t.cpty), pfO = opts(S.portfolios.map(p => [p.id, p.name]), t.portfolio);
  const common = `<label class="f">Product<select name="type">${opts(Object.entries(TYPES), t.type)}</select></label>
    <label class="f">Counterparty<select name="cpty">${cpO}</select></label><label class="f">Portfolio<select name="portfolio">${pfO}</select></label><label class="f">Trade date<input name="tradeDate" type="date" value="${t.tradeDate}"></label>`;
  let f = '';
  if (t.type === 'FXSPOT' || t.type === 'FXFWD') f = `<label class="f">We<select name="dir">${opts([['BUY', 'Buy base'], ['SELL', 'Sell base']], t.dir)}</select></label><label class="f">Base ccy<select name="base">${ccyOpts(t.base)}</select></label><label class="f">Quote ccy<select name="quote">${ccyOpts(t.quote)}</select></label><label class="f">Amount (base)<input name="amount" type="number" step="any" value="${t.amount}"></label><label class="f">Value date<input name="valueDate" type="date" value="${t.valueDate}"></label><label class="f">Rate<input name="rate" type="number" step="any" value="${t.rate}"></label>`;
  if (t.type === 'FXSWAP') f = `<label class="f">Near leg we<select name="dir">${opts([['BUY', 'Buy base (B/S)'], ['SELL', 'Sell base (S/B)']], t.dir)}</select></label><label class="f">Base ccy<select name="base">${ccyOpts(t.base)}</select></label><label class="f">Quote ccy<select name="quote">${ccyOpts(t.quote)}</select></label><label class="f">Amount (base)<input name="amount" type="number" step="any" value="${t.amount}"></label><label class="f">Near date<input name="nearDate" type="date" value="${t.nearDate}"></label><label class="f">Near rate<input name="nearRate" type="number" step="any" value="${t.nearRate}"></label><label class="f">Far date<input name="farDate" type="date" value="${t.farDate}"></label><label class="f">Far rate<input name="farRate" type="number" step="any" value="${t.farRate}"></label>`;
  if (t.type.startsWith('MM')) f = `<label class="f">Currency<select name="ccy">${ccyOpts(t.ccy)}</select></label><label class="f">Principal<input name="principal" type="number" step="any" value="${t.principal}"></label><label class="f">Rate % p.a.<input name="rate" type="number" step="0.0001" value="${t.rate}"></label><label class="f">Start<input name="start" type="date" value="${t.start}"></label><label class="f">Maturity<input name="maturity" type="date" value="${t.maturity}"></label><label class="f">Day count<select name="basis">${opts([[360, 'ACT/360'], [365, 'ACT/365']], t.basis)}</select></label>`;
  if (t.type === 'FXOPT') f = `<label class="f">We<select name="dir">${opts([['BUY', 'Buy (long)'], ['SELL', 'Sell (short)']], t.dir)}</select></label><label class="f">Call / put on base<select name="pc">${opts([['CALL', 'Call'], ['PUT', 'Put']], t.pc)}</select></label><label class="f">Base ccy<select name="base">${ccyOpts(t.base)}</select></label><label class="f">Quote ccy<select name="quote">${ccyOpts(t.quote)}</select></label><label class="f">Notional (base)<input name="notional" type="number" step="any" value="${t.notional}"></label><label class="f">Strike<input name="strike" type="number" step="any" value="${t.strike}"></label><label class="f">Expiry<input name="expiry" type="date" value="${t.expiry}"></label><label class="f">Delivery<input name="deliveryDate" type="date" value="${t.deliveryDate}"></label><label class="f">Premium (quote ccy)<input name="premium" type="number" step="any" value="${t.premium}"></label><label class="f">Premium date<input name="premiumDate" type="date" value="${t.premiumDate}"></label>`;
  return `<form id="ticket"><div class="form">${common}${f}</div></form><div id="tPrice"></div>`;
}
function defaults(type, prev = {}) {
  const m = S.market, t = { type, cpty: prev.cpty || S.counterparties[0].id, portfolio: prev.portfolio || (type.startsWith('MM') ? 'P2' : type === 'FXOPT' ? 'P3' : 'P1'), tradeDate: TODAY };
  const b = prev.base && prev.base !== prev.quote ? prev.base : 'EUR', q = prev.quote && prev.quote !== b ? prev.quote : 'USD', dec = q === 'JPY' ? 3 : 5;
  if (type === 'FXSPOT' || type === 'FXFWD') { const vd = type === 'FXSPOT' ? spotDate() : addM(spotDate(), 3); Object.assign(t, { dir: prev.dir || 'BUY', base: b, quote: q, amount: prev.amount || 5000000, valueDate: vd, rate: +fwd(m, b, q, vd).toFixed(dec) }); }
  if (type === 'FXSWAP') { const nd = spotDate(), fd = addM(nd, 3); Object.assign(t, { dir: prev.dir || 'BUY', base: b, quote: q, amount: prev.amount || 10000000, nearDate: nd, farDate: fd, nearRate: +fwd(m, b, q, nd).toFixed(dec), farRate: +fwd(m, b, q, fd).toFixed(dec) }); }
  if (type.startsWith('MM')) { const c = prev.ccy || 'EUR'; Object.assign(t, { ccy: c, principal: prev.principal || 10000000, start: spotDate(), maturity: addM(spotDate(), 3), basis: c === 'GBP' ? 365 : 360, rate: +((m.rates[c] + (type === 'MMLOAN' ? 0.006 : 0.0005)) * 100).toFixed(3) }); }
  if (type === 'FXOPT') { const ex = addM(TODAY, 6); Object.assign(t, { dir: prev.dir || 'BUY', pc: 'CALL', base: b, quote: q, notional: prev.notional || 5000000, expiry: ex, deliveryDate: addBD(ex, 2), strike: +fwd(m, b, q, ex).toFixed(q === 'JPY' ? 2 : 4), premiumDate: spotDate() }); t.premium = Math.round(optVal(t, m).price * t.notional); }
  return t;
}
function readTicket() {
  const fd = new FormData($('#ticket')), t = {};
  for (const [k, v] of fd) t[k] = ['amount', 'rate', 'nearRate', 'farRate', 'principal', 'notional', 'strike', 'premium', 'basis'].includes(k) ? +v : v;
  return t;
}
function priceTicket() {
  const box = $('#tPrice'); if (!box) return;
  const t = readTicket(), m = S.market, chk = [];
  let info = '';
  try {
    const cp = S.counterparties.find(c => c.id === t.cpty);
    if (t.base && t.base === t.quote) chk.push([false, 'Base and quote currency must differ']);
    if (t.type === 'FXSPOT' || t.type === 'FXFWD') {
      const mf = fwd(m, t.base, t.quote, t.valueDate), off = (t.rate / mf - 1) * 10000;
      info = `<div><div class="l">Market spot</div><div class="v">${rateFmt(pair(m, t.base, t.quote), t.base, t.quote)}</div></div><div><div class="l">Market fwd ${dfmt(t.valueDate)}</div><div class="v">${rateFmt(mf, t.base, t.quote)}</div></div><div><div class="l">Off-market</div><div class="v">${fmt(off, 1)} bp</div></div>`;
      if (t.valueDate < TODAY) chk.push([false, 'Value date lies in the past']);
      if (Math.abs(off) > 100) chk.push([false, 'Rate is more than 1% off market – check the price']);
      if (t.type === 'FXSPOT' && t.valueDate > spotDate()) chk.push([false, 'Spot value date beyond T+2 – use FX forward']);
    }
    if (t.type === 'FXSWAP') { const mn = fwd(m, t.base, t.quote, t.nearDate), mfar = fwd(m, t.base, t.quote, t.farDate); info = `<div><div class="l">Mkt near</div><div class="v">${rateFmt(mn, t.base, t.quote)}</div></div><div><div class="l">Mkt far</div><div class="v">${rateFmt(mfar, t.base, t.quote)}</div></div><div><div class="l">Swap points (deal)</div><div class="v">${fmt((t.farRate - t.nearRate) * (t.quote === 'JPY' ? 100 : 1e4), 1)}</div></div>`; if (t.farDate <= t.nearDate) chk.push([false, 'Far date must be after near date']); }
    if (t.type.startsWith('MM')) { const n = days(t.start, t.maturity), int = t.principal * t.rate / 100 * n / t.basis; info = `<div><div class="l">Days</div><div class="v">${n}</div></div><div><div class="l">Interest</div><div class="v">${fmtC(int, t.ccy)} ${t.ccy}</div></div><div><div class="l">Market zero</div><div class="v">${fmt(m.rates[t.ccy] * 100, 3)}%</div></div>`; if (n <= 0) chk.push([false, 'Maturity must be after start']); }
    if (t.type === 'FXOPT') { const o = optVal(t, m); info = `<div><div class="l">Fair premium</div><div class="v">${fmt(o.price * t.notional, 0)} ${t.quote}</div></div><div><div class="l">Premium % base</div><div class="v">${fmt(o.price / o.S * 100, 3)}%</div></div><div><div class="l">Vol / Delta</div><div class="v">${fmt(o.vol * 100, 1)}% / ${fmt(o.delta * 100, 0)}</div></div>`; if (t.expiry <= TODAY) chk.push([false, 'Expiry must be in the future']); }
    const d = { ...t, status: 'CAPTURED' };
    const p = pnl(d, m);
    info += `<div><div class="l">Day-one P&amp;L (EUR)</div><div class="v ${sgn(p)}">${fmt(p, 0)}</div></div>`;
    // pre-deal checks
    const payC = [...new Set(cashflows(d).filter(c => c.amt < 0).map(c => c.ccy))];
    for (const c of payC) chk.push([cp.ssis.some(s => s.ccy === c && s.active), cp.ssis.some(s => s.ccy === c && s.active) ? `SSI on file for ${c} payments to ${cp.short}` : `No ${c} SSI for ${cp.short} – payment will go to repair`]);
    const cx = cpExposure(m).find(x => x.c.id === cp.id), add = notionalEur(d, m) * (t.type.startsWith('MM') ? (t.type === 'MMDEP' ? 1 : 0) : yf(TODAY, maturity(d)) <= 1 ? 0.01 : 0.05), u = (cx.exp + add) / cp.limit;
    chk.push([u <= 1, `Credit limit ${cp.short}: ${fmt(u * 100, 0)}% after this deal (limit ${eur(cp.limit)})`]);
    const ok = can('capture'); chk.push([ok === true, ok === true ? `Captured by ${user().name} (${user().role})` : ok]);
  } catch (e) { info = `<div class="neg">Incomplete ticket</div>`; }
  box.innerHTML = `<div class="pricebox">${info}</div><h3 style="margin:14px 0 6px">Pre-deal checks</h3><div class="checks">${chk.map(([ok, msg]) => `<div class="${ok ? '' : 'x'}">${esc(msg)}</div>`).join('')}</div>`;
}
function openTicket(t) {
  openDlg('New deal', ticketHtml(t), `<button class="ghost" data-act="mktFill">Use market price</button><button class="pri" data-act="saveDeal">Capture deal</button>`);
  priceTicket();
}

/* ---------------- deal detail ---------------- */
function openDeal(id) {
  const d = S.deals.find(x => x.id === id); if (!d) return;
  const m = S.market, cfs = cashflows(d), pays = S.payments.filter(p => p.dealId === d.id);
  const step = d.status === 'CANCELLED' ? -1 : FLOW.indexOf(d.status);
  const fields = Object.entries(d).filter(([k]) => !['id', 'type', 'status', 'cpty', 'portfolio'].includes(k) && typeof d[k] !== 'object').map(([k, v]) => `<div><b>${esc(k.replace(/([A-Z])/g, ' $1').replace(/^./, c => c.toUpperCase()))}</b>${esc(typeof v === 'number' ? (Math.abs(v) >= 1000 ? fmt(v, 2) : v) : /^\d{4}-\d\d-\d\d$/.test(v) ? dfmt(v) : v)}</div>`).join('');
  let opt = '';
  if (d.type === 'FXOPT' && d.status !== 'CANCELLED') { const o = optVal(d, m), s = d.dir === 'BUY' ? 1 : -1; opt = `<div class="pricebox"><div><div class="l">Spot ${d.base}${d.quote}</div><div class="v">${rateFmt(o.S, d.base, d.quote)}</div></div><div><div class="l">Option value EUR</div><div class="v">${fmt(s * toEur(m, d.quote, o.price * d.notional), 0)}</div></div><div><div class="l">Delta (${d.base})</div><div class="v">${fmt(s * o.delta * d.notional, 0)}</div></div><div><div class="l">Vega / vol pt EUR</div><div class="v">${fmt(s * toEur(m, d.quote, o.vega * d.notional), 0)}</div></div><div><div class="l">${o.S > d.strike === (d.pc === 'CALL') ? 'In' : 'Out of'} the money</div><div class="v">${fmt((o.S / d.strike - 1) * 100, 2)}%</div></div></div>`; }
  const body = `<div class="timeline">${FLOW.map((s, i) => `<span class="${i < step ? 'done' : i === step ? 'cur' : ''}">${s.charAt(0) + s.slice(1).toLowerCase()}</span>`).join('')}${d.status === 'CANCELLED' ? '<span class="cur">Cancelled</span>' : ''}</div>
    <div class="pricebox"><div><div class="l">${TYPES[d.type]}</div><div class="v">${esc(describe(d))}</div></div><div><div class="l">Counterparty</div><div class="v" style="font-size:15px">${esc(cpName(d.cpty))}</div></div><div><div class="l">Market value EUR</div><div class="v">${fmt(pv(d, m), 0)}</div></div><div><div class="l">Unrealised P&amp;L EUR</div><div class="v ${sgn(pnl(d, m))}">${fmt(pnl(d, m), 0)}</div></div></div>
    ${opt}
    <div class="kv">${fields}<div><b>Portfolio</b><select id="dPf" data-id="${d.id}">${opts(S.portfolios.map(p => [p.id, p.name]), d.portfolio)}</select></div></div>
    <div><h3 style="margin-bottom:6px">Cash flows</h3><div class="scroll"><table><thead><tr><th>Date</th><th>Leg</th><th class="r">Amount</th><th>Ccy</th><th class="r">DF</th><th class="r">PV EUR</th></tr></thead><tbody>${cfs.map(c => `<tr><td class="num">${dfmt(c.date)}</td><td>${esc(c.leg)}</td><td class="r num ${sgn(c.amt)}">${fmtC(c.amt, c.ccy)}</td><td>${c.ccy}</td><td class="r num">${c.date >= TODAY ? fmt(df(m, c.ccy, c.date), 5) : 'settled'}</td><td class="r num">${c.date >= TODAY ? fmt(toEur(m, c.ccy, c.amt * df(m, c.ccy, c.date)), 0) : '—'}</td></tr>`).join('') || '<tr><td colspan="6" class="muted">No cash flows.</td></tr>'}</tbody></table></div></div>
    ${pays.length ? `<div><h3 style="margin-bottom:6px">Settlement instructions</h3><div class="scroll"><table><tbody>${pays.map(p => `<tr><td class="mono">${p.id}</td><td class="num">${dfmt(p.date)}</td><td>${p.dir === 'PAY' ? 'Pay' : 'Receive'}</td><td class="r num">${fmtC(p.amount, p.ccy)} ${p.ccy}</td><td>${chip(p.status)}</td></tr>`).join('')}</tbody></table></div></div>` : ''}`;
  const foot = [
    `<button class="ghost" data-act="dealXml" data-id="${d.id}">pain.001 XML</button>`,
    d.status === 'CAPTURED' && `<button class="pri" data-act="verify" data-id="${d.id}">Verify (4-eyes)</button>`,
    d.status === 'VERIFIED' && `<button class="pri" data-act="confirm" data-id="${d.id}">Match confirmation</button>`,
    d.status === 'CONFIRMED' && maturity(d) < TODAY && `<button class="pri" data-act="settle" data-id="${d.id}">Mark settled</button>`,
    !['CANCELLED', 'SETTLED'].includes(d.status) && `<button class="danger" data-act="cancelDeal" data-id="${d.id}">Cancel deal</button>`,
  ].filter(Boolean).join('');
  openDlg(`${d.id} · ${TYPES[d.type]}`, body, foot);
}

/* ---------------- colour schemes ---------------- */
const PALETTES = [['emerald', 'Emerald'], ['navy', 'Navy bank'], ['graphite', 'Graphite & amber'], ['burgundy', 'Burgundy'], ['teal', 'Teal']];
function applyPalette(p) {
  if (!PALETTES.some(x => x[0] === p)) p = 'emerald';
  if (p === 'emerald') document.documentElement.removeAttribute('data-palette'); else document.documentElement.setAttribute('data-palette', p);
  const sel = $('#palSel'); if (sel) { sel.innerHTML = opts(PALETTES, p); sel.value = p; }
}

/* ---------------- events ---------------- */
const A = {
  close: closeDlg,
  ui: ds => { const k = ds.k; ui[k] = k === 'horizon' ? +ds.v : ds.v; if (k === 'payDir') { ui.payStatus = 'OPEN'; ui.selPays.clear(); } render(); },
  newDeal: () => openTicket(defaults('FXFWD')),
  openDeal: ds => openDeal(ds.id),
  mktFill: () => { const t = readTicket(); const n = defaults(t.type, t); const keep = { ...t }; ['rate', 'nearRate', 'farRate', 'strike', 'premium'].forEach(k => { if (k in n) keep[k] = n[k]; }); if (t.type === 'FXOPT') { keep.premium = Math.round(optVal(keep, S.market).price * keep.notional); } if (t.type.startsWith('MM')) keep.rate = n.rate; $('#dlgBody .db').innerHTML = ticketHtml(keep); priceTicket(); },
  saveDeal: () => {
    const t = readTicket(); const ok = can('capture'); if (ok !== true) return toast(ok, true);
    if (t.base && t.base === t.quote) return toast('Base and quote currency must differ', true);
    const req = { FXSPOT: ['amount', 'rate'], FXFWD: ['amount', 'rate'], FXSWAP: ['amount', 'nearRate', 'farRate'], MMDEP: ['principal', 'rate'], MMLOAN: ['principal', 'rate'], FXOPT: ['notional', 'strike'] }[t.type];
    if (req.some(k => !(t[k] > 0))) return toast('Please enter positive amounts and rates', true);
    const pre = t.type.startsWith('MM') ? 'MM' : t.type === 'FXOPT' ? 'OP' : 'FX';
    const d = { ...t, id: nextId(pre, pre), status: 'CAPTURED', trader: user().name, capturedBy: user().name, created: new Date().toISOString() };
    S.deals.push(d); closeDlg(); toast(`${d.id} captured – awaiting verification`); commit('Deal captured: ' + describe(d), d.id);
  },
  verify: ds => { const d = S.deals.find(x => x.id === ds.id); act('verify', d, () => { d.status = 'VERIFIED'; d.verifiedBy = user().name; commit('Deal verified', d.id); openDeal(d.id); toast(`${d.id} verified`); }); },
  confirm: ds => { const d = S.deals.find(x => x.id === ds.id); act('confirm', d, () => { d.status = 'CONFIRMED'; d.confirmedBy = user().name; d.confirmRef = 'MT300/' + Math.floor(480000 + Math.random() * 90000); genPayments(d); commit('Confirmation matched, settlement instructions generated', d.id); openDeal(d.id); toast(`${d.id} confirmed · ${S.payments.filter(p => p.dealId === d.id).length} settlement instruction(s) created`); }); },
  settle: ds => { const d = S.deals.find(x => x.id === ds.id); d.status = 'SETTLED'; commit('Deal marked settled', d.id); openDeal(d.id); },
  cancelDeal: ds => {
    const d = S.deals.find(x => x.id === ds.id);
    openDlg('Cancel ' + d.id + '?', `<p>This cancels the deal and all open settlement instructions. Sent payments are not recalled.</p><p class="note">${esc(describe(d))} with ${esc(cpName(d.cpty))}</p>`, `<button class="ghost" data-act="openDeal" data-id="${d.id}">Keep deal</button><button class="danger" data-act="cancelYes" data-id="${d.id}">Cancel deal</button>`);
  },
  cancelYes: ds => { const d = S.deals.find(x => x.id === ds.id); d.status = 'CANCELLED'; S.payments.filter(p => p.dealId === d.id && !['SENT', 'MATCHED'].includes(p.status)).forEach(p => { p.status = 'CANCELLED'; }); closeDlg(); toast(d.id + ' cancelled'); commit('Deal cancelled', d.id); },
  tick: () => doTick(),
  release: () => act('release', null, () => { let n = 0; S.payments.filter(p => ui.selPays.has(p.id) && p.status === 'PENDING').forEach(p => { p.status = 'RELEASED'; p.releasedBy = user().name; n++; }); ui.selPays.clear(); toast(n + ' payments released'); commit(`Released ${n} payments`); }),
  unrelease: () => { let n = 0; S.payments.filter(p => ui.selPays.has(p.id) && p.status === 'RELEASED').forEach(p => { p.status = 'PENDING'; n++; }); ui.selPays.clear(); commit(`Un-released ${n} payments`); },
  match: () => { let n = 0; S.payments.filter(p => ui.selPays.has(p.id) && p.status === 'EXPECTED').forEach(p => { p.status = 'MATCHED'; n++; }); ui.selPays.clear(); toast(n + ' receipts matched to bank statement'); commit(`Matched ${n} receipts`); },
  reenrich: () => { let n = 0; for (const p of S.payments.filter(x => x.status === 'REPAIR')) { const s = S.counterparties.find(c => c.id === p.cpty).ssis.find(z => z.ccy === p.ccy && z.active); if (s) { p.ssiId = s.id; p.status = 'PENDING'; n++; } } toast(n ? n + ' payments repaired' : 'No SSIs found for payments in repair', !n); commit(n ? `Re-enriched ${n} payments` : ''); },
  genFile: () => act('file', null, () => {
    const pays = S.payments.filter(p => p.status === 'RELEASED'); if (!pays.length) return;
    const errs = validatePays(pays);
    const checks = [[true, `${pays.length} transactions in ${new Set(pays.map(p => p.ccy + p.date)).size} batches (debtor account × execution date)`], [true, 'Control sums computed per file and per batch'], [true, 'UETR assigned to every transaction (SWIFT gpi)'], ...errs];
    if (!errs.length) checks.push([true, 'All BICs and IBAN checksums valid']);
    const r = buildPain001(pays);
    const wf = new DOMParser().parseFromString(r.xml, 'application/xml').querySelector('parsererror');
    checks.push([!wf, wf ? 'XML is not well-formed' : 'XML well-formed, namespace urn:iso:std:iso:20022:tech:xsd:pain.001.001.09']);
    ui.pending = { pays: pays.map(p => p.id), r };
    openDlg('pain.001.001.09 preview', `<div class="checks">${checks.map(([ok, msg]) => `<div class="${ok ? '' : 'x'}">${esc(msg)}</div>`).join('')}</div><pre class="xml">${esc(r.xml)}</pre>`, `<button class="ghost" data-act="copyXml">Copy XML</button><button class="pri" data-act="sendFile" ${errs.length || wf ? 'disabled' : ''}>Create file &amp; mark sent</button>`);
  }),
  copyXml: () => { const x = ui.pending?.r.xml || ui.viewXml; navigator.clipboard?.writeText(x).then(() => toast('XML copied'), () => toast('Clipboard not available here', true)); },
  sendFile: async () => {
    const { pays, r } = ui.pending; S.seq.FILE = (S.seq.FILE || 0) + 1;
    const list = S.payments.filter(p => pays.includes(p.id)); list.forEach(p => { p.status = 'SENT'; p.fileId = r.msgId; });
    S.files.unshift({ msgId: r.msgId, created: new Date().toISOString(), by: user().name, nb: list.length, ctrl: list.reduce((a, p) => a + p.amount, 0).toFixed(2), groups: r.groups, xml: r.xml });
    let where = '';
    if (mode === 'server') { try { const res = await fetch('api/outbox', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: r.msgId + '.xml', xml: r.xml }) }); if (res.ok) where = ' → data/outbox/' + r.msgId + '.xml'; } catch (e) { } }
    download(r.msgId + '.xml', r.xml, 'application/xml');
    closeDlg(); toast(`File ${r.msgId} created${where}`); commit(`pain.001 file created (${list.length} tx)`, r.msgId);
  },
  dealXml: ds => {
    const d = S.deals.find(x => x.id === ds.id);
    const outs = S.payments.filter(p => p.dealId === d.id && p.dir === 'PAY' && p.status !== 'CANCELLED');
    const ready = outs.filter(p => p.ssiId), repair = outs.filter(p => !p.ssiId);
    let pays = ready, draft = false;
    if (!outs.length) {
      if (!['CAPTURED', 'VERIFIED'].includes(d.status)) return toast(`${d.id} has no outgoing payments – nothing to pay, only receipts.`, true);
      // not yet confirmed: build a draft from the deal's cash flows and the counterparty's SSIs
      const cp = S.counterparties.find(c => c.id === d.cpty);
      pays = cashflows(d).filter(cf => cf.amt < 0).map((cf, i) => ({ id: 'DRAFT' + (i + 1), dealId: d.id, leg: cf.leg, date: cf.date, ccy: cf.ccy, amount: Math.abs(+cf.amt.toFixed(dp(cf.ccy))), dir: 'PAY', cpty: d.cpty, ssiId: cp.ssis.find(z => z.ccy === cf.ccy && z.active)?.id }));
      repair.push(...pays.filter(p => !p.ssiId)); pays = pays.filter(p => p.ssiId); draft = true;
      if (!pays.length) return toast(`${d.id}: no outgoing payments with an SSI`, true);
    }
    if (!pays.length) return toast(`${d.id}: all outgoing payments are in repair (missing SSI)`, true);
    const r = buildPain001(pays);
    const files = [...new Set(outs.map(p => p.fileId).filter(Boolean))];
    const note = draft ? `<p class="note">Draft: ${d.id} is ${d.status.toLowerCase()}, so no payment instructions exist yet. This is what the file will look like once the deal is confirmed.</p>`
      : `<p class="okbox">${pays.length} outgoing payment${pays.length > 1 ? 's' : ''} of ${d.id}: ${pays.map(p => `${p.id} ${fmtC(p.amount, p.ccy)} ${p.ccy} (${p.status.toLowerCase()})`).join(', ')}.${files.length ? ` Already sent in file ${files.join(', ')}.` : ''}</p>`;
    ui.pending = null; ui.viewXml = r.xml;
    openDlg(`pain.001.001.09 · ${d.id}`, `${note}${repair.length ? `<p class="note">${repair.length} payment(s) left out: no SSI for ${[...new Set(repair.map(p => p.ccy))].join(', ')}.</p>` : ''}<pre class="xml">${esc(r.xml)}</pre>`,
      `<button class="ghost" data-act="openDeal" data-id="${d.id}">Back to deal</button>${files.map(f => `<button class="ghost" data-act="viewFile" data-id="${f}">Sent file ${f.slice(-4)}</button>`).join('')}<button class="ghost" data-act="copyXml">Copy XML</button><button class="pri" data-act="dlXml" data-name="${d.id}-pain001.xml">Download</button>`);
  },
  dlXml: ds => download(ds.name, ui.viewXml, 'application/xml'),
  viewFile: ds => { const f = S.files.find(x => x.msgId === ds.id); ui.pending = null; ui.viewXml = f.xml; openDlg(f.msgId, `<pre class="xml">${esc(f.xml)}</pre>`, `<button class="ghost" data-act="copyXml">Copy XML</button><button class="pri" data-act="dlFile" data-id="${f.msgId}">Download</button>`); },
  dlFile: ds => { const f = S.files.find(x => x.msgId === ds.id); download(f.msgId + '.xml', f.xml, 'application/xml'); },
  editCp: ds => {
    const c = S.counterparties.find(x => x.id === ds.id) || { id: '', name: '', short: '', bic: '', lei: '', country: '', city: '', rating: 'A', limit: 50e6, ssis: [] };
    openDlg(c.id ? 'Edit counterparty' : 'New counterparty', `<form id="cpForm" class="form" data-id="${c.id}"><label class="f full">Legal name<input name="name" required value="${esc(c.name)}"></label><label class="f">Short code<input name="short" required maxlength="6" value="${esc(c.short)}"></label><label class="f">BIC<input name="bic" required value="${esc(c.bic)}"></label><label class="f">LEI<input name="lei" maxlength="20" value="${esc(c.lei)}"></label><label class="f">Country (ISO)<input name="country" maxlength="2" value="${esc(c.country)}"></label><label class="f">City<input name="city" value="${esc(c.city)}"></label><label class="f">Rating<input name="rating" value="${esc(c.rating)}"></label><label class="f">Credit limit (EUR)<input name="limit" type="number" step="any" value="${c.limit}"></label></form>`, `<button class="pri" data-act="saveCp">Save</button>`);
  },
  saveCp: () => {
    const f = $('#cpForm'), v = Object.fromEntries(new FormData(f)); v.bic = v.bic.toUpperCase().replace(/\s/g, ''); v.country = v.country.toUpperCase(); v.limit = +v.limit;
    if (!v.name || !v.short) return toast('Name and short code are required', true);
    if (!bicValid(v.bic)) return toast('BIC format invalid (8 or 11 characters)', true);
    if (v.lei && !/^[A-Z0-9]{18}\d{2}$/.test(v.lei)) return toast('LEI must be 20 characters', true);
    let c = S.counterparties.find(x => x.id === f.dataset.id);
    if (c) Object.assign(c, v); else { c = { ...v, id: 'C' + (Math.max(0, ...S.counterparties.map(x => +x.id.slice(1))) + 1), ssis: [] }; S.counterparties.push(c); ui.cpSel = c.id; }
    closeDlg(); commit((f.dataset.id ? 'Counterparty updated: ' : 'Counterparty created: ') + c.name, c.id);
  },
  editSsi: ds => {
    const c = S.counterparties.find(x => x.id === ds.cp), s = c.ssis.find(x => x.id === ds.id) || { id: '', ccy: CCYS.find(cc => !c.ssis.some(z => z.ccy === cc)) || 'EUR', bankBic: '', bankName: '', account: '', intermediaryBic: '', active: true };
    openDlg(`${s.id ? 'Edit' : 'New'} SSI · ${c.name}`, `<form id="ssiForm" class="form" data-cp="${c.id}" data-id="${s.id}"><label class="f">Currency<select name="ccy">${ccyOpts(s.ccy)}</select></label><label class="f">Beneficiary bank name<input name="bankName" value="${esc(s.bankName)}"></label><label class="f">Beneficiary bank BIC<input name="bankBic" value="${esc(s.bankBic)}"></label><label class="f full">Account number or IBAN<input name="account" value="${esc(s.account)}"></label><label class="f">Intermediary BIC (optional)<input name="intermediaryBic" value="${esc(s.intermediaryBic)}"></label><label class="f">Status<select name="active">${opts([['1', 'Active'], ['', 'Inactive']], s.active ? '1' : '')}</select></label></form><p class="muted" style="margin:0">Replacing an SSI should follow your call-back procedure. The change is recorded in the audit trail.</p>`, `<button class="pri" data-act="saveSsi">Save SSI</button>`);
  },
  saveSsi: () => {
    const f = $('#ssiForm'), v = Object.fromEntries(new FormData(f)); v.bankBic = v.bankBic.toUpperCase().replace(/\s/g, ''); v.intermediaryBic = v.intermediaryBic.toUpperCase().replace(/\s/g, ''); v.account = v.account.replace(/\s/g, '').toUpperCase(); v.active = !!v.active;
    if (!bicValid(v.bankBic)) return toast('Beneficiary bank BIC invalid', true);
    if (v.intermediaryBic && !bicValid(v.intermediaryBic)) return toast('Intermediary BIC invalid', true);
    if (/^[A-Z]{2}\d{2}/.test(v.account) && !ibanValid(v.account)) return toast('IBAN checksum is wrong', true);
    if (!v.account) return toast('Account is required', true);
    const c = S.counterparties.find(x => x.id === f.dataset.cp);
    let s = c.ssis.find(x => x.id === f.dataset.id);
    if (v.active) c.ssis.filter(x => x.ccy === v.ccy && x !== s).forEach(x => { x.active = false; });
    if (s) Object.assign(s, v); else { s = { ...v, id: 'S' + (Math.max(0, ...S.counterparties.flatMap(x => x.ssis.map(z => +z.id.slice(1)))) + 1) }; c.ssis.push(s); }
    closeDlg(); commit(`SSI ${f.dataset.id ? 'changed' : 'added'}: ${c.short} ${v.ccy} ${v.bankBic} ${v.account}`, c.id);
  },
  newPf: () => openDlg('New portfolio', `<form id="pfForm" class="form"><label class="f full">Name<input name="name" required></label><label class="f full">Strategy<input name="strategy"></label><label class="f">Owner<select name="owner">${opts(USERS.map(u => [u.name, u.name]), user().name)}</select></label></form>`, `<button class="pri" data-act="savePf">Create</button>`),
  savePf: () => { const v = Object.fromEntries(new FormData($('#pfForm'))); if (!v.name) return toast('Name required', true); const p = { ...v, id: 'P' + (Math.max(0, ...S.portfolios.map(x => +x.id.slice(1))) + 1) }; S.portfolios.push(p); ui.pf = p.id; closeDlg(); commit('Portfolio created: ' + p.name, p.id); },
  resetMkt: () => { const old = S; const s = seed(); S = old; S.market = s.market; commit('Market data reset to seed'); },
  export: () => { download(`spectrum-treasury-${TODAY}.json`, JSON.stringify(S, null, 1), 'application/json'); },
  reset: () => openDlg('Reset demo data?', `<p>All deals, payments, files, counterparties and the audit trail are replaced with fresh demo data.</p>`, `<button class="ghost" data-act="close">Keep my data</button><button class="danger" data-act="resetYes">Reset</button>`),
  resetYes: () => { const u = S.user; S = seed(); S.user = u; audit('Demo data reset'); closeDlg(); commit(); toast('Demo data reset'); },
};
function download(name, text, type) {
  try { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], { type })); a.download = name; document.body.append(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000); } catch (e) { toast('Download not available here – use Copy XML', true); }
}
function doTick() {
  let r = Date.now() % 2147483646 + 1; const rnd = () => (r = r * 16807 % 2147483647) / 2147483647;
  shock(S.market, () => Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd()));
  const ds = S.deals.filter(live);
  const last = S.history[S.history.length - 1];
  S.history.push({ t: (last?.t ?? 0) + 1, pnl: ds.reduce((a, d) => a + pnl(d, S.market), 0), var: VaR(sumExp(ds, S.market), S.market).total, eurusd: S.market.spot.USD });
  if (S.history.length > 120) S.history.shift();
  save(); if (!(route === 'market' && document.activeElement?.closest('#mktForm'))) render();
}

document.addEventListener('click', e => {
  const b = e.target.closest('[data-act]'); if (!b) return;
  if (b.tagName === 'A') e.preventDefault();
  const f = A[b.dataset.act]; if (f) f(b.dataset, b);
});
document.addEventListener('change', e => {
  const t = e.target;
  if (t.id === 'palSel') { S.palette = t.value; applyPalette(t.value); save(true); render(); }
  else if (t.id === 'userSel') { S.user = t.value; save(); toast(`Now working as ${user().name} (${user().role})`); render(); }
  else if (t.closest('#ticket')) { if (t.name === 'type') { const prev = { ...readTicket(), portfolio: undefined }; $('#dlgBody .db').innerHTML = ticketHtml(defaults(t.value, prev)); } else if (['base', 'quote', 'ccy'].includes(t.name)) { const cur = readTicket(); const n = defaults(cur.type, cur); $('#dlgBody .db').innerHTML = ticketHtml({ ...cur, ...Object.fromEntries(['rate', 'nearRate', 'farRate', 'strike', 'premium', 'basis'].filter(k => k in n).map(k => [k, n[k]])) }); } priceTicket(); }
  else if (t.id === 'fStatus') { ui.dealStatus = t.value; render(); }
  else if (t.id === 'fPay') { ui.payStatus = t.value; render(); }
  else if (t.id === 'dPf') { const d = S.deals.find(x => x.id === t.dataset.id); const old = pfName(d.portfolio); d.portfolio = t.value; audit(`Moved from ${old} to ${pfName(t.value)}`, d.id); save(); render(); toast(`${d.id} moved to ${pfName(t.value)}`); }
  else if (t.dataset.sel) { t.checked ? ui.selPays.add(t.dataset.sel) : ui.selPays.delete(t.dataset.sel); render(); }
  else if (t.id === 'selAll') { document.querySelectorAll('[data-sel]').forEach(c => { t.checked ? ui.selPays.add(c.dataset.sel) : ui.selPays.delete(c.dataset.sel); }); render(); }
  else if (t.id === 'importFile' && t.files[0]) { t.files[0].text().then(txt => { try { const s = JSON.parse(txt); if (s.version !== 1 || !s.deals) throw 0; S = s; audit('Data imported from JSON'); commit(); toast('Data imported'); } catch (er) { toast('Not a valid Spectrum Treasury export', true); } }); }
});
document.addEventListener('input', e => {
  if (e.target.closest('#ticket')) priceTicket();
  if (e.target.id === 'fQ') { ui.dealQ = e.target.value; const pos = e.target.selectionStart; render(); const q = $('#fQ'); q.focus(); q.setSelectionRange(pos, pos); }
});
document.addEventListener('submit', e => {
  e.preventDefault();
  const f = e.target;
  if (f.id === 'mktForm') {
    const v = Object.fromEntries(new FormData(f)), m = S.market;
    for (const c of CCYS) { if (v['spot_' + c]) m.spot[c] = +v['spot_' + c]; m.rates[c] = +v['rate_' + c] / 100; if (v['vol_' + c]) m.vols[c] = +v['vol_' + c] / 100; }
    m.corr = Math.max(-0.99, Math.min(0.99, +v.corr));
    toast('Market data applied – all positions revalued'); commit('Market data edited');
  }
  if (f.id === 'customShock') {
    const v = Object.fromEntries(new FormData(f)), m = S.market, ds = S.deals.filter(live), mm = cloneM(m), x = +v.x;
    if (v.k === 'spot') mm.spot[v.c] *= 1 + x / 100; if (v.k === 'rate') mm.rates[v.c] += x / 10000; if (v.k === 'vol') mm.vols[v.c] += x / 100;
    const d = totalPv(ds, mm) - totalPv(ds, m); const o = $('#customOut'); o.textContent = 'Δ ' + eur(d); o.className = 'num ' + sgn(d);
  }
});
window.addEventListener('hashchange', () => { closeDlg(); render(); window.scrollTo(0, 0); });
$('#liveBtn').addEventListener('click', e => {
  const on = e.currentTarget.getAttribute('aria-pressed') !== 'true'; e.currentTarget.setAttribute('aria-pressed', on);
  clearInterval(liveTimer); if (on) { doTick(); liveTimer = setInterval(() => { if (!dlg().open) doTick(); }, 2500); }
});

(async () => {
  await load();
  applyPalette(S.palette || 'emerald');
  $('#userSel').innerHTML = USERS.map(u => `<option value="${u.id}"${u.id === S.user ? ' selected' : ''}>${esc(u.name)} · ${u.role}</option>`).join('');
  render();
})();
}
