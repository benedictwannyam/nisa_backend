const { supabase } = require('../supabase');

const STUDENT_EMAIL_DOMAIN = process.env.STUDENT_EMAIL_DOMAIN || 'students.ngosue.local';

function normalizeAdmission(value) {
  return String(value || '').trim().toUpperCase();
}

function normalizeDateInput(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';

  const isoMatch = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (isoMatch) {
    const year = Number(isoMatch[1]);
    const month = Number(isoMatch[2]);
    const day = Number(isoMatch[3]);
    const date = new Date(year, month - 1, day);
    if (date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day) {
      return `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}`;
    }
    return '';
  }

  const slashMatch = raw.match(/^(\d{2})[\/.-](\d{2})[\/.-](\d{4})$/);
  if (slashMatch) {
    const day = Number(slashMatch[1]);
    const month = Number(slashMatch[2]);
    const year = Number(slashMatch[3]);
    const date = new Date(year, month - 1, day);
    if (date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day) {
      const mm = String(month).padStart(2, '0');
      const dd = String(day).padStart(2, '0');
      return `${year}-${mm}-${dd}`;
    }
    return '';
  }

  const altMatch = raw.match(/^(\d{4})[\/.-](\d{2})[\/.-](\d{2})$/);
  if (altMatch) {
    const year = Number(altMatch[1]);
    const month = Number(altMatch[2]);
    const day = Number(altMatch[3]);
    const date = new Date(year, month - 1, day);
    if (date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day) {
      const mm = String(month).padStart(2, '0');
      const dd = String(day).padStart(2, '0');
      return `${year}-${mm}-${dd}`;
    }
    return '';
  }

  return '';
}

function resolveStudentEmail(admission) {
  if (!admission) return '';
  const trimmed = String(admission).trim();
  if (trimmed.includes('@')) return trimmed.toLowerCase();
  return `${trimmed.toLowerCase()}@${STUDENT_EMAIL_DOMAIN}`;
}

async function getUserByEmail(email) {
  if (!email) return null;
  const target = String(email).toLowerCase();
  const perPage = 200;
  let page = 1;
  let totalPages = 1;

  while (page <= totalPages) {
    const { data, error } = await supabase.auth.admin.listUsers({ page, perPage });
    if (error || !data || !Array.isArray(data.users)) return null;
    const found = data.users.find(user => String(user.email || '').toLowerCase() === target);
    if (found) return found;

    const total = Number(data.total) || 0;
    totalPages = total ? Math.ceil(total / perPage) : page;
    page += 1;
  }

  return null;
}

async function upsertProfile(userId, fullName, role) {
  if (!userId) throw new Error('Missing user id for profile.');
  const { error } = await supabase
    .from('profiles')
    .upsert({ id: userId, full_name: fullName || null, role: role || 'student' }, { onConflict: 'id' });
  if (error) throw error;
}

async function ensureStudentUser(payload) {
  const admission = normalizeAdmission(payload.admission_number || payload.admission);
  const fullName = String(payload.full_name || payload.name || '').trim();
  const className = String(payload.class || payload.class_name || '').trim();
  const session = String(payload.session || '').trim();
  const gender = String(payload.gender || '').trim();
  const status = String(payload.status || '').trim();
  const dateOfBirthRaw = String(payload.date_of_birth || payload.dob || '').trim();
  const normalizedDob = normalizeDateInput(dateOfBirthRaw);
  const password = String(payload.password || dateOfBirthRaw || '').trim();

  if (!admission || !fullName || !className || !session) {
    throw new Error('admission_number, full_name, class, and session are required.');
  }

  const email = resolveStudentEmail(admission);

  let existingStudent = null;
  const { data: studentRow } = await supabase
    .from('students')
    .select('id, user_id, admission_number')
    .eq('admission_number', admission)
    .maybeSingle();
  if (studentRow) existingStudent = studentRow;

  let user = null;
  if (existingStudent && existingStudent.user_id) {
    user = { id: existingStudent.user_id };
  }
  if (!user) {
    user = await getUserByEmail(email);
  }

  let created = false;
  if (!user) {
    const passwordValue = normalizedDob || password;
    if (!passwordValue) {
      throw new Error(`Password/DOB is required to create ${admission}.`);
    }
    const { data, error } = await supabase.auth.admin.createUser({
      email,
      password: passwordValue,
      email_confirm: true,
      user_metadata: {
        full_name: fullName,
        role: 'student',
        admission_number: admission
      }
    });
    if (error) throw error;
    user = data.user;
    created = true;
  } else if (payload.reset_password && (normalizedDob || password)) {
    const passwordValue = normalizedDob || password;
    const { error } = await supabase.auth.admin.updateUserById(user.id, { password: passwordValue });
    if (error) throw error;
  }

  await upsertProfile(user.id, fullName, 'student');

  const studentPayload = {
    admission_number: admission,
    user_id: user.id,
    class: className,
    session
  };
  if (gender) studentPayload.gender = gender;
  if (status) studentPayload.status = status;
  if (dateOfBirthRaw) {
    if (!normalizedDob) {
      throw new Error('Invalid DOB format. Use YYYY-MM-DD or DD/MM/YYYY.');
    }
    studentPayload.date_of_birth = normalizedDob;
  }

  const { data: savedStudent, error: studentError } = await supabase
    .from('students')
    .upsert(studentPayload, { onConflict: 'admission_number' })
    .select('id, admission_number, class, session, gender, status, date_of_birth, user_id')
    .single();
  if (studentError) throw studentError;

  return { student: savedStudent, user, created };
}

module.exports = {
  STUDENT_EMAIL_DOMAIN,
  normalizeAdmission,
  resolveStudentEmail,
  ensureStudentUser
};
