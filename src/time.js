'use strict';

const { badRequest } = require('./errors');

/** Current instant as an ISO-8601 UTC string. */
function nowIso() {
  return new Date().toISOString();
}

/**
 * Parses anything date-like into an ISO-8601 UTC string, rejecting garbage.
 * Everything stored in the database goes through here.
 */
function toIso(value, field = 'timestamp') {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw badRequest(`Invalid ${field}: ${value}`);
  }
  return date.toISOString();
}

/**
 * Calendar day an instant falls on, in the server's local timezone (TZ).
 * Day boundaries are a local-time concept - a feed at 23:30 belongs to that
 * evening, not to the next UTC day.
 */
function dayKey(iso) {
  const d = new Date(iso);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Midnight local time on the day the given instant falls on. */
function startOfLocalDay(date = new Date()) {
  const d = new Date(date);
  d.setHours(0, 0, 0, 0);
  return d;
}

/** Midnight local time `days` days after the given instant. */
function startOfLocalDayPlus(days, date = new Date()) {
  const d = startOfLocalDay(date);
  d.setDate(d.getDate() + days);
  return d;
}

/** Human readable duration, e.g. "1h 04m" or "7m 12s". Used by the CSV export. */
function formatDuration(ms) {
  if (ms == null) return '';
  const total = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}h ${pad(m)}m` : `${m}m ${pad(s)}s`;
}

module.exports = { nowIso, toIso, dayKey, startOfLocalDay, startOfLocalDayPlus, formatDuration };
