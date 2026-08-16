'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer, request, at } = require('./helpers');

test('settings, exports and plumbing', async (t) => {
  const { base } = await startTestServer();
  const req = (method, path, body) => request(base, method, path, body);

  await t.test('health check answers', async () => {
    const res = await req('GET', '/api/health');
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
  });

  await t.test('the baby name starts empty and can be set', async () => {
    assert.equal((await req('GET', '/api/settings')).body.baby_name, null);

    const saved = await req('PUT', '/api/settings', { baby_name: '  Mila  ' });
    assert.equal(saved.status, 200);
    assert.equal(saved.body.baby_name, 'Mila', 'the name is trimmed');
    assert.equal((await req('GET', '/api/state')).body.baby_name, 'Mila');

    assert.equal((await req('PUT', '/api/settings', { baby_name: '   ' })).status, 400);
  });

  await t.test('CSV export has a header and one row per feed', async () => {
    const T0 = '2026-08-16T08:00:00.000Z';
    const feed = (await req('POST', '/api/feeds', { side: 'L', started_at: T0 })).body;
    await req('POST', `/api/feeds/${feed.id}/switch`, { side: 'R', at: at(T0, 6) });
    await req('POST', `/api/feeds/${feed.id}/stop`, { at: at(T0, 18) });

    const res = await fetch(`${base}/api/export.csv`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /text\/csv/);
    assert.match(res.headers.get('content-disposition'), /attachment; filename="feeds-/);

    const lines = (await res.text()).trim().split('\r\n');
    assert.equal(lines.length, 2);
    assert.equal(
      lines[0],
      'day,started_at,ended_at,nursing,nursing_min,elapsed_min,left_min,right_min,sides,note'
    );

    const cells = lines[1].split(',');
    assert.equal(cells[1], T0);
    assert.equal(cells[4], '18', 'nursing minutes');
    assert.equal(cells[5], '18', 'elapsed minutes');
    assert.equal(cells[6], '6');
    assert.equal(cells[7], '12');
    assert.equal(cells[8], 'L>R');
  });

  await t.test('JSON export carries feeds, weights and the baby name', async () => {
    await req('POST', '/api/weights', { measured_at: '2026-08-16T09:00:00.000Z', grams: 3600 });

    const res = await req('GET', '/api/export.json');
    assert.equal(res.status, 200);
    assert.equal(res.body.baby_name, 'Mila');
    assert.equal(res.body.feeds.length, 1);
    assert.equal(res.body.weights.length, 1);
  });

  await t.test('a note with a comma survives the CSV round trip', async () => {
    const feed = (await req('POST', '/api/feeds', { side: 'R', started_at: '2026-08-16T12:00:00.000Z' })).body;
    await req('POST', `/api/feeds/${feed.id}/stop`, { at: '2026-08-16T12:10:00.000Z' });
    await req('PATCH', `/api/feeds/${feed.id}`, { note: 'sleepy, fussy' });

    const text = await (await fetch(`${base}/api/export.csv`)).text();
    assert.match(text, /"sleepy, fussy"/);
  });

  await t.test('the database backup downloads as a SQLite file', async () => {
    const res = await fetch(`${base}/api/backup`);
    assert.equal(res.status, 200);
    const buffer = Buffer.from(await res.arrayBuffer());
    assert.equal(buffer.subarray(0, 15).toString('utf8'), 'SQLite format 3');
  });

  await t.test('unknown API routes 404 as JSON', async () => {
    const res = await req('GET', '/api/nope');
    assert.equal(res.status, 404);
    assert.match(res.body.error, /Unknown endpoint/);
  });

  await t.test('unknown pages fall through to the app shell', async () => {
    const res = await fetch(`${base}/history`);
    assert.equal(res.status, 200);
    assert.match(await res.text(), /<title>Feeding Timer<\/title>/);
  });
});
