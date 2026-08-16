'use strict';

const { open } = require('./db');
const { createApp } = require('./app');

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const DB_PATH = process.env.DB_PATH || './data/timer.db';

const db = open(DB_PATH);
const server = createApp(db).listen(PORT, HOST, () => {
  console.log(`Feeding timer listening on http://${HOST}:${PORT}`);
  console.log(`Database: ${DB_PATH}`);
  console.log(`Timezone: ${Intl.DateTimeFormat().resolvedOptions().timeZone} (day boundaries use this)`);
});

function shutdown(signal) {
  console.log(`${signal} received, shutting down`);
  server.close(() => {
    db.close();
    process.exit(0);
  });
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
