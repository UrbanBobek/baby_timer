'use strict';

const express = require('express');
const q = require('../queries');

module.exports = function weightRoutes(db) {
  const router = express.Router();

  router.get('/weights', (req, res) => {
    const { limit, offset } = req.query;
    res.json({ weights: q.listWeights(db, { limit: limit ?? 500, offset: offset ?? 0 }) });
  });

  router.post('/weights', (req, res) => {
    res.status(201).json(q.addWeight(db, req.body ?? {}));
  });

  router.patch('/weights/:id', (req, res) => {
    res.json(q.updateWeight(db, Number(req.params.id), req.body ?? {}));
  });

  router.delete('/weights/:id', (req, res) => {
    q.deleteWeight(db, Number(req.params.id));
    res.status(204).end();
  });

  return router;
};
