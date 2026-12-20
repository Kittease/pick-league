# PickLeague — Monitoring

The API and the worker each serve aggregate metrics in the Prometheus text format (version 0.0.4)
at `GET /metrics` on a port of their own, `METRICS_PORT`, apart from the API's public port. A
dashboard (Prometheus + Grafana) scrapes them; nothing else reads them.

- **Ports.** `METRICS_PORT` unset, empty or `0` = no metrics listener (the default outside
  Docker). In `docker-compose.yml` both `api` and `worker` get `METRICS_PORT=9464` and
  `expose: ["9464"]`: the port is reachable from the Docker network only. It is not under
  `ports:` (not published on the host) and Caddy only proxies the API's port 3000, so it is not
  reachable from the internet. No authentication; every other path answers 404.
- **Registry.** `packages/shared/src/metrics.ts`: counters, gauges and histograms with labels,
  plus "collect" callbacks run at each scrape. Label values lose their control characters and
  are cut to 64 characters. A callback that fails leaves its metrics as they were and the scrape
  goes on.
- **Names** start with `pickleague_`. They are an interface for the dashboards: change one only
  with them. Adding a label is a cardinality decision: never a path, an id, a name or an IP.

## What is measured about people, and what is not

Only aggregate counts leave the processes. No IP address, Riot ID, puuid, visitor id, user
agent or request path is ever a metric name or label, and nothing new is stored in the database.

- **Distinct visitors of the day** are counted in the API's memory with the daily visitor id of
  the request log (an HMAC of the IP under a random key that lives only in memory and is replaced
  at 00:00 UTC). The sets of ids are dropped at 00:00 UTC, and once the key is gone an id cannot
  be turned back into an IP. So a visitor cannot be followed from one day to the next, by anyone.
  The counts restart with the API process (a deploy): the dashboard shows the day's maximum.
- **Distinct players of the day** (`pickleague_riot_accounts_today`) are counted the same way, from
  a keyed hash of the platform and Riot ID a lobby lookup, game end or history registration
  carries, under the same daily key. Nothing readable is held.
- **Countries** come from Vercel's `x-vercel-ip-country` header (two letters), which the gateway
  passes on as `X-Client-Country`. The API believes it, and the client header, only on requests
  that carry the gateway token. Without Vercel (local development) the country is `XX`.
- **Registered players** (the desktop's `app_users`) are only counted: by platform, by how
  recently their app called the API (1, 7, 30 days) and by their latest solo queue tier. The API
  computes these counts; the dashboard has no access to the database.
- **Web page views** are counted by view name only (`tierlist`, `draft`, `patches`, `history`,
  and `not-found` for an address that is no page):
  the web app posts the name of the view on each page view, never the path (a ranked history path
  holds a Riot ID). No cookie, no local storage, no identifier.
- **Bounded labels.** `route` is the matched route pattern (`/history/:platform/:gameName/:tagLine`),
  never the path; a desktop `version` is `major.minor.patch` or `unknown`, and a `country` two
  capital letters or `XX`. At most 30 versions and 250 countries are kept a day, the rest count as
  `other`. Each set of the day holds at most 100,000 members: beyond, the count under-reports and
  `pickleague_usage_sets_capped` says 1.
- **Switching it off**: set `METRICS_PORT=` (empty) in `.env` and run `docker compose up -d api
  worker`. The counting itself is in memory and costs a few hash computations per request.

## Which client a request comes from (`client` label)

- `desktop`: through the gateway with the desktop's client header (`X-PickLeague-Client:
  desktop/<version>`, re-serialised by the gateway), or through the gateway with a visitor IP and
  no readable header (a desktop up to 0.13.3: version `unknown`).
- `web`: the web app's pages: its Server Actions' posts (`X-PickLeague-Client: web`, with the
  visitor's IP and country) and its cached shared reads (token, no visitor IP: these have no
  visitor and add no one to the distinct counts; the ranked history page's reads are among them).
- `other`: no gateway token (local development; or a refused request).

The desktop's GET answers kept by the CDN never reach the API, and are not counted.

## API metrics (`app="api"` on the process gauges)

| Metric | Type | Labels | Meaning |
|---|---|---|---|
| `pickleague_http_requests_total` | counter | `route`, `method`, `status` (`2xx`…`5xx`), `client` | every request but `/health` |
| `pickleague_http_request_duration_seconds` | histogram | `route` | time to answer; buckets 5 ms … 10 s |
| `pickleague_http_cache_total` | counter | `route`, `result` (`hit`/`miss`) | response cache lookups |
| `pickleague_cache_bytes`, `pickleague_cache_entries` | gauge | `cache` (`main`/`history`) | what the response caches hold |
| `pickleague_rate_limited_total` | counter | `limiter` (`visitor`/`gateway`) | 429 answers, by bucket |
| `pickleague_visitors_today` | gauge | `client` | distinct daily visitor ids since 00:00 UTC |
| `pickleague_desktop_visitors_today` | gauge | `version` | the same, desktop only, per app version |
| `pickleague_visitors_today_by_country` | gauge | `client`, `country` | the same, per country |
| `pickleague_riot_accounts_today` | gauge | `platform` | distinct players whose Riot ID came with a lobby / game end / history register request today |
| `pickleague_usage_sets_capped` | gauge | | 1 when a set of the day reached 100,000 members |
| `pickleague_page_views_total` | counter | `page` | web app page views (`POST /visit`) |
| `pickleague_app_users` | gauge | `platform` | rows of `app_users` |
| `pickleague_app_users_active` | gauge | `platform`, `window` (`1d`,`7d`,`30d`) | of them, `last_active_at` within the window |
| `pickleague_app_users_by_tier` | gauge | `tier` (`UNRANKED` included) | latest solo queue snapshot (`rank_snapshots`, queue 420) of each app user |
| `pickleague_stats_refresh_running` | gauge | | 1 while some API instance holds the stats refresh lock |
| `pickleague_stats_refresh_last_duration_seconds` | gauge | | last completed refresh (`stats_refresh_log`) |
| `pickleague_stats_refresh_last_end_timestamp_seconds` | gauge | | its end, Unix time |
| `pickleague_draft_model_last_fit_timestamp_seconds` | gauge | | newest stored draft model (`draft_models.fitted_at`) |
| `pickleague_worker_heartbeat_timestamp_seconds` | gauge | `platform` | the worker's last heartbeat (`worker_status`) |
| `pickleague_worker_auth_rejected` | gauge | `platform` | 1 while Riot rejects the key there (`worker_status.auth_rejected_since`) |
| `pickleague_matches` | gauge | `patch` | the match counts `/health` last read (at most once a minute, no query of its own): `patch="all"` every stored match, `patch="<id>"` those of the patch the stats are served from |
| `pickleague_db_gauges_failed_total` | counter | | failed reads of the database gauges |
| `pickleague_process_resident_memory_bytes`, `pickleague_process_start_time_seconds` | gauge | `app` | resident memory; process start, Unix time |

The database gauges (`app_users`, tiers, refresh, draft model, workers) are read by one short
transaction of small indexed queries (5 s statement timeout), at most once every 60 s, one read
shared by concurrent scrapes. When a read fails the previous values stay and
`pickleague_db_gauges_failed_total` counts it; a scrape never fails for it.

## Worker metrics (`app="worker"` on the process gauges)

From what the minute's `progress` log line already reads (`PlatformWorker.progress()`,
`RiotClient.hostStats()`): a scrape reuses that read while it is under 90 s old, so the metrics add
no query. When a read fails, the last values stay. The `_total` counters are cumulative since the
worker started (they restart at 0 with it).

| Metric | Type | Labels | From |
|---|---|---|---|
| `pickleague_worker_tracked_players` | gauge | `platform`, `group` (`masters`, `outside_masters`, `diamond`) | `masterTracked`, `outsideMasters.followed`, `diamond.tracked` (a group that is off has no series) |
| `pickleague_worker_master_tier_players` | gauge | `platform` | `masterTotal`: the whole Master tier, as the last ladder read said |
| `pickleague_worker_queue` | gauge | `platform`, `queue` (`matches`, `enrichment`, `to_list`) | `pendingMatches`, `enrichmentQueue`, `playedToList` |
| `pickleague_worker_matches_added_total` | counter | `platform` | `matchesAdded` |
| `pickleague_worker_players_listed_total` | counter | `platform` | `playersPolled` |
| `pickleague_worker_listings_skipped_total` | counter | `platform` | `listingsSkipped` |
| `pickleague_worker_matches_failed_total` | counter | `platform` | `matchesFailed` |
| `pickleague_worker_diamond_target` | gauge | `platform` | `diamond.target` |
| `pickleague_worker_latest_patch_live` | gauge | `platform` | `latestPatchLive`: 1 once the platform stored a match of the latest patch |
| `pickleague_riot_requests_total` | counter | `host`, `status` (`200`, `401`, `403`, `404`, `429`, else `2xx`/`4xx`/`5xx`; `network` for no answer or a body cut short) | each try of each request, counted in `RiotClient.request()` |
| `pickleague_riot_requests_last_minute` | gauge | `host` | `grantedLastMinute` |
| `pickleague_riot_waiting` | gauge | `host` | `waiting`: requests waiting for the host's rate budget |
| `pickleague_patch_info` | gauge | `latest`, `previous` | always 1: the patches the worker collects |
| `pickleague_disk_free_bytes` | gauge | | free bytes of the worker's disk (the host's), read at each scrape |
| `pickleague_process_resident_memory_bytes`, `pickleague_process_start_time_seconds` | gauge | `app` | as for the API |

The worker's heartbeat and a rejected Riot key come from the API (`worker_status`, above): the
worker's own progress does not hold them.

## The dashboard stack (`monitoring/`)

Prometheus, node exporter (the host) and Grafana run as a second Compose project,
`pick-league-monitoring`, apart from the product: stopping or breaking it never touches the
product, and the product's watchdog does not look at it. Commands, upgrades and the optional
exposure through Caddy: [monitoring/README.md](../monitoring/README.md).

- **Start**: with the product running, `cp monitoring/.env.example monitoring/.env`, set
  `GRAFANA_ADMIN_PASSWORD` (`openssl rand -base64 24`; without it the stack refuses to start),
  then `sudo docker compose -f monitoring/docker-compose.yml up -d`. Prometheus joins the
  product's network (`pick-league_default`) to scrape `api:9464` and `worker:9464` every 30 s.
- **Reach**: Grafana is published on `127.0.0.1:3001` only. Tailscale Serve publishes it to the
  tailnet only (`tailscale serve --bg --https=8443 3001`, steps in `monitoring/README.md`); the
  fallback from one computer is `ssh -L 3001:127.0.0.1:3001 <server>` then
  `http://localhost:3001` (user `admin` either way). Prometheus
  and node exporter publish nothing. Grafana makes no call home (no usage report, update check
  or news feed), has no sign-up and no anonymous access.
- **Stop**: `sudo docker compose -f monitoring/docker-compose.yml down` (data kept); add `-v` to
  remove the data as well.
- **Memory**: `mem_limit` Prometheus 224 MB, node exporter 64 MB, Grafana 512 MB: 800 MB at most,
  besides the product's 8.8 GB on a host of 11.6 GB without swap.
- **Disk**: Prometheus keeps 180 days or 3 GB, whichever comes first (plus a write-ahead log of a
  few hours); Grafana's database is a few tens of MB. Both are Docker volumes on the disk the
  product's database uses.
- **Dashboards** (folder "PickLeague", files in `monitoring/grafana/dashboards`, read-only in
  Grafana, UTC):
  - *Usage* (7 days): am I the only user? Distinct desktop and web visitors today and per day
    (the day's maximum of the gauges: `max_over_time(…[1d])`, a lower bound on a day the API
    restarted), Riot accounts seen today, registered and active players, page views per day,
    requests by client and route, desktop versions, countries, registered players by tier and
    platform, cache hit ratio, 429 answers, p50/p95 time to answer.
  - *Crawler* (24 hours, `platform` filter): is the collection healthy? Time since each
    platform's heartbeat, a rejected key (platform paused), latest patch live, patches collected,
    the stats refresh (running, duration, time since the last one) and the draft model's last
    fit, scrape status, matches stored / players listed / matches given up per hour, the share of
    listings skipped, queues, matches stored, tracked players by group against the whole Master
    tier, Diamond target against tracked, Riot requests and errors by host, API and worker memory
    and uptime.
  - *Host* (24 hours): is the VPS short of something? Memory available (red under 1 GB) and used,
    disk free on `/` (red under 10 GB) and used, CPU by mode, load, uptime, and Prometheus's
    storage size. Network traffic is not shown: node exporter runs in its own network namespace
    (it publishes no port and is not on the host's network), where it only sees its own
    interface.
  - The number tiles show the value at the end of the selected time range (now, by default).
    The charts over time need history: right after a first start they are nearly empty at the
    default 7-day / 24-hour ranges, and "Last 1 hour" shows the first points.
- **Metric names are an interface**: a renamed metric or label empties its panels without an
  error. Check the dashboards' queries against the tables above when either changes.
