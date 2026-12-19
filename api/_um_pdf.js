// Intelligent Utilization Report: PDF rendering (files starting with "_" are not routes).
import PDFDocument from 'pdfkit';
import { statementNumber, compare } from './_um_engine.js';

const C = { fg: '#1b1f24', muted: '#5b6472', accent: '#2459c7', stripe: '#f1f4f8', head: '#eceff4', line: '#dfe3e9',
  good: '#1f7a3d', goodBg: '#e6f4ea', bad: '#b42318', badBg: '#fde8e6', warnBg: '#fdf1d8', warn: '#8a5a00', bar: '#257de0' };
const L = 50, W = 512, BOTTOM = 720;
const usd = (c) => (c < 0 ? '-$' : '$') + (Math.abs(c) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const n = (x, d = 1) => Number(x).toLocaleString('en-US', { maximumFractionDigits: d });
const clean = (s) => String(s ?? '').replace(/−/g, '-').replace(/≠/g, '!=').replace(/[←-⇿✀-➿]/g, '');
const monthName = (m) => new Date(m + '-01T00:00:00Z').toLocaleString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const periodName = (p, have) => (p.kind === 'month' ? monthName(p.label) : `${p.label.slice(5)} ${p.label.slice(0, 4)} (${monthName(p.months[0]).split(' ')[0]} to ${monthName((have || p.months)[(have || p.months).length - 1]).split(' ')[0]}${have && have.length < 3 ? ', so far' : ''})`);

function newDoc(title) {
  const doc = new PDFDocument({ size: 'LETTER', margins: { top: 50, bottom: 40, left: L, right: L }, bufferPages: true,
    info: { Title: title, Author: 'Intelligent Utilization Report (demo)', Subject: 'Simulated demo data' } });
  const chunks = []; doc.on('data', (c) => chunks.push(c));
  const done = new Promise((r) => doc.on('end', () => r(Buffer.concat(chunks))));
  return { doc, done };
}
const ensure = (doc, h) => { if (doc.y + h > BOTTOM) { doc.addPage(); doc.y = 50; } };

function heading(doc, text) {
  ensure(doc, 40);
  doc.moveDown(0.6).font('Helvetica-Bold').fontSize(12).fillColor(C.fg).text(clean(text), L, doc.y);
  doc.moveDown(0.3);
}

// Table with a header row and alternating row shading.
function table(doc, cols, rows, opts = {}) {
  const pad = 5, fs = opts.fontSize || 8.5;
  const drawHead = () => {
    const y = doc.y; doc.rect(L, y, W, 18).fill(C.head);
    let x = L; doc.font('Helvetica-Bold').fontSize(7.5).fillColor(C.muted);
    cols.forEach((c) => { doc.text(clean(c.h).toUpperCase(), x + pad, y + 5.5, { width: c.w - 2 * pad, align: c.align || 'left', lineBreak: false }); x += c.w; });
    doc.y = y + 18;
  };
  drawHead();
  rows.forEach((r, i) => {
    doc.font(r.bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(fs);
    const hts = cols.map((c, j) => doc.heightOfString(clean(r.cells[j]), { width: c.w - 2 * pad }));
    const h = Math.max(...hts) + 2 * pad;
    if (doc.y + h > BOTTOM) { doc.addPage(); doc.y = 50; drawHead(); }
    const y = doc.y;
    if (r.fill) doc.rect(L, y, W, h).fill(r.fill); else if (i % 2 === 1) doc.rect(L, y, W, h).fill(C.stripe);
    let x = L;
    cols.forEach((c, j) => {
      doc.font(r.bold || (j === 0 && opts.boldFirst) ? 'Helvetica-Bold' : 'Helvetica').fontSize(fs).fillColor(r.colors?.[j] || C.fg)
        .text(clean(r.cells[j]), x + pad, y + pad, { width: c.w - 2 * pad, align: c.align || 'left' });
      x += c.w;
    });
    doc.y = y + h;
  });
  doc.moveTo(L, doc.y).lineTo(L + W, doc.y).lineWidth(0.5).strokeColor(C.line).stroke();
  doc.y += 4;
}

function bullets(doc, list, color = C.fg) {
  doc.font('Helvetica').fontSize(9).fillColor(color);
  list.forEach((t) => { ensure(doc, 24); doc.text('•  ' + clean(t), L + 4, doc.y, { width: W - 8, indent: 0 }); doc.moveDown(0.25); });
}

// Header band shared by both documents.
function header(doc, { kicker, title, right }) {
  doc.rect(0, 0, 612, 6).fill(C.accent);
  doc.font('Helvetica-Bold').fontSize(8).fillColor(C.accent).text(kicker.toUpperCase(), L, 30, { characterSpacing: 0.6 });
  doc.font('Helvetica-Bold').fontSize(20).fillColor(C.fg).text(clean(title), L, 43);
  const bx = L + W - 200;
  doc.roundedRect(bx, 26, 200, 14 + right.length * 13, 4).fill(C.stripe);
  right.forEach(([k, v, color], i) => {
    doc.font('Helvetica').fontSize(8).fillColor(C.muted).text(k, bx + 10, 33 + i * 13, { width: 80 });
    doc.font('Helvetica-Bold').fontSize(8).fillColor(color || C.fg).text(clean(v), bx + 85, 33 + i * 13, { width: 105, align: 'right' });
  });
  doc.y = Math.max(80, 40 + right.length * 13);
}

function footer(doc, status) {
  const range = doc.bufferedPageRange();
  for (let i = 0; i < range.count; i++) {
    doc.switchToPage(i);
    doc.page.margins.bottom = 0; // the footer sits below the normal text area; don't let it start a new page
    doc.moveTo(L, 742).lineTo(L + W, 742).lineWidth(0.5).strokeColor(C.line).stroke();
    doc.font('Helvetica').fontSize(7).fillColor(C.muted);
    doc.text(`Simulated demo data for a fictional site. Designed to support ISO/IEC 20000, ISO 50001 and ISO/IEC 27001 audits. ${status}`,
      L, 748, { width: W - 60, lineBreak: true, height: 20 });
    doc.text(`Page ${i + 1} of ${range.count}`, L + W - 60, 748, { width: 60, align: 'right', lineBreak: false });
  }
}

function checksBlock(doc, checks) {
  heading(doc, `Automatic checks: ${checks.passed} of ${checks.total} passed`);
  table(doc, [{ h: 'Result', w: 52 }, { h: 'Check', w: 190 }, { h: 'Detail', w: 270 }], checks.checks.map((c) => ({
    cells: [c.passed ? 'PASS' : 'FAIL', c.name, c.detail], colors: [c.passed ? C.good : C.bad],
  })), { fontSize: 7.8 });
}

// Small bar chart of daily use (one series, so no legend; labeled axis).
function dailyChart(doc, daily, field, label) {
  if (!daily?.length) return;
  ensure(doc, 150);
  heading(doc, label);
  const x0 = L + 34, y0 = doc.y + 4, w = W - 40, h = 90;
  const max = Math.max(...daily.map((d) => d[field]), 1);
  const step = Math.pow(10, Math.floor(Math.log10(max))); const top = Math.ceil(max / step) * step;
  doc.font('Helvetica').fontSize(7).fillColor(C.muted);
  [0, 0.5, 1].forEach((f) => {
    const y = y0 + h - f * h;
    doc.moveTo(x0, y).lineTo(x0 + w, y).lineWidth(0.4).strokeColor(C.line).stroke();
    doc.text(n(top * f, 0), L - 6, y - 3, { width: 36, align: 'right', lineBreak: false });
  });
  const bw = w / daily.length;
  daily.forEach((d, i) => {
    const bh = (d[field] / top) * h;
    if (bh > 0) doc.roundedRect(x0 + i * bw + bw * 0.15, y0 + h - bh, Math.max(bw * 0.7, 0.8), bh, Math.min(2, bw * 0.3)).fill(C.bar);
  });
  const ticks = daily.filter((d, i) => i === 0 || d.day.endsWith('-01') || (daily.length <= 31 && d.day.endsWith('-15')));
  ticks.forEach((d) => {
    const i = daily.indexOf(d);
    doc.fillColor(C.muted).text(new Date(d.day + 'T00:00:00Z').toLocaleString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }), x0 + i * bw - 4, y0 + h + 4, { lineBreak: false });
  });
  doc.y = y0 + h + 18;
}

function lineQty(l) {
  if (l.kind === 'allocated') return l.qty != null ? `${n(l.qty, 2)}% share` : 'Share varies by month';
  return `${n(l.qty, l.unit === 'ports' ? 0 : 1)} ${l.unit === 'ports' ? (l.qty === 1 ? 'port' : 'ports') : l.unit}`;
}
function lineRate(l) {
  if (l.kind === 'allocated') return l.pool_cents != null && l.qty != null ? `of ${usd(l.pool_cents)} pool` : 'see method';
  if (l.rate == null) return 'varies';
  const per = { kWh: '/kWh', GB: '/GB', ports: '/port', 'port-months': '/port/month' }[l.unit] || '';
  return `$${l.rate}${per}`;
}

export async function renderStatement({ R, code, insights, checks, prevR, daily, generated, state = { status: 'Draft' } }) {
  const ts = (x) => new Date(x).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
  const stColor = { Draft: C.warn, Approved: C.accent, Posted: C.good }[state.status] || C.warn;
  const foot = state.status === 'Posted'
    ? `Posted ${ts(state.posted_at)} by ${state.posted_by}; approved ${ts(state.approved_at)} by ${state.approved_by}. SHA-256 fingerprint ${state.fingerprint}`
    : state.status === 'Approved' ? `Approved ${ts(state.approved_at)} by ${state.approved_by}. A fingerprint is added when the statement is posted.`
    : 'Draft: a fingerprint is added when the statement is posted.';
  const st = R.stmts[code];
  const p = R.period;
  const prev = prevR?.stmts[code];
  const { doc, done } = newDoc(`Chargeback statement ${statementNumber(p, code)}`);
  header(doc, {
    kicker: 'Intelligent Utilization Report · Chargeback statement',
    title: `${st.name} · ${periodName(p, R.months)}`,
    right: [['Statement no.', statementNumber(p, code)], ['Period', p.label], ['Cost center', st.cost_center || 'n/a'], ['Status', state.status.toUpperCase(), stColor], ['Generated', state.status === 'Posted' ? ts(state.posted_at) : generated]],
  });

  // Summary
  doc.y += 6;
  const sy = doc.y;
  doc.roundedRect(L, sy, W, 58, 6).fill(C.stripe);
  doc.font('Helvetica').fontSize(8).fillColor(C.muted).text('TOTAL CHARGE', L + 14, sy + 10);
  doc.font('Helvetica-Bold').fontSize(22).fillColor(C.fg).text(usd(st.total_cents), L + 14, sy + 22);
  const k = prevR ? compare(R, prevR) : null;
  if (prev) {
    const now = k.f(st.total_cents), was = k.g(prev.total_cents);
    const ch = was ? Math.round(((now - was) / was) * 1000) / 10 : 0;
    doc.font('Helvetica').fontSize(8).fillColor(C.muted).text(`VS ${prevR.period.label}${k.perMonth ? ', PER MONTH' : ''}`, L + 190, sy + 10);
    doc.font('Helvetica-Bold').fontSize(13).fillColor(C.fg).text(`${ch >= 0 ? '+' : ''}${ch}%  (${usd(Math.round(was))}${k.perMonth ? '/mo' : ''})`, L + 190, sy + 26);
  }
  doc.font('Helvetica').fontSize(8).fillColor(C.muted).text('AUTOMATIC CHECKS', L + 370, sy + 10);
  doc.font('Helvetica-Bold').fontSize(13).fillColor(checks.all_passed ? C.good : C.bad).text(`${checks.passed} of ${checks.total} passed`, L + 370, sy + 26);
  doc.y = sy + 66;
  doc.font('Helvetica').fontSize(8.5).fillColor(C.muted)
    .text(`Charged to ${st.name} (${st.cost_center}). Rooms: ${st.rooms.join(', ')}${code === 'OPS' ? ' (lobby and kitchen are common areas charged to Operations)' : ''}. Method: chargeback.`, L, doc.y, { width: W });

  if (insights.length) { heading(doc, 'What stands out'); bullets(doc, insights.map((i) => i.text)); }

  heading(doc, 'Charges');
  const rows = st.lines.map((l) => {
    const before = prev?.lines.find((x) => x.key === l.key)?.cents;
    const chg = before == null ? 'new' : usd(Math.round(k.f(l.cents) - k.g(before)));
    return { cells: [l.label, l.gl, lineQty(l), lineRate(l), usd(l.cents), prev ? chg : ''] };
  });
  rows.push({ cells: ['Total', '', '', '', usd(st.total_cents), prev ? usd(Math.round(k.f(st.total_cents) - k.g(prev.total_cents))) : ''], bold: true, fill: C.head });
  table(doc, [{ h: 'Charge', w: 170 }, { h: 'GL', w: 38 }, { h: 'Quantity', w: 88, align: 'right' }, { h: 'Rate', w: 80, align: 'right' },
    { h: 'Amount', w: 70, align: 'right' }, { h: prev ? `${k.perMonth ? 'Per month vs' : 'Change vs'} ${prevR.period.label}` : '', w: 66, align: 'right' }], rows);

  if (p.kind === 'quarter') {
    heading(doc, 'By month');
    table(doc, [{ h: 'Month', w: 200 }, { h: 'Amount', w: 120, align: 'right' }, { h: '', w: 192 }],
      st.by_month.map((m) => ({ cells: [monthName(m.month), usd(m.cents), ''] })));
  }

  dailyChart(doc, daily, 'kwh', `Daily power use on ${st.name}'s own circuits (kWh)`);

  heading(doc, 'How these charges were worked out');
  const ru = R.per[R.per.length - 1].rates_used;
  const share = R.per.map((pm) => `${pm.month}: ${n((pm.share[code] || 0) * 100, 2)}%`).join(', ');
  bullets(doc, [
    `Power: kWh measured on each outlet or circuit assigned to ${st.name}'s rooms, times the power rate (v${ru.power.version}, $${ru.power.rate} per kWh).`,
    `Network traffic: GB measured on each assigned switch port, times the network rate (v${ru.network.version}, $${ru.network.rate} per GB). Infrastructure links are not billed.`,
    `Active ports: each active port assigned to the department, at $${ru.ports.rate} per port per month (v${ru.ports.version}).`,
    `Shared server room power and cooling, maintenance, insurance and depreciation are split by usage share: half from the department's share of kWh, half from its share of GB. ${st.name}'s usage share: ${share}.`,
    `Gas is split by floor area. Lobby and kitchen count toward Operations; the server room's area is split by usage share.`,
    `Rates come from the versioned rate card; a change adds a version with an effective date and never edits an old one. Amounts are worked out in whole cents and shared costs are split so they add up exactly.`,
  ]);

  checksBlock(doc, checks);

  // Sources appendix
  doc.addPage(); doc.y = 50;
  doc.font('Helvetica-Bold').fontSize(14).fillColor(C.fg).text('Sources', L, 50);
  doc.font('Helvetica').fontSize(8.5).fillColor(C.muted).text('The readings, bills and records behind each line. Daily readings are rolled up from hourly SNMP polls.', L, doc.y + 2, { width: W });
  const srcRows = [];
  for (const l of st.lines) {
    if (l.sources?.items?.length && l.kind !== 'allocated') {
      l.sources.items.forEach((it) => srcRows.push({ cells: [l.label, it.label, it.room, `${n(it.qty, l.unit === 'ports' ? 0 : 1)} ${l.unit === 'ports' ? 'port' : l.unit}`] }));
    }
  }
  if (srcRows.length) { heading(doc, 'Metered items'); table(doc, [{ h: 'Charge', w: 150 }, { h: 'Item', w: 180 }, { h: 'Room', w: 110 }, { h: 'Quantity', w: 72, align: 'right' }], srcRows, { fontSize: 7.8 }); }
  const poolRows = st.lines.filter((l) => l.kind === 'allocated').map((l) => {
    const s = l.sources || {};
    const what = s.bill ? `Bill ${s.bill.period}: ${usd(Math.round(s.bill.amount * 100))} (${s.bill.note}; ${s.bill.entered_in})` : s.pool || '';
    return { cells: [l.label, l.basis, what] };
  });
  if (poolRows.length) { heading(doc, 'Shared and allocated costs'); table(doc, [{ h: 'Charge', w: 150 }, { h: 'Split by', w: 80 }, { h: 'Source', w: 282 }], poolRows, { fontSize: 7.8 }); }
  heading(doc, 'Rate card versions used');
  table(doc, [{ h: 'Charge', w: 150 }, { h: 'Version', w: 60 }, { h: 'Rate', w: 90, align: 'right' }, { h: 'Effective', w: 90 }, { h: 'Where', w: 122 }],
    Object.entries(ru).map(([c, r]) => ({ cells: [c, `v${r.version}`, r.rate == null ? 'from bill' : String(r.rate), r.effective, r.sandbox ? 'visitor sandbox' : 'shared rate card'] })), { fontSize: 7.8 });

  if (state.status === 'Posted') {
    heading(doc, 'Posting record');
    table(doc, [{ h: 'Field', w: 120 }, { h: 'Value', w: 392 }], [
      { cells: ['Approved by', `${state.approved_by}, ${ts(state.approved_at)}`] },
      { cells: ['Posted by', `${state.posted_by}, ${ts(state.posted_at)}`] },
      { cells: ['SHA-256 fingerprint', state.fingerprint] },
      { cells: ['What it covers', 'The statement number, total and every line (quantity, rate, version, amount), plus who approved and posted it and when. This copy is frozen; later changes to rates, bills or assignments do not alter it.'] },
    ], { fontSize: 7.8 });
  }
  footer(doc, foot);
  doc.end();
  return done;
}

export async function renderFinance({ R, insights, checks, prevR, generated }) {
  const p = R.period;
  const { doc, done } = newDoc(`Finance summary ${p.label}`);
  header(doc, {
    kicker: 'Intelligent Utilization Report · Finance summary',
    title: `All departments · ${periodName(p, R.months)}`,
    right: [['Period', p.label], ['Departments', String(R.depts.length)], ['Status', 'DRAFT', C.warn], ['Generated', generated]],
  });
  doc.y += 6;
  const sy = doc.y;
  doc.roundedRect(L, sy, W, 58, 6).fill(C.stripe);
  doc.font('Helvetica').fontSize(8).fillColor(C.muted).text('TOTAL COST', L + 14, sy + 10);
  doc.font('Helvetica-Bold').fontSize(22).fillColor(C.fg).text(usd(R.total_cents), L + 14, sy + 22);
  doc.font('Helvetica').fontSize(8).fillColor(C.muted).text('NOT ASSIGNED', L + 190, sy + 10);
  doc.font('Helvetica-Bold').fontSize(13).fillColor(R.stmts.UNASSIGNED.total_cents ? C.warn : C.fg).text(usd(R.stmts.UNASSIGNED.total_cents), L + 190, sy + 26);
  doc.font('Helvetica').fontSize(8).fillColor(C.muted).text('AUTOMATIC CHECKS', L + 370, sy + 10);
  doc.font('Helvetica-Bold').fontSize(13).fillColor(checks.all_passed ? C.good : C.bad).text(`${checks.passed} of ${checks.total} passed`, L + 370, sy + 26);
  doc.y = sy + 66;

  if (insights.length) { heading(doc, 'What stands out'); bullets(doc, insights.map((i) => i.text)); }

  heading(doc, 'Charges by department');
  const own = (st) => st.lines.filter((l) => l.kind !== 'allocated').reduce((s, l) => s + l.cents, 0);
  const k = prevR ? compare(R, prevR) : null;
  const chg = (now, before) => (before == null ? '' : before ? `${Math.round(((k.f(now) - k.g(before)) / k.g(before)) * 1000) / 10}%` : 'new');
  const rows = [...R.depts.map((d) => R.stmts[d.code]), R.stmts.UNASSIGNED].map((st) => {
    const before = prevR?.stmts[st.department]?.total_cents;
    return { cells: [st.name, st.cost_center || '-', usd(own(st)), usd(st.total_cents - own(st)), usd(st.total_cents), chg(st.total_cents, before)] };
  });
  const sum = Object.values(R.stmts).reduce((s, st) => s + st.total_cents, 0);
  rows.push({ cells: ['Total', '', '', '', usd(sum), prevR ? chg(sum, prevR.total_cents) : ''], bold: true, fill: C.head });
  table(doc, [{ h: 'Department', w: 130 }, { h: 'Cost center', w: 70 }, { h: 'Measured', w: 80, align: 'right' }, { h: 'Shared & allocated', w: 90, align: 'right' },
    { h: 'Total', w: 80, align: 'right' }, { h: prevR ? `vs ${prevR.period.label}${k.perMonth ? ' /mo' : ''}` : '', w: 62, align: 'right' }], rows, { boldFirst: true });
  doc.font('Helvetica').fontSize(8).fillColor(C.muted).text(`Reconciliation: departments plus unassigned add up to ${usd(sum)}; total cost from raw readings, rates and bills is ${usd(R.total_cents)}.`, L, doc.y + 2, { width: W });

  heading(doc, 'Shared and allocated pools');
  const pools = {};
  R.per.forEach((pm) => pm.pools.forEach((pl) => { const x = (pools[pl.key] ||= { label: pl.label, basis: pl.basis, cents: 0 }); x.cents += pl.cents; }));
  table(doc, [{ h: 'Pool', w: 220 }, { h: 'Split by', w: 140 }, { h: 'Amount', w: 152, align: 'right' }], Object.values(pools).map((x) => ({ cells: [x.label, x.basis, usd(x.cents)] })));

  heading(doc, 'Usage share by department');
  table(doc, [{ h: 'Department', w: 160 }, ...R.per.map((pm) => ({ h: pm.month, w: Math.floor(352 / R.per.length), align: 'right' }))],
    R.depts.map((d) => ({ cells: [d.name, ...R.per.map((pm) => `${n((pm.share[d.code] || 0) * 100, 2)}%`)] })));

  checksBlock(doc, checks);
  footer(doc, 'Draft: a fingerprint is added when the statements are posted.');
  doc.end();
  return done;
}
