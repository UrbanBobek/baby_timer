'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer, request } = require('./helpers');

test('weights', async (t) => {
  const { base } = await startTestServer();
  const req = (method, path, body) => request(base, method, path, body);

  let created;

  await t.test('a measurement can be added', async () => {
    const res = await req('POST', '/api/weights', {
      measured_at: '2026-08-10T09:00:00.000Z',
      grams: 3450,
      note: 'clinic',
    });
    assert.equal(res.status, 201);
    assert.equal(res.body.grams, 3450);
    assert.equal(res.body.note, 'clinic');
    created = res.body;
  });

  await t.test('measurements come back newest first', async () => {
    await req('POST', '/api/weights', { measured_at: '2026-08-17T09:00:00.000Z', grams: 3720 });

    const { body } = await req('GET', '/api/weights');
    assert.equal(body.weights.length, 2);
    assert.equal(body.weights[0].grams, 3720);
  });

  await t.test('implausible weights are rejected', async () => {
    assert.equal((await req('POST', '/api/weights', { grams: 12 })).status, 400);
    assert.equal((await req('POST', '/api/weights', { grams: 'heavy' })).status, 400);
    assert.equal((await req('POST', '/api/weights', { grams: 3400.5 })).status, 400);
  });

  await t.test('a measurement can be corrected and removed', async () => {
    const patched = await req('PATCH', `/api/weights/${created.id}`, { grams: 3500 });
    assert.equal(patched.status, 200);
    assert.equal(patched.body.grams, 3500);
    assert.equal(patched.body.note, 'clinic', 'untouched fields are preserved');

    assert.equal((await req('DELETE', `/api/weights/${created.id}`)).status, 204);
    assert.equal((await req('DELETE', `/api/weights/${created.id}`)).status, 404);
    assert.equal((await req('GET', '/api/weights')).body.weights.length, 1);
  });
});
