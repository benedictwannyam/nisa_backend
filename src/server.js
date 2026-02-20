const express = require('express');
const cors = require('cors');
const dotenv = require('dotenv');

dotenv.config();

const PORT = Number.parseInt(process.env.PORT || '4000', 10) || 4000;
const HOST = '0.0.0.0';

console.log('BOOT', {
  env: process.env.NODE_ENV,
  port: PORT,
  hasSupabaseUrl: Boolean(process.env.SUPABASE_URL),
  hasServiceKey: Boolean(process.env.SUPABASE_SERVICE_ROLE_KEY),
  hasCorsOrigin: Boolean(process.env.CORS_ORIGIN),
  corsOrigin: process.env.CORS_ORIGIN || ''
});

if (!process.env.SUPABASE_URL) {
  throw new Error('Missing SUPABASE_URL');
}
if (!process.env.SUPABASE_SERVICE_ROLE_KEY) {
  throw new Error('Missing SUPABASE_SERVICE_ROLE_KEY');
}

const resultsRouter = require('./routes/results');
const studentsRouter = require('./routes/students');
const attendanceRouter = require('./routes/attendance');
const dashboardRouter = require('./routes/dashboard');
const notificationsRouter = require('./routes/notifications');
const feesRouter = require('./routes/fees');

const app = express();

function normalizeOrigin(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  if (text === '*') return '*';
  try {
    return new URL(text).origin;
  } catch (err) {
    return text.replace(/\/+$/, '');
  }
}

const configuredOrigins = String(process.env.CORS_ORIGIN || '')
  .split(',')
  .map(normalizeOrigin)
  .filter(Boolean);
const defaultOrigins = [
  'http://localhost:3000',
  'http://localhost:5173',
  'http://127.0.0.1:3000',
  'http://127.0.0.1:5173',
  'https://nisaliade.netlify.app'
];
const corsOrigins = configuredOrigins.length ? configuredOrigins : defaultOrigins;
const allowAllOrigins = corsOrigins.includes('*');
const allowedOriginSet = new Set(corsOrigins.map(normalizeOrigin).filter(Boolean));

app.use(cors({
  origin: (origin, callback) => {
    if (!origin) return callback(null, true);
    if (allowAllOrigins) return callback(null, true);
    const normalized = normalizeOrigin(origin);
    if (allowedOriginSet.has(normalized)) return callback(null, true);
    return callback(null, false);
  },
  credentials: true
}));
app.use(express.json({ limit: '2mb' }));

app.get('/health', (req, res) => {
  res.status(200).json({ ok: true, time: new Date().toISOString() });
});

app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', time: new Date().toISOString() });
});

app.use('/api/results', resultsRouter);
app.use('/api/students', studentsRouter);
app.use('/api/attendance', attendanceRouter);
app.use('/api/dashboard', dashboardRouter);
app.use('/api', notificationsRouter);
app.use('/api', feesRouter);

app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: 'Internal server error.' });
});

try {
  const server = app.listen(PORT, HOST, () => {
    console.log(`API listening on ${HOST}:${PORT}`);
  });

  server.on('error', (error) => {
    console.error('STARTUP_ERROR', error);
    process.exit(1);
  });
} catch (error) {
  console.error('BOOT_FATAL', error);
  process.exit(1);
}
