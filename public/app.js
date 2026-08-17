'use strict';

/* ------------------------------------------------------------------ utils */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

const SIDE_NAME = { L: 'Left', R: 'Right' };

/** Difference between the server clock and this device's clock, in ms. */
let clockSkew = 0;
const serverNow = () => Date.now() + clockSkew;

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: options.body ? { 'Content-Type': 'application/json' } : undefined,
    ...options,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });

  if (res.status === 204) return null;

  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function pad(n) {
  return String(n).padStart(2, '0');
}

/** Running clock: mm:ss below an hour, h:mm:ss above. */
function clock(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

/** Compact duration for lists and stats, e.g. "1h 04m" or "12m". */
function duration(ms) {
  const total = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  if (h > 0) return `${h}h ${pad(m)}m`;
  if (total < 60) return `${total}s`;
  return `${m}m`;
}

function timeOfDay(iso) {
  const d = new Date(iso);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function dayLabel(key) {
  const today = new Date();
  const yesterday = new Date();
  yesterday.setDate(today.getDate() - 1);
  const asKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

  if (key === asKey(today)) return 'Today';
  if (key === asKey(yesterday)) return 'Yesterday';

  const [y, m, d] = key.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
}

const toLocalInput = (iso) => {
  const d = new Date(iso);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

const fromLocalInput = (value) => (value ? new Date(value).toISOString() : null);

/**
 * Whole minutes between two datetime-local values, or '' if either is missing.
 * The inputs themselves only carry minute precision, so rounding here loses
 * nothing that the form was keeping anyway.
 */
function minutesBetween(startValue, endValue) {
  if (!startValue || !endValue) return '';
  const ms = new Date(endValue).getTime() - new Date(startValue).getTime();
  return ms > 0 ? String(Math.round(ms / 60000)) : '';
}

/** The datetime-local value `minutes` after `startValue`. */
function endFromDuration(startValue, minutes) {
  const count = Number(minutes);
  if (!startValue || minutes === '' || !Number.isFinite(count) || count <= 0) return '';
  return toLocalInput(new Date(new Date(startValue).getTime() + count * 60000).toISOString());
}

let toastTimer;
function toast(message) {
  const el = $('#toast');
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.hidden = true;
  }, 3000);
}

/* ------------------------------------------------------------------ state */

const state = {
  view: 'timer',
  data: null,
  history: [],
  historyOffset: 0,
  weights: [],
  chartFeeds: [],
  editing: null,
  editingWeight: null,
  /** Side chosen on the idle screen, before pressing Start. */
  selectedSide: null,
};

const HISTORY_PAGE = 50;

/* ------------------------------------------------------------- wake lock */

let wakeLock = null;

async function updateWakeLock(shouldHold) {
  if (!('wakeLock' in navigator)) return;
  try {
    if (shouldHold && !wakeLock) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => {
        wakeLock = null;
      });
    } else if (!shouldHold && wakeLock) {
      await wakeLock.release();
      wakeLock = null;
    }
  } catch {
    // Denied or unsupported - the timer still runs server-side, so this is cosmetic.
  }
}

/* --------------------------------------------------------------- fetching */

async function refreshState() {
  try {
    const data = await api('/api/state');
    clockSkew = new Date(data.server_time).getTime() - Date.now();
    state.data = data;
    $('#connection').hidden = true;
    render();
  } catch (err) {
    $('#connection').hidden = false;
    console.error(err);
  }
}

async function loadHistory({ reset = false } = {}) {
  if (reset) {
    state.history = [];
    state.historyOffset = 0;
  }
  const { feeds } = await api(`/api/feeds?limit=${HISTORY_PAGE}&offset=${state.historyOffset}`);
  state.history = state.history.concat(feeds);
  state.historyOffset += feeds.length;
  $('#load-more').hidden = feeds.length < HISTORY_PAGE;
  renderHistory();
}

async function loadWeights() {
  const { weights } = await api('/api/weights');
  state.weights = weights;
  renderWeights();
  Charts.mount($('#chart-weight'), () => Charts.weight($('#chart-weight'), state.weights));
}

const CHART_DAYS = 14;

/**
 * The charts cover a fixed window, independent of how far the paginated
 * history list has been scrolled, so they never change shape as you load more.
 */
async function loadChartFeeds() {
  const from = new Date();
  from.setHours(0, 0, 0, 0);
  from.setDate(from.getDate() - (CHART_DAYS - 1));

  const { feeds } = await api(`/api/feeds?from=${encodeURIComponent(from.toISOString())}&limit=2000`);
  state.chartFeeds = feeds;

  Charts.mount($('#chart-last-day'), () => Charts.lastDay($('#chart-last-day'), state.chartFeeds));
  Charts.mount($('#chart-rhythm'), () => Charts.rhythm($('#chart-rhythm'), state.chartFeeds, CHART_DAYS));
  Charts.mount($('#chart-daily'), () => Charts.dailyTotals($('#chart-daily'), state.chartFeeds, CHART_DAYS));
}

/* ---------------------------------------------------------------- render */

function render() {
  const data = state.data;
  if (!data) return;

  if (!data.baby_name) {
    $('#setup').hidden = false;
    $('#app').hidden = true;
    return;
  }

  $('#setup').hidden = true;
  $('#app').hidden = false;
  $('#baby-name').textContent = data.baby_name;

  const running = data.running_feed;
  $('#idle-panel').hidden = Boolean(running);
  $('#running-panel').hidden = !running;
  // Only hold the screen awake while actually nursing - not through a pause.
  updateWakeLock(Boolean(running) && !running.is_paused);

  if (running) {
    const side = running.current_side;
    $('#running-panel').classList.toggle('paused', running.is_paused);
    $('#running-label').innerHTML = running.is_paused
      ? `Paused on <strong id="current-side">${SIDE_NAME[side]}</strong>`
      : `Nursing on <strong id="current-side">${SIDE_NAME[side]}</strong>`;
    $('#pause').textContent = running.is_paused ? 'Resume' : 'Pause';
    $('#switch').textContent = `Switch to ${SIDE_NAME[side === 'L' ? 'R' : 'L']}`;
  } else {
    $('#since-last').textContent =
      data.since_last_feed_start_ms === null
        ? 'No feeds recorded yet'
        : `Last feed started ${duration(data.since_last_feed_start_ms)} ago`;

    $('#next-hint').textContent = data.last_side
      ? `Last time on the ${SIDE_NAME[data.last_side].toLowerCase()} — next is the ${SIDE_NAME[data.next_side].toLowerCase()}.`
      : 'Choose a side to begin.';

    // Pre-select the side she is due on, but leave it changeable.
    if (state.selectedSide === null) state.selectedSide = data.next_side || 'L';

    $$('.side-btn[data-side]').forEach((btn) => {
      btn.setAttribute('aria-pressed', String(btn.dataset.side === state.selectedSide));
    });
    $$('.side-badge').forEach((badge) => {
      badge.hidden = badge.dataset.badge !== data.last_side;
    });
    $('#start').disabled = !state.selectedSide;
  }

  const today = data.today;
  $('#today').innerHTML = `
    <div class="stat"><b>${today.feeds}</b><span>feeds today</span></div>
    <div class="stat"><b>${duration(today.total_ms)}</b><span>total</span></div>
    <div class="stat"><b>${duration(today.left_ms)} / ${duration(today.right_ms)}</b><span>left / right</span></div>`;

  tick();
}

/**
 * Repaints only the live numbers, so the running timer never stutters.
 * The headline number is nursing time - an open pause simply has no open
 * segment to accumulate, so the clock freezes on its own.
 */
function tick() {
  const running = state.data && state.data.running_feed;
  if (!running || $('#running-panel').hidden) return;

  const totals = { L: 0, R: 0 };
  for (const seg of running.segments) {
    const end = seg.ended_at ? new Date(seg.ended_at).getTime() : serverNow();
    totals[seg.side] += Math.max(0, end - new Date(seg.started_at).getTime());
  }

  $('#elapsed').textContent = clock(totals.L + totals.R);
  $('#split').textContent = `Left ${duration(totals.L)} · Right ${duration(totals.R)}`;
}

function segmentChips(feed) {
  return feed.segments
    .map(
      (s) =>
        `<span class="chip ${s.is_running ? 'running' : s.side}">${SIDE_NAME[s.side]} ${
          s.is_running ? '· running' : duration(s.duration_ms)
        }</span>`
    )
    .join('');
}

function renderHistory() {
  const container = $('#history-list');

  if (state.history.length === 0) {
    container.innerHTML = '<p class="empty">No feeds recorded yet.</p>';
    return;
  }

  const days = new Map();
  for (const feed of state.history) {
    if (!days.has(feed.day)) days.set(feed.day, []);
    days.get(feed.day).push(feed);
  }

  container.innerHTML = Array.from(days.entries())
    .map(([day, feeds]) => {
      const totalMs = feeds.reduce((sum, f) => sum + f.active_ms, 0);
      const leftMs = feeds.reduce((sum, f) => sum + f.totals_ms.L, 0);
      const rightMs = feeds.reduce((sum, f) => sum + f.totals_ms.R, 0);

      const rows = feeds
        .map(
          (feed) => `
          <div class="feed" data-feed="${feed.id}">
            <span class="feed-time">${timeOfDay(feed.started_at)}</span>
            <span class="feed-sides">${segmentChips(feed)}</span>
            <span class="feed-duration">${feed.is_running ? '…' : duration(feed.active_ms)}</span>
            <button class="icon-btn" data-edit="${feed.id}" type="button">Edit</button>
            ${feed.note ? `<span class="feed-note">${escapeHtml(feed.note)}</span>` : ''}
          </div>`
        )
        .join('');

      return `
        <div class="day">
          <div class="day-head">
            <h3>${dayLabel(day)}</h3>
            <small>${feeds.length} feeds · ${duration(totalMs)} · L ${duration(leftMs)} / R ${duration(rightMs)}</small>
          </div>
          ${rows}
        </div>`;
    })
    .join('');
}

function renderWeights() {
  const container = $('#weight-list');

  if (state.weights.length === 0) {
    container.innerHTML = '<p class="empty">No measurements yet.</p>';
    return;
  }

  // Oldest-to-newest deltas, rendered newest first.
  const ascending = state.weights.slice().reverse();
  const deltas = new Map();
  ascending.forEach((w, i) => {
    if (i > 0) deltas.set(w.id, w.grams - ascending[i - 1].grams);
  });

  container.innerHTML = state.weights
    .map((w) => {
      const delta = deltas.get(w.id);
      const deltaHtml =
        delta === undefined
          ? ''
          : `<span class="delta ${delta >= 0 ? 'up' : 'down'}">${delta >= 0 ? '+' : ''}${delta} g</span>`;
      const when = new Date(w.measured_at).toLocaleDateString(undefined, {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
      });
      return `
        <div class="weight-row">
          <span class="weight-value">${(w.grams / 1000).toFixed(3)} kg</span>
          <span class="weight-meta">${when} ${deltaHtml}${w.note ? ` · ${escapeHtml(w.note)}` : ''}</span>
          <button class="icon-btn" data-weight-edit="${w.id}" type="button">Edit</button>
        </div>`;
    })
    .join('');
}

function escapeHtml(text) {
  return String(text).replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]
  );
}

/* ----------------------------------------------------------- edit dialog */

function openEdit(feedId) {
  const feed = state.history.find((f) => f.id === feedId) || (state.data && state.data.running_feed);
  if (!feed || feed.id !== feedId) {
    toast('That feed is no longer available');
    return;
  }

  state.editing = feed;
  const form = $('#edit-form');
  form.started_at.value = toLocalInput(feed.started_at);
  form.ended_at.value = feed.ended_at ? toLocalInput(feed.ended_at) : '';
  form.duration_min.value = minutesBetween(form.started_at.value, form.ended_at.value);
  form.note.value = feed.note || '';
  $('#edit-end-row').hidden = false;

  // Duration means start-to-end. If the feed was paused those differ, so say
  // what the nursing time was rather than letting the number quietly mislead.
  const paused = feed.duration_ms - feed.active_ms;
  $('#edit-duration-hint').textContent =
    paused > 30000
      ? `Duration is start to end. ${duration(paused)} of that was paused — nursing time was ${duration(feed.active_ms)}.`
      : 'Type a duration to set the end time from the start.';

  $('#edit-segments').innerHTML = feed.segments
    .map(
      (s) => `
      <div class="segment-edit">
        <span>${timeOfDay(s.started_at)}</span>
        <span>${SIDE_NAME[s.side]} · ${s.is_running ? 'running' : duration(s.duration_ms)}</span>
        <button class="icon-btn" data-flip="${s.id}" type="button">Flip side</button>
      </div>`
    )
    .join('');

  $('#edit').hidden = false;
}

function closeEdit() {
  $('#edit').hidden = true;
  state.editing = null;
}

/** Grams are easy to fat-finger, so echo the value back in the unit she reads. */
function showKg(input, target) {
  const grams = Number(input.value);
  target.textContent = Number.isFinite(grams) && grams > 0 ? `= ${(grams / 1000).toFixed(3)} kg` : '';
}

function openWeightEdit(weightId) {
  const weight = state.weights.find((w) => w.id === weightId);
  if (!weight) {
    toast('That measurement is no longer available');
    return;
  }

  state.editingWeight = weight;
  const form = $('#weight-edit-form');
  form.measured_at.value = toLocalInput(weight.measured_at);
  form.grams.value = weight.grams;
  form.note.value = weight.note || '';
  showKg(form.grams, $('#weight-edit-kg'));

  $('#weight-edit').hidden = false;
}

function closeWeightEdit() {
  $('#weight-edit').hidden = true;
  state.editingWeight = null;
}

async function afterMutation() {
  await Promise.all([refreshState(), loadHistory({ reset: true }), loadChartFeeds()]);
}

/* ----------------------------------------------------------------- wiring */

function bind() {
  // Tabs
  $$('.tab').forEach((tab) => {
    tab.addEventListener('click', async () => {
      state.view = tab.dataset.view;
      $$('.tab').forEach((t) => t.classList.toggle('active', t === tab));
      $$('.view').forEach((v) => {
        v.hidden = v.id !== `view-${state.view}`;
      });

      Charts.hideTip();
      if (state.view === 'history') {
        await Promise.all([loadHistory({ reset: true }), loadChartFeeds()]).catch((e) => toast(e.message));
      }
      if (state.view === 'weight') await loadWeights().catch((e) => toast(e.message));
    });
  });

  // Pick a side - this only selects, it does not start the clock.
  $$('.side-btn[data-side]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.selectedSide = btn.dataset.side;
      render();
    });
  });

  /** Runs a POST against the running feed and refreshes. */
  async function onRunningFeed(path, body, done) {
    const feed = state.data && state.data.running_feed;
    if (!feed) return;
    try {
      await api(`/api/feeds/${feed.id}/${path}`, { method: 'POST', body: body || {} });
      await refreshState();
      if (done) toast(done);
    } catch (err) {
      toast(err.message);
      await refreshState();
    }
  }

  $('#start').addEventListener('click', async () => {
    if (!state.selectedSide) return;
    try {
      await api('/api/feeds', { method: 'POST', body: { side: state.selectedSide } });
      await refreshState();
    } catch (err) {
      toast(err.message);
      await refreshState();
    }
  });

  $('#pause').addEventListener('click', () => {
    const feed = state.data && state.data.running_feed;
    if (!feed) return;
    return feed.is_paused ? onRunningFeed('resume', {}) : onRunningFeed('pause', {});
  });

  $('#switch').addEventListener('click', () => {
    const feed = state.data && state.data.running_feed;
    if (!feed) return;
    return onRunningFeed('switch', { side: feed.current_side === 'L' ? 'R' : 'L' });
  });

  $('#stop').addEventListener('click', async () => {
    await onRunningFeed('stop', {}, 'Feed saved');
    // Offer the other side next time round.
    state.selectedSide = state.data ? state.data.next_side : null;
    render();
  });

  // Setup + rename
  $('#setup-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const name = event.target.baby_name.value;
    try {
      await api('/api/settings', { method: 'PUT', body: { baby_name: name } });
      await refreshState();
    } catch (err) {
      toast(err.message);
    }
  });

  $('#rename').addEventListener('click', async () => {
    const name = prompt("Baby's name", state.data.baby_name);
    if (!name) return;
    try {
      await api('/api/settings', { method: 'PUT', body: { baby_name: name } });
      await refreshState();
    } catch (err) {
      toast(err.message);
    }
  });

  // History interactions
  $('#history-list').addEventListener('click', (event) => {
    const editId = event.target.dataset.edit;
    if (editId) openEdit(Number(editId));
  });

  $('#load-more').addEventListener('click', () => loadHistory().catch((e) => toast(e.message)));

  // Edit dialog
  $('#edit').addEventListener('click', (event) => {
    if (event.target.id === 'edit' || event.target.hasAttribute('data-close')) closeEdit();
  });

  $('#edit-segments').addEventListener('click', async (event) => {
    const id = event.target.dataset.flip;
    if (!id || !state.editing) return;
    const segment = state.editing.segments.find((s) => s.id === Number(id));
    if (!segment) return;
    const feedId = state.editing.id;
    try {
      await api(`/api/feed-segments/${id}`, {
        method: 'PATCH',
        body: { side: segment.side === 'L' ? 'R' : 'L' },
      });
      await afterMutation();
      if (state.history.some((f) => f.id === feedId)) openEdit(feedId);
    } catch (err) {
      toast(err.message);
    }
  });

  // Start and end stay the source of truth; duration is derived from them,
  // except while she is typing into it, when it drives the end instead.
  const editForm = $('#edit-form');

  const refreshDuration = () => {
    editForm.duration_min.value = minutesBetween(editForm.started_at.value, editForm.ended_at.value);
  };

  editForm.started_at.addEventListener('input', refreshDuration);
  editForm.ended_at.addEventListener('input', refreshDuration);

  editForm.duration_min.addEventListener('input', () => {
    const end = endFromDuration(editForm.started_at.value, editForm.duration_min.value);
    if (end) editForm.ended_at.value = end;
  });

  $('#edit-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!state.editing) return closeEdit();

    const form = event.target;
    const body = {
      started_at: fromLocalInput(form.started_at.value),
      note: form.note.value || null,
    };
    if (form.ended_at.value) body.ended_at = fromLocalInput(form.ended_at.value);

    try {
      await api(`/api/feeds/${state.editing.id}`, { method: 'PATCH', body });
      closeEdit();
      await afterMutation();
      toast('Feed updated');
    } catch (err) {
      toast(err.message);
    }
  });

  $('#edit-delete').addEventListener('click', async () => {
    if (!state.editing) return closeEdit();
    if (!confirm('Delete this feed?')) return;
    try {
      await api(`/api/feeds/${state.editing.id}`, { method: 'DELETE' });
      closeEdit();
      await afterMutation();
      toast('Feed deleted');
    } catch (err) {
      toast(err.message);
    }
  });

  // Weight
  const weightAddForm = $('#weight-form');
  weightAddForm.grams.addEventListener('input', () => showKg(weightAddForm.grams, $('#weight-add-kg')));

  weightAddForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = event.target;
    try {
      await api('/api/weights', {
        method: 'POST',
        body: {
          measured_at: fromLocalInput(form.measured_at.value),
          grams: Number(form.grams.value),
          note: form.note.value || null,
        },
      });
      form.grams.value = '';
      form.note.value = '';
      $('#weight-add-kg').textContent = '';
      await loadWeights();
      toast('Measurement saved');
    } catch (err) {
      toast(err.message);
    }
  });

  $('#weight-list').addEventListener('click', (event) => {
    const id = event.target.dataset.weightEdit;
    if (id) openWeightEdit(Number(id));
  });

  $('#weight-edit').addEventListener('click', (event) => {
    if (event.target.id === 'weight-edit' || event.target.hasAttribute('data-close')) closeWeightEdit();
  });

  const weightEditForm = $('#weight-edit-form');
  weightEditForm.grams.addEventListener('input', () => showKg(weightEditForm.grams, $('#weight-edit-kg')));

  weightEditForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!state.editingWeight) return closeWeightEdit();

    const form = event.target;
    try {
      await api(`/api/weights/${state.editingWeight.id}`, {
        method: 'PATCH',
        body: {
          measured_at: fromLocalInput(form.measured_at.value),
          grams: Number(form.grams.value),
          note: form.note.value || null,
        },
      });
      closeWeightEdit();
      await loadWeights();
      toast('Measurement updated');
    } catch (err) {
      toast(err.message);
    }
  });

  $('#weight-edit-delete').addEventListener('click', async () => {
    if (!state.editingWeight) return closeWeightEdit();
    if (!confirm('Delete this measurement?')) return;
    try {
      await api(`/api/weights/${state.editingWeight.id}`, { method: 'DELETE' });
      closeWeightEdit();
      await loadWeights();
      toast('Measurement deleted');
    } catch (err) {
      toast(err.message);
    }
  });

  // Re-sync whenever the phone comes back from sleep or another device changed something.
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      refreshState();
      updateWakeLock(Boolean(state.data && state.data.running_feed));
    }
  });
}

/* -------------------------------------------------------------- bootstrap */

/**
 * Every panel in this app is toggled with the `hidden` attribute, which relies
 * on the UA rule `[hidden] { display: none }` - the weakest rule there is, so
 * any class that sets `display` beats it. styles.css pins this properly, but a
 * stale cached stylesheet would silently show every panel at once, so inject
 * the rule from here too. Cheap, and it makes the failure impossible.
 */
function ensureHiddenRule() {
  const style = document.createElement('style');
  style.textContent = '[hidden] { display: none !important; }';
  document.head.appendChild(style);
}

async function main() {
  ensureHiddenRule();
  bind();
  $('#weight-form').measured_at.value = toLocalInput(new Date().toISOString());
  await refreshState();

  setInterval(tick, 500);
  setInterval(() => {
    if (!document.hidden) refreshState();
  }, 5000);
}

main();
