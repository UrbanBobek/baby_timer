'use strict';

const path = require('node:path');
const express = require('express');

const feedRoutes = require('./routes/feeds');
const weightRoutes = require('./routes/weights');
const settingsRoutes = require('./routes/settings');
const exportRoutes = require('./routes/export');
const { nowIso } = require('./time');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');

function createApp(db) {
  const app = express();

  app.disable('x-powered-by');
  app.use(express.json({ limit: '64kb' }));

  app.get('/api/health', (req, res) => {
    res.json({ ok: true, server_time: nowIso() });
  });

  app.use('/api', feedRoutes(db));
  app.use('/api', weightRoutes(db));
  app.use('/api', settingsRoutes(db));
  app.use('/api', exportRoutes(db));

  app.use('/api', (req, res) => {
    res.status(404).json({ error: `Unknown endpoint ${req.method} ${req.originalUrl}` });
  });

  // `no-cache` means "revalidate every time", not "never cache": the browser
  // still gets a cheap 304 via the ETag. The app is updated in place on a home
  // server, and a stale app.js against a fresh index.html is a baffling
  // failure mode, so nothing here is ever served from cache blindly.
  const noCache = (res) => res.setHeader('Cache-Control', 'no-cache');

  app.use(express.static(PUBLIC_DIR, { index: false, etag: true, setHeaders: noCache }));

  // Anything else is the single-page app.
  app.use((req, res) => {
    noCache(res);
    res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
  });

  // eslint-disable-next-line no-unused-vars -- Express needs the 4-arg shape
  app.use((err, req, res, next) => {
    const status = err.status && err.status >= 400 && err.status < 600 ? err.status : 500;
    if (status >= 500) console.error(err);
    res.status(status).json({ error: err.message || 'Internal error' });
  });

  return app;
}

module.exports = { createApp, PUBLIC_DIR };
