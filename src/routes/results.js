const express = require('express');
const multer = require('multer');
const { supabase, bucket, signedUrlTtl } = require('../supabase');
const { requireAuth, requireAdmin, attachStudent } = require('../middleware/auth');
const { parseCsv } = require('../utils/csv');
const { buildFilePath, normalizeTerm, normalizeName } = require('../utils/helpers');

const router = express.Router();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 }
});

function isPdf(file) {
  return file && (file.mimetype === 'application/pdf' || file.originalname.toLowerCase().endsWith('.pdf'));
}

async function getStudentByAdmission(admissionNumber) {
  if (!admissionNumber) return null;
  const { data } = await supabase
    .from('students')
    .select('id, admission_number, class, session, profiles(full_name)')
    .eq('admission_number', admissionNumber)
    .single();
  return data || null;
}

async function getStudentById(studentId) {
  if (!studentId) return null;
  const { data } = await supabase
    .from('students')
    .select('id, admission_number, class, session, profiles(full_name)')
    .eq('id', studentId)
    .single();
  return data || null;
}

async function createSignedUrl(filePath) {
  if (!filePath) return '';
  const { data } = await supabase.storage.from(bucket).createSignedUrl(filePath, signedUrlTtl);
  return data ? data.signedUrl : '';
}

router.get('/', requireAuth, requireAdmin, async (req, res) => {
  let query = supabase
    .from('results')
    .select('id, student_id, class, term, session, file_path, original_filename, created_at, updated_at, students(admission_number, profiles(full_name))');

  if (req.query.student_id) query = query.eq('student_id', req.query.student_id);
  if (req.query.class) query = query.eq('class', req.query.class);
  if (req.query.term) query = query.eq('term', normalizeTerm(req.query.term));
  if (req.query.session) query = query.eq('session', req.query.session);

  const { data, error } = await query.order('updated_at', { ascending: false });
  if (error) return res.status(400).json({ error: error.message });

  const includeUrl = req.query.include_url === '1';
  const rows = await Promise.all((data || []).map(async row => {
    const studentName = row.students && row.students.profiles ? row.students.profiles.full_name : '';
    const admission = row.students ? row.students.admission_number : '';
    return {
      ...row,
      student_name: studentName,
      admission_number: admission,
      file_url: includeUrl ? await createSignedUrl(row.file_path) : undefined
    };
  }));

  return res.json({ data: rows });
});

router.get('/:id', requireAuth, async (req, res) => {
  const { id } = req.params;

  let query = supabase
    .from('results')
    .select('id, student_id, class, term, session, file_path, original_filename, created_at, updated_at, students(admission_number, user_id, profiles(full_name))')
    .eq('id', id)
    .single();

  const { data, error } = await query;
  if (error || !data) return res.status(404).json({ error: 'Result not found.' });

  const { data: profile } = await supabase
    .from('profiles')
    .select('role')
    .eq('id', req.user.id)
    .single();

  const isAdmin = profile && profile.role === 'admin';
  if (!isAdmin) {
    const ownerId = data.students ? data.students.user_id : null;
    if (!ownerId || ownerId !== req.user.id) {
      return res.status(403).json({ error: 'Not authorized to access this result.' });
    }
  }

  const studentName = data.students && data.students.profiles ? data.students.profiles.full_name : '';
  const admission = data.students ? data.students.admission_number : '';
  const signedUrl = await createSignedUrl(data.file_path);

  return res.json({
    data: {
      ...data,
      student_name: studentName,
      admission_number: admission,
      signed_url: signedUrl
    }
  });
});

router.get('/student/me', requireAuth, attachStudent, async (req, res) => {
  let query = supabase
    .from('results')
    .select('id, student_id, class, term, session, file_path, original_filename, created_at, updated_at')
    .eq('student_id', req.student.id);

  if (req.query.class) query = query.eq('class', req.query.class);
  if (req.query.term) query = query.eq('term', normalizeTerm(req.query.term));
  if (req.query.session) query = query.eq('session', req.query.session);

  const { data, error } = await query.order('updated_at', { ascending: false });
  if (error) return res.status(400).json({ error: error.message });

  const withUrls = await Promise.all((data || []).map(async row => ({
    ...row,
    signed_url: await createSignedUrl(row.file_path)
  })));

  return res.json({ data: withUrls });
});

router.post('/upload', requireAuth, requireAdmin, upload.single('file'), async (req, res) => {
  const file = req.file;
  if (!isPdf(file)) return res.status(400).json({ error: 'PDF file required.' });

  const { student_id, admission_number, class: className, term, session } = req.body;
  if (!className || !term || !session) {
    return res.status(400).json({ error: 'class, term, and session are required.' });
  }

  const student = student_id ? await getStudentById(student_id) : await getStudentByAdmission(admission_number);
  if (!student) return res.status(404).json({ error: 'Student not found.' });

  const filePath = buildFilePath({
    session,
    term,
    className,
    studentIdentifier: student.admission_number,
    studentName: student.profiles ? student.profiles.full_name : ''
  });

  const uploadResult = await supabase.storage.from(bucket).upload(filePath, file.buffer, {
    upsert: true,
    contentType: file.mimetype || 'application/pdf'
  });

  if (uploadResult.error) {
    return res.status(400).json({ error: uploadResult.error.message });
  }

  const upsertPayload = {
    student_id: student.id,
    class: className,
    term: normalizeTerm(term),
    session,
    file_path: filePath,
    original_filename: file.originalname,
    uploaded_by: req.user.id
  };

  const { data, error } = await supabase
    .from('results')
    .upsert(upsertPayload, { onConflict: 'student_id,class,term,session' })
    .select()
    .single();

  if (error) return res.status(400).json({ error: error.message });

  const signedUrl = await createSignedUrl(filePath);

  return res.json({ data: { ...data, signed_url: signedUrl } });
});

router.post('/bulk', requireAuth, requireAdmin, upload.fields([
  { name: 'csv', maxCount: 1 },
  { name: 'pdfs', maxCount: 200 }
]), async (req, res) => {
  const csvFile = req.files && req.files.csv ? req.files.csv[0] : null;
  const pdfFiles = req.files && req.files.pdfs ? req.files.pdfs : [];

  if (!csvFile) return res.status(400).json({ error: 'CSV file required.' });
  if (!pdfFiles.length) return res.status(400).json({ error: 'PDF files required.' });

  let records = [];
  try {
    records = parseCsv(csvFile.buffer);
  } catch (err) {
    return res.status(400).json({ error: 'Invalid CSV file.' });
  }

  const required = ['admission', 'class', 'term', 'session', 'filename'];
  const missing = required.filter(key => !Object.keys(records[0] || {}).map(k => k.toLowerCase()).includes(key));
  if (missing.length) {
    return res.status(400).json({ error: `Missing columns: ${missing.join(', ')}` });
  }

  const students = await supabase
    .from('students')
    .select('id, admission_number, class, session, profiles(full_name)')
    .in('admission_number', records.map(r => r.admission).filter(Boolean));

  const studentsList = students.data || [];
  const studentMap = new Map(studentsList.map(s => [String(s.admission_number).toUpperCase(), s]));

  const fileMap = new Map();
  pdfFiles.forEach(file => {
    fileMap.set(file.originalname.toLowerCase(), file);
    fileMap.set(normalizeName(file.originalname), file);
  });

  const errors = [];
  let processed = 0;

  for (const record of records) {
    const admission = String(record.admission || '').toUpperCase();
    const className = record.class || '';
    const term = normalizeTerm(record.term);
    const session = record.session || '';
    const filename = record.filename || '';

    if (!admission || !className || !term || !session || !filename) {
      errors.push(`Row ${processed + 2}: Missing required fields.`);
      processed++;
      continue;
    }

    const student = studentMap.get(admission);
    if (!student) {
      errors.push(`Row ${processed + 2}: Student not found (${admission}).`);
      processed++;
      continue;
    }

    const file = fileMap.get(String(filename).toLowerCase()) || fileMap.get(normalizeName(filename));
    if (!file || !isPdf(file)) {
      errors.push(`Row ${processed + 2}: PDF not found for "${filename}".`);
      processed++;
      continue;
    }

    const filePath = buildFilePath({
      session,
      term,
      className,
      studentIdentifier: student.admission_number,
      studentName: student.profiles ? student.profiles.full_name : ''
    });

    const uploadResult = await supabase.storage.from(bucket).upload(filePath, file.buffer, {
      upsert: true,
      contentType: file.mimetype || 'application/pdf'
    });

    if (uploadResult.error) {
      errors.push(`Row ${processed + 2}: ${uploadResult.error.message}`);
      processed++;
      continue;
    }

    const upsertPayload = {
      student_id: student.id,
      class: className,
      term,
      session,
      file_path: filePath,
      original_filename: file.originalname,
      uploaded_by: req.user.id
    };

    const { error } = await supabase
      .from('results')
      .upsert(upsertPayload, { onConflict: 'student_id,class,term,session' });

    if (error) {
      errors.push(`Row ${processed + 2}: ${error.message}`);
    }

    processed++;
  }

  return res.json({
    data: {
      processed,
      errors,
      success: processed - errors.length
    }
  });
});

router.delete('/:id', requireAuth, requireAdmin, async (req, res) => {
  const { id } = req.params;
  const { data, error } = await supabase
    .from('results')
    .select('id, file_path')
    .eq('id', id)
    .single();

  if (error || !data) return res.status(404).json({ error: 'Result not found.' });

  if (data.file_path) {
    await supabase.storage.from(bucket).remove([data.file_path]);
  }

  const { error: deleteError } = await supabase
    .from('results')
    .delete()
    .eq('id', id);

  if (deleteError) return res.status(400).json({ error: deleteError.message });

  return res.json({ data: true });
});

module.exports = router;