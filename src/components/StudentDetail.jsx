import { useEffect, useState } from 'react';
import { useAuth, useUser } from '@clerk/clerk-react';
import { formatCurrency } from '../utils/formatters';
import { classifyPayment } from '../utils/studentCalculations';
import { formatShortDate } from '../utils/dateHelpers';
import { addLateFee, voidLateFee } from '../api/lateFees';

const LATE_FEE_AMOUNT = 40;
const UNDO_WINDOW_MS = 24 * 60 * 60 * 1000;

/** True if the user can add/void late fees. CEO or any Manager role. */
function canManageLateFees(user) {
  const raw = user?.publicMetadata?.role;
  const roles = Array.isArray(raw) ? raw : [raw].filter(Boolean);
  return roles.some((r) => r === 'ceo' || (typeof r === 'string' && r.startsWith('manager_')));
}

export default function StudentDetail({ student, onClose }) {
  const { user } = useUser();
  const { getToken } = useAuth();
  const allowedToManage = canManageLateFees(user);

  // Fees added during THIS modal session — drives the Undo toast.
  // Not a full history (the sheet is the source of truth for that).
  const [sessionFees, setSessionFees] = useState([]);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [dialogReason, setDialogReason] = useState('Late Fee');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState(null);
  // Current clock, ticked every 30s. Captured in state so we never call the
  // impure Date.now() during render. Drives the Undo countdown.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(id);
  }, []);

  if (!student) return null;

  // Prefer semantic counts computed by getStudentRecord (source-of-truth aware).
  // Fall back to classifying payments here if the parent passed a raw student.
  const successCount = student.successfulCount != null
    ? student.successfulCount
    : (student.payments || []).filter((p) => classifyPayment(p) === 'success').length;
  const failedCount = student.failedPayments != null
    ? student.failedPayments
    : (student.payments || []).filter((p) => classifyPayment(p) === 'failed').length;
  const refundedCount = student.refundedCount != null
    ? student.refundedCount
    : (student.payments || []).filter((p) => classifyPayment(p) === 'refund').length;

  // Merge persisted LATE_FEES rows for this student with any session fees
  // that haven't surfaced in the refetch yet. Session rows are deduped by
  // feeId — once the sheet refresh brings them in, the persisted version
  // wins (it carries authoritative Status / VoidedAt fields).
  const persistedRows = student.lateFeeRows || [];
  const persistedIds = new Set(persistedRows.map((f) => f.feeId));
  const sessionOnly = sessionFees
    .filter((f) => !persistedIds.has(f.feeId))
    .map((f) => ({
      feeId: f.feeId,
      date: f.createdAt,
      amount: f.amount,
      reason: f.reason,
      status: f.status,
      voidedAt: '',
      _session: true,
    }));
  const mergedFees = [...persistedRows, ...sessionOnly].sort(
    (a, b) => (b.date || '').localeCompare(a.date || '')
  );

  const effectiveLateFees = mergedFees
    .filter((f) => (f.status || '').toLowerCase() === 'active')
    .reduce((s, f) => s + (f.amount || 0), 0);
  const outstandingNow = student.amountOutstanding || 0;
  const outstandingAfter = outstandingNow + LATE_FEE_AMOUNT;

  const handleAddFee = async () => {
    if (submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const resp = await addLateFee(getToken, {
        studentId: student.studentId,
        studentEmail: student.email,
        studentName: student.fullName,
        reason: dialogReason,
      });
      setSessionFees((prev) => [
        ...prev,
        {
          feeId: resp.feeId,
          amount: resp.amount || LATE_FEE_AMOUNT,
          reason: resp.reason || dialogReason,
          createdAt: resp.createdAt || new Date().toISOString(),
          status: 'Active',
        },
      ]);
      setDialogOpen(false);
      setDialogReason('Late Fee');
      // Fire a global event so useSheetData can schedule a refetch to pick up
      // the new sheet state (AF/AL columns update once Make writes the row).
      window.dispatchEvent(new CustomEvent('skylar:lateFeeChanged'));
    } catch (err) {
      setError(err.message || 'Failed to add late fee');
    } finally {
      setSubmitting(false);
    }
  };

  const handleUndo = async (feeId) => {
    if (submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      await voidLateFee(getToken, { feeId });
      setSessionFees((prev) => prev.map((f) => (f.feeId === feeId ? { ...f, status: 'Voided' } : f)));
      window.dispatchEvent(new CustomEvent('skylar:lateFeeChanged'));
    } catch (err) {
      if (err.code === 'FEE_NOT_FOUND') {
        // Already voided or never made it to the sheet — treat as success locally.
        setSessionFees((prev) => prev.map((f) => (f.feeId === feeId ? { ...f, status: 'Voided' } : f)));
      } else {
        setError(err.message || 'Failed to undo late fee');
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[100] flex items-start justify-center pt-[5vh]">
      {/* Backdrop */}
      <div className="absolute inset-0 bg-black/60 backdrop-blur-sm" onClick={onClose} />

      {/* Modal */}
      <div className="relative w-full max-w-2xl mx-4 bg-[var(--color-bg-card)] border border-[var(--color-border)] rounded-xl shadow-2xl overflow-hidden max-h-[90vh] flex flex-col">
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-4 border-b border-[var(--color-border)]">
          <div className="flex items-center gap-3">
            <button
              onClick={onClose}
              className="text-[var(--color-text-muted)] hover:text-[var(--color-text-primary)] transition-colors cursor-pointer"
            >
              <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M10 19l-7-7m0 0l7-7m-7 7h18" />
              </svg>
            </button>
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <h2 className="text-lg font-semibold text-[var(--color-text-primary)]">
                  {student.fullName || 'Unknown Student'}
                </h2>
                <EnrollmentStatusPill status={student.enrollmentStatus} />
              </div>
              <span className="text-xs text-[var(--color-text-muted)]">Student Record</span>
            </div>
          </div>
          <button
            onClick={onClose}
            className="text-[var(--color-text-muted)] hover:text-[var(--color-text-primary)] transition-colors cursor-pointer"
          >
            <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        {/* Content */}
        <div className="flex-1 overflow-y-auto p-5 space-y-5">
          {/* Contact Info */}
          {(() => {
            // Show two email fields only when the student has a distinct second email on file.
            // Otherwise show a single "Email" — most students share payer + student email.
            const payer = (student.email || '').trim();
            const studentE = (student.studentEmail || '').trim();
            const hasDistinct = studentE && studentE.toLowerCase() !== payer.toLowerCase();
            if (hasDistinct) {
              return (
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                  <InfoItem label="Payer email" value={payer || '—'} />
                  <InfoItem label="Student email" value={studentE} />
                  <InfoItem label="Phone" value={student.phone || '—'} />
                  <InfoItem label="Location" value={student.location || '—'} />
                </div>
              );
            }
            return (
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <InfoItem label="Email" value={payer || '—'} />
                <InfoItem label="Phone" value={student.phone || '—'} />
                <InfoItem label="Location" value={student.location || '—'} />
              </div>
            );
          })()}

          {/* Program & Sales Info */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <InfoItem label="Program" value={student.program || '—'} />
            <InfoItem label="Sales Rep" value={student.salesRep1 || '—'} />
            <InfoItem label="Start Date" value={student.startDate || '—'} />
          </div>

          {/* Financial Summary */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            {/* Contract Price = original col M net of any daily-ops Adjustments.
                Caption shows the base + adjustment so the source is legible. */}
            <FinanceCard
              label="Contract Price"
              value={formatCurrency(student.contractPrice)}
              color="blue"
              caption={
                student.adjustmentAmount
                  ? `${formatCurrency(student.originalContractPrice)} ${student.adjustmentAmount < 0 ? '−' : '+'} ${formatCurrency(Math.abs(student.adjustmentAmount))} adj`
                  : null
              }
            />
            <FinanceCard
              label="Amount Paid"
              value={formatCurrency(student.amountPaid)}
              color="green"
            />
            <FinanceCard
              label="Outstanding"
              value={formatCurrency(student.amountOutstanding)}
              color={student.amountOutstanding > 0 ? 'amber' : 'green'}
              caption={effectiveLateFees > 0 ? `incl. ${formatCurrency(effectiveLateFees)} late fees` : null}
            />
            <FinanceCard
              label="Failed Payments"
              value={student.failedPayments}
              color={student.failedPayments > 0 ? 'red' : 'green'}
            />
          </div>

          {/* Late Fees action strip — CEO + Managers only */}
          {allowedToManage && (
            <div className="border border-[var(--color-border)] rounded-lg bg-[var(--color-bg-primary)]/40 p-3 space-y-3">
              <div className="flex items-center justify-between gap-3 flex-wrap">
                <div>
                  <div className="text-sm font-semibold text-[var(--color-text-primary)]">Late fees</div>
                  <div className="text-[11px] text-[var(--color-text-muted)]">
                    {effectiveLateFees > 0
                      ? `${formatCurrency(effectiveLateFees)} accrued on this account`
                      : 'No late fees on this account'}
                  </div>
                </div>
                <button
                  onClick={() => { setDialogOpen(true); setError(null); }}
                  disabled={submitting}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium bg-[var(--color-accent-amber)]/15 text-[var(--color-accent-amber)] border border-[var(--color-accent-amber)]/30 hover:bg-[var(--color-accent-amber)]/25 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer transition-colors"
                >
                  <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M12 4v16m8-8H4" />
                  </svg>
                  Add $40 late fee
                </button>
              </div>

              {/* Every late fee ever recorded for this student — Active + Voided,
                  newest first. Undo stays available for 24h after the fee's Date. */}
              {mergedFees.map((f) => (
                <LateFeeRow key={f.feeId} fee={f} now={now} onUndo={() => handleUndo(f.feeId)} submitting={submitting} />
              ))}

              {error && (
                <div className="text-xs text-[var(--color-accent-red)] bg-[var(--color-accent-red)]/10 border border-[var(--color-accent-red)]/30 rounded px-3 py-2">
                  {error}
                </div>
              )}
            </div>
          )}

          {/* Payment History */}
          <div>
            <h3 className="text-sm font-semibold text-[var(--color-text-primary)] mb-3">
              Payment History ({student.payments?.length || 0} records)
            </h3>
            {!student.payments || student.payments.length === 0 ? (
              <div className="text-center py-6 text-sm text-[var(--color-text-muted)] bg-[var(--color-bg-primary)]/50 rounded-lg border border-[var(--color-border)]">
                No payment records found
              </div>
            ) : (
              <div className="border border-[var(--color-border)] rounded-lg overflow-hidden">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="bg-[var(--color-bg-primary)]/50">
                      <th className="text-left px-3 py-2 text-[var(--color-text-muted)] font-medium">Date</th>
                      <th className="text-left px-3 py-2 text-[var(--color-text-muted)] font-medium">Amount</th>
                      <th className="text-left px-3 py-2 text-[var(--color-text-muted)] font-medium">Status</th>
                      <th className="text-left px-3 py-2 text-[var(--color-text-muted)] font-medium hidden sm:table-cell">Source</th>
                      <th className="text-left px-3 py-2 text-[var(--color-text-muted)] font-medium hidden sm:table-cell">Invoice</th>
                    </tr>
                  </thead>
                  <tbody>
                    {student.payments.map((p, i) => {
                      const kind = classifyPayment(p);
                      const amt = p.paymentAmount || 0;
                      const isNegative = amt < 0;
                      return (
                        <tr
                          key={p.paymentId || i}
                          className="border-t border-[var(--color-border)] hover:bg-[var(--color-bg-primary)]/30 transition-colors"
                        >
                          <td className="px-3 py-2 text-[var(--color-text-secondary)]">
                            {formatDate(p.paymentDate)}
                          </td>
                          <td className={`px-3 py-2 font-medium ${isNegative ? 'text-[var(--color-accent-amber)]' : 'text-[var(--color-text-primary)]'}`}>
                            {isNegative
                              ? `-${formatCurrency(Math.abs(amt))}`
                              : formatCurrency(amt)}
                          </td>
                          <td className="px-3 py-2">
                            <StatusBadge kind={kind} rawStatus={p.paymentStatus} />
                          </td>
                          <td className="px-3 py-2 text-[var(--color-text-muted)] hidden sm:table-cell">
                            {p.source || '—'}
                          </td>
                          <td className="px-3 py-2 text-[var(--color-text-muted)] font-mono hidden sm:table-cell" title={p.invoiceNumber || p.stripeInvoiceId || ''}>
                            {p.invoiceNumber || (p.stripeInvoiceId ? truncateId(p.stripeInvoiceId) : '—')}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* Summary Stats at bottom */}
          {student.payments && student.payments.length > 0 && (
            <div className="grid grid-cols-3 gap-3 text-center">
              <div className="bg-[var(--color-bg-primary)]/50 rounded-lg border border-[var(--color-border)] px-3 py-2">
                <div className="text-lg font-bold text-[var(--color-accent-green)]">{successCount}</div>
                <div className="text-[10px] text-[var(--color-text-muted)]">Successful</div>
              </div>
              <div className="bg-[var(--color-bg-primary)]/50 rounded-lg border border-[var(--color-border)] px-3 py-2">
                <div className="text-lg font-bold text-[var(--color-accent-red)]">{failedCount}</div>
                <div className="text-[10px] text-[var(--color-text-muted)]">Failed</div>
              </div>
              <div className="bg-[var(--color-bg-primary)]/50 rounded-lg border border-[var(--color-border)] px-3 py-2">
                <div className="text-lg font-bold text-[var(--color-accent-amber)]">{refundedCount}</div>
                <div className="text-[10px] text-[var(--color-text-muted)]">Refunded</div>
              </div>
            </div>
          )}
        </div>
      </div>

      {dialogOpen && (
        <AddLateFeeDialog
          studentName={student.fullName || 'this student'}
          outstandingNow={outstandingNow}
          outstandingAfter={outstandingAfter}
          reason={dialogReason}
          onReasonChange={setDialogReason}
          submitting={submitting}
          onConfirm={handleAddFee}
          onCancel={() => { setDialogOpen(false); setDialogReason('Late Fee'); }}
        />
      )}
    </div>
  );
}

function LateFeeRow({ fee, now, onUndo, submitting }) {
  const createdMs = fee.date ? new Date(fee.date).getTime() : NaN;
  const isVoided = (fee.status || '').toLowerCase() === 'voided';
  const elapsed = isFinite(createdMs) ? now - createdMs : Infinity;
  const remaining = Math.max(0, UNDO_WINDOW_MS - elapsed);
  const canUndo = !isVoided && remaining > 0;

  const addedLabel = formatFeeDate(fee.date);
  const voidedLabel = isVoided ? formatFeeDate(fee.voidedAt) : '';

  const amountClass = isVoided
    ? 'line-through text-[var(--color-text-muted)]'
    : 'text-[var(--color-text-primary)] font-medium';

  const buttonLabel = isVoided
    ? 'Voided'
    : canUndo
      ? `Undo (${formatRemaining(remaining)})`
      : 'Undo window expired';

  return (
    <div className="flex items-center justify-between gap-3 text-xs bg-[var(--color-bg-card)] border border-[var(--color-border)] rounded px-3 py-2">
      <div className="min-w-0 flex-1">
        <span className={amountClass}>
          {formatCurrency(fee.amount)} late fee
        </span>
        {fee.reason && (
          <span className="text-[var(--color-text-muted)] ml-2">· {fee.reason}</span>
        )}
        {addedLabel && (
          <span className="text-[var(--color-text-muted)] ml-2">· Added {addedLabel}</span>
        )}
        {isVoided && voidedLabel && (
          <span className="text-[var(--color-text-muted)] ml-2">· Voided {voidedLabel}</span>
        )}
      </div>
      <button
        onClick={onUndo}
        disabled={!canUndo || submitting}
        className="shrink-0 px-2 py-1 rounded text-[11px] font-medium border border-[var(--color-border)] text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-primary)]/60 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer transition-colors"
      >
        {buttonLabel}
      </button>
    </div>
  );
}

function formatRemaining(ms) {
  const totalMin = Math.floor(ms / 60000);
  const hrs = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  if (hrs > 0) return `${hrs}h ${mins}m`;
  return `${mins}m`;
}

function formatFeeDate(value) {
  if (!value) return '';
  const d = new Date(value);
  if (isNaN(d.getTime())) return '';
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

function AddLateFeeDialog({ studentName, outstandingNow, outstandingAfter, reason, onReasonChange, submitting, onConfirm, onCancel }) {
  return (
    <div className="fixed inset-0 z-[110] flex items-center justify-center" role="dialog" aria-modal="true">
      <div className="absolute inset-0 bg-black/70" onClick={submitting ? undefined : onCancel} />
      <div className="relative w-full max-w-md mx-4 bg-[var(--color-bg-card)] border border-[var(--color-border)] rounded-xl shadow-2xl p-5 space-y-4">
        <div>
          <h3 className="text-base font-semibold text-[var(--color-text-primary)]">
            Add $40 late fee?
          </h3>
          <p className="text-xs text-[var(--color-text-muted)] mt-1">
            This will add a $40 line item to <span className="text-[var(--color-text-primary)] font-medium">{studentName}</span>&apos;s account.
          </p>
        </div>

        <div className="bg-[var(--color-bg-primary)]/50 rounded-lg border border-[var(--color-border)] p-3 text-xs space-y-1">
          <div className="flex justify-between">
            <span className="text-[var(--color-text-muted)]">Balance now</span>
            <span className="text-[var(--color-text-primary)] font-medium">{formatCurrency(outstandingNow)}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-[var(--color-text-muted)]">After fee</span>
            <span className="text-[var(--color-accent-amber)] font-medium">{formatCurrency(outstandingAfter)}</span>
          </div>
        </div>

        <div>
          <label className="block text-[11px] text-[var(--color-text-muted)] mb-1">Reason (optional)</label>
          <select
            value={reason}
            onChange={(e) => onReasonChange(e.target.value)}
            disabled={submitting}
            className="w-full bg-[var(--color-bg-primary)] border border-[var(--color-border)] rounded px-3 py-2 text-sm text-[var(--color-text-primary)] disabled:opacity-60"
          >
            <option value="Late Fee">Late Fee</option>
            <option value="Other">Other</option>
          </select>
        </div>

        <div className="flex justify-end gap-2 pt-1">
          <button
            onClick={onCancel}
            disabled={submitting}
            className="px-3 py-1.5 text-xs font-medium rounded-md border border-[var(--color-border)] text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-primary)]/60 disabled:opacity-50 cursor-pointer transition-colors"
          >
            Cancel
          </button>
          <button
            onClick={onConfirm}
            disabled={submitting}
            className="px-3 py-1.5 text-xs font-medium rounded-md bg-[var(--color-accent-amber)] text-black hover:brightness-110 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer transition-colors"
          >
            {submitting ? 'Adding…' : 'Add $40 late fee'}
          </button>
        </div>
      </div>
    </div>
  );
}

function InfoItem({ label, value }) {
  return (
    <div className="bg-[var(--color-bg-primary)]/50 rounded-lg border border-[var(--color-border)] px-3 py-2">
      <div className="text-[10px] text-[var(--color-text-muted)] mb-0.5">{label}</div>
      <div className="text-sm text-[var(--color-text-primary)] truncate">{value}</div>
    </div>
  );
}

function FinanceCard({ label, value, color, caption }) {
  const colorMap = {
    blue: 'var(--color-accent-blue)',
    green: 'var(--color-accent-green)',
    amber: 'var(--color-accent-amber)',
    red: 'var(--color-accent-red)',
  };
  const c = colorMap[color] || colorMap.blue;

  return (
    <div className="bg-[var(--color-bg-primary)]/50 rounded-lg border border-[var(--color-border)] px-3 py-2">
      <div className="text-[10px] text-[var(--color-text-muted)] mb-0.5">{label}</div>
      <div className="text-base font-bold" style={{ color: c }}>{value}</div>
      {caption && (
        <div className="text-[10px] text-[var(--color-text-muted)] mt-0.5">{caption}</div>
      )}
    </div>
  );
}

function EnrollmentStatusPill({ status }) {
  const raw = (status || '').trim();
  const s = raw.toLowerCase() || 'active'; // blank = Active per data convention
  const label = raw || 'Active';
  const style = s === 'cancelled'
    ? 'bg-[var(--color-accent-red)]/15 text-[var(--color-accent-red)] border-[var(--color-accent-red)]/30'
    : s === 'completed'
      ? 'bg-[var(--color-text-muted)]/20 text-[var(--color-text-muted)] border-[var(--color-text-muted)]/30'
      : s === 'paused' || s === 'pending'
        ? 'bg-[var(--color-accent-amber)]/15 text-[var(--color-accent-amber)] border-[var(--color-accent-amber)]/30'
        : 'bg-[var(--color-accent-green)]/15 text-[var(--color-accent-green)] border-[var(--color-accent-green)]/30';
  return (
    <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium border ${style}`}>
      {label}
    </span>
  );
}

function StatusBadge({ kind, rawStatus }) {
  // kind = 'success' | 'refund' | 'adjustment' | 'failed' | 'other' (from classifyPayment)
  if (kind === 'adjustment') {
    return (
      <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-medium bg-[var(--color-accent-blue)]/15 text-[var(--color-accent-blue)]">
        Adjustment
      </span>
    );
  }
  if (kind === 'refund') {
    return (
      <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-medium bg-[var(--color-accent-amber)]/15 text-[var(--color-accent-amber)]">
        Refunded
      </span>
    );
  }
  if (kind === 'success') {
    return (
      <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-medium bg-[var(--color-accent-green)]/15 text-[var(--color-accent-green)]">
        Paid
      </span>
    );
  }
  if (kind === 'failed') {
    return (
      <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-medium bg-[var(--color-accent-red)]/15 text-[var(--color-accent-red)]">
        Failed
      </span>
    );
  }
  return (
    <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-medium bg-[var(--color-border)] text-[var(--color-text-muted)]">
      {rawStatus || 'Unknown'}
    </span>
  );
}

function formatDate(dateStr) {
  return formatShortDate(dateStr, { year: 'numeric' });
}

function truncateId(id) {
  if (!id) return '—';
  if (id.length <= 12) return id;
  return id.slice(0, 6) + '...' + id.slice(-4);
}

