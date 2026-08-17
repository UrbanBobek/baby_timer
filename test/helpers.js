'use strict';

// Fixed timezone so the day-boundary assertions do not depend on the machine.
process.env.TZ = 'UTC';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after } = require('node:test');

const { open } = require('../src/db');
const { createApp } = require('../src/app');

const running = [];
after(async () => {
  await Promise.all(running.map((close) => close()));
});

/** Boots the app on a throwaway database and an ephemeral port. */
async function startTestServer() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'timer-test-'));
  const db = open(path.join(dir, 'test.db'));
  const server = createApp(db).listen(0, '127.0.0.1');

  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  const close = () =>
    new Promise((resolve) => {
      server.close(() => {
        db.close();
        fs.rmSync(dir, { recursive: true, force: true });
        resolve();
      });
    });

  running.push(close);
  return { base, db, close };
}

/** Thin fetch wrapper that returns both the status and the parsed body. */
async function request(base, method, path_, body) {
  const res = await fetch(base + path_, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });

  const text = await res.text();
  const type = res.headers.get('content-type') || '';
  const parsed = type.includes('application/json') && text ? JSON.parse(text) : text;
  return { status: res.status, body: parsed };
}

/** ISO timestamp `minutes` minutes after `base`. */
function at(base, minutes) {
  return new Date(new Date(base).getTime() + minutes * 60000).toISOString();
}

/**
 * ISO timestamp `minutes` after local midnight today - and TZ is pinned to UTC
 * above, so that is UTC midnight. Anything asserted against `today` has to be
 * anchored this way: a hard-coded date passes until the calendar rolls past it,
 * then fails every run thereafter for reasons that have nothing to do with the
 * code under test.
 */
function todayAt(minutes) {
  const midnight = new Date();
  midnight.setHours(0, 0, 0, 0);
  return new Date(midnight.getTime() + minutes * 60000).toISOString();
}

const MINUTE = 60000;

module.exports = { startTestServer, request, at, todayAt, MINUTE };
