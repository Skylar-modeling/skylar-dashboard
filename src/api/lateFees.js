// Frontend client for the Late Fee endpoints. Both require a Clerk bearer
// token; the token getter is injected from the React side (useAuth().getToken).

async function req(path, { getToken, method = 'POST', body } = {}) {
  const token = getToken ? await getToken() : null;
  const res = await fetch(path, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Request failed: ${res.status}`);
    err.code = data.code;
    err.status = res.status;
    throw err;
  }
  return data;
}

export function addLateFee(getToken, { studentId, studentEmail, studentName, reason }) {
  return req('/api/addLateFee', {
    getToken,
    method: 'POST',
    body: { studentId, studentEmail, studentName, reason },
  });
}

export function voidLateFee(getToken, { feeId, voidReason }) {
  return req('/api/voidLateFee', {
    getToken,
    method: 'POST',
    body: { feeId, voidReason },
  });
}
