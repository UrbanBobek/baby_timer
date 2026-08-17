'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer, request, at, todayAt, MINUTE } = require('./helpers');

test('feeds', async (t) => {
  const { base } = await startTestServer();
  const req = (method, path, body) => request(base, method, path, body);

  // Anchored to today, so the `today` assertions below survive a date change.
  const T0 = todayAt(60);

  await t.test('a feed spans both sides in one record', async () => {
    const started = await req('POST', '/api/feeds', { side: 'L', started_at: T0 });
    assert.equal(started.status, 201);
    assert.equal(started.body.is_running, true);
    assert.equal(started.body.segments.length, 1);

    const switched = await req('POST', `/api/feeds/${started.body.id}/switch`, { side: 'R', at: at(T0, 7) });
    assert.equal(switched.status, 200);
    assert.equal(switched.body.segments.length, 2);

    const stopped = await req('POST', `/api/feeds/${started.body.id}/stop`, { at: at(T0, 19) });
    assert.equal(stopped.status, 200);

    const feed = stopped.body;
    assert.equal(feed.is_running, false);
    assert.equal(feed.duration_ms, 19 * MINUTE);
    assert.equal(feed.totals_ms.L, 7 * MINUTE);
    assert.equal(feed.totals_ms.R, 12 * MINUTE);
    assert.deepEqual(
      feed.segments.map((s) => s.side),
      ['L', 'R']
    );
  });

  await t.test('only one feed can run at a time', async () => {
    const first = await req('POST', '/api/feeds', { side: 'L', started_at: at(T0, 60) });
    assert.equal(first.status, 201);

    const second = await req('POST', '/api/feeds', { side: 'R', started_at: at(T0, 61) });
    assert.equal(second.status, 409);

    await req('POST', `/api/feeds/${first.body.id}/stop`, { at: at(T0, 70) });
  });

  await t.test('switching to the side already running is a no-op', async () => {
    const feed = (await req('POST', '/api/feeds', { side: 'R', started_at: at(T0, 120) })).body;

    const same = await req('POST', `/api/feeds/${feed.id}/switch`, { side: 'R', at: at(T0, 121) });
    assert.equal(same.status, 200);
    assert.equal(same.body.segments.length, 1);

    await req('POST', `/api/feeds/${feed.id}/stop`, { at: at(T0, 130) });
  });

  await t.test('editing the window changes the reported duration', async () => {
    const feed = (await req('POST', '/api/feeds', { side: 'L', started_at: at(T0, 180) })).body;
    await req('POST', `/api/feeds/${feed.id}/stop`, { at: at(T0, 200) });

    const patched = await req('PATCH', `/api/feeds/${feed.id}`, { ended_at: at(T0, 190), note: 'fell asleep' });
    assert.equal(patched.status, 200);
    assert.equal(patched.body.duration_ms, 10 * MINUTE);
    assert.equal(patched.body.note, 'fell asleep');
    // The segment must follow the feed, otherwise the side split would lie.
    assert.equal(patched.body.totals_ms.L, 10 * MINUTE);
    assert.equal(patched.body.segments[0].ended_at, at(T0, 190));
  });

  await t.test('an end before the start is rejected', async () => {
    const feed = (await req('POST', '/api/feeds', { side: 'L', started_at: at(T0, 240) })).body;
    await req('POST', `/api/feeds/${feed.id}/stop`, { at: at(T0, 250) });

    const bad = await req('PATCH', `/api/feeds/${feed.id}`, { ended_at: at(T0, 230) });
    assert.equal(bad.status, 400);
  });

  await t.test('flipping a segment side keeps the feed window intact', async () => {
    const feed = (await req('POST', '/api/feeds', { side: 'L', started_at: at(T0, 300) })).body;
    await req('POST', `/api/feeds/${feed.id}/stop`, { at: at(T0, 315) });

    const flipped = await req('PATCH', `/api/feed-segments/${feed.segments[0].id}`, { side: 'R' });
    assert.equal(flipped.status, 200);
    assert.equal(flipped.body.totals_ms.R, 15 * MINUTE);
    assert.equal(flipped.body.totals_ms.L, 0);
    assert.equal(flipped.body.started_at, at(T0, 300));
    assert.equal(flipped.body.ended_at, at(T0, 315));
  });

  await t.test('deleting a feed removes its segments', async () => {
    const { base: _b, db } = await startTestServer();
    const req2 = (method, path, body) => request(_b, method, path, body);

    const feed = (await req2('POST', '/api/feeds', { side: 'L', started_at: T0 })).body;
    await req2('POST', `/api/feeds/${feed.id}/switch`, { side: 'R', at: at(T0, 5) });
    await req2('POST', `/api/feeds/${feed.id}/stop`, { at: at(T0, 10) });

    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM feed_segments').get().n, 2);

    const deleted = await req2('DELETE', `/api/feeds/${feed.id}`);
    assert.equal(deleted.status, 204);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM feed_segments').get().n, 0);

    const gone = await req2('GET', `/api/feeds/${feed.id}`);
    assert.equal(gone.status, 404);
  });

  await t.test('deleting the last segment removes the feed', async () => {
    const { base: b3 } = await startTestServer();
    const req3 = (method, path, body) => request(b3, method, path, body);

    const feed = (await req3('POST', '/api/feeds', { side: 'L', started_at: T0 })).body;
    await req3('POST', `/api/feeds/${feed.id}/switch`, { side: 'R', at: at(T0, 5) });
    await req3('POST', `/api/feeds/${feed.id}/stop`, { at: at(T0, 12) });

    const first = await req3('DELETE', `/api/feed-segments/${feed.segments[0].id}`);
    assert.equal(first.status, 200);
    assert.equal(first.body.feed.segments.length, 1);
    assert.equal(first.body.feed.started_at, at(T0, 5), 'feed start follows the remaining segment');

    const second = await req3('DELETE', `/api/feed-segments/${first.body.feed.segments[0].id}`);
    assert.equal(second.body.feed, null);
    assert.equal((await req3('GET', `/api/feeds/${feed.id}`)).status, 404);
  });

  await t.test('an unknown side is rejected', async () => {
    const bad = await req('POST', '/api/feeds', { side: 'X' });
    assert.equal(bad.status, 400);
  });
});

test('pausing', async (t) => {
  const { base } = await startTestServer();
  const req = (method, path, body) => request(base, method, path, body);
  // Anchored to today, so the `today` assertions below survive a date change.
  const T0 = todayAt(60);

  await t.test('paused time is not counted as nursing time', async () => {
    const feed = (await req('POST', '/api/feeds', { side: 'L', started_at: T0 })).body;

    const paused = await req('POST', `/api/feeds/${feed.id}/pause`, { at: at(T0, 10) });
    assert.equal(paused.status, 200);
    assert.equal(paused.body.is_paused, true);
    assert.equal(paused.body.is_running, true);
    assert.equal(paused.body.active_ms, 10 * MINUTE);

    // Ten minutes of nappy change, then back on the same side for five more.
    const resumed = await req('POST', `/api/feeds/${feed.id}/resume`, { at: at(T0, 20) });
    assert.equal(resumed.body.is_paused, false);
    assert.equal(resumed.body.current_side, 'L', 'resumes on the side she was on');
    assert.equal(resumed.body.segments.length, 2);

    const stopped = (await req('POST', `/api/feeds/${feed.id}/stop`, { at: at(T0, 25) })).body;
    assert.equal(stopped.active_ms, 15 * MINUTE, 'nursing time excludes the pause');
    assert.equal(stopped.duration_ms, 25 * MINUTE, 'wall clock still spans the whole feed');
    assert.equal(stopped.totals_ms.L, 15 * MINUTE);
  });

  await t.test('daily totals use nursing time, not wall clock', async () => {
    const state = (await req('GET', '/api/state')).body;
    assert.equal(state.today.total_ms, 15 * MINUTE);
  });

  await t.test('resuming can move to the other side', async () => {
    const feed = (await req('POST', '/api/feeds', { side: 'L', started_at: at(T0, 60) })).body;
    await req('POST', `/api/feeds/${feed.id}/pause`, { at: at(T0, 68) });

    const resumed = (await req('POST', `/api/feeds/${feed.id}/resume`, { side: 'R', at: at(T0, 70) })).body;
    assert.equal(resumed.current_side, 'R');

    const stopped = (await req('POST', `/api/feeds/${feed.id}/stop`, { at: at(T0, 79) })).body;
    assert.equal(stopped.totals_ms.L, 8 * MINUTE);
    assert.equal(stopped.totals_ms.R, 9 * MINUTE);
    assert.equal(stopped.active_ms, 17 * MINUTE);
  });

  await t.test('switching sides while paused just resumes on that side', async () => {
    const feed = (await req('POST', '/api/feeds', { side: 'R', started_at: at(T0, 120) })).body;
    await req('POST', `/api/feeds/${feed.id}/pause`, { at: at(T0, 126) });

    const switched = (await req('POST', `/api/feeds/${feed.id}/switch`, { side: 'L', at: at(T0, 128) })).body;
    assert.equal(switched.is_paused, false);
    assert.equal(switched.current_side, 'L');
    assert.equal(switched.segments.length, 2);

    await req('POST', `/api/feeds/${feed.id}/stop`, { at: at(T0, 140) });
  });

  await t.test('pausing twice and resuming twice are harmless', async () => {
    const feed = (await req('POST', '/api/feeds', { side: 'L', started_at: at(T0, 180) })).body;

    await req('POST', `/api/feeds/${feed.id}/pause`, { at: at(T0, 185) });
    const twice = (await req('POST', `/api/feeds/${feed.id}/pause`, { at: at(T0, 187) })).body;
    assert.equal(twice.segments.length, 1);
    assert.equal(twice.active_ms, 5 * MINUTE, 'the second pause does not extend the segment');

    await req('POST', `/api/feeds/${feed.id}/resume`, { at: at(T0, 190) });
    const again = (await req('POST', `/api/feeds/${feed.id}/resume`, { at: at(T0, 192) })).body;
    assert.equal(again.segments.length, 2, 'resuming while nursing does not add a segment');

    await req('POST', `/api/feeds/${feed.id}/stop`, { at: at(T0, 200) });
  });

  await t.test('a paused feed still blocks starting another one', async () => {
    const feed = (await req('POST', '/api/feeds', { side: 'L', started_at: at(T0, 240) })).body;
    await req('POST', `/api/feeds/${feed.id}/pause`, { at: at(T0, 245) });

    assert.equal((await req('POST', '/api/feeds', { side: 'R' })).status, 409);

    const state = (await req('GET', '/api/state')).body;
    assert.equal(state.running_feed.id, feed.id);
    assert.equal(state.running_feed.is_paused, true);

    await req('POST', `/api/feeds/${feed.id}/stop`, { at: at(T0, 250) });
  });
});

test('daily summary uses local calendar days', async (t) => {
  const { base } = await startTestServer();
  const req = (method, path, body) => request(base, method, path, body);

  // TZ is pinned to UTC in the test helpers, so local midnight is UTC midnight.
  const midnight = new Date();
  midnight.setHours(0, 0, 0, 0);
  const todayEarly = new Date(midnight.getTime() + 5 * MINUTE).toISOString();
  const lateYesterday = new Date(midnight.getTime() - 10 * MINUTE).toISOString();

  await t.test('a feed just before midnight belongs to the previous day', async () => {
    const yesterday = (await req('POST', '/api/feeds', { side: 'L', started_at: lateYesterday })).body;
    await req('POST', `/api/feeds/${yesterday.id}/stop`, { at: at(lateYesterday, 8) });

    const today = (await req('POST', '/api/feeds', { side: 'R', started_at: todayEarly })).body;
    await req('POST', `/api/feeds/${today.id}/stop`, { at: at(todayEarly, 12) });

    const state = (await req('GET', '/api/state')).body;
    assert.equal(state.today.feeds, 1);
    assert.equal(state.today.total_ms, 12 * MINUTE);
    assert.equal(state.today.right_ms, 12 * MINUTE);
    assert.equal(state.today.left_ms, 0);
  });
});

test('the gap since the last feed is measured start to start', async (t) => {
  const { base } = await startTestServer();
  const req = (method, path, body) => request(base, method, path, body);

  // Its own server: the assertion depends on there being exactly one finished
  // feed, and `getLastFinishedFeed` picks the one that ended most recently.
  await t.test('a long feed does not shrink the reported gap', async () => {
    const T0 = new Date(Date.now() - 90 * MINUTE).toISOString();
    const feed = (await req('POST', '/api/feeds', { side: 'L', started_at: T0 })).body;
    await req('POST', `/api/feeds/${feed.id}/stop`, { at: at(T0, 40) });

    const state = (await req('GET', '/api/state')).body;
    const minutes = state.since_last_feed_start_ms / MINUTE;

    // 90 from the start, not 50 from the end.
    assert.ok(Math.abs(minutes - 90) < 1, `expected about 90 minutes, got ${minutes.toFixed(2)}`);
  });

  await t.test('editing the start time moves the gap with it', async () => {
    const state = (await req('GET', '/api/state')).body;
    const moved = new Date(Date.now() - 200 * MINUTE).toISOString();
    await req('PATCH', `/api/feeds/${state.last_feed.id}`, { started_at: moved });

    const after = (await req('GET', '/api/state')).body;
    const minutes = after.since_last_feed_start_ms / MINUTE;
    assert.ok(Math.abs(minutes - 200) < 1, `expected about 200 minutes, got ${minutes.toFixed(2)}`);
  });

  await t.test('no feeds yet reports no gap at all', async () => {
    const { base: fresh } = await startTestServer();
    const state = (await request(fresh, 'GET', '/api/state')).body;
    assert.equal(state.since_last_feed_start_ms, null);
  });
});

test('state reports the running feed and the next side', async (t) => {
  const { base } = await startTestServer();
  const req = (method, path, body) => request(base, method, path, body);

  await t.test('idle state suggests the other side', async () => {
    const feed = (await req('POST', '/api/feeds', { side: 'L' })).body;
    await req('POST', `/api/feeds/${feed.id}/stop`, {});

    const state = (await req('GET', '/api/state')).body;
    assert.equal(state.running_feed, null);
    assert.equal(state.last_side, 'L');
    assert.equal(state.next_side, 'R');
    assert.ok(state.since_last_feed_start_ms >= 0);
    assert.ok(state.server_time);
  });

  await t.test('a running feed survives a fresh request', async () => {
    await req('POST', '/api/feeds', { side: 'R' });
    const state = (await req('GET', '/api/state')).body;
    assert.equal(state.running_feed.is_running, true);
    assert.equal(state.running_feed.segments[0].side, 'R');
  });
});
