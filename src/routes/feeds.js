'use strict';

const express = require('express');
const q = require('../queries');
const { nowIso } = require('../time');

module.exports = function feedRoutes(db) {
  const router = express.Router();

  router.get('/state', (req, res) => {
    res.json(q.getState(db));
  });

  router.get('/feeds', (req, res) => {
    const { from, to, limit, offset } = req.query;
    res.json({
      server_time: nowIso(),
      feeds: q.listFeeds(db, { from, to, limit: limit ?? 200, offset: offset ?? 0 }),
    });
  });

  router.post('/feeds', (req, res) => {
    const { side, started_at } = req.body ?? {};
    res.status(201).json(q.startFeed(db, side, started_at ?? nowIso()));
  });

  router.get('/feeds/:id', (req, res) => {
    res.json(q.getFeed(db, Number(req.params.id)));
  });

  router.post('/feeds/:id/switch', (req, res) => {
    const { side, at } = req.body ?? {};
    res.json(q.switchSide(db, Number(req.params.id), side, at ?? nowIso()));
  });

  router.post('/feeds/:id/pause', (req, res) => {
    const { at } = req.body ?? {};
    res.json(q.pauseFeed(db, Number(req.params.id), at ?? nowIso()));
  });

  router.post('/feeds/:id/resume', (req, res) => {
    const { side, at } = req.body ?? {};
    res.json(q.resumeFeed(db, Number(req.params.id), side, at ?? nowIso()));
  });

  router.post('/feeds/:id/stop', (req, res) => {
    const { at } = req.body ?? {};
    res.json(q.stopFeed(db, Number(req.params.id), at ?? nowIso()));
  });

  router.patch('/feeds/:id', (req, res) => {
    res.json(q.updateFeed(db, Number(req.params.id), req.body ?? {}));
  });

  router.delete('/feeds/:id', (req, res) => {
    q.deleteFeed(db, Number(req.params.id));
    res.status(204).end();
  });

  router.patch('/feed-segments/:id', (req, res) => {
    res.json(q.updateSegment(db, Number(req.params.id), req.body ?? {}));
  });

  router.delete('/feed-segments/:id', (req, res) => {
    const feed = q.deleteSegment(db, Number(req.params.id));
    res.json({ feed });
  });

  return router;
};
