const express = require('express');
const { supabase } = require('../supabase');
const { requireAuth, requireAdmin, attachStudent } = require('../middleware/auth');

const router = express.Router();

function normalizeStatus(value) {
  const v = String(value || '').trim().toLowerCase();
  if (v === 'present') return 'Present';
  if (v === 'absent') return 'Absent';
  return '';
}

function defaultDate() {
  return new Date().toISOString().slice(0, 10);
}

router.get('/', requireAuth, requireAdmin, async (req, res) => {
  const date = String(req.query.date || '').trim() || defaultDate();
  const classFilter = String(req.query.class || '').trim();

  let studentsQuery = supabase
    .from('students')
    .select('id, admission_number, class, profiles(full_name)')
    .order('admission_number', { ascending: true });

  if (classFilter) studentsQuery = studentsQuery.eq('class', classFilter);

  const { data: students, error: studentError } = await studentsQuery;
  if (studentError) return res.status(400).json({ error: studentError.message });

  const studentIds = (students || []).map(s => s.id);
  const attendanceMap = new Map();

  if (studentIds.length) {
    const { data: attendanceRows, error: attendanceError } = await supabase
      .from('attendance')
      .select('student_id, status')
      .eq('date', date)
      .in('student_id', studentIds);

    if (attendanceError) return res.status(400).json({ error: attendanceError.message });

    (attendanceRows || []).forEach(row => {
      attendanceMap.set(row.student_id, row.status);
    });
  }

  const rows = (students || []).map(student => ({
    student_id: student.id,
    admission_number: student.admission_number,
    full_name: student.profiles ? student.profiles.full_name : '',
    class: student.class || '',
    status: attendanceMap.get(student.id) || 'Absent'
  }));

  return res.json({ data: { date, rows } });
});

router.post('/', requireAuth, requireAdmin, async (req, res) => {
  const { student_id: studentId, date, status, class: className } = req.body || {};
  if (!studentId || !date || !status) {
    return res.status(400).json({ error: 'student_id, date, and status are required.' });
  }

  const normalizedStatus = normalizeStatus(status);
  if (!normalizedStatus) {
    return res.status(400).json({ error: 'Status must be Present or Absent.' });
  }

  let resolvedClass = className;
  if (!resolvedClass) {
    const { data: studentData } = await supabase
      .from('students')
      .select('class')
      .eq('id', studentId)
      .single();
    resolvedClass = studentData ? studentData.class : '';
  }

  const payload = {
    student_id: studentId,
    date,
    status: normalizedStatus,
    class: resolvedClass || null,
    recorded_by: req.user.id
  };

  const { data, error } = await supabase
    .from('attendance')
    .upsert(payload, { onConflict: 'student_id,date' })
    .select()
    .single();

  if (error) return res.status(400).json({ error: error.message });

  return res.json({ data });
});

router.post('/bulk', requireAuth, requireAdmin, async (req, res) => {
  const { date, records } = req.body || {};
  if (!date || !Array.isArray(records) || !records.length) {
    return res.status(400).json({ error: 'date and records are required.' });
  }

  const studentIds = records.map(r => r.student_id).filter(Boolean);
  const classMap = new Map();

  if (studentIds.length) {
    const { data: students } = await supabase
      .from('students')
      .select('id, class')
      .in('id', studentIds);
    (students || []).forEach(s => classMap.set(s.id, s.class || ''));
  }

  const payload = [];
  const errors = [];

  records.forEach((record, idx) => {
    const studentId = record.student_id;
    const status = normalizeStatus(record.status);
    if (!studentId || !status) {
      errors.push(`Row ${idx + 1}: Missing student_id or status.`);
      return;
    }
    payload.push({
      student_id: studentId,
      date,
      status,
      class: record.class || classMap.get(studentId) || null,
      recorded_by: req.user.id
    });
  });

  if (!payload.length) {
    return res.status(400).json({ error: 'No valid attendance records provided.' });
  }

  const { error } = await supabase
    .from('attendance')
    .upsert(payload, { onConflict: 'student_id,date' });

  if (error) return res.status(400).json({ error: error.message });

  return res.json({ data: { processed: payload.length, errors } });
});

router.get('/student/me', requireAuth, attachStudent, async (req, res) => {
  const days = Math.min(Math.max(parseInt(req.query.days || '30', 10) || 30, 1), 120);
  const today = new Date();
  const fromDate = new Date();
  fromDate.setDate(today.getDate() - (days - 1));

  const start = fromDate.toISOString().slice(0, 10);
  const end = today.toISOString().slice(0, 10);

  const { data, error } = await supabase
    .from('attendance')
    .select('date, status')
    .eq('student_id', req.student.id)
    .gte('date', start)
    .lte('date', end)
    .order('date', { ascending: true });

  if (error) return res.status(400).json({ error: error.message });

  const records = data || [];
  const total = records.length;
  const present = records.filter(r => r.status === 'Present').length;
  const percent = total ? Math.round((present / total) * 100) : 0;

  return res.json({
    data: {
      student_id: req.student.id,
      from: start,
      to: end,
      total,
      present,
      percent,
      records
    }
  });
});

module.exports = router;
