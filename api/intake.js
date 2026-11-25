// AI Request Intake API.
//   GET  /api/intake            -> departments with open counts + all requests (no image data)
//   GET  /api/intake?id=N       -> one request with images
//   GET  /api/intake?logs=1     -> recent log entries
//   POST /api/intake            -> submit a request (AI checks images, summarizes, finds duplicates)
//   PATCH /api/intake           -> update status / notes
import {
  sql, init, log, netHash, overLimit, readBody, analyze, aiConfigured, ticket,
  DEPTS, URGENCY, STATUSES, FREQUENCY,
} from './_intake.js';

export const config = { maxDuration: 60 };

const MAX_IMAGES = 3;
const MAX_IMAGE_CHARS = 1_000_000; // ~750 KB per image after base64 (request limit is 4.5 MB)
const clip = (v, n) => String(v ?? '').trim().slice(0, n);

const shape = (r, withImages = false) => ({
  id: r.id, ticket: ticket(r.id), created_at: r.created_at,
  name: r.name, employee_id: r.employee_id, email: r.email, department: r.department,
  title: r.title, description: r.description, frequency: r.frequency,
  hours_per_week: r.hours_per_week == null ? null : Number(r.hours_per_week),
  self_urgency: r.self_urgency, status: r.status, notes: r.notes, ai: r.ai,
  related: (r.related || []).map((id) => ({ id, ticket: ticket(id) })),
  image_count: Array.isArray(r.images) ? r.images.length : 0,
  ...(withImages ? { images: r.images } : {}),
});

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex');
  try {
    await init();
    if (req.method === 'GET') return await get(req, res);
    if (req.method === 'POST') return await submit(req, res);
    if (req.method === 'PATCH') return await update(req, res);
    return res.status(405).json({ error: 'Method not allowed' });
  } catch (e) {
    console.error('intake failed', e);
    await log('server_error', false, null, e.message);
    return res.status(500).json({ error: 'Something went wrong. The error was logged.' });
  }
}

async function get(req, res) {
  if (req.query.logs) {
    const rows = await sql`SELECT id, ts, event, ok, request_id, detail FROM intake_logs ORDER BY id DESC LIMIT 100`;
    return res.json({ logs: rows.map((l) => ({ ...l, ticket: l.request_id ? ticket(l.request_id) : null })) });
  }
  if (req.query.id) {
    const [r] = await sql`SELECT * FROM intake_requests WHERE id = ${parseInt(req.query.id, 10) || 0}`;
    if (!r) return res.status(404).json({ error: 'Not found' });
    return res.json({ request: shape(r, true) });
  }
  const rows = await sql`SELECT id, created_at, name, employee_id, email, department, title, description, frequency,
    hours_per_week, self_urgency, status, notes, ai, related, jsonb_array_length(images) AS n_images
    FROM intake_requests ORDER BY id DESC`;
  const requests = rows.map((r) => ({ ...shape({ ...r, images: [] }), image_count: r.n_images }));
  const departments = DEPTS.map((d) => ({
    name: d,
    open: requests.filter((r) => r.department === d && r.status !== 'Done').length,
    total: requests.filter((r) => r.department === d).length,
  }));
  return res.json({ departments, requests, ai: aiConfigured() });
}

async function submit(req, res) {
  const net = netHash(req);
  const limited = await overLimit(net, 'submitted', 8);
  if (limited) return res.status(429).json({ error: limited });

  const b = await readBody(req);
  const r = {
    name: clip(b.name, 80), employeeId: clip(b.employeeId, 40), email: clip(b.email, 120),
    department: clip(b.department, 40), title: clip(b.title, 160), description: clip(b.description, 4000),
    frequency: FREQUENCY.includes(b.frequency) ? b.frequency : null,
    hours: b.hours === '' || b.hours == null ? null : Math.max(0, Math.min(80, Number(b.hours) || 0)),
    urgency: clip(b.urgency, 20),
  };
  const errors = [];
  if (!r.name) errors.push('Name is required.');
  if (!r.employeeId) errors.push('Employee ID is required.');
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(r.email)) errors.push('A valid email is required.');
  if (!DEPTS.includes(r.department)) errors.push('Pick a department.');
  if (r.title.length < 5) errors.push('Give the task a short title.');
  if (r.description.length < 20) errors.push('Describe the task in a little more detail (at least 20 characters).');
  if (!URGENCY.includes(r.urgency)) errors.push('Pick an urgency.');
  const images = (Array.isArray(b.images) ? b.images : []).slice(0, MAX_IMAGES).filter((img) =>
    img && /^image\/(jpeg|png|webp|gif)$/.test(img.type) && typeof img.data === 'string' && img.data.length <= MAX_IMAGE_CHARS);
  if (Array.isArray(b.images) && b.images.length > images.length) errors.push(`Up to ${MAX_IMAGES} images, each under 750 KB.`);
  if (errors.length) {
    await log('submit_error', false, null, `Validation: ${errors.join(' ')}`, net);
    return res.status(400).json({ error: errors.join(' '), errors });
  }

  const open = await sql`SELECT id, department, title, ai->>'summary' AS summary FROM intake_requests
    WHERE status <> 'Done' ORDER BY id DESC LIMIT 60`;

  let ai = null;
  let keptImages = images;
  if (!aiConfigured()) {
    ai = { error: 'AI is not configured on this deployment.' };
    if (images.length) keptImages = [];
    await log('ai_error', false, null, 'ANTHROPIC_API_KEY not set; saved without AI review' + (images.length ? '; images not stored because they could not be checked' : ''), net);
  } else {
    try {
      ai = await analyze(r, images, open.map((o) => ({ ...o, summary: o.summary || '' })));
    } catch (e) {
      ai = { error: 'The AI review failed, so a person will review this request.' };
      if (images.length) keptImages = [];
      await log('ai_error', false, null, `${e.message}${images.length ? '; images not stored because they could not be checked' : ''}`, net);
    }
  }

  // Guardrail: reject the whole submission if any image is not appropriate for work.
  const bad = (ai?.image_checks || []).filter((c) => c.acceptable === false);
  if (bad.length) {
    await log('image_rejected', false, null, bad.map((c) => `image ${c.index + 1}: ${c.reason}`).join('; '), net);
    return res.status(422).json({
      error: 'One or more images were not accepted because they don\'t look appropriate for a work request. Remove them and try again.',
      details: bad.map((c) => `Image ${c.index + 1}: ${c.reason}`),
    });
  }

  const [row] = await sql`INSERT INTO intake_requests (name, employee_id, email, department, title, description,
    frequency, hours_per_week, self_urgency, images, ai, related, net)
    VALUES (${r.name}, ${r.employeeId}, ${r.email}, ${r.department}, ${r.title}, ${r.description},
    ${r.frequency}, ${r.hours}, ${r.urgency}, ${JSON.stringify(keptImages)}::jsonb, ${ai ? JSON.stringify(ai) : null}::jsonb,
    ${ai?.duplicate_ids || []}, ${net}) RETURNING *`;

  // Link duplicates both ways, so every report of the same issue lists the others.
  const dupes = ai?.duplicate_ids || [];
  if (dupes.length) {
    const group = new Set([row.id, ...dupes]);
    const others = await sql`SELECT id, related FROM intake_requests WHERE id = ANY(${dupes})`;
    for (const o of others) for (const id of o.related || []) group.add(id);
    for (const id of group) {
      await sql`UPDATE intake_requests SET related = ${[...group].filter((x) => x !== id)} WHERE id = ${id}`;
    }
  }
  const [saved] = await sql`SELECT * FROM intake_requests WHERE id = ${row.id}`;
  const unverified = ai?.checks?.unverified_numbers || [];
  await log('submitted', true, row.id,
    `${r.department}; urgency ${r.urgency}${ai?.suggested_urgency ? ` (AI suggests ${ai.suggested_urgency})` : ''}; ${keptImages.length} image(s)` +
    (dupes.length ? `; same issue as ${dupes.map(ticket).join(', ')}` : '') +
    (unverified.length ? `; summary numbers not in request: ${unverified.join(', ')}` : '') +
    (ai?.usage ? `; ${ai.usage.input}+${ai.usage.output} tokens` : ''), net);
  return res.status(201).json({ request: shape(saved) });
}

async function update(req, res) {
  const b = await readBody(req);
  const id = parseInt(b.id, 10) || 0;
  const [r] = await sql`SELECT id, status, notes FROM intake_requests WHERE id = ${id}`;
  if (!r) return res.status(404).json({ error: 'Not found' });
  const status = STATUSES.includes(b.status) ? b.status : r.status;
  const notes = b.notes == null ? r.notes : clip(b.notes, 2000);
  await sql`UPDATE intake_requests SET status = ${status}, notes = ${notes} WHERE id = ${id}`;
  const changes = [status !== r.status && `status ${r.status} → ${status}`, notes !== r.notes && 'notes updated'].filter(Boolean);
  if (changes.length) await log('updated', true, id, changes.join('; '), netHash(req));
  return res.json({ ok: true, status, notes });
}
