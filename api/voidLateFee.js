// Vercel serverless function — voids a previously added late fee.
//
// Writes go through a Make.com webhook that finds the LATE_FEES row by FeeId
// and flips Status=Voided + stamps VoidedAt / VoidedBy. The AF SUMIFS filters
// Status="Active", so a voided fee no longer counts toward a student's
// balance owed.
//
// Auth: Clerk bearer token. Only CEO + Managers (any location) can void fees.
// The 24h-window check is UI-side; the endpoint will void any fee the user
// has permission to touch. (Make-side guard can also enforce if needed.)

import { requireUserWithRole, pickAuthorizingRole, canManageLateFees } from './_lib/clerk.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const webhookUrl = process.env.MAKE_VOID_LATE_FEE_URL;
  const webhookKey = process.env.MAKE_WEBHOOK_KEY;
  if (!webhookUrl || !webhookKey) {
    return res.status(500).json({ error: 'Server misconfigured: missing MAKE_VOID_LATE_FEE_URL or MAKE_WEBHOOK_KEY' });
  }

  const auth = await requireUserWithRole(req);
  if (auth.error) return res.status(auth.status).json({ error: auth.error });
  if (!canManageLateFees(auth.roles)) {
    return res.status(403).json({ error: 'Only CEO and Managers can void late fees' });
  }

  const { feeId, voidReason } = req.body || {};
  if (!feeId) return res.status(400).json({ error: 'feeId is required' });

  const nowIso = new Date().toISOString();
  const payload = {
    action: 'void',
    apiKey: webhookKey,
    feeId: String(feeId),
    status: 'Voided',
    voidedBy: auth.email,
    voidedByRole: pickAuthorizingRole(auth.roles),
    voidedAt: nowIso,
    voidReason: voidReason || 'User undo within 24h window',
  };

  // Make's filterRows halts with no response when feeId is not found, so we
  // use a short timeout and treat the timeout itself as "fee not found."
  // Low risk: the undo button only ever fires for fee IDs we just created.
  const controller = new AbortController();
  const timeoutMs = 10_000;
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let makeResp;
  try {
    makeResp = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    if (err.name === 'AbortError') {
      return res.status(404).json({ error: 'Fee not found', code: 'FEE_NOT_FOUND' });
    }
    return res.status(502).json({ error: `Webhook unreachable: ${err.message}` });
  }
  clearTimeout(timer);

  const text = await makeResp.text();
  let body;
  try { body = text ? JSON.parse(text) : {}; } catch { body = { raw: text }; }

  if (!makeResp.ok || body.ok === false) {
    const errCode = body.error || body.code;
    if (errCode === 'FEE_NOT_FOUND') {
      return res.status(404).json({ error: 'Fee not found', code: 'FEE_NOT_FOUND' });
    }
    return res.status(502).json({
      error: body.error || `Webhook failed (${makeResp.status})`,
      details: body,
    });
  }

  return res.status(200).json({
    ok: true,
    feeId: body.feeId || feeId,
    status: 'Voided',
    voidedAt: nowIso,
    voidedBy: auth.email,
  });
}
