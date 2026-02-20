const { supabase } = require('../supabase');

const STUDENT_SELECT = 'id, admission_number, class, session, user_id, gender, status, date_of_birth, profiles(full_name)';

async function requireAuth(req, res, next) {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;

  if (!token) {
    return res.status(401).json({ error: 'Missing Authorization token.' });
  }

  const { data, error } = await supabase.auth.getUser(token);
  if (error || !data || !data.user) {
    return res.status(401).json({ error: 'Invalid or expired token.' });
  }

  req.user = data.user;
  return next();
}

async function requireAdmin(req, res, next) {
  const { data, error } = await supabase
    .from('profiles')
    .select('role')
    .eq('id', req.user.id)
    .single();

  if (error || !data || data.role !== 'admin') {
    return res.status(403).json({ error: 'Admin access required.' });
  }

  req.profile = data;
  return next();
}

function normalizeAdmission(value) {
  return String(value || '').trim().toUpperCase();
}

function admissionFromEmail(email) {
  const text = String(email || '').trim().toLowerCase();
  if (!text || !text.includes('@')) return '';
  return normalizeAdmission(text.split('@')[0]);
}

function collectAdmissionHints(user) {
  const hints = new Set();
  const add = (value) => {
    const normalized = normalizeAdmission(value);
    if (normalized) hints.add(normalized);
  };

  if (!user || typeof user !== 'object') return [];
  add(user.user_metadata && user.user_metadata.admission_number);
  add(user.user_metadata && user.user_metadata.admission);
  add(user.app_metadata && user.app_metadata.admission_number);
  add(user.app_metadata && user.app_metadata.admission);
  add(admissionFromEmail(user.email));

  return Array.from(hints);
}

async function findStudentByUserId(userId) {
  const id = String(userId || '').trim();
  if (!id) return { student: null, error: null };

  const { data, error } = await supabase
    .from('students')
    .select(STUDENT_SELECT)
    .eq('user_id', id)
    .limit(1)
    .maybeSingle();

  return { student: data || null, error: error || null };
}

async function findStudentByAdmission(admissionNumber) {
  const admission = normalizeAdmission(admissionNumber);
  if (!admission) return { student: null, error: null };

  const { data, error } = await supabase
    .from('students')
    .select(STUDENT_SELECT)
    .eq('admission_number', admission)
    .limit(1)
    .maybeSingle();

  return { student: data || null, error: error || null };
}

async function resolveStudentRecord(req) {
  const userId = String(req && req.user ? req.user.id || '' : '').trim();
  if (!userId) {
    return { student: null, matchedBy: 'none', lookupValue: '' };
  }

  console.log('[auth] Student fetch query', { key: 'user_id', value: userId });
  const byUserId = await findStudentByUserId(userId);
  console.log('[auth] Student fetch row count', byUserId.student ? 1 : 0);
  if (!byUserId.error && byUserId.student) {
    return { student: byUserId.student, matchedBy: 'user_id', lookupValue: userId };
  }
  if (byUserId.error) {
    console.warn('[auth] Student lookup by user_id failed.', {
      user_id: userId,
      error: byUserId.error.message || byUserId.error
    });
  }

  const admissions = collectAdmissionHints(req.user);
  for (const admission of admissions) {
    console.log('[auth] Student fetch query', { key: 'admission_number', value: admission });
    const byAdmission = await findStudentByAdmission(admission);
    console.log('[auth] Student fetch row count', byAdmission.student ? 1 : 0);
    if (byAdmission.error) {
      console.warn('[auth] Student lookup by admission failed.', {
        user_id: userId,
        admission_number: admission,
        error: byAdmission.error.message || byAdmission.error
      });
      continue;
    }
    if (!byAdmission.student) continue;

    if (!byAdmission.student.user_id) {
      const { error: linkError } = await supabase
        .from('students')
        .update({ user_id: userId })
        .eq('id', byAdmission.student.id);

      if (linkError) {
        console.warn('[auth] Auto-link student.user_id failed.', {
          student_id: byAdmission.student.id,
          admission_number: byAdmission.student.admission_number,
          user_id: userId,
          error: linkError.message || linkError
        });
      } else {
        byAdmission.student.user_id = userId;
      }
    }

    return {
      student: byAdmission.student,
      matchedBy: 'admission_number',
      lookupValue: admission
    };
  }

  console.warn('[auth] Student record not found.', {
    user_id: userId,
    admission_hints: admissions.length ? admissions.join(',') : '(none)'
  });

  return {
    student: null,
    matchedBy: admissions.length ? 'admission_number' : 'user_id',
    lookupValue: admissions.length ? admissions.join(',') : userId
  };
}

async function attachStudent(req, res, next) {
  const resolved = await resolveStudentRecord(req);
  if (!resolved.student) {
    return res.status(404).json({ error: 'Student record not found.' });
  }

  req.student = resolved.student;
  req.student_lookup = {
    matched_by: resolved.matchedBy,
    lookup_value: resolved.lookupValue
  };

  if (resolved.matchedBy !== 'user_id') {
    console.info('[auth] Student resolved via fallback lookup.', {
      user_id: req.user.id,
      matched_by: resolved.matchedBy,
      lookup_value: resolved.lookupValue
    });
  }

  return next();
}

module.exports = { requireAuth, requireAdmin, attachStudent, resolveStudentRecord };
