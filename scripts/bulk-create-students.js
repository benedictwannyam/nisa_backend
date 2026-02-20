const fs = require('fs');
const path = require('path');
const dotenv = require('dotenv');
dotenv.config();

const { parseCsv } = require('../src/utils/csv');
const { ensureStudentUser } = require('../src/utils/student-users');

function getArg(flag) {
  const idx = process.argv.indexOf(flag);
  if (idx === -1) return '';
  const next = process.argv[idx + 1];
  if (!next || next.startsWith('--')) return '';
  return next;
}

async function run() {
  const csvPath = getArg('--csv') || process.argv[2];
  if (!csvPath) {
    console.log('Usage: node scripts/bulk-create-students.js --csv path/to/students.csv');
    process.exit(1);
  }

  const absolute = path.resolve(csvPath);
  if (!fs.existsSync(absolute)) {
    console.error('CSV file not found:', absolute);
    process.exit(1);
  }

  const buffer = fs.readFileSync(absolute);
  const records = parseCsv(buffer);
  if (!records.length) {
    console.error('CSV contains no records.');
    process.exit(1);
  }

  const normalizeKey = (key) => String(key || '').trim().toLowerCase().replace(/\s+/g, '_');
  const normalized = records.map(record => {
    const obj = {};
    Object.keys(record || {}).forEach(key => {
      obj[normalizeKey(key)] = String(record[key] || '').trim();
    });
    return obj;
  });

  const required = ['admission', 'full_name', 'class', 'session'];
  const available = Object.keys(normalized[0] || {});
  const missing = required.filter(key => !available.includes(key));
  const passwordKeys = ['dob', 'date_of_birth', 'password'];
  const hasPassword = passwordKeys.some(key => available.includes(key));
  if (!hasPassword) missing.push('dob');
  if (missing.length) {
    console.error('Missing columns:', missing.join(', '));
    process.exit(1);
  }

  let created = 0;
  let updated = 0;
  const errors = [];

  for (let i = 0; i < normalized.length; i++) {
    const record = normalized[i];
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

  console.log(`Processed: ${normalized.length}`);
  console.log(`Created: ${created}`);
  console.log(`Updated: ${updated}`);
  if (errors.length) {
    console.log('Errors:');
    errors.forEach(e => console.log(`- ${e}`));
  }
}

run().catch(err => {
  console.error('Unexpected error:', err.message || err);
  process.exit(1);
});
