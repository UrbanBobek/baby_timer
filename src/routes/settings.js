'use strict';

const express = require('express');
const q = require('../queries');

module.exports = function settingsRoutes(db) {
  const router = express.Router();

  router.get('/settings', (req, res) => {
    res.json({ baby_name: q.getBabyName(db) });
  });

  router.put('/settings', (req, res) => {
    const { baby_name } = req.body ?? {};
    res.json({ baby_name: q.setBabyName(db, baby_name) });
  });

  return router;
};
