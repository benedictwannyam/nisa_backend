const { parse } = require('csv-parse/sync');

function parseCsv(buffer) {
  const text = Buffer.isBuffer(buffer) ? buffer.toString('utf-8') : String(buffer || '');
  const records = parse(text, {
    columns: true,
    skip_empty_lines: true,
    trim: true
  });
  return records || [];
}

module.exports = { parseCsv };