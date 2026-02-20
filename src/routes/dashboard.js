const express = require('express');
const { supabase } = require('../supabase');
const { requireAuth, requireAdmin } = require('../middleware/auth');

const router = express.Router();

function formatDate(date) {
  return date.toISOString().slice(0, 10);
}

router.get('/summary', requireAuth, requireAdmin, async (req, res) => {
  const days = Math.min(Math.max(parseInt(req.query.days || '5', 10) || 5, 1), 14);

  const today = new Date();
  const dates = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(today);
    d.setDate(today.getDate() - i);
    dates.push(formatDate(d));
  }

  const [{ count: totalStudents, error: studentsError }, { count: totalAdmins, error: adminsError }, { count: totalResults, error: resultsError }] = await Promise.all([
    supabase.from('students').select('id', { count: 'exact', head: true }),
    supabase.from('profiles').select('id', { count: 'exact', head: true }).eq('role', 'admin'),
    supabase.from('results').select('id', { count: 'exact', head: true })
  ]);

  if (studentsError) return res.status(400).json({ error: studentsError.message });
  if (adminsError) return res.status(400).json({ error: adminsError.message });
  if (resultsError) return res.status(400).json({ error: resultsError.message });

  const attendanceMap = new Map(dates.map(date => [date, 0]));
  if (dates.length) {
    const { data: attendanceRows, error: attendanceError } = await supabase
      .from('attendance')
      .select('date, status')
      .in('date', dates);
    if (attendanceError) return res.status(400).json({ error: attendanceError.message });

    (attendanceRows || []).forEach(row => {
      if (row.status === 'Present') {
        attendanceMap.set(row.date, (attendanceMap.get(row.date) || 0) + 1);
      }
    });
  }

  const studentCount = totalStudents || 0;
  const attendanceSeries = dates.map(date => {
    const presentCount = attendanceMap.get(date) || 0;
    return studentCount ? Math.round((presentCount / studentCount) * 100) : 0;
  });
  const attendanceAvg = attendanceSeries.length
    ? Math.round(attendanceSeries.reduce((sum, v) => sum + v, 0) / attendanceSeries.length)
    : 0;

  const { data: resultsRows, error: resultsRowsError } = await supabase
    .from('results')
    .select('term, student_id');
  if (resultsRowsError) return res.status(400).json({ error: resultsRowsError.message });

  const resultsByTerm = { FIRST: 0, SECOND: 0, THIRD: 0 };
  const studentsWithResults = new Set();
  (resultsRows || []).forEach(row => {
    const term = String(row.term || '').toUpperCase();
    if (resultsByTerm[term] !== undefined) resultsByTerm[term] += 1;
    if (row.student_id) studentsWithResults.add(row.student_id);
  });

  const resultsCoverage = studentCount ? Math.round((studentsWithResults.size / studentCount) * 100) : 0;

  return res.json({
    data: {
      total_students: studentCount,
      total_admins: totalAdmins || 0,
      total_results: totalResults || 0,
      attendance_avg: attendanceAvg,
      attendance_labels: dates,
      attendance_series: attendanceSeries,
      results_by_term: resultsByTerm,
      results_coverage: resultsCoverage
    }
  });
});

module.exports = router;
