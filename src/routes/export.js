'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const q = require('../queries');
const { nowIso, dayKey, formatDuration } = require('../time');

/** RFC 4180-ish quoting: wrap in quotes and double any embedded quote. */
function csvCell(value) {
  if (value === null || value === undefined) return '';
  const text = String(value);
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function csvRows(rows) {
  return rows.map((row) => row.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

const minutes = (ms) => Math.round((ms / 60000) * 10) / 10;

function feedsCsv(feeds) {
  // `nursing` excludes pauses; `elapsed_min` is the wall clock from latch to stop.
  const header = [
    'day',
    'started_at',
    'ended_at',
    'nursing',
    'nursing_min',
    'elapsed_min',
    'left_min',
    'right_min',
    'sides',
    'note',
  ];
  const rows = feeds.map((f) => [
    f.day,
    f.started_at,
    f.ended_at ?? '',
    formatDuration(f.active_ms),
    minutes(f.active_ms),
    minutes(f.duration_ms),
    minutes(f.totals_ms.L),
    minutes(f.totals_ms.R),
    f.segments.map((s) => s.side).join('>'),
    f.note ?? '',
  ]);
  return csvRows([header, ...rows]);
}

function weightsCsv(weights) {
  const header = ['day', 'measured_at', 'grams', 'kg', 'note'];
  const rows = weights.map((w) => [
    dayKey(w.measured_at),
    w.measured_at,
    w.grams,
    (w.grams / 1000).toFixed(3),
    w.note ?? '',
  ]);
  return csvRows([header, ...rows]);
}

module.exports = function exportRoutes(db) {
  const router = express.Router();

  router.get('/export.csv', (req, res) => {
    const type = req.query.type === 'weights' ? 'weights' : 'feeds';
    const stamp = dayKey(nowIso());
    const body =
      type === 'weights'
        ? weightsCsv(q.listWeights(db, { limit: 100000 }))
        : feedsCsv(q.listFeeds(db, { limit: 100000 }));

    res.type('text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${type}-${stamp}.csv"`);
    res.send(body);
  });

  router.get('/export.json', (req, res) => {
    const stamp = dayKey(nowIso());
    res.setHeader('Content-Disposition', `attachment; filename="feeding-export-${stamp}.json"`);
    res.json({
      exported_at: nowIso(),
      baby_name: q.getBabyName(db),
      feeds: q.listFeeds(db, { limit: 100000 }),
      weights: q.listWeights(db, { limit: 100000 }),
    });
  });

  // A file copy taken through SQLite's own backup API, so the snapshot is
  // consistent even if something writes to the database mid-copy.
  router.get('/backup', async (req, res, next) => {
    let dir;
    try {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'timer-backup-'));
      const target = path.join(dir, `timer-${dayKey(nowIso())}.db`);
      await db.backup(target);

      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Disposition', `attachment; filename="${path.basename(target)}"`);

      const stream = fs.createReadStream(target);
      stream.pipe(res);
      stream.on('close', () => fs.rmSync(dir, { recursive: true, force: true }));
      stream.on('error', (err) => {
        fs.rmSync(dir, { recursive: true, force: true });
        next(err);
      });
    } catch (err) {
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
      next(err);
    }
  });

  return router;
};
