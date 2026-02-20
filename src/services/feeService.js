const { supabase } = require('../supabase');
const { normalizeTerm } = require('../utils/helpers');

const TARGET_TYPES = ['ALL', 'CLASS', 'STUDENT', 'MULTI'];
const PAYMENT_METHODS = ['cash', 'transfer', 'card', 'others'];
const ADJUSTMENT_TYPES = ['discount', 'waiver', 'penalty'];

function normalizeTargetType(value) {
  return String(value || '').trim().toUpperCase();
}

function parseTargetValue(targetType, rawValue) {
  if (targetType === 'ALL') return null;

  if (targetType === 'CLASS' || targetType === 'STUDENT') {
    const value = String(rawValue || '').trim();
    return value || null;
  }

  if (targetType === 'MULTI') {
    if (Array.isArray(rawValue)) {
      return uniqueList(rawValue.map(v => String(v || '').trim()).filter(Boolean));
    }

    if (typeof rawValue === 'string') {
      const trimmed = rawValue.trim();
      if (!trimmed) return [];
      if (trimmed.startsWith('[')) {
        try {
          const parsed = JSON.parse(trimmed);
          if (Array.isArray(parsed)) {
            return uniqueList(parsed.map(v => String(v || '').trim()).filter(Boolean));
          }
        } catch (err) {
          return [];
        }
      }
      return uniqueList(trimmed.split(',').map(v => v.trim()).filter(Boolean));
    }

    return [];
  }

  return null;
}

function normalizeSession(value) {
  return String(value || '').trim();
}

function normalizeTermValue(value) {
  return normalizeTerm(value || '');
}

function parseAmount(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return null;
  return Math.round(number * 100) / 100;
}

function parseDate(value) {
  if (!value) return null;
  const text = String(value || '').trim();
  if (!text) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
  const date = new Date(text);
  if (Number.isNaN(date.getTime())) return null;
  return text;
}

function uniqueList(values) {
  const seen = new Set();
  const result = [];
  (values || []).forEach(value => {
    if (!value) return;
    if (!seen.has(value)) {
      seen.add(value);
      result.push(value);
    }
  });
  return result;
}

function buildStudentQuery(targetType, targetValue) {
  let query = supabase
    .from('students')
    .select('id, admission_number, class, session, profiles(full_name)')
    .order('admission_number', { ascending: true });

  if (targetType === 'CLASS') {
    query = query.eq('class', targetValue);
  }

  if (targetType === 'STUDENT') {
    query = query.eq('id', targetValue);
  }

  if (targetType === 'MULTI') {
    const ids = uniqueList(targetValue || []);
    if (!ids.length) return null;
    query = query.in('id', ids);
  }

  return query;
}

async function fetchStudentsPaged(targetType, targetValue, batchSize = 1000) {
  const rows = [];
  let from = 0;

  while (true) {
    const query = buildStudentQuery(targetType, targetValue);
    if (!query) return [];

    const { data, error } = await query.range(from, from + batchSize - 1);
    if (error) throw new Error(error.message || 'Unable to resolve target students.');

    rows.push(...(data || []));
    if (!data || data.length < batchSize) break;
    from += batchSize;
  }

  return rows;
}

async function resolveStudents(targetType, targetValue) {
  let data = [];

  if (targetType === 'STUDENT' || targetType === 'MULTI') {
    const query = buildStudentQuery(targetType, targetValue);
    if (!query) return [];
    const result = await query;
    if (result.error) throw new Error(result.error.message || 'Unable to resolve target students.');
    data = result.data || [];
  } else {
    data = await fetchStudentsPaged(targetType, targetValue);
  }

  return (data || []).map(row => ({
    id: row.id,
    admission_number: row.admission_number,
    class: row.class,
    session: row.session,
    full_name: row.profiles ? row.profiles.full_name : ''
  }));
}

function buildBillsPayload(students, { session, term, title, amountDue, dueDate, createdBy }) {
  const now = new Date().toISOString();
  return (students || []).map(student => ({
    student_id: student.id,
    class: student.class || null,
    session: session || student.session || null,
    term: term || null,
    title,
    amount_due: amountDue,
    due_date: dueDate || null,
    status: 'active',
    created_by: createdBy,
    created_at: now
  }));
}

async function insertBillsInBatches(bills, batchSize = 500) {
  const errors = [];
  let inserted = 0;

  for (let i = 0; i < bills.length; i += batchSize) {
    const batch = bills.slice(i, i + batchSize);
    const { error } = await supabase
      .from('fee_bills')
      .insert(batch);

    if (error) {
      errors.push(error.message || 'Failed to insert fee bill batch.');
    } else {
      inserted += batch.length;
    }
  }

  return { inserted, errors };
}

function computePaymentStatus(amountDue, totalPaid, totalAdjustments) {
  const due = Number(amountDue) || 0;
  const paid = Number(totalPaid) || 0;
  const adjustments = Number(totalAdjustments) || 0;
  const balance = due + adjustments - paid;

  if (balance <= 0) return 'paid';
  if (paid > 0) return 'part-paid';
  return 'owing';
}

function buildEmptyAggregate() {
  return {
    total_paid: 0,
    total_adjustments: 0,
    total_discounts: 0,
    total_penalties: 0,
    last_payment_at: null
  };
}

async function getBillAggregates(billIds) {
  const ids = uniqueList(billIds || []);
  const map = new Map();
  ids.forEach(id => map.set(id, buildEmptyAggregate()));
  if (!ids.length) return map;

  const { data: payments, error: paymentError } = await supabase
    .from('fee_payments')
    .select('bill_id, amount_paid, paid_at')
    .in('bill_id', ids);

  if (paymentError) throw new Error(paymentError.message || 'Unable to fetch fee payments.');

  (payments || []).forEach(row => {
    const current = map.get(row.bill_id) || buildEmptyAggregate();
    const amount = Number(row.amount_paid) || 0;
    current.total_paid += amount;

    if (row.paid_at) {
      const currentDate = current.last_payment_at ? new Date(current.last_payment_at) : null;
      const nextDate = new Date(row.paid_at);
      if (!currentDate || nextDate > currentDate) {
        current.last_payment_at = row.paid_at;
      }
    }

    map.set(row.bill_id, current);
  });

  const { data: adjustments, error: adjustmentError } = await supabase
    .from('fee_adjustments')
    .select('bill_id, adjustment_type, amount')
    .in('bill_id', ids);

  if (adjustmentError) throw new Error(adjustmentError.message || 'Unable to fetch fee adjustments.');

  (adjustments || []).forEach(row => {
    const current = map.get(row.bill_id) || buildEmptyAggregate();
    const amount = Number(row.amount) || 0;
    const type = String(row.adjustment_type || '').toLowerCase();

    if (type === 'discount' || type === 'waiver') {
      current.total_adjustments -= amount;
      current.total_discounts += amount;
    } else {
      current.total_adjustments += amount;
      current.total_penalties += amount;
    }

    map.set(row.bill_id, current);
  });

  return map;
}

function applyBillTotals(bill, aggregate) {
  const amountDue = Number(bill.amount_due) || 0;
  const totalPaid = Number(aggregate.total_paid) || 0;
  const totalAdjustments = Number(aggregate.total_adjustments) || 0;
  const outstandingRaw = amountDue + totalAdjustments - totalPaid;
  const outstanding = outstandingRaw > 0 ? Math.round(outstandingRaw * 100) / 100 : 0;

  return {
    ...bill,
    total_paid: Math.round(totalPaid * 100) / 100,
    total_adjustments: Math.round(totalAdjustments * 100) / 100,
    total_discounts: Math.round((aggregate.total_discounts || 0) * 100) / 100,
    total_penalties: Math.round((aggregate.total_penalties || 0) * 100) / 100,
    outstanding,
    last_payment_at: aggregate.last_payment_at || null,
    payment_status: computePaymentStatus(amountDue, totalPaid, totalAdjustments)
  };
}

function summarizeBills(billsWithTotals) {
  const summary = {
    total_due: 0,
    total_paid: 0,
    total_adjustments: 0,
    outstanding: 0,
    last_payment_at: null
  };

  (billsWithTotals || []).forEach(bill => {
    summary.total_due += Number(bill.amount_due) || 0;
    summary.total_paid += Number(bill.total_paid) || 0;
    summary.total_adjustments += Number(bill.total_adjustments) || 0;

    if (bill.last_payment_at) {
      const currentDate = summary.last_payment_at ? new Date(summary.last_payment_at) : null;
      const nextDate = new Date(bill.last_payment_at);
      if (!currentDate || nextDate > currentDate) {
        summary.last_payment_at = bill.last_payment_at;
      }
    }
  });

  const outstandingRaw = summary.total_due + summary.total_adjustments - summary.total_paid;
  summary.outstanding = outstandingRaw > 0 ? Math.round(outstandingRaw * 100) / 100 : 0;
  summary.total_due = Math.round(summary.total_due * 100) / 100;
  summary.total_paid = Math.round(summary.total_paid * 100) / 100;
  summary.total_adjustments = Math.round(summary.total_adjustments * 100) / 100;

  summary.status = computePaymentStatus(summary.total_due, summary.total_paid, summary.total_adjustments);

  return summary;
}

module.exports = {
  TARGET_TYPES,
  PAYMENT_METHODS,
  ADJUSTMENT_TYPES,
  normalizeTargetType,
  parseTargetValue,
  normalizeSession,
  normalizeTermValue,
  parseAmount,
  parseDate,
  resolveStudents,
  buildBillsPayload,
  insertBillsInBatches,
  getBillAggregates,
  applyBillTotals,
  summarizeBills,
  computePaymentStatus
};
