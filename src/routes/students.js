const express = require('express');
const multer = require('multer');
const { supabase } = require('../supabase');
const { requireAuth, requireAdmin, resolveStudentRecord } = require('../middleware/auth');
const { parseCsv } = require('../utils/csv');
const { ensureStudentUser, normalizeAdmission } = require('../utils/student-users');

const router = express.Router();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 }
});

function isUuid(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(value || '').trim());
}

function summarizeStudentPayload(payload) {
  return {
    admission_number: payload.admission_number || payload.admission || '',
    full_name: payload.full_name || payload.name || '',
    class: payload.class || '',
    session: payload.session || '',
    has_dob: Boolean(payload.date_of_birth || payload.dob),
    has_password: Boolean(payload.password),
    reset_password: Boolean(payload.reset_password)
  };
}

router.get('/', requireAuth, requireAdmin, async (req, res) => {
  const search = String(req.query.search || '').trim();
  const classFilter = String(req.query.class || '').trim();
  const statusFilter = String(req.query.status || '').trim();
  const resultsFilter = String(req.query.results || '').trim().toLowerCase();
  const pageParam = parseInt(req.query.page, 10);
  const limitParam = parseInt(req.query.limit, 10);

  const page = Number.isFinite(pageParam) && pageParam > 0 ? pageParam : 1;
  const limit = Number.isFinite(limitParam) && limitParam > 0 ? Math.min(limitParam, 5000) : 20;
  const usePagination = Boolean(req.query.page || req.query.limit || search || classFilter || statusFilter || resultsFilter);

  let profileIds = [];
  if (search) {
    const { data: profiles } = await supabase
      .from('profiles')
      .select('id')
      .ilike('full_name', `%${search}%`)
      .limit(250);
    profileIds = (profiles || []).map(p => p.id).filter(Boolean);
  }

  let resultStudentIds = [];
  if (resultsFilter === 'has' || resultsFilter === 'none') {
    const { data: resultRows, error: resultError } = await supabase
      .from('results')
      .select('student_id');
    if (resultError) return res.status(400).json({ error: resultError.message });
    resultStudentIds = Array.from(new Set((resultRows || []).map(r => r.student_id).filter(Boolean)));
  }

  const applyFilters = (query) => {
    let q = query;
    if (classFilter) q = q.eq('class', classFilter);
    if (statusFilter) q = q.ilike('status', statusFilter);

    if (search) {
      const term = `%${search}%`;
      const orParts = [
        `admission_number.ilike.${term}`,
        `class.ilike.${term}`,
        `session.ilike.${term}`
      ];
      if (profileIds.length) {
        orParts.push(`user_id.in.(${profileIds.join(',')})`);
      }
      q = q.or(orParts.join(','));
    }

    if (resultsFilter === 'has') {
      if (resultStudentIds.length) q = q.in('id', resultStudentIds);
      else q = q.eq('id', '00000000-0000-0000-0000-000000000000');
    }
    if (resultsFilter === 'none') {
      if (resultStudentIds.length) q = q.not('id', 'in', `(${resultStudentIds.join(',')})`);
    }

    return q;
  };

  let query = supabase
    .from('students')
    .select('id, admission_number, class, session, gender, status, date_of_birth, profiles(full_name)', { count: 'exact' })
    .order('admission_number', { ascending: true });

  query = applyFilters(query);

  if (usePagination) {
    const from = (page - 1) * limit;
    const to = from + limit - 1;
    query = query.range(from, to);
  }

  const { data, error, count } = await query;

  if (error) return res.status(400).json({ error: error.message });

  const rows = (data || []).map(row => ({
    id: row.id,
    admission_number: row.admission_number,
    class: row.class,
    session: row.session,
    gender: row.gender || '',
    status: row.status || '',
    date_of_birth: row.date_of_birth || '',
    full_name: row.profiles ? row.profiles.full_name : ''
  }));

  if (usePagination) {
    const total = Number.isFinite(count) ? count : rows.length;
    const totalPages = total ? Math.ceil(total / limit) : 1;
    return res.json({
      data: rows,
      meta: {
        page,
        limit,
        total,
        total_pages: totalPages
      }
    });
  }

  return res.json({ data: rows });
});

router.get('/me', requireAuth, async (req, res) => {
  const resolved = await resolveStudentRecord(req);
  if (!resolved.student) return res.status(404).json({ error: 'Student record not found.' });

  const data = resolved.student;
  const profile = Array.isArray(data.profiles) ? data.profiles[0] : data.profiles;

  console.info('[students:me] resolved student lookup.', {
    user_id: req.user.id,
    matched_by: resolved.matchedBy,
    lookup_value: resolved.lookupValue,
    student_id: data.id
  });

  return res.json({
    data: {
      id: data.id,
      admission_number: data.admission_number,
      class: data.class,
      session: data.session,
      gender: data.gender || '',
      status: data.status || '',
      date_of_birth: data.date_of_birth || '',
      full_name: profile ? profile.full_name : ''
    }
  });
});

router.post('/', requireAuth, requireAdmin, async (req, res) => {
  try {
    const payload = req.body || {};
    console.info('[students:create] request', summarizeStudentPayload(payload));
    const result = await ensureStudentUser({
      admission_number: payload.admission_number || payload.admission,
      full_name: payload.full_name || payload.name,
      class: payload.class,
      session: payload.session,
      gender: payload.gender,
      status: payload.status,
      date_of_birth: payload.date_of_birth || payload.dob,
      password: payload.password || payload.dob,
      reset_password: true
    });

    if (!result?.student?.user_id || !isUuid(result.student.user_id)) {
      console.error('[students:create] invalid user_id generated', {
        admission_number: payload.admission_number || payload.admission || '',
        user_id: result?.student?.user_id || null
      });
      return res.status(400).json({ error: 'Student auth link failed. Please verify DOB/password and retry.' });
    }

    console.info('[students:create] success', {
      admission_number: result.student.admission_number,
      user_id: result.student.user_id,
      created: Boolean(result.created)
    });
    return res.status(201).json({ data: result.student });
  } catch (err) {
    console.error('[students:create] failed', err);
    return res.status(400).json({ error: err.message || 'Unable to create student.' });
  }
});

router.patch('/:id', requireAuth, requireAdmin, async (req, res) => {
  const { id } = req.params;
  const payload = req.body || {};
  console.info('[students:update] request', { id, ...summarizeStudentPayload(payload) });

  const { data: existingRow, error: existingError } = await supabase
    .from('students')
    .select('id, admission_number, user_id, class, session, gender, status, date_of_birth, profiles(full_name)')
    .eq('id', id)
    .single();

  if (existingError || !existingRow) {
    return res.status(404).json({ error: 'Student not found.' });
  }
  const existing = Object.assign({}, existingRow);

  const admission = normalizeAdmission(payload.admission_number || payload.admission || existing.admission_number);
  if (admission !== normalizeAdmission(existing.admission_number)) {
    return res.status(400).json({ error: 'Admission number cannot be changed from this screen.' });
  }

  if (!existing.user_id) {
    try {
      const linked = await ensureStudentUser({
        admission_number: admission,
        full_name: payload.full_name || (existing.profiles && existing.profiles.full_name) || admission,
        class: payload.class || existing.class,
        session: payload.session || existing.session,
        gender: payload.gender !== undefined ? payload.gender : existing.gender,
        status: payload.status !== undefined ? payload.status : existing.status,
        date_of_birth: payload.date_of_birth || payload.dob || existing.date_of_birth || '',
        password: payload.password || payload.dob || payload.date_of_birth || '',
        reset_password: Boolean(payload.reset_password)
      });
      existing.user_id = linked?.student?.user_id || existing.user_id;
    } catch (err) {
      return res.status(400).json({ error: err.message || 'Unable to link student auth account.' });
    }
  }

  const updates = {
    user_id: existing.user_id || undefined,
    class: payload.class || undefined,
    session: payload.session || undefined,
    gender: payload.gender || undefined,
    status: payload.status || undefined
  };
  if (payload.date_of_birth || payload.dob) {
    updates.date_of_birth = payload.date_of_birth || payload.dob;
  }

  const { data: studentData, error: updateError } = await supabase
    .from('students')
    .update(updates)
    .eq('id', id)
    .select('id, admission_number, class, session, gender, status, date_of_birth, user_id')
    .single();

  if (updateError) return res.status(400).json({ error: updateError.message });

  if (payload.full_name && existing.user_id) {
    const { error: profileError } = await supabase
      .from('profiles')
      .upsert({ id: existing.user_id, full_name: payload.full_name, role: 'student' }, { onConflict: 'id' });
    if (profileError) return res.status(400).json({ error: profileError.message });
  }

  const password = String(payload.password || payload.dob || '').trim();
  if (payload.reset_password && password && existing.user_id) {
    const { error: pwError } = await supabase.auth.admin.updateUserById(existing.user_id, { password });
    if (pwError) return res.status(400).json({ error: pwError.message });
  }

  if (!studentData.user_id || !isUuid(studentData.user_id)) {
    console.error('[students:update] student remains unlinked', {
      id,
      admission_number: existing.admission_number,
      user_id: studentData.user_id || null
    });
    return res.status(400).json({ error: 'Student auth link is missing. Re-submit with correct DOB/password to relink this student.' });
  }

  console.info('[students:update] success', {
    id,
    admission_number: existing.admission_number,
    user_id: studentData.user_id
  });

  return res.json({ data: studentData });
});

router.post('/bulk', requireAuth, requireAdmin, upload.single('csv'), async (req, res) => {
  const csvFile = req.file;
  if (!csvFile) return res.status(400).json({ error: 'CSV file required.' });

  let records = [];
  try {
    records = parseCsv(csvFile.buffer);
  } catch (err) {
    return res.status(400).json({ error: 'Invalid CSV file.' });
  }

  if (!records.length) {
    return res.status(400).json({ error: 'CSV contains no data.' });
  }

  const normalizeKey = (key) => String(key || '').trim().toLowerCase().replace(/\s+/g, '_');
  const normalizedRecords = records.map(record => {
    const obj = {};
    Object.keys(record || {}).forEach(key => {
      obj[normalizeKey(key)] = String(record[key] || '').trim();
    });
    return obj;
  });

  const required = ['admission', 'full_name', 'class', 'session'];
  const available = Object.keys(normalizedRecords[0] || {});
  const missing = required.filter(key => !available.includes(key));
  const passwordKeys = ['dob', 'date_of_birth', 'password'];
  const hasPassword = passwordKeys.some(key => available.includes(key));
  if (!hasPassword) missing.push('dob');
  if (missing.length) {
    return res.status(400).json({ error: `Missing columns: ${missing.join(', ')}` });
  }

  const errors = [];
  let created = 0;
  let updated = 0;

  for (let i = 0; i < normalizedRecords.length; i++) {
    const record = normalizedRecords[i];
    const rowNumber = i + 2;
    const dobValue = record.dob || record.date_of_birth || record.password || '';
    if (!record.admission || !record.full_name || !record.class || !record.session || !dobValue) {
      errors.push(`Row ${rowNumber}: Missing required fields.`);
      continue;
    }
    try {
      const result = await ensureStudentUser({
        admission_number: record.admission,
        full_name: record.full_name,
        class: record.class,
        session: record.session,
        gender: record.gender,
        status: record.status,
        date_of_birth: dobValue,
        password: dobValue
      });
      if (result.created) created += 1;
      else updated += 1;
    } catch (err) {
      errors.push(`Row ${rowNumber}: ${err.message || 'Failed to create student.'}`);
    }
  }

  return res.json({
    data: {
      processed: normalizedRecords.length,
      created,
      updated,
      errors
    }
  });
});

router.delete('/:id', requireAuth, requireAdmin, async (req, res) => {
  const { id } = req.params;
  const { data: student, error } = await supabase
    .from('students')
    .select('id, user_id')
    .eq('id', id)
    .single();

  if (error || !student) return res.status(404).json({ error: 'Student not found.' });

  if (student.user_id) {
    await supabase.auth.admin.deleteUser(student.user_id);
  }

  const { error: deleteError } = await supabase
    .from('students')
    .delete()
    .eq('id', id);

  if (deleteError) return res.status(400).json({ error: deleteError.message });

  return res.json({ data: true });
});

module.exports = router;
