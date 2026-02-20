const { supabase } = require('../supabase');

const ALLOWED_TYPES = [
  'message',
  'announcement',
  'reminder',
  'timetable',
  'fee',
  'general'
];

const TARGET_TYPES = ['ALL', 'CLASS', 'STUDENT', 'MULTI'];

function normalizeType(value) {
  return String(value || '').trim().toLowerCase();
}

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

function encodeTargetValue(targetType, value) {
  if (targetType === 'ALL') return null;
  if (targetType === 'MULTI') return JSON.stringify(value || []);
  return String(value || '').trim();
}

function decodeTargetValue(value) {
  if (value === null || value === undefined) return null;
  const text = String(value || '').trim();
  if (!text) return '';
  if ((text.startsWith('[') && text.endsWith(']')) || (text.startsWith('{') && text.endsWith('}'))) {
    try {
      return JSON.parse(text);
    } catch (err) {
      return text;
    }
  }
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
    .select('id, admission_number, class, profiles(full_name)')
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
    full_name: row.profiles ? row.profiles.full_name : ''
  }));
}

function buildReceipts(notificationId, students) {
  const now = new Date().toISOString();
  return (students || []).map(student => ({
    notification_id: notificationId,
    student_id: student.id,
    delivery_status: 'pending',
    delivered_at: null,
    read_status: 'unread',
    read_at: null,
    created_at: now
  }));
}

async function insertReceiptsInBatches(receipts, batchSize = 500) {
  const errors = [];
  let inserted = 0;

  for (let i = 0; i < receipts.length; i += batchSize) {
    const batch = receipts.slice(i, i + batchSize);
    const { error } = await supabase
      .from('notification_receipts')
      .insert(batch);

    if (error) {
      errors.push(error.message || 'Failed to insert receipts batch.');
    } else {
      inserted += batch.length;
    }
  }

  return { inserted, errors };
}

async function createNotificationWithReceipts({ title, body, type, targetType, targetValue, createdBy }) {
  const students = await resolveStudents(targetType, targetValue);
  if (!students.length) {
    return { error: 'No students matched the selected target.' };
  }

  const payload = {
    title,
    body,
    type,
    target_type: targetType,
    target_value: encodeTargetValue(targetType, targetValue),
    created_by: createdBy,
    status: 'pending'
  };

  const { data: notification, error } = await supabase
    .from('notifications')
    .insert(payload)
    .select('*')
    .single();

  if (error || !notification) {
    return { error: error ? error.message : 'Unable to create notification.' };
  }

  const receipts = buildReceipts(notification.id, students);
  const { inserted, errors } = await insertReceiptsInBatches(receipts);

  const status = inserted ? 'sent' : 'failed';
  await supabase
    .from('notifications')
    .update({ status })
    .eq('id', notification.id);

  return {
    notification: { ...notification, status },
    recipients: students,
    receipt_total: receipts.length,
    receipt_inserted: inserted,
    receipt_errors: errors
  };
}

function summarizeReceipts(receipts) {
  const summary = {
    total: 0,
    delivered: 0,
    pending: 0,
    failed: 0,
    read: 0,
    unread: 0
  };

  (receipts || []).forEach(row => {
    summary.total += 1;
    const delivery = String(row.delivery_status || '').toLowerCase();
    const read = String(row.read_status || '').toLowerCase();

    if (delivery === 'delivered') summary.delivered += 1;
    else if (delivery === 'failed') summary.failed += 1;
    else summary.pending += 1;

    if (read === 'read') summary.read += 1;
    else summary.unread += 1;
  });

  return summary;
}

async function getReceiptSummary(notificationIds) {
  const ids = Array.isArray(notificationIds) ? notificationIds : [notificationIds];
  if (!ids.length) return new Map();

  const { data, error } = await supabase
    .from('notification_receipts')
    .select('notification_id, delivery_status, read_status')
    .in('notification_id', ids);

  if (error) throw new Error(error.message || 'Unable to fetch receipt summary.');

  const summaryMap = new Map();
  ids.forEach(id => summaryMap.set(id, { total: 0, delivered: 0, pending: 0, failed: 0, read: 0, unread: 0 }));

  (data || []).forEach(row => {
    const current = summaryMap.get(row.notification_id) || { total: 0, delivered: 0, pending: 0, failed: 0, read: 0, unread: 0 };
    current.total += 1;

    const delivery = String(row.delivery_status || '').toLowerCase();
    if (delivery === 'delivered') current.delivered += 1;
    else if (delivery === 'failed') current.failed += 1;
    else current.pending += 1;

    const read = String(row.read_status || '').toLowerCase();
    if (read === 'read') current.read += 1;
    else current.unread += 1;

    summaryMap.set(row.notification_id, current);
  });

  return summaryMap;
}

async function buildTargetLabels(notifications) {
  const studentIds = notifications
    .filter(n => n.target_type === 'STUDENT' && n.target_value)
    .map(n => n.target_value);

  const uniqueStudentIds = uniqueList(studentIds);
  const studentMap = new Map();

  if (uniqueStudentIds.length) {
    const { data } = await supabase
      .from('students')
      .select('id, admission_number, profiles(full_name)')
      .in('id', uniqueStudentIds);

    (data || []).forEach(student => {
      const label = student.profiles?.full_name || student.admission_number || student.id;
      studentMap.set(student.id, label);
    });
  }

  return notifications.map(notification => {
    const targetType = notification.target_type;
    const targetValue = notification.target_value;

    let label = 'All Students';
    if (targetType === 'CLASS') {
      label = `Class: ${targetValue}`;
    } else if (targetType === 'STUDENT') {
      const studentLabel = studentMap.get(targetValue) || targetValue;
      label = `Student: ${studentLabel}`;
    } else if (targetType === 'MULTI') {
      const parsed = Array.isArray(targetValue) ? targetValue : decodeTargetValue(targetValue);
      const count = Array.isArray(parsed) ? parsed.length : 0;
      label = `Selected (${count})`;
    }

    return {
      ...notification,
      target_label: label
    };
  });
}

async function resendNotification(notificationId) {
  const now = new Date().toISOString();
  const { data, error } = await supabase
    .from('notification_receipts')
    .update({ delivery_status: 'delivered', delivered_at: now })
    .eq('notification_id', notificationId)
    .in('delivery_status', ['pending', 'failed'])
    .select('id');

  if (error) throw new Error(error.message || 'Unable to resend notification.');

  const updated = (data || []).length;
  if (updated) {
    await supabase
      .from('notifications')
      .update({ status: 'sent' })
      .eq('id', notificationId);
  }

  return { updated };
}

module.exports = {
  ALLOWED_TYPES,
  TARGET_TYPES,
  normalizeType,
  normalizeTargetType,
  parseTargetValue,
  encodeTargetValue,
  decodeTargetValue,
  createNotificationWithReceipts,
  summarizeReceipts,
  getReceiptSummary,
  buildTargetLabels,
  resendNotification
};
