const express = require('express');
const { supabase } = require('../supabase');
const { requireAuth, requireAdmin, attachStudent } = require('../middleware/auth');
const feeService = require('../services/feeService');

const router = express.Router();

function sendSuccess(res, data, message, meta) {
  const payload = { success: true, message: message || 'ok', data };
  if (meta) payload.meta = meta;
  return res.json(payload);
}

function sendError(res, status, error) {
  return res.status(status).json({ success: false, error, message: error });
}

function parsePage(value, fallback) {
  const parsed = parseInt(value, 10);
  if (Number.isFinite(parsed) && parsed > 0) return parsed;
  return fallback;
}

function parseLimit(value, fallback, max = 100) {
  const parsed = parseInt(value, 10);
  if (Number.isFinite(parsed) && parsed > 0) return Math.min(parsed, max);
  return fallback;
}

function normalizePaymentStatus(value) {
  const text = String(value || '').trim().toLowerCase();
  if (!text) return '';
  if (text === 'paid') return 'paid';
  if (text === 'part-paid' || text === 'partpaid' || text === 'part_paid') return 'part-paid';
  if (text === 'owing' || text === 'due') return 'owing';
  return '';
}

function mapBillRow(row) {
  return {
    id: row.id,
    student_id: row.student_id,
    student_name: row.students?.profiles?.full_name || row.students?.admission_number || row.student_id,
    admission_number: row.students?.admission_number || '',
    class: row.class || row.students?.class || '',
    session: row.session || '',
    term: row.term || '',
    title: row.title || '',
    amount_due: row.amount_due,
    due_date: row.due_date,
    status: row.status,
    created_at: row.created_at
  };
}

router.post('/admin/fees/bills', requireAuth, requireAdmin, async (req, res) => {
  const title = String(req.body?.title || '').trim();
  const amountDue = feeService.parseAmount(req.body?.amount_due);
  const session = feeService.normalizeSession(req.body?.session_id || req.body?.session);
  const term = feeService.normalizeTermValue(req.body?.term_id || req.body?.term);
  const dueDateInput = req.body?.due_date;
  const dueDate = dueDateInput === '' || dueDateInput === null ? null : feeService.parseDate(dueDateInput);
  const targetType = feeService.normalizeTargetType(req.body?.target_type || '');
  const targetValue = feeService.parseTargetValue(targetType, req.body?.target_value);

  if (!title) return sendError(res, 400, 'Title is required.');
  if (title.length > 160) return sendError(res, 400, 'Title cannot exceed 160 characters.');
  if (!amountDue) return sendError(res, 400, 'Amount due must be a positive number.');
  if (!session) return sendError(res, 400, 'Session is required.');
  if (!term || !['FIRST', 'SECOND', 'THIRD'].includes(term)) {
    return sendError(res, 400, 'Term must be FIRST, SECOND, or THIRD.');
  }
  if (dueDateInput && !dueDate) return sendError(res, 400, 'Due date must be in YYYY-MM-DD format.');

  if (!feeService.TARGET_TYPES.includes(targetType)) {
    return sendError(res, 400, 'Invalid target type.');
  }

  if (targetType !== 'ALL') {
    if (targetType === 'MULTI' && (!Array.isArray(targetValue) || !targetValue.length)) {
      return sendError(res, 400, 'Select at least one student for the target list.');
    }
    if (targetType !== 'MULTI' && !targetValue) {
      return sendError(res, 400, 'Target value is required for the selected target type.');
    }
  }

  try {
    const students = await feeService.resolveStudents(targetType, targetValue);
    if (!students.length) return sendError(res, 400, 'No students matched the selected target.');

    const bills = feeService.buildBillsPayload(students, {
      session,
      term,
      title,
      amountDue,
      dueDate,
      createdBy: req.user.id
    });

    const { inserted, errors } = await feeService.insertBillsInBatches(bills);
    const message = errors.length ? 'Bills created with partial errors.' : 'Bills created successfully.';

    return sendSuccess(res, {
      bill_total: bills.length,
      bill_inserted: inserted,
      errors
    }, message);
  } catch (err) {
    return sendError(res, 500, err.message || 'Unable to create fee bills.');
  }
});

router.get('/admin/fees/bills', requireAuth, requireAdmin, async (req, res) => {
  const session = feeService.normalizeSession(req.query.session_id || req.query.session);
  const term = feeService.normalizeTermValue(req.query.term_id || req.query.term);
  const classId = String(req.query.class_id || req.query.class || '').trim();
  const statusFilter = normalizePaymentStatus(req.query.status);
  const billStatus = String(req.query.bill_status || '').trim().toLowerCase();
  const includeCancelled = String(req.query.include_cancelled || '') === '1';
  const q = String(req.query.q || '').trim();

  const page = parsePage(req.query.page, 1);
  const limit = parseLimit(req.query.limit, 12, 100);
  const from = (page - 1) * limit;
  const to = from + limit - 1;

  let query = supabase
    .from('fee_bills')
    .select('id, student_id, class, session, term, title, amount_due, due_date, status, created_at, students(admission_number, class, profiles(full_name))', { count: 'exact' })
    .order('created_at', { ascending: false });

  if (session) query = query.eq('session', session);
  if (term) query = query.eq('term', term);
  if (classId) query = query.eq('class', classId);

  if (!includeCancelled && !billStatus) {
    query = query.eq('status', 'active');
  }
  if (billStatus) {
    query = query.eq('status', billStatus);
  }

  let studentIds = [];
  if (q) {
    const { data: profiles } = await supabase
      .from('profiles')
      .select('id')
      .ilike('full_name', `%${q}%`)
      .limit(250);
    const profileIds = (profiles || []).map(p => p.id).filter(Boolean);

    let studentsQuery = supabase
      .from('students')
      .select('id')
      .ilike('admission_number', `%${q}%`);

    if (profileIds.length) {
      studentsQuery = studentsQuery.or(`user_id.in.(${profileIds.join(',')})`);
    }

    const { data: students } = await studentsQuery;
    studentIds = (students || []).map(s => s.id).filter(Boolean);

    if (studentIds.length) {
      query = query.or(`title.ilike.%${q}%,student_id.in.(${studentIds.join(',')})`);
    } else {
      query = query.ilike('title', `%${q}%`);
    }
  }

  try {
    let rows = [];
    let total = 0;

    if (statusFilter) {
      const { data, error } = await query.range(0, 4999);
      if (error) return sendError(res, 400, error.message || 'Failed to load fee bills.');
      rows = data || [];
    } else {
      const { data, error, count } = await query.range(from, to);
      if (error) return sendError(res, 400, error.message || 'Failed to load fee bills.');
      rows = data || [];
      total = Number.isFinite(count) ? count : rows.length;
    }

    const mapped = rows.map(mapBillRow);
    const aggregates = await feeService.getBillAggregates(mapped.map(row => row.id));
    const withTotals = mapped.map(row => feeService.applyBillTotals(row, aggregates.get(row.id) || {}));

    let filtered = withTotals;
    if (statusFilter) {
      filtered = withTotals.filter(row => row.payment_status === statusFilter);
      total = filtered.length;
    }

    const paged = statusFilter ? filtered.slice(from, to + 1) : filtered;
    const totalPages = total ? Math.ceil(total / limit) : 1;

    return sendSuccess(res, paged, 'Fee bills loaded.', {
      page,
      limit,
      total,
      total_pages: totalPages
    });
  } catch (err) {
    return sendError(res, 500, err.message || 'Unable to load fee bills.');
  }
});

router.get('/admin/fees/bills/:id', requireAuth, requireAdmin, async (req, res) => {
  const { id } = req.params;

  const { data: billRow, error } = await supabase
    .from('fee_bills')
    .select('id, student_id, class, session, term, title, amount_due, due_date, status, created_at, students(admission_number, class, profiles(full_name))')
    .eq('id', id)
    .single();

  if (error || !billRow) return sendError(res, 404, 'Fee bill not found.');

  const { data: payments, error: paymentError } = await supabase
    .from('fee_payments')
    .select('id, bill_id, student_id, amount_paid, method, reference, note, paid_at, recorded_by, created_at')
    .eq('bill_id', id)
    .order('paid_at', { ascending: false });

  if (paymentError) return sendError(res, 400, paymentError.message || 'Failed to load payments.');

  const { data: adjustments, error: adjustmentError } = await supabase
    .from('fee_adjustments')
    .select('id, bill_id, student_id, adjustment_type, amount, note, created_by, created_at')
    .eq('bill_id', id)
    .order('created_at', { ascending: false });

  if (adjustmentError) return sendError(res, 400, adjustmentError.message || 'Failed to load adjustments.');

  try {
    const aggregates = await feeService.getBillAggregates([id]);
    const bill = feeService.applyBillTotals(mapBillRow(billRow), aggregates.get(id) || {});

    return sendSuccess(res, {
      bill,
      payments: payments || [],
      adjustments: adjustments || []
    }, 'Fee bill loaded.');
  } catch (err) {
    return sendError(res, 500, err.message || 'Unable to load fee bill.');
  }
});

router.post('/admin/fees/bills/:id/payment', requireAuth, requireAdmin, async (req, res) => {
  const { id } = req.params;

  const { data: bill, error } = await supabase
    .from('fee_bills')
    .select('id, student_id, status')
    .eq('id', id)
    .single();

  if (error || !bill) return sendError(res, 404, 'Fee bill not found.');
  if (bill.status === 'cancelled') return sendError(res, 400, 'Cannot record payment for a cancelled bill.');

  const studentId = String(req.body?.student_id || bill.student_id || '').trim();
  const amountPaid = feeService.parseAmount(req.body?.amount_paid);
  const method = String(req.body?.method || 'cash').trim().toLowerCase();
  const reference = String(req.body?.reference || '').trim() || null;
  const note = String(req.body?.note || '').trim() || null;

  let paidAt = null;
  if (req.body?.paid_at) {
    const date = new Date(req.body.paid_at);
    if (Number.isNaN(date.getTime())) return sendError(res, 400, 'Invalid paid_at timestamp.');
    paidAt = date.toISOString();
  }

  if (!studentId) return sendError(res, 400, 'Student is required for payment.');
  if (!amountPaid) return sendError(res, 400, 'Amount paid must be a positive number.');
  if (!feeService.PAYMENT_METHODS.includes(method)) return sendError(res, 400, 'Invalid payment method.');

  const payload = {
    bill_id: id,
    student_id: studentId,
    amount_paid: amountPaid,
    method,
    reference,
    note,
    paid_at: paidAt || new Date().toISOString(),
    recorded_by: req.user.id
  };

  const { data, error: insertError } = await supabase
    .from('fee_payments')
    .insert(payload)
    .select()
    .single();

  if (insertError) return sendError(res, 400, insertError.message || 'Failed to record payment.');

  return sendSuccess(res, data, 'Payment recorded.');
});

router.post('/admin/fees/bills/:id/adjustment', requireAuth, requireAdmin, async (req, res) => {
  const { id } = req.params;

  const { data: bill, error } = await supabase
    .from('fee_bills')
    .select('id, student_id, status')
    .eq('id', id)
    .single();

  if (error || !bill) return sendError(res, 404, 'Fee bill not found.');
  if (bill.status === 'cancelled') return sendError(res, 400, 'Cannot adjust a cancelled bill.');

  const studentId = String(req.body?.student_id || bill.student_id || '').trim();
  const amount = feeService.parseAmount(req.body?.amount);
  const adjustmentType = String(req.body?.adjustment_type || '').trim().toLowerCase();
  const note = String(req.body?.note || '').trim() || null;

  if (!studentId) return sendError(res, 400, 'Student is required for adjustment.');
  if (!amount) return sendError(res, 400, 'Adjustment amount must be a positive number.');
  if (!feeService.ADJUSTMENT_TYPES.includes(adjustmentType)) return sendError(res, 400, 'Invalid adjustment type.');

  const payload = {
    bill_id: id,
    student_id: studentId,
    adjustment_type: adjustmentType,
    amount,
    note,
    created_by: req.user.id
  };

  const { data, error: insertError } = await supabase
    .from('fee_adjustments')
    .insert(payload)
    .select()
    .single();

  if (insertError) return sendError(res, 400, insertError.message || 'Failed to add adjustment.');

  return sendSuccess(res, data, 'Adjustment added.');
});

router.patch('/admin/fees/bills/:id', requireAuth, requireAdmin, async (req, res) => {
  const { id } = req.params;
  const updates = {};

  if (req.body?.title !== undefined) {
    const title = String(req.body.title || '').trim();
    if (!title) return sendError(res, 400, 'Title is required.');
    updates.title = title;
  }

  if (req.body?.amount_due !== undefined) {
    const amountDue = feeService.parseAmount(req.body.amount_due);
    if (!amountDue) return sendError(res, 400, 'Amount due must be a positive number.');
    updates.amount_due = amountDue;
  }

  if (req.body?.due_date !== undefined) {
    const dueDateInput = req.body.due_date;
    if (dueDateInput === '' || dueDateInput === null) {
      updates.due_date = null;
    } else {
      const dueDate = feeService.parseDate(dueDateInput);
      if (!dueDate) return sendError(res, 400, 'Due date must be in YYYY-MM-DD format.');
      updates.due_date = dueDate;
    }
  }

  if (!Object.keys(updates).length) {
    return sendError(res, 400, 'No updates provided.');
  }

  const { data, error } = await supabase
    .from('fee_bills')
    .update(updates)
    .eq('id', id)
    .select('id, title, amount_due, due_date')
    .single();

  if (error || !data) return sendError(res, 404, 'Fee bill not found.');

  return sendSuccess(res, data, 'Fee bill updated.');
});

router.delete('/admin/fees/bills/:id', requireAuth, requireAdmin, async (req, res) => {
  const { id } = req.params;

  const { data, error } = await supabase
    .from('fee_bills')
    .update({ status: 'cancelled' })
    .eq('id', id)
    .select('id')
    .single();

  if (error || !data) return sendError(res, 404, 'Fee bill not found.');

  return sendSuccess(res, { id: data.id }, 'Fee bill cancelled.');
});

router.get('/student/fees/summary', requireAuth, attachStudent, async (req, res) => {
  const session = feeService.normalizeSession(req.query.session_id || req.query.session);
  const term = feeService.normalizeTermValue(req.query.term_id || req.query.term);

  let query = supabase
    .from('fee_bills')
    .select('id, student_id, class, session, term, title, amount_due, due_date, status, created_at')
    .eq('student_id', req.student.id)
    .eq('status', 'active');

  if (session) query = query.eq('session', session);
  if (term) query = query.eq('term', term);

  const { data: bills, error } = await query;
  if (error) return sendError(res, 400, error.message || 'Failed to load fees summary.');

  const mapped = (bills || []).map(row => ({
    id: row.id,
    student_id: row.student_id,
    class: row.class,
    session: row.session,
    term: row.term,
    title: row.title,
    amount_due: row.amount_due,
    due_date: row.due_date,
    status: row.status,
    created_at: row.created_at
  }));

  const aggregates = await feeService.getBillAggregates(mapped.map(row => row.id));
  const withTotals = mapped.map(row => feeService.applyBillTotals(row, aggregates.get(row.id) || {}));
  const summary = feeService.summarizeBills(withTotals);

  let dueDate = null;
  withTotals.forEach(bill => {
    if (!bill.due_date) return;
    if (bill.outstanding <= 0) return;
    if (!dueDate || new Date(bill.due_date) < new Date(dueDate)) {
      dueDate = bill.due_date;
    }
  });

  return sendSuccess(res, {
    total_due: summary.total_due,
    total_paid: summary.total_paid,
    total_adjustments: summary.total_adjustments,
    outstanding: summary.outstanding,
    status: summary.status,
    due_date: dueDate,
    last_payment_at: summary.last_payment_at
  }, 'Fee summary loaded.');
});

router.get('/student/fees/bills', requireAuth, attachStudent, async (req, res) => {
  const session = feeService.normalizeSession(req.query.session_id || req.query.session);
  const term = feeService.normalizeTermValue(req.query.term_id || req.query.term);

  let query = supabase
    .from('fee_bills')
    .select('id, student_id, class, session, term, title, amount_due, due_date, status, created_at')
    .eq('student_id', req.student.id)
    .eq('status', 'active')
    .order('created_at', { ascending: false });

  if (session) query = query.eq('session', session);
  if (term) query = query.eq('term', term);

  const { data: bills, error } = await query;
  if (error) return sendError(res, 400, error.message || 'Failed to load fee bills.');

  const mapped = (bills || []).map(row => ({
    id: row.id,
    student_id: row.student_id,
    class: row.class,
    session: row.session,
    term: row.term,
    title: row.title,
    amount_due: row.amount_due,
    due_date: row.due_date,
    status: row.status,
    created_at: row.created_at
  }));

  const aggregates = await feeService.getBillAggregates(mapped.map(row => row.id));
  const withTotals = mapped.map(row => feeService.applyBillTotals(row, aggregates.get(row.id) || {}));

  return sendSuccess(res, withTotals, 'Fee bills loaded.');
});

router.get('/student/fees/bills/:id', requireAuth, attachStudent, async (req, res) => {
  const { id } = req.params;

  const { data: billRow, error } = await supabase
    .from('fee_bills')
    .select('id, student_id, class, session, term, title, amount_due, due_date, status, created_at')
    .eq('id', id)
    .eq('student_id', req.student.id)
    .eq('status', 'active')
    .single();

  if (error || !billRow) return sendError(res, 404, 'Fee bill not found.');

  const { data: payments, error: paymentError } = await supabase
    .from('fee_payments')
    .select('id, bill_id, student_id, amount_paid, method, reference, note, paid_at, created_at')
    .eq('bill_id', id)
    .eq('student_id', req.student.id)
    .order('paid_at', { ascending: false });

  if (paymentError) return sendError(res, 400, paymentError.message || 'Failed to load payments.');

  const { data: adjustments, error: adjustmentError } = await supabase
    .from('fee_adjustments')
    .select('id, bill_id, student_id, adjustment_type, amount, note, created_at')
    .eq('bill_id', id)
    .eq('student_id', req.student.id)
    .order('created_at', { ascending: false });

  if (adjustmentError) return sendError(res, 400, adjustmentError.message || 'Failed to load adjustments.');

  const aggregates = await feeService.getBillAggregates([id]);
  const bill = feeService.applyBillTotals(billRow, aggregates.get(id) || {});

  return sendSuccess(res, {
    bill,
    payments: payments || [],
    adjustments: adjustments || []
  }, 'Fee bill loaded.');
});

module.exports = router;
