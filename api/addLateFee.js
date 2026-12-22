// Vercel serverless function — adds a $40 late fee to a student's account.
//
// Writes go through a Make.com webhook (not direct Sheets API) because Google
// org policy blocks service-account key creation in this environment. The
// webhook appends a row to the LATE_FEES tab; an existing STUDENTS_MASTER!AF
// SUMIFS picks it up and the AL (AdjustedBalanceOwed) formula adds it to the
// student's balance automatically.
//
// Auth: Clerk bearer token. Only CEO + Managers (any location) can add fees.

import { randomUUID } from 'node:crypto';
import { requireUserWithRole, pickAuthorizingRole, canManageLateFees } from './_lib/clerk.js';

const FEE_AMOUNT = 40;
const DEFAULT_REASON = 'Late Fee';
const ALLOWED_REASONS = new Set(['Late Fee', 'Other']);

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const webhookUrl = process.env.MAKE_ADD_LATE_FEE_URL;
  const webhookKey = process.env.MAKE_WEBHOOK_KEY;
  if (!webhookUrl || !webhookKey) {
    return res.status(500).json({ error: 'Server misconfigured: missing MAKE_ADD_LATE_FEE_URL or MAKE_WEBHOOK_KEY' });
  }

  const auth = await requireUserWithRole(req);
  if (auth.error) return res.status(auth.status).json({ error: auth.error });
  if (!canManageLateFees(auth.roles)) {
    return res.status(403).json({ error: 'Only CEO and Managers can add late fees' });
  }

  const { studentId, studentEmail, studentName, reason } = req.body || {};
  if (!studentId || !studentEmail) {
    return res.status(400).json({ error: 'studentId and studentEmail are required' });
  }
  const resolvedReason = ALLOWED_REASONS.has(reason) ? reason : DEFAULT_REASON;

  const feeId = `LF-${randomUUID()}`;
  const nowIso = new Date().toISOString();

  const payload = {
    action: 'add',
    feeId,
    studentId: String(studentId),
    studentEmail: String(studentEmail),
    studentName: String(studentName || ''),
    amount: FEE_AMOUNT,
    reason: resolvedReason,
    status: 'Active',
    createdBy: auth.email,
    createdByRole: pickAuthorizingRole(auth.roles),
    createdAt: nowIso,
  };

  let makeResp;
  try {
    makeResp = await fetch(webhookUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-make-apikey': webhookKey,
      },
      body: JSON.stringify(payload),
    });
  } catch (err) {
    return res.status(502).json({ error: `Webhook unreachable: ${err.message}` });
  }

  const text = await makeResp.text();
  let body;
  try { body = text ? JSON.parse(text) : {}; } catch { body = { raw: text }; }

  if (!makeResp.ok || body.ok === false) {
    return res.status(502).json({
      error: body.error || `Webhook failed (${makeResp.status})`,
      details: body,
    });
  }

  return res.status(200).json({
    ok: true,
    feeId: body.feeId || feeId,
    status: body.status || 'Active',
    amount: FEE_AMOUNT,
    reason: resolvedReason,
    createdAt: nowIso,
    createdBy: auth.email,
  });
}
