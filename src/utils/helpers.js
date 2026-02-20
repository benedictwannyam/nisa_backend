function slugify(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function normalizeTerm(term) {
  const v = String(term || '').trim().toUpperCase();
  if (!v) return '';
  if (v.startsWith('1') || v.includes('FIRST')) return 'FIRST';
  if (v.startsWith('2') || v.includes('SECOND')) return 'SECOND';
  if (v.startsWith('3') || v.includes('THIRD')) return 'THIRD';
  return v;
}

function buildFilePath({ session, term, className, studentIdentifier, studentName }) {
  const sessionSlug = slugify(session);
  const termSlug = slugify(normalizeTerm(term));
  const classSlug = slugify(className);
  const studentSlug = slugify(studentIdentifier || studentName || 'student');
  const nameSlug = slugify(studentName || studentIdentifier || 'result');
  const filename = nameSlug ? `${nameSlug}.pdf` : 'result.pdf';
  return `${sessionSlug}/${termSlug}/${classSlug}/${studentSlug}/${filename}`;
}

function normalizeName(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/\.pdf$/i, '')
    .replace(/[^a-z0-9]/g, '');
}

module.exports = { slugify, normalizeTerm, buildFilePath, normalizeName };