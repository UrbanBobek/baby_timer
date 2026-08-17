'use strict';

/**
 * Charts, drawn as inline SVG. No libraries, no build step - same as the rest
 * of the app.
 *
 * Series colours are the documented dark-mode categorical slots 1 and 2,
 * validated against this app's card surface (#1b1f29): lightness band, chroma
 * floor, CVD separation (worst all-pairs dE 26.8 protan), normal-vision floor
 * and >= 3:1 contrast all pass. Left is always slot 1 and Right always slot 2 -
 * identity never follows rank, so a quiet day cannot repaint the sides.
 */
(function (global) {
  const C = {
    left: '#3987e5',
    right: '#d95926',
    surface: '#1b1f29',
    grid: '#2f3546',
    axis: '#3d4457',
    muted: '#99a0b0',
    text: '#e7e9ee',
  };

  const SIDE_COLOR = { L: C.left, R: C.right };
  const SIDE_NAME = { L: 'Left', R: 'Right' };
  const DAY_MS = 86400000;

  const esc = (s) =>
    String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

  const pad = (n) => String(n).padStart(2, '0');

  function minutesLabel(ms) {
    const m = Math.round(ms / 60000);
    if (m < 60) return `${m}m`;
    return `${Math.floor(m / 60)}h ${pad(m % 60)}m`;
  }

  /** Local midnight for the day an instant falls on. */
  function midnight(date) {
    const d = new Date(date);
    d.setHours(0, 0, 0, 0);
    return d;
  }

  const dayKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

  // Minutes are base 60, so the usual 1/2/5 x 10^n ladder produces ticks like
  // "1.67h". These are the steps that read as clock time.
  const MINUTE_STEPS = [5, 10, 15, 30, 60, 120, 180, 240, 360, 720, 1440];
  const GRAM_STEPS = [50, 100, 200, 250, 500, 1000, 2000, 5000];

  const pickStep = (span, steps, target) => steps.find((s) => span / s <= target) || steps[steps.length - 1];

  /** Ticks from zero up to and including a round value at or above `max`. */
  function axisTicks(max, steps, target = 3) {
    if (!(max > 0)) return [0];
    const step = pickStep(max, steps, target);
    const ticks = [];
    for (let v = 0; v <= Math.ceil(max / step) * step + 1e-6; v += step) ticks.push(v);
    return ticks;
  }

  /** Round ticks landing inside [lo, hi] - used where zero is far off-scale. */
  function rangeTicks(lo, hi, steps, target = 3) {
    const step = pickStep(hi - lo, steps, target);
    const ticks = [];
    for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-6; v += step) ticks.push(v);
    return ticks;
  }

  /** 45 -> "45m", 120 -> "2h", 150 -> "2h30". */
  function minuteTick(m) {
    if (m < 60) return `${m}m`;
    const h = Math.floor(m / 60);
    const rest = Math.round(m % 60);
    return rest === 0 ? `${h}h` : `${h}h${pad(rest)}`;
  }

  /** A bar whose data-end is rounded and whose baseline end stays square. */
  function barPath(x, y, w, h, r, roundTop) {
    const radius = Math.max(0, Math.min(r, h, w / 2));
    if (!roundTop || radius === 0) return `M${x} ${y}h${w}v${h}h${-w}Z`;
    return `M${x} ${y + radius}a${radius} ${radius} 0 0 1 ${radius} ${-radius}h${w - 2 * radius}a${radius} ${radius} 0 0 1 ${radius} ${radius}v${h - radius}h${-w}Z`;
  }

  /* ------------------------------------------------------------- tooltip */

  let tip;

  function tipEl() {
    if (!tip) {
      tip = document.createElement('div');
      tip.className = 'chart-tip';
      tip.hidden = true;
      document.body.appendChild(tip);
    }
    return tip;
  }

  function showTip(html, x, y) {
    const el = tipEl();
    el.innerHTML = html;
    el.hidden = false;
    const box = el.getBoundingClientRect();
    const left = Math.min(Math.max(8, x - box.width / 2), window.innerWidth - box.width - 8);
    el.style.left = `${left}px`;
    el.style.top = `${Math.max(8, y - box.height - 12)}px`;
  }

  function hideTip() {
    if (tip) tip.hidden = true;
  }

  /**
   * Hover for marks carrying `data-tip`. The hit target is a separate, larger
   * transparent shape, so a 3px sliver of a feed is still easy to hit.
   */
  function bindMarkTips(svg) {
    const over = (event) => {
      const target = event.target.closest('[data-tip]');
      if (!target) return hideTip();
      const box = target.getBoundingClientRect();
      showTip(target.dataset.tip, box.left + box.width / 2, box.top);
    };
    svg.addEventListener('pointermove', over);
    svg.addEventListener('pointerdown', over);
    svg.addEventListener('pointerleave', hideTip);
  }

  const legend = (items) =>
    `<div class="chart-legend">${items
      .map((i) => `<span class="key"><i style="background:${i.color}"></i>${esc(i.label)}</span>`)
      .join('')}</div>`;

  const empty = (message) => `<p class="chart-empty">${esc(message)}</p>`;

  /* -------------------------------------------------- 1. the last 24 hours */

  /**
   * Every feed of the last 24 hours as its own bar: placed at the time it
   * happened, as tall as the nursing time it took, and split into its segments
   * in the order they were nursed. The rhythm chart below answers "when",
   * coarsely, across two weeks; this one answers "how did the day actually go",
   * and here the gaps between the bars carry as much information as the bars.
   *
   * The window is rolling rather than the calendar day on purpose - at 4am the
   * feeds that matter are the ones behind you, not the two since midnight.
   *
   * Bar width is the feed's real wall-clock footprint, so a feed with a long
   * pause reads as wide and short. It carries a floor, because a 20 minute feed
   * on a 24 hour axis is four pixels; duration is meant to be read off the
   * height, against the axis.
   */
  function lastDay(container, feeds, hours = 24) {
    const width = container.clientWidth;
    if (!width) return;

    const now = Date.now();
    const from = now - hours * 3600000;
    const span = now - from;

    const items = feeds
      .map((feed) => ({
        feed,
        start: new Date(feed.started_at).getTime(),
        end: feed.ended_at ? new Date(feed.ended_at).getTime() : now,
      }))
      // A feed that started before the window but ran into it still belongs.
      .filter((it) => it.end > from)
      .sort((a, b) => a.start - b.start);

    if (items.length === 0) {
      container.innerHTML = empty(`No feeds in the last ${hours} hours.`);
      return;
    }

    const maxMs = Math.max(...items.map((it) => it.feed.active_ms), 60000);
    const ticks = axisTicks(maxMs / 60000, MINUTE_STEPS);
    const top = ticks[ticks.length - 1] * 60000;

    const padTop = 8;
    const gutter = 34;
    const padRight = 6;
    const plotH = 128;
    const axisH = 18;
    const height = padTop + plotH + axisH;
    const plotW = width - gutter - padRight;
    const baseY = padTop + plotH;

    const x = (t) => gutter + ((t - from) / span) * plotW;
    const y = (ms) => baseY - (ms / top) * plotH;

    // Geometry once, so the marks and their hit targets cannot drift apart.
    for (const item of items) {
      const x0 = Math.max(gutter, x(item.start));
      const x1 = Math.min(width - padRight, x(item.end));
      item.w = Math.max(5, x1 - x0);
      item.x = Math.min(x0, width - padRight - item.w);
    }

    let svg = '';

    for (const tick of ticks) {
      const py = y(tick * 60000);
      svg += `<line x1="${gutter}" y1="${py}" x2="${width - padRight}" y2="${py}" stroke="${C.grid}" stroke-width="1" />`;
      svg += `<text x="${gutter - 6}" y="${py + 3}" fill="${C.muted}" font-size="10" text-anchor="end">${minuteTick(tick)}</text>`;
    }

    // Hour gridlines every three hours, labelled every six so a phone-width
    // axis stays readable. Stepping in milliseconds keeps a DST change honest.
    for (let t = Math.ceil(from / 3600000) * 3600000; t <= now; t += 3600000) {
      const d = new Date(t);
      if (d.getHours() % 3 !== 0) continue;

      const px = x(t);
      svg += `<line x1="${px.toFixed(1)}" y1="${padTop}" x2="${px.toFixed(1)}" y2="${baseY}" stroke="${C.grid}" stroke-width="1" />`;

      const roomForLabel = px > gutter + 14 && px < width - padRight - 14;
      if (d.getHours() % 6 === 0 && roomForLabel) {
        svg += `<text x="${px.toFixed(1)}" y="${height - 5}" fill="${C.muted}" font-size="10" text-anchor="middle">${pad(d.getHours())}:${pad(d.getMinutes())}</text>`;
      }
    }

    for (const item of items) {
      // Chronological order, bottom up: the first side nursed sits on the
      // baseline, so the stack reads the way the feed actually went.
      const drawn = item.feed.segments.filter((s) => s.duration_ms > 0);
      let cursor = baseY;

      drawn.forEach((seg, i) => {
        const isLast = i === drawn.length - 1;
        const gap = isLast ? 0 : 1;
        const h = Math.max(1.5, (seg.duration_ms / top) * plotH - gap);
        cursor -= h;
        svg += `<path d="${barPath(item.x, cursor, item.w, h, 3, isLast)}" fill="${SIDE_COLOR[seg.side]}" />`;
        cursor -= gap;
      });
    }

    svg += `<line x1="${gutter}" y1="${baseY}" x2="${width - padRight}" y2="${baseY}" stroke="${C.axis}" stroke-width="1" />`;

    // Hit targets last, so they sit above every mark.
    for (const item of items) {
      const start = new Date(item.start);
      const sides = item.feed.segments
        .map((s) => `${SIDE_NAME[s.side]} ${s.is_running ? 'running' : minutesLabel(s.duration_ms)}`)
        .join(' · ');
      const tipHtml = `<b>${pad(start.getHours())}:${pad(start.getMinutes())}</b> · ${
        item.feed.is_running ? 'running' : minutesLabel(item.feed.active_ms)
      }<br>${sides}`;

      svg += `<rect x="${(item.x - 6).toFixed(1)}" y="${padTop}" width="${(item.w + 12).toFixed(1)}" height="${plotH}" fill="transparent" data-tip="${esc(tipHtml)}" />`;
    }

    const totalMs = items.reduce((sum, it) => sum + it.feed.active_ms, 0);
    let longestGap = 0;
    for (let i = 1; i < items.length; i++) {
      longestGap = Math.max(longestGap, items[i].start - items[i - 1].end);
    }

    container.innerHTML =
      legend([
        { label: 'Left', color: C.left },
        { label: 'Right', color: C.right },
      ]) +
      `<svg viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="Every feed of the last ${hours} hours, by time of day and nursing minutes">${svg}</svg>` +
      `<p class="chart-caption">${items.length} feed${items.length === 1 ? '' : 's'} · ${minutesLabel(totalMs)} nursing${
        longestGap > 0 ? ` · longest gap ${minutesLabel(longestGap)}` : ''
      }</p>`;

    bindMarkTips(container.querySelector('svg'));
  }

  /* --------------------------------------------------- 2. feeding rhythm */

  /**
   * One row per day, feeds laid out across a 24 hour axis. Answers "when does
   * she feed, and are the nights consolidating" - the question a daily total
   * cannot answer. Segments crossing midnight are split across both rows.
   */
  function rhythm(container, feeds, days = 14) {
    const width = container.clientWidth;
    if (!width) return;

    if (feeds.length === 0) {
      container.innerHTML = empty('No feeds yet — the daily rhythm shows up here after a day or two.');
      return;
    }

    const rowH = 20;
    const markH = 11;
    const gutter = 42;
    const padRight = 10;
    const padTop = 6;
    const axisH = 18;
    const height = padTop + days * rowH + axisH;
    const plotW = width - gutter - padRight;

    const today = midnight(new Date());
    const rows = [];
    for (let i = 0; i < days; i++) {
      const date = new Date(today.getTime() - i * DAY_MS);
      rows.push({ key: dayKey(date), date, start: date.getTime(), marks: [] });
    }
    const byKey = new Map(rows.map((r) => [r.key, r]));

    // Place every nursing segment, splitting it at local midnight if needed.
    for (const feed of feeds) {
      for (const seg of feed.segments) {
        let from = new Date(seg.started_at).getTime();
        const to = seg.ended_at ? new Date(seg.ended_at).getTime() : Date.now();

        while (from < to) {
          const row = byKey.get(dayKey(new Date(from)));
          const dayEnd = midnight(new Date(from)).getTime() + DAY_MS;
          const chunkEnd = Math.min(to, dayEnd);
          if (row) {
            row.marks.push({
              side: seg.side,
              from: from - row.start,
              to: chunkEnd - row.start,
              feed,
              seg,
            });
          }
          from = chunkEnd;
        }
      }
    }

    const x = (ms) => gutter + (ms / DAY_MS) * plotW;

    let svg = '';

    // Recessive hairline grid every six hours.
    for (const hour of [0, 6, 12, 18, 24]) {
      const px = x(hour * 3600000);
      svg += `<line x1="${px}" y1="${padTop}" x2="${px}" y2="${padTop + days * rowH}" stroke="${C.grid}" stroke-width="1" />`;
      svg += `<text x="${px}" y="${height - 5}" fill="${C.muted}" font-size="10" text-anchor="${hour === 0 ? 'start' : hour === 24 ? 'end' : 'middle'}">${pad(hour)}:00</text>`;
    }

    rows.forEach((row, i) => {
      const y = padTop + i * rowH;
      const label =
        i === 0 ? 'Today' : i === 1 ? 'Yest.' : row.date.toLocaleDateString(undefined, { weekday: 'short' });
      svg += `<text x="0" y="${y + markH + 2}" fill="${C.muted}" font-size="10">${esc(label)}</text>`;

      for (const mark of row.marks) {
        const x1 = x(mark.from);
        const w = Math.max(2.5, x(mark.to) - x1);
        svg += `<rect x="${x1.toFixed(1)}" y="${y + 4}" width="${w.toFixed(1)}" height="${markH}" rx="2" fill="${SIDE_COLOR[mark.side]}" />`;
      }
    });

    // Hit targets last, so they sit above every mark.
    rows.forEach((row, i) => {
      const y = padTop + i * rowH;
      for (const mark of row.marks) {
        const x1 = x(mark.from);
        const w = Math.max(2.5, x(mark.to) - x1);
        const start = new Date(mark.seg.started_at);
        const tipHtml = `<b>${pad(start.getHours())}:${pad(start.getMinutes())}</b> ${SIDE_NAME[mark.side]}<br>${minutesLabel(mark.seg.duration_ms)}`;
        svg += `<rect x="${(x1 - 6).toFixed(1)}" y="${y}" width="${(w + 12).toFixed(1)}" height="${rowH}" fill="transparent" data-tip="${esc(tipHtml)}" />`;
      }
    });

    container.innerHTML =
      legend([
        { label: 'Left', color: C.left },
        { label: 'Right', color: C.right },
      ]) +
      `<svg viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="Feeds by time of day over the last ${days} days">${svg}</svg>`;

    bindMarkTips(container.querySelector('svg'));
  }

  /* ---------------------------------------------- 3. daily nursing totals */

  /** Stacked columns: how much nursing each day, and how it split by side. */
  function dailyTotals(container, feeds, days = 14) {
    const width = container.clientWidth;
    if (!width) return;

    if (feeds.length === 0) {
      container.innerHTML = empty('No feeds yet.');
      return;
    }

    const today = midnight(new Date());
    const buckets = [];
    for (let i = days - 1; i >= 0; i--) {
      const date = new Date(today.getTime() - i * DAY_MS);
      buckets.push({ key: dayKey(date), date, L: 0, R: 0, feeds: 0 });
    }
    const byKey = new Map(buckets.map((b) => [b.key, b]));

    for (const feed of feeds) {
      const bucket = byKey.get(feed.day);
      if (!bucket) continue;
      bucket.feeds += 1;
      bucket.L += feed.totals_ms.L;
      bucket.R += feed.totals_ms.R;
    }

    const maxMs = Math.max(...buckets.map((b) => b.L + b.R), 60000);
    // The scale top is the highest tick, so the axis always labels its own top
    // and no bar can run past the last gridline.
    const ticks = axisTicks(maxMs / 60000, MINUTE_STEPS);
    const top = ticks[ticks.length - 1] * 60000;

    const padTop = 8;
    const gutter = 34;
    const padRight = 6;
    const plotH = 128;
    const axisH = 18;
    const height = padTop + plotH + axisH;
    const plotW = width - gutter - padRight;

    const band = plotW / buckets.length;
    const barW = Math.min(24, band * 0.62);
    const y = (ms) => padTop + plotH - (ms / top) * plotH;

    let svg = '';

    for (const tick of ticks) {
      const py = y(tick * 60000);
      svg += `<line x1="${gutter}" y1="${py}" x2="${width - padRight}" y2="${py}" stroke="${C.grid}" stroke-width="1" />`;
      svg += `<text x="${gutter - 6}" y="${py + 3}" fill="${C.muted}" font-size="10" text-anchor="end">${minuteTick(tick)}</text>`;
    }

    buckets.forEach((bucket, i) => {
      const cx = gutter + band * (i + 0.5);
      const x0 = cx - barW / 2;
      const total = bucket.L + bucket.R;

      if (total > 0) {
        const gap = bucket.L > 0 && bucket.R > 0 ? 2 : 0;
        const leftH = (bucket.L / top) * plotH;
        const rightH = Math.max(0, (bucket.R / top) * plotH - gap);
        const baseY = padTop + plotH;

        // Left sits on the baseline, Right stacks on top and carries the
        // rounded data-end. A 2px surface gap separates them - no strokes.
        if (bucket.L > 0) {
          svg += `<path d="${barPath(x0, baseY - leftH, barW, leftH, 4, bucket.R === 0)}" fill="${C.left}" />`;
        }
        if (bucket.R > 0) {
          svg += `<path d="${barPath(x0, baseY - leftH - gap - rightH, barW, rightH, 4, true)}" fill="${C.right}" />`;
        }
      }

      const label = bucket.date.toLocaleDateString(undefined, { day: 'numeric' });
      if (i % 2 === buckets.length % 2) {
        svg += `<text x="${cx}" y="${height - 5}" fill="${C.muted}" font-size="10" text-anchor="middle">${label}</text>`;
      }

      const tipHtml = `<b>${esc(bucket.date.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' }))}</b><br>${bucket.feeds} feeds · ${minutesLabel(total)}<br>Left ${minutesLabel(bucket.L)} · Right ${minutesLabel(bucket.R)}`;
      svg += `<rect x="${gutter + band * i}" y="${padTop}" width="${band}" height="${plotH}" fill="transparent" data-tip="${esc(tipHtml)}" />`;
    });

    svg += `<line x1="${gutter}" y1="${padTop + plotH}" x2="${width - padRight}" y2="${padTop + plotH}" stroke="${C.axis}" stroke-width="1" />`;

    container.innerHTML =
      legend([
        { label: 'Left', color: C.left },
        { label: 'Right', color: C.right },
      ]) +
      `<svg viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="Nursing minutes per day over the last ${days} days, split by side">${svg}</svg>`;

    bindMarkTips(container.querySelector('svg'));
  }

  /* ------------------------------------------------------- 4. weight curve */

  /**
   * Growth over time. One series, so no legend - the card title names it.
   * The x axis is real elapsed time, not measurement index, otherwise an
   * irregular weighing schedule would bend the curve.
   */
  function weight(container, weights) {
    const width = container.clientWidth;
    if (!width) return;

    if (weights.length < 2) {
      container.innerHTML = empty(
        weights.length === 0 ? 'No measurements yet.' : 'One measurement so far — the curve starts at two.'
      );
      return;
    }

    const points = weights
      .map((w) => ({ t: new Date(w.measured_at).getTime(), g: w.grams, raw: w }))
      .sort((a, b) => a.t - b.t);

    const t0 = points[0].t;
    const t1 = points[points.length - 1].t;
    const span = Math.max(1, t1 - t0);

    const minG = Math.min(...points.map((p) => p.g));
    const maxG = Math.max(...points.map((p) => p.g));
    const padG = Math.max(80, (maxG - minG) * 0.18);
    const lowG = Math.max(0, minG - padG);
    const highG = maxG + padG;

    const padTop = 12;
    const gutter = 40;
    const padRight = 46; // room for the endpoint label
    const plotH = 132;
    const axisH = 18;
    const height = padTop + plotH + axisH;
    const plotW = width - gutter - padRight;

    const x = (t) => gutter + ((t - t0) / span) * plotW;
    const y = (g) => padTop + plotH - ((g - lowG) / (highG - lowG)) * plotH;

    let svg = '';

    for (const grams of rangeTicks(lowG, highG, GRAM_STEPS)) {
      const py = y(grams);
      svg += `<line x1="${gutter}" y1="${py}" x2="${width - padRight}" y2="${py}" stroke="${C.grid}" stroke-width="1" />`;
      svg += `<text x="${gutter - 6}" y="${py + 3}" fill="${C.muted}" font-size="10" text-anchor="end">${(grams / 1000).toFixed(grams % 100 === 0 ? 1 : 2)}</text>`;
    }

    const line = points.map((p) => `${x(p.t).toFixed(1)} ${y(p.g).toFixed(1)}`).join('L');
    const baseline = padTop + plotH;

    svg += `<path d="M${line}L${x(t1).toFixed(1)} ${baseline}L${x(t0).toFixed(1)} ${baseline}Z" fill="${C.left}" fill-opacity="0.1" />`;
    svg += `<path d="M${line}" fill="none" stroke="${C.left}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />`;

    for (const p of points) {
      // A 2px surface ring keeps overlapping markers legible.
      svg += `<circle cx="${x(p.t).toFixed(1)}" cy="${y(p.g).toFixed(1)}" r="4" fill="${C.left}" stroke="${C.surface}" stroke-width="2" />`;
    }

    // Label the endpoint only - a number on every point is noise.
    const last = points[points.length - 1];
    svg += `<text x="${Math.min(x(last.t) + 10, width - 4)}" y="${y(last.g) + 4}" fill="${C.text}" font-size="12" font-weight="600">${(last.g / 1000).toFixed(2)} kg</text>`;

    const fmt = (t) => new Date(t).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
    svg += `<text x="${gutter}" y="${height - 5}" fill="${C.muted}" font-size="10">${esc(fmt(t0))}</text>`;
    svg += `<text x="${width - padRight}" y="${height - 5}" fill="${C.muted}" font-size="10" text-anchor="end">${esc(fmt(t1))}</text>`;

    // Crosshair + tooltip over the whole plot, snapping to the nearest point.
    svg += `<line class="crosshair" x1="0" y1="${padTop}" x2="0" y2="${baseline}" stroke="${C.axis}" stroke-width="1" opacity="0" />`;
    svg += `<rect class="hit" x="${gutter}" y="${padTop}" width="${plotW}" height="${plotH}" fill="transparent" />`;

    const gained = points[points.length - 1].g - points[0].g;
    const days = Math.max(1, Math.round(span / DAY_MS));
    container.innerHTML =
      `<svg viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="Weight over time in kilograms">${svg}</svg>` +
      `<p class="chart-caption">${gained >= 0 ? '+' : ''}${gained} g over ${days} day${days === 1 ? '' : 's'} · about ${Math.round((gained / days) * 7)} g per week</p>`;

    const svgEl = container.querySelector('svg');
    const crosshair = svgEl.querySelector('.crosshair');
    const hit = svgEl.querySelector('.hit');

    const move = (event) => {
      const box = svgEl.getBoundingClientRect();
      const px = ((event.clientX - box.left) / box.width) * width;
      let nearest = points[0];
      for (const p of points) if (Math.abs(x(p.t) - px) < Math.abs(x(nearest.t) - px)) nearest = p;

      crosshair.setAttribute('x1', x(nearest.t));
      crosshair.setAttribute('x2', x(nearest.t));
      crosshair.setAttribute('opacity', '1');

      const when = new Date(nearest.t).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
      const note = nearest.raw.note ? `<br>${esc(nearest.raw.note)}` : '';
      showTip(
        `<b>${(nearest.g / 1000).toFixed(3)} kg</b><br>${esc(when)}${note}`,
        box.left + (x(nearest.t) / width) * box.width,
        box.top + (y(nearest.g) / height) * box.height
      );
    };

    hit.addEventListener('pointermove', move);
    hit.addEventListener('pointerdown', move);
    svgEl.addEventListener('pointerleave', () => {
      crosshair.setAttribute('opacity', '0');
      hideTip();
    });
  }

  /* ------------------------------------------------------------ resizing */

  const registry = new Map();

  /** Draws now and redraws on width changes, so text never scales with a viewBox. */
  function mount(container, draw) {
    registry.set(container, draw);
    draw();
  }

  let lastWidths = new WeakMap();
  window.addEventListener('resize', () => {
    for (const [container, draw] of registry) {
      if (!container.isConnected) continue;
      if (lastWidths.get(container) === container.clientWidth) continue;
      lastWidths.set(container, container.clientWidth);
      draw();
    }
  });

  global.Charts = { lastDay, rhythm, dailyTotals, weight, mount, hideTip };
})(window);
