'use strict';

const { badRequest, notFound, conflict } = require('./errors');
const { nowIso, toIso, dayKey, startOfLocalDay, startOfLocalDayPlus } = require('./time');

const SIDES = ['L', 'R'];

function assertSide(side) {
  if (!SIDES.includes(side)) {
    throw badRequest(`side must be one of ${SIDES.join(', ')}`);
  }
  return side;
}

// ---------------------------------------------------------------- settings

function getSetting(db, key) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : null;
}

function setSetting(db, key, value) {
  db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(key, String(value));
}

function getBabyName(db) {
  return getSetting(db, 'baby_name');
}

function setBabyName(db, name) {
  const trimmed = String(name ?? '').trim();
  if (!trimmed) throw badRequest('Baby name must not be empty');
  if (trimmed.length > 60) throw badRequest('Baby name is too long');
  setSetting(db, 'baby_name', trimmed);
  return trimmed;
}

// ------------------------------------------------------------------- reads

function segmentsFor(db, feedIds) {
  if (feedIds.length === 0) return new Map();
  const placeholders = feedIds.map(() => '?').join(', ');
  const rows = db
    .prepare(
      `SELECT id, feed_id, side, started_at, ended_at
         FROM feed_segments
        WHERE feed_id IN (${placeholders})
        ORDER BY started_at ASC, id ASC`
    )
    .all(...feedIds);

  const bySeg = new Map();
  for (const row of rows) {
    if (!bySeg.has(row.feed_id)) bySeg.set(row.feed_id, []);
    bySeg.get(row.feed_id).push(row);
  }
  return bySeg;
}

/**
 * Turns a feed row plus its segments into the shape the API hands out.
 * Durations are always derived from timestamps; a running interval is measured
 * against `now` so the client has something sensible to render immediately.
 */
function shapeFeed(feed, segments, now = nowIso()) {
  const nowMs = new Date(now).getTime();
  const totals = { L: 0, R: 0 };

  const shapedSegments = segments.map((s) => {
    const start = new Date(s.started_at).getTime();
    const end = s.ended_at ? new Date(s.ended_at).getTime() : nowMs;
    const duration = Math.max(0, end - start);
    totals[s.side] += duration;
    return {
      id: s.id,
      side: s.side,
      started_at: s.started_at,
      ended_at: s.ended_at,
      duration_ms: duration,
      is_running: s.ended_at === null,
    };
  });

  const start = new Date(feed.started_at).getTime();
  const end = feed.ended_at ? new Date(feed.ended_at).getTime() : nowMs;
  const isRunning = feed.ended_at === null;

  return {
    id: feed.id,
    started_at: feed.started_at,
    ended_at: feed.ended_at,
    note: feed.note,
    is_running: isRunning,
    // A running feed with no open segment is paused: the baby detached, or she
    // is moving to the other side. Paused time is not nursing time.
    is_paused: isRunning && !shapedSegments.some((s) => s.is_running),
    current_side: shapedSegments.length ? shapedSegments[shapedSegments.length - 1].side : null,
    // Wall clock from first latch to the end, pauses included.
    duration_ms: Math.max(0, end - start),
    // Time actually spent nursing - the sum of the segments.
    active_ms: totals.L + totals.R,
    totals_ms: totals,
    day: dayKey(feed.started_at),
    segments: shapedSegments,
  };
}

function getFeed(db, id, now = nowIso()) {
  const feed = db.prepare('SELECT * FROM feeds WHERE id = ?').get(id);
  if (!feed) throw notFound(`No feed with id ${id}`);
  const segments = segmentsFor(db, [feed.id]).get(feed.id) ?? [];
  return shapeFeed(feed, segments, now);
}

function listFeeds(db, { from, to, limit = 200, offset = 0 } = {}, now = nowIso()) {
  const clauses = [];
  const params = [];
  if (from) {
    clauses.push('started_at >= ?');
    params.push(toIso(from, 'from'));
  }
  if (to) {
    clauses.push('started_at < ?');
    params.push(toIso(to, 'to'));
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';

  const feeds = db
    .prepare(`SELECT * FROM feeds ${where} ORDER BY started_at DESC, id DESC LIMIT ? OFFSET ?`)
    .all(...params, Number(limit), Number(offset));

  const bySeg = segmentsFor(db, feeds.map((f) => f.id));
  return feeds.map((f) => shapeFeed(f, bySeg.get(f.id) ?? [], now));
}

function getRunningFeed(db, now = nowIso()) {
  const feed = db.prepare('SELECT * FROM feeds WHERE ended_at IS NULL ORDER BY started_at DESC LIMIT 1').get();
  if (!feed) return null;
  const segments = segmentsFor(db, [feed.id]).get(feed.id) ?? [];
  return shapeFeed(feed, segments, now);
}

/** Most recently finished feed - drives "time since last feed started" and the next-side hint. */
function getLastFinishedFeed(db, now = nowIso()) {
  const feed = db
    .prepare('SELECT * FROM feeds WHERE ended_at IS NOT NULL ORDER BY ended_at DESC, id DESC LIMIT 1')
    .get();
  if (!feed) return null;
  const segments = segmentsFor(db, [feed.id]).get(feed.id) ?? [];
  return shapeFeed(feed, segments, now);
}

// ------------------------------------------------------------------ writes

function startFeed(db, side, at = nowIso()) {
  assertSide(side);
  const startedAt = toIso(at, 'started_at');

  const running = db.prepare('SELECT id FROM feeds WHERE ended_at IS NULL LIMIT 1').get();
  if (running) {
    throw conflict('A feed is already running. Stop it before starting a new one.');
  }

  const insert = db.transaction(() => {
    const feed = db
      .prepare('INSERT INTO feeds (started_at, ended_at, note, created_at) VALUES (?, NULL, NULL, ?)')
      .run(startedAt, nowIso());
    db.prepare('INSERT INTO feed_segments (feed_id, side, started_at, ended_at) VALUES (?, ?, ?, NULL)').run(
      feed.lastInsertRowid,
      side,
      startedAt
    );
    return feed.lastInsertRowid;
  });

  return getFeed(db, insert());
}

/** Loads a feed that must still be running, or throws. */
function requireRunningFeed(db, feedId) {
  const feed = db.prepare('SELECT * FROM feeds WHERE id = ?').get(feedId);
  if (!feed) throw notFound(`No feed with id ${feedId}`);
  if (feed.ended_at !== null) throw conflict('This feed has already ended');
  return feed;
}

function openSegment(db, feedId) {
  return db
    .prepare('SELECT * FROM feed_segments WHERE feed_id = ? AND ended_at IS NULL ORDER BY started_at DESC LIMIT 1')
    .get(feedId);
}

function lastSegment(db, feedId) {
  return db
    .prepare('SELECT * FROM feed_segments WHERE feed_id = ? ORDER BY started_at DESC, id DESC LIMIT 1')
    .get(feedId);
}

/**
 * Stops the clock without ending the feed - the baby detached, or she is
 * moving to the other side. The open segment is closed and nothing is counted
 * again until `resumeFeed`. Pausing twice is harmless.
 */
function pauseFeed(db, feedId, at = nowIso()) {
  const pausedAt = toIso(at, 'ended_at');
  requireRunningFeed(db, feedId);

  const open = openSegment(db, feedId);
  if (!open) return getFeed(db, feedId);

  if (new Date(pausedAt).getTime() < new Date(open.started_at).getTime()) {
    throw badRequest('Cannot pause before the current side started');
  }

  db.prepare('UPDATE feed_segments SET ended_at = ? WHERE id = ?').run(pausedAt, open.id);
  return getFeed(db, feedId);
}

/**
 * Starts the clock again on `side` (the side she was last on by default).
 * Resuming while already nursing on that side is a no-op, so a double tap
 * cannot shred the record into zero-length segments.
 */
function resumeFeed(db, feedId, side, at = nowIso()) {
  const resumedAt = toIso(at, 'started_at');
  requireRunningFeed(db, feedId);

  const open = openSegment(db, feedId);
  const previous = lastSegment(db, feedId);
  const target = side === undefined || side === null ? (previous ? previous.side : 'L') : assertSide(side);

  if (open && open.side === target) return getFeed(db, feedId);

  db.transaction(() => {
    if (open) {
      if (new Date(resumedAt).getTime() < new Date(open.started_at).getTime()) {
        throw badRequest('Cannot switch sides before the current side started');
      }
      db.prepare('UPDATE feed_segments SET ended_at = ? WHERE id = ?').run(resumedAt, open.id);
    }
    db.prepare('INSERT INTO feed_segments (feed_id, side, started_at, ended_at) VALUES (?, ?, ?, NULL)').run(
      feedId,
      target,
      resumedAt
    );
  })();

  return getFeed(db, feedId);
}

/**
 * Moves to the other breast. While nursing this closes the current side and
 * opens the new one; while paused it simply resumes on the requested side.
 */
function switchSide(db, feedId, side, at = nowIso()) {
  assertSide(side);
  return resumeFeed(db, feedId, side, at);
}

function stopFeed(db, feedId, at = nowIso()) {
  const endedAt = toIso(at, 'ended_at');

  const feed = db.prepare('SELECT * FROM feeds WHERE id = ?').get(feedId);
  if (!feed) throw notFound(`No feed with id ${feedId}`);
  if (feed.ended_at !== null) throw conflict('This feed has already ended');
  if (new Date(endedAt).getTime() < new Date(feed.started_at).getTime()) {
    throw badRequest('A feed cannot end before it started');
  }

  db.transaction(() => {
    db.prepare('UPDATE feed_segments SET ended_at = ? WHERE feed_id = ? AND ended_at IS NULL').run(endedAt, feedId);
    db.prepare('UPDATE feeds SET ended_at = ? WHERE id = ?').run(endedAt, feedId);
  })();

  return getFeed(db, feedId);
}

/**
 * Re-derives a feed's window from its segments, so the feed row and its
 * segments can never disagree after an edit. A feed with an open segment
 * stays open.
 */
function resyncFeed(db, feedId) {
  const segments = db
    .prepare('SELECT started_at, ended_at FROM feed_segments WHERE feed_id = ? ORDER BY started_at ASC, id ASC')
    .all(feedId);

  if (segments.length === 0) {
    db.prepare('DELETE FROM feeds WHERE id = ?').run(feedId);
    return;
  }

  const startedAt = segments[0].started_at;
  const stillOpen = segments.some((s) => s.ended_at === null);
  const endedAt = stillOpen
    ? null
    : segments.reduce((max, s) => (s.ended_at > max ? s.ended_at : max), segments[0].ended_at);

  db.prepare('UPDATE feeds SET started_at = ?, ended_at = ? WHERE id = ?').run(startedAt, endedAt, feedId);
}

const clamp = (iso, lowIso, highIso) => {
  if (lowIso && iso < lowIso) return lowIso;
  if (highIso && iso > highIso) return highIso;
  return iso;
};

/**
 * Edits a feed's window and/or note. Segment boundaries are pulled into the new
 * window: the first segment starts with the feed, the last one ends with it,
 * and anything in between is clamped so the sequence stays monotonic.
 */
function updateFeed(db, feedId, patch) {
  const feed = db.prepare('SELECT * FROM feeds WHERE id = ?').get(feedId);
  if (!feed) throw notFound(`No feed with id ${feedId}`);

  const startedAt = patch.started_at !== undefined ? toIso(patch.started_at, 'started_at') : feed.started_at;
  const endedAt =
    patch.ended_at !== undefined
      ? patch.ended_at === null
        ? null
        : toIso(patch.ended_at, 'ended_at')
      : feed.ended_at;

  if (endedAt !== null && new Date(endedAt).getTime() <= new Date(startedAt).getTime()) {
    throw badRequest('A feed must end after it starts');
  }
  if (patch.note !== undefined && patch.note !== null && String(patch.note).length > 500) {
    throw badRequest('Note is too long');
  }

  db.transaction(() => {
    const segments = db
      .prepare('SELECT * FROM feed_segments WHERE feed_id = ? ORDER BY started_at ASC, id ASC')
      .all(feedId);

    segments.forEach((s, i) => {
      const isFirst = i === 0;
      const isLast = i === segments.length - 1;

      const newStart = isFirst ? startedAt : clamp(s.started_at, startedAt, endedAt);
      let newEnd;
      if (isLast) {
        newEnd = endedAt;
      } else {
        newEnd = s.ended_at === null ? endedAt : clamp(s.ended_at, startedAt, endedAt);
      }

      db.prepare('UPDATE feed_segments SET started_at = ?, ended_at = ? WHERE id = ?').run(newStart, newEnd, s.id);
    });

    if (patch.note !== undefined) {
      db.prepare('UPDATE feeds SET note = ? WHERE id = ?').run(patch.note ? String(patch.note) : null, feedId);
    }
    db.prepare('UPDATE feeds SET started_at = ?, ended_at = ? WHERE id = ?').run(startedAt, endedAt, feedId);
  })();

  return getFeed(db, feedId);
}

function deleteFeed(db, feedId) {
  const result = db.prepare('DELETE FROM feeds WHERE id = ?').run(feedId);
  if (result.changes === 0) throw notFound(`No feed with id ${feedId}`);
}

function updateSegment(db, segmentId, patch) {
  const segment = db.prepare('SELECT * FROM feed_segments WHERE id = ?').get(segmentId);
  if (!segment) throw notFound(`No segment with id ${segmentId}`);

  const side = patch.side !== undefined ? assertSide(patch.side) : segment.side;
  const startedAt = patch.started_at !== undefined ? toIso(patch.started_at, 'started_at') : segment.started_at;
  const endedAt =
    patch.ended_at !== undefined
      ? patch.ended_at === null
        ? null
        : toIso(patch.ended_at, 'ended_at')
      : segment.ended_at;

  if (endedAt !== null && new Date(endedAt).getTime() < new Date(startedAt).getTime()) {
    throw badRequest('A segment must end after it starts');
  }

  db.transaction(() => {
    db.prepare('UPDATE feed_segments SET side = ?, started_at = ?, ended_at = ? WHERE id = ?').run(
      side,
      startedAt,
      endedAt,
      segmentId
    );
    resyncFeed(db, segment.feed_id);
  })();

  return getFeed(db, segment.feed_id);
}

/** Deleting the last segment of a feed removes the feed too - an empty feed is meaningless. */
function deleteSegment(db, segmentId) {
  const segment = db.prepare('SELECT * FROM feed_segments WHERE id = ?').get(segmentId);
  if (!segment) throw notFound(`No segment with id ${segmentId}`);

  const feedId = segment.feed_id;
  db.transaction(() => {
    db.prepare('DELETE FROM feed_segments WHERE id = ?').run(segmentId);
    resyncFeed(db, feedId);
  })();

  const stillThere = db.prepare('SELECT id FROM feeds WHERE id = ?').get(feedId);
  return stillThere ? getFeed(db, feedId) : null;
}

// ---------------------------------------------------------------- summaries

/**
 * Totals over feeds that *started* within [from, to). A feed is counted on the
 * day it began, so one that runs across midnight is not split in half.
 */
function summarise(db, fromIso, toIso_, now = nowIso()) {
  const feeds = listFeeds(db, { from: fromIso, to: toIso_, limit: 1000 }, now);

  // Totals are nursing time, not wall clock: a pause in the middle of a feed
  // should not inflate the day's numbers.
  const summary = { feeds: 0, total_ms: 0, left_ms: 0, right_ms: 0 };
  for (const feed of feeds) {
    summary.feeds += 1;
    summary.total_ms += feed.active_ms;
    summary.left_ms += feed.totals_ms.L;
    summary.right_ms += feed.totals_ms.R;
  }
  return summary;
}

function todaySummary(db, now = nowIso()) {
  const reference = new Date(now);
  return summarise(db, startOfLocalDay(reference).toISOString(), startOfLocalDayPlus(1, reference).toISOString(), now);
}

/** Everything the timer screen needs, in one round trip. */
function getState(db, now = nowIso()) {
  const running = getRunningFeed(db, now);
  const last = getLastFinishedFeed(db, now);
  const lastSegment = last ? last.segments[last.segments.length - 1] : null;

  return {
    server_time: now,
    baby_name: getBabyName(db),
    running_feed: running,
    last_feed: last,
    last_side: lastSegment ? lastSegment.side : null,
    next_side: lastSegment ? (lastSegment.side === 'L' ? 'R' : 'L') : null,
    // Measured from the start of the last feed, not its end. Feeding intervals
    // are counted start to start - "she last fed at two" is when the feed
    // began - so a long feed must not make the gap look shorter than it is.
    since_last_feed_start_ms: last
      ? Math.max(0, new Date(now).getTime() - new Date(last.started_at).getTime())
      : null,
    today: todaySummary(db, now),
  };
}

// ------------------------------------------------------------------ weights

function listWeights(db, { limit = 500, offset = 0 } = {}) {
  return db
    .prepare('SELECT * FROM weights ORDER BY measured_at DESC, id DESC LIMIT ? OFFSET ?')
    .all(Number(limit), Number(offset));
}

function assertGrams(grams) {
  const value = Number(grams);
  if (!Number.isFinite(value) || !Number.isInteger(value)) throw badRequest('grams must be a whole number');
  if (value < 200 || value > 40000) throw badRequest('grams must be between 200 and 40000');
  return value;
}

function addWeight(db, { measured_at, grams, note }) {
  const at = toIso(measured_at ?? nowIso(), 'measured_at');
  const value = assertGrams(grams);
  const result = db
    .prepare('INSERT INTO weights (measured_at, grams, note) VALUES (?, ?, ?)')
    .run(at, value, note ? String(note) : null);
  return db.prepare('SELECT * FROM weights WHERE id = ?').get(result.lastInsertRowid);
}

function updateWeight(db, id, patch) {
  const weight = db.prepare('SELECT * FROM weights WHERE id = ?').get(id);
  if (!weight) throw notFound(`No weight with id ${id}`);

  const at = patch.measured_at !== undefined ? toIso(patch.measured_at, 'measured_at') : weight.measured_at;
  const grams = patch.grams !== undefined ? assertGrams(patch.grams) : weight.grams;
  const note = patch.note !== undefined ? (patch.note ? String(patch.note) : null) : weight.note;

  db.prepare('UPDATE weights SET measured_at = ?, grams = ?, note = ? WHERE id = ?').run(at, grams, note, id);
  return db.prepare('SELECT * FROM weights WHERE id = ?').get(id);
}

function deleteWeight(db, id) {
  const result = db.prepare('DELETE FROM weights WHERE id = ?').run(id);
  if (result.changes === 0) throw notFound(`No weight with id ${id}`);
}

module.exports = {
  SIDES,
  getSetting,
  setSetting,
  getBabyName,
  setBabyName,
  getFeed,
  listFeeds,
  getRunningFeed,
  getLastFinishedFeed,
  startFeed,
  pauseFeed,
  resumeFeed,
  switchSide,
  stopFeed,
  updateFeed,
  deleteFeed,
  updateSegment,
  deleteSegment,
  summarise,
  todaySummary,
  getState,
  listWeights,
  addWeight,
  updateWeight,
  deleteWeight,
};
