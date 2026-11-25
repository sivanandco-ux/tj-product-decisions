// Drafts a follow-up email to the person who submitted a request.
// The draft is returned for a person to edit; nothing is sent from here.
//   POST /api/intake-followup { id }
import { sql, init, log, netHash, overLimit, readBody, draftFollowup, aiConfigured, ticket } from './_intake.js';

export const config = { maxDuration: 60 };

const fallback = (r) => {
  const first = r.name.split(' ')[0];
  const qs = (r.ai?.missing_info || []).length
    ? r.ai.missing_info
    : ['Which systems or documents does this task use?', 'What would a good result look like?', 'Who checks the work today before it goes out?'];
  return {
    subject: `Your AI request ${ticket(r.id)}: a few questions`,
    body: `Hi ${first},\n\nThanks for submitting "${r.title}". To scope it, could you help with a few questions?\n\n${qs.map((q, i) => `${i + 1}. ${q}`).join('\n')}\n\nIf it's easier, we can cover these in a 15-minute call.\n\nThanks,\nAI Program Team`,
  };
};

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  try {
    await init();
    const net = netHash(req);
    const b = await readBody(req);
    const [r] = await sql`SELECT id, name, email, title, description, ai FROM intake_requests WHERE id = ${parseInt(b.id, 10) || 0}`;
    if (!r) return res.status(404).json({ error: 'Not found' });

    if (!aiConfigured()) {
      await log('followup_drafted', true, r.id, 'Template draft (AI not configured)', net);
      return res.json({ ...fallback(r), to: r.email, source: 'template' });
    }
    const limited = await overLimit(net, 'followup_drafted', 20);
    if (limited) return res.status(429).json({ error: limited });
    try {
      const d = await draftFollowup(r);
      const flagged = d.checks.unverified_numbers;
      await log('followup_drafted', true, r.id, `AI draft${flagged.length ? `; numbers not in request: ${flagged.join(', ')}` : ''}`, net);
      return res.json({ subject: d.subject, body: d.body, to: r.email, source: 'ai', checks: d.checks });
    } catch (e) {
      await log('ai_error', false, r.id, `Follow-up draft failed: ${e.message}; used template`, net);
      return res.json({ ...fallback(r), to: r.email, source: 'template' });
    }
  } catch (e) {
    console.error('followup failed', e);
    await log('server_error', false, null, e.message);
    return res.status(500).json({ error: 'Something went wrong. The error was logged.' });
  }
}
