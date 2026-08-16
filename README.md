# Feeding Timer

A small self-hosted web app for timing and logging breastfeeding sessions.

- Pick a breast, press **Start**, press **Stop** when done. The timer runs **on the
  server**, so it survives a page reload, a locked phone, or a second device opening
  the same page.
- **Pause** when the baby detaches or while moving to the other side — paused time is
  not counted as nursing time.
- Switching sides mid-feed keeps everything in **one feed record** made of per-side
  segments.
- Shows which side was used last and how long it has been since the last feed.
- Daily summaries, editable history, weight tracking, CSV/JSON export.
- Charts: a 24-hour **feeding rhythm** grid, **nursing time per day** split by side, and
  a **weight growth curve**.
- Dark UI with large touch targets, because it gets used at 3am.

No login. It is meant to run on a home network (or behind Tailscale/WireGuard) —
do not expose it directly to the internet.

## Running it

### With a container (recommended)

Everything deployment-related lives in `deploy/`. Build from the repository root —
the build context is the root, the `Containerfile` just sits in `deploy/`.

```sh
podman volume create timer-data
podman build --format docker -f deploy/Containerfile -t feeding-timer:latest .
podman run -d --name feeding-timer -p 3000:3000 \
  --tz=local \
  -v timer-data:/data \
  localhost/feeding-timer:latest
```

Then open `http://<server>:3000`. Data lives in the `timer-data` volume and survives
`podman rm` of the container.

**Why `--format docker`:** Podman builds OCI images by default, and the OCI format has
no healthcheck field, so the `HEALTHCHECK` in the `Containerfile` is silently dropped
(it warns during the build). With `--format docker` it is kept, and
`podman ps` reports `(healthy)`. Docker builds keep it either way.

### Keeping it running (Podman Quadlet)

Quadlet is the supported way to put a container under systemd on Podman 4.4+:

```sh
mkdir -p ~/.config/containers/systemd
cp deploy/feeding-timer.container ~/.config/containers/systemd/
systemctl --user daemon-reload            # generates feeding-timer.service
systemctl --user start feeding-timer
loginctl enable-linger $USER              # run without an active login session
```

Notes:

- **`enable-linger` is not optional.** Without it the user manager stops when
you log out, taking the app with it.
- Do **not** run `systemctl --user enable` on the unit — Quadlet-generated
units cannot be enabled. The `[Install]` section is what wires it into
`default.target`; confirm with `ls
/run/user/$UID/systemd/generator/default.target.wants/`.
- Edit `deploy/feeding-timer.container`, copy it over and `daemon-reload`.
Never edit the generated `.service` — it lives on tmpfs and is rebuilt from
scratch every boot.
- `Restart=always` covers crashes; linger plus `[Install]` covers reboots.
- The unit uses `Timezone=local`, so **the host's own timezone must be set
correctly** (for example `timedatectl set-timezone Europe/Ljubljana`). A host
left on UTC will roll the day over at the wrong hour — see Configuration below.

### With compose

```sh
cp deploy/.env.example deploy/.env        # set TZ
podman compose -f deploy/compose.yaml up -d --build    # or: docker compose -f ...
```

`deploy/compose.yaml` declares the healthcheck itself, so it works regardless of image
format. It requires `TZ` to be set and fails loudly if it is not — Compose has no
equivalent of Podman's `--tz=local`, and a silently-UTC container gets the day
boundaries wrong.

### Directly with Node

```sh
npm ci
npm start        # http://localhost:3000, database at ./data/timer.db
npm test
```

### Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `3000` | HTTP port |
| `HOST` | `0.0.0.0` | Bind address |
| `DB_PATH` | `./data/timer.db` (`/data/timer.db` in the container) | SQLite file |
| `TZ` | system | **Set this.** Daily summaries and day grouping use calendar days in this timezone; unset means UTC, so days roll over at the wrong hour. |

## Data and backups

Everything — feeds, weights, the baby's name — lives in one SQLite file
(`/data/timer.db`). Backing up means copying that file.

- **From the UI**: History tab → *Database backup* downloads a consistent snapshot.
- **From the shell**: `curl -o backup.db http://<server>:3000/api/backup`
- **Restoring**: stop the container, replace the file in the volume, start it again.

Do not copy the `.db` file straight out of the volume while the app is running — the
app uses WAL mode, so a raw copy can miss recent writes. `/api/backup` goes through
SQLite's backup API and is always consistent.

## API

All responses are JSON. Timestamps are ISO-8601 UTC; durations are milliseconds.

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/state` | Everything the timer screen needs: baby name, running feed, last side, next side, time since last feed, today's totals, `server_time` |
| `POST` | `/api/feeds` | `{side, started_at?}` — start a feed. `409` if one is already running |
| `POST` | `/api/feeds/:id/pause` | `{at?}` — stop the clock without ending the feed |
| `POST` | `/api/feeds/:id/resume` | `{side?, at?}` — start counting again, on the same side unless told otherwise |
| `POST` | `/api/feeds/:id/switch` | `{side, at?}` — move to the other breast (resumes if paused) |
| `POST` | `/api/feeds/:id/stop` | `{at?}` — end the feed |
| `GET` | `/api/feeds` | `?from&to&limit&offset` — history, newest first |
| `PATCH`/`DELETE` | `/api/feeds/:id` | Edit `started_at`/`ended_at`/`note`, or delete |
| `PATCH`/`DELETE` | `/api/feed-segments/:id` | Fix a side or a segment boundary |
| `GET`/`POST` | `/api/weights` | List / add `{measured_at?, grams, note?}` |
| `PATCH`/`DELETE` | `/api/weights/:id` | Correct or remove a measurement |
| `GET`/`PUT` | `/api/settings` | `{baby_name}` |
| `GET` | `/api/export.csv` | `?type=feeds` (default) or `?type=weights` |
| `GET` | `/api/export.json` | Everything in one file |
| `GET` | `/api/backup` | Consistent SQLite snapshot |
| `GET` | `/api/health` | Liveness probe used by the container healthcheck |

`server_time` lets the browser correct for a device clock that is off, so the running
timer always reflects the server's idea of elapsed time.

## How it is put together

```
src/db.js        schema, pragmas, versioning
src/queries.js   all SQL and the feed/segment rules
src/routes/      thin HTTP layer over queries.js
src/app.js       express wiring
public/          the UI - plain HTML/CSS/JS, no build step
public/charts.js the three charts, hand-built inline SVG
test/            node:test suite over a throwaway database
deploy/          Containerfile, compose.yaml, the Quadlet unit
```

The schema is three tables plus settings. A feed is a window; `feed_segments` records
which breast was used when. Durations are never stored — they are always derived from
timestamps, so editing a time can never leave a stale duration behind.

**A pause is simply a gap between segments.** Pausing closes the open segment;
resuming opens a new one. That gives two numbers per feed, both reported by the API:

- `active_ms` — the sum of the segments, i.e. actual nursing time. This is what the
  app displays and what the daily totals and the `nursing_min` CSV column use.
- `duration_ms` — wall clock from first latch to stop, pauses included
  (`elapsed_min` in the CSV).

A feed that is running but has no open segment is paused; the API reports this as
`is_paused`. A paused feed still counts as running, so it blocks starting a second one.
