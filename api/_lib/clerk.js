// Reusable Clerk token verifier for API endpoints. Returns the userId on
// success, or a { status, error } object suitable to hand back to the client.
import { verifyToken } from '@clerk/backend';

const CLERK_API = 'https://api.clerk.com/v1';

export async function requireUser(req) {
  const secret = process.env.CLERK_SECRET_KEY;
  if (!secret) return { error: 'Server misconfigured: missing CLERK_SECRET_KEY', status: 500 };

  const header = req.headers.authorization || '';
  const token = header.replace(/^Bearer\s+/i, '');
  if (!token) return { error: 'Missing auth token', status: 401 };

  try {
    const payload = await verifyToken(token, { secretKey: secret });
    if (!payload?.sub) return { error: 'Invalid token', status: 401 };
    return { userId: payload.sub };
  } catch (err) {
    return { error: `Token verification failed: ${err.message}`, status: 401 };
  }
}

/**
 * Verify the request and also fetch the user's email + role(s) from Clerk.
 * Costs one extra Clerk admin API call vs requireUser. Use when an endpoint
 * needs to gate on role or record the actor's identity (e.g. in a webhook
 * payload or audit log).
 */
export async function requireUserWithRole(req) {
  const base = await requireUser(req);
  if (base.error) return base;

  const secret = process.env.CLERK_SECRET_KEY;
  const userRes = await fetch(`${CLERK_API}/users/${base.userId}`, {
    headers: { Authorization: `Bearer ${secret}` },
  });
  if (!userRes.ok) return { error: 'Failed to load user record', status: 401 };
  const user = await userRes.json();

  const rolesRaw = user.public_metadata?.role;
  const roles = Array.isArray(rolesRaw) ? rolesRaw.filter(Boolean) : [rolesRaw].filter(Boolean);

  const email = user.email_addresses?.find((e) => e.id === user.primary_email_address_id)?.email_address
    || user.email_addresses?.[0]?.email_address
    || '';

  return { userId: base.userId, email, roles };
}

/** Pick the most authoritative role out of a user's role list, for display/audit. */
export function pickAuthorizingRole(roles) {
  if (!Array.isArray(roles)) return '';
  if (roles.includes('ceo')) return 'ceo';
  const manager = roles.find((r) => typeof r === 'string' && r.startsWith('manager_'));
  if (manager) return manager;
  return roles[0] || '';
}

/** True when any role in the list is allowed to add or void a late fee. */
export function canManageLateFees(roles) {
  if (!Array.isArray(roles)) return false;
  return roles.some((r) => r === 'ceo' || (typeof r === 'string' && r.startsWith('manager_')));
}
