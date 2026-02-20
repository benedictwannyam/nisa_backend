const express = require('express');
const { supabase } = require('../supabase');
const { requireAuth, requireAdmin, attachStudent } = require('../middleware/auth');
const notificationService = require('../services/notificationService');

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

router.post('/admin/notifications', requireAuth, requireAdmin, async (req, res) => {
  const title = String(req.body?.title || '').trim();
  const body = String(req.body?.body || '').trim();
  const type = notificationService.normalizeType(req.body?.type || '');
  const targetType = notificationService.normalizeTargetType(req.body?.target_type || '');
  const targetValue = notificationService.parseTargetValue(targetType, req.body?.target_value);

  if (!title) return sendError(res, 400, 'Title is required.');
  if (title.length > 120) return sendError(res, 400, 'Title cannot exceed 120 characters.');
  if (!body) return sendError(res, 400, 'Message body is required.');
  if (body.length > 2000) return sendError(res, 400, 'Message body cannot exceed 2000 characters.');

  if (!notificationService.ALLOWED_TYPES.includes(type)) {
    return sendError(res, 400, 'Invalid notification type.');
  }

  if (!notificationService.TARGET_TYPES.includes(targetType)) {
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
    const result = await notificationService.createNotificationWithReceipts({
      title,
      body,
      type,
      targetType,
      targetValue,
      createdBy: req.user.id
    });

    if (result.error) {
      return sendError(res, 400, result.error);
    }

    const message = result.receipt_errors.length
      ? 'Notification sent with partial delivery errors.'
      : 'Notification sent successfully.';

    return sendSuccess(res, result, message);
  } catch (err) {
    return sendError(res, 500, err.message || 'Unable to send notification.');
  }
});

router.get('/admin/notifications', requireAuth, requireAdmin, async (req, res) => {
  const status = String(req.query.status || '').trim().toLowerCase();
  const type = String(req.query.type || '').trim().toLowerCase();
  const classId = String(req.query.class_id || '').trim();
  const q = String(req.query.q || '').trim();

  const page = parsePage(req.query.page, 1);
  const limit = parseLimit(req.query.limit, 12, 100);
  const from = (page - 1) * limit;
  const to = from + limit - 1;

  let query = supabase
    .from('notifications')
    .select('id, title, body, type, target_type, target_value, status, created_at, created_by', { count: 'exact' })
    .is('deleted_at', null)
    .order('created_at', { ascending: false });

  if (status) query = query.eq('status', status);
  if (type) query = query.eq('type', type);
  if (classId) query = query.eq('target_type', 'CLASS').eq('target_value', classId);
  if (q) query = query.or(`title.ilike.%${q}%,body.ilike.%${q}%`);

  const { data, error, count } = await query.range(from, to);
  if (error) return sendError(res, 400, error.message || 'Failed to load notifications.');

  const notifications = (data || []).map(row => ({
    ...row,
    target_value: notificationService.decodeTargetValue(row.target_value)
  }));

  let summaryMap = new Map();
  try {
    summaryMap = await notificationService.getReceiptSummary(notifications.map(n => n.id));
  } catch (err) {
    summaryMap = new Map();
  }

  const withSummary = notifications.map(row => ({
    ...row,
    summary: summaryMap.get(row.id) || { total: 0, delivered: 0, pending: 0, failed: 0, read: 0, unread: 0 }
  }));

  const withLabels = await notificationService.buildTargetLabels(withSummary);

  const total = Number.isFinite(count) ? count : withLabels.length;
  const totalPages = total ? Math.ceil(total / limit) : 1;

  return sendSuccess(res, withLabels, 'Notifications loaded.', {
    page,
    limit,
    total,
    total_pages: totalPages
  });
});

router.get('/admin/notifications/:id', requireAuth, requireAdmin, async (req, res) => {
  const { id } = req.params;
  const page = parsePage(req.query.page, 1);
  const limit = parseLimit(req.query.limit, 50, 200);
  const from = (page - 1) * limit;
  const to = from + limit - 1;

  const { data: notification, error } = await supabase
    .from('notifications')
    .select('id, title, body, type, target_type, target_value, status, created_at, created_by')
    .eq('id', id)
    .is('deleted_at', null)
    .single();

  if (error || !notification) return sendError(res, 404, 'Notification not found.');

  const { data: receiptRows, error: receiptError, count } = await supabase
    .from('notification_receipts')
    .select('id, student_id, delivery_status, read_status, read_at, delivered_at, created_at, students(admission_number, class, profiles(full_name))', { count: 'exact' })
    .eq('notification_id', id)
    .order('created_at', { ascending: false })
    .range(from, to);

  if (receiptError) return sendError(res, 400, receiptError.message || 'Failed to load receipts.');

  const receipts = (receiptRows || []).map(row => ({
    id: row.id,
    student_id: row.student_id,
    student_name: row.students?.profiles?.full_name || row.students?.admission_number || row.student_id,
    student_class: row.students?.class || '--',
    delivery_status: row.delivery_status,
    read_status: row.read_status,
    delivered_at: row.delivered_at,
    read_at: row.read_at,
    created_at: row.created_at
  }));

  let summary = { total: 0, delivered: 0, pending: 0, failed: 0, read: 0, unread: 0 };
  try {
    const summaryMap = await notificationService.getReceiptSummary(id);
    summary = summaryMap.get(id) || summary;
  } catch (err) {
    summary = notificationService.summarizeReceipts(receiptRows || []);
  }
  const total = Number.isFinite(count) ? count : receipts.length;
  const totalPages = total ? Math.ceil(total / limit) : 1;

  return sendSuccess(res, {
    notification: {
      ...notification,
      target_value: notificationService.decodeTargetValue(notification.target_value)
    },
    summary,
    receipts
  }, 'Notification details loaded.', {
    page,
    limit,
    total,
    total_pages: totalPages
  });
});

router.post('/admin/notifications/:id/resend', requireAuth, requireAdmin, async (req, res) => {
  const { id } = req.params;

  const { data: notification, error } = await supabase
    .from('notifications')
    .select('id')
    .eq('id', id)
    .is('deleted_at', null)
    .single();

  if (error || !notification) return sendError(res, 404, 'Notification not found.');

  try {
    const result = await notificationService.resendNotification(id);
    return sendSuccess(res, result, 'Notification resent to pending/failed recipients.');
  } catch (err) {
    return sendError(res, 500, err.message || 'Unable to resend notification.');
  }
});

router.delete('/admin/notifications/:id', requireAuth, requireAdmin, async (req, res) => {
  const { id } = req.params;
  const { data, error } = await supabase
    .from('notifications')
    .update({ deleted_at: new Date().toISOString() })
    .eq('id', id)
    .is('deleted_at', null)
    .select('id')
    .single();

  if (error || !data) return sendError(res, 404, 'Notification not found.');

  return sendSuccess(res, { id: data.id }, 'Notification deleted.');
});

router.get('/student/notifications', requireAuth, attachStudent, async (req, res) => {
  const filter = String(req.query.filter || 'all').trim().toLowerCase();
  const page = parsePage(req.query.page, 1);
  const limit = parseLimit(req.query.limit, 20, 100);
  const from = (page - 1) * limit;
  const to = from + limit - 1;

  let query = supabase
    .from('notification_receipts')
    .select('id, notification_id, delivery_status, read_status, read_at, delivered_at, created_at, notifications!inner(id, title, body, type, target_type, target_value, created_at, deleted_at, status)', { count: 'exact' })
    .eq('student_id', req.student.id)
    .is('notifications.deleted_at', null)
    .order('created_at', { ascending: false });

  if (filter === 'unread') {
    query = query.eq('read_status', 'unread');
  }

  const { data, error, count } = await query.range(from, to);
  if (error) return sendError(res, 400, error.message || 'Failed to load notifications.');

  const now = new Date().toISOString();
  const pendingReceiptIds = (data || [])
    .filter(row => String(row.delivery_status || '').toLowerCase() === 'pending')
    .map(row => row.id);

  if (pendingReceiptIds.length) {
    await supabase
      .from('notification_receipts')
      .update({ delivery_status: 'delivered', delivered_at: now })
      .in('id', pendingReceiptIds);
  }

  const items = (data || []).map(row => ({
    receipt_id: row.id,
    notification_id: row.notification_id,
    title: row.notifications?.title || '',
    body: row.notifications?.body || '',
    type: row.notifications?.type || 'message',
    target_type: row.notifications?.target_type || 'ALL',
    target_value: notificationService.decodeTargetValue(row.notifications?.target_value),
    created_at: row.notifications?.created_at || row.created_at,
    delivery_status: pendingReceiptIds.includes(row.id) ? 'delivered' : row.delivery_status,
    read_status: row.read_status,
    read_at: row.read_at
  }));

  const total = Number.isFinite(count) ? count : items.length;
  const totalPages = total ? Math.ceil(total / limit) : 1;

  return sendSuccess(res, items, 'Notifications loaded.', {
    page,
    limit,
    total,
    total_pages: totalPages
  });
});

router.patch('/student/notifications/:receiptId/read', requireAuth, attachStudent, async (req, res) => {
  const { receiptId } = req.params;
  const now = new Date().toISOString();

  const { data, error } = await supabase
    .from('notification_receipts')
    .update({ read_status: 'read', read_at: now })
    .eq('id', receiptId)
    .eq('student_id', req.student.id)
    .select('id, read_status, read_at')
    .single();

  if (error || !data) return sendError(res, 404, 'Notification receipt not found.');

  return sendSuccess(res, data, 'Notification marked as read.');
});

router.patch('/student/notifications/read-all', requireAuth, attachStudent, async (req, res) => {
  const now = new Date().toISOString();

  const { data, error } = await supabase
    .from('notification_receipts')
    .update({ read_status: 'read', read_at: now })
    .eq('student_id', req.student.id)
    .eq('read_status', 'unread')
    .select('id');

  if (error) return sendError(res, 400, error.message || 'Failed to mark all as read.');

  return sendSuccess(res, { updated: (data || []).length }, 'All notifications marked as read.');
});

module.exports = router;
