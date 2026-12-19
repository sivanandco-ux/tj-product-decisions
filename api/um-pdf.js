// Intelligent Utilization Report: PDF download. GET /api/um-pdf?period=2026-11&department=ENG[&sb=<sandbox id>]
// The MCP tool build_statement_pdf returns a link to this route. Simulated demo data.
import { buildReport } from './_um_report.js';
import { renderStatement, renderFinance } from './_um_pdf.js';
import { statementNumber } from './_um_engine.js';

export const config = { maxDuration: 60 };

export default async function handler(req, res) {
  const q = req.query || {};
  const raw = String(q.sb || '');
  const sb = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(raw) ? raw : null;
  try {
    const rep = await buildReport(sb, q.period, q.department || 'ALL');
    const generated = new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
    const pdf = rep.kind === 'finance'
      ? await renderFinance({ ...rep, generated })
      : await renderStatement({ ...rep, generated });
    res.setHeader('X-Statement-Status', rep.state?.status || 'Draft');
    const name = rep.kind === 'finance' ? `finance-summary-${rep.R.period.label}.pdf` : `${statementNumber(rep.R.period, rep.code)}.pdf`;
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${name}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Robots-Tag', 'noindex');
    return res.status(200).send(pdf);
  } catch (e) {
    return res.status(400).json({ error: e.message || String(e) });
  }
}
