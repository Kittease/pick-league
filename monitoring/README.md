# PickLeague monitoring

Prometheus, node exporter and Grafana, as a Compose project of its own (`pick-league-monitoring`):
starting, stopping or breaking it never touches the product. What the dashboards show and the
metrics behind them: [docs/monitoring.md](../docs/monitoring.md).

| Service | Image | Memory limit | Published |
|---|---|---|---|
| `prometheus` | `prom/prometheus:v3.17.0` | 224 MB | no (joins the product's network to scrape `api:9464` and `worker:9464`) |
| `node-exporter` | `prom/node-exporter:v1.13.1` | 64 MB | no (reads the host's `/proc`, `/sys` and `/`, read-only) |
| `grafana` | `grafana/grafana:13.4.0` (OSS) | 512 MB (Go heap soft limit 400 MiB) | `127.0.0.1:3001` only |

800 MB in all, at most. Every 30 s Prometheus scrapes the API, the worker, node exporter and itself.

## Start

The product stack must be running first (`docker compose up -d` at the root), with its metrics
on: `METRICS_PORT` is 9464 by default in Docker. Prometheus joins its network,
`pick-league_default`, and does not start without it.

```sh
cp monitoring/.env.example monitoring/.env
openssl rand -base64 24        # put it in monitoring/.env as GRAFANA_ADMIN_PASSWORD
sudo docker compose -f monitoring/docker-compose.yml up -d
```

Without `GRAFANA_ADMIN_PASSWORD` the stack refuses to start. Grafana reads it at its first start
only, when it creates its database; to change it later:
`sudo docker compose -f monitoring/docker-compose.yml exec grafana grafana cli admin reset-admin-password '<new>'`.

Check that every target is scraped (`"health":"up"` four times):

```sh
sudo docker compose -f monitoring/docker-compose.yml ps
sudo docker compose -f monitoring/docker-compose.yml exec prometheus \
  wget -qO- http://localhost:9090/api/v1/targets | grep -o '"health":"[a-z]*"'
```

## Reach Grafana

Grafana listens on `127.0.0.1:3001` of the server only (`GRAFANA_PORT`). Sign in as `admin` with
`GRAFANA_ADMIN_PASSWORD`, whichever way you reach it. The dashboards are in the folder
"PickLeague": Usage, Crawler, Host. They are files (`grafana/dashboards/*.json`), read-only in
Grafana: change a file and Grafana reloads it within a minute (save a changed copy from the UI
with "Save as" to experiment, then copy its JSON back into the file). The number tiles show the
value at the end of the selected time range (now, by default). The charts over time need history:
right after a first start they are nearly empty at the default 7-day / 24-hour ranges, and
"Last 1 hour" shows the first points.

### From anywhere: Tailscale

Tailscale Serve publishes Grafana to your private Tailscale network (the tailnet) only: devices
signed into the same tailnet reach it, nobody else does. It is Serve, not Funnel. Nothing changes
in `docker-compose.yml`, no `ufw` rule is added and port 8443 stays closed on the public address.

1. Install Tailscale's package for the distribution (<https://tailscale.com/download/linux>), with
   the `tailscaled` service enabled at boot. Join the tailnet (it prints a login link to open
   once):
   ```sh
   sudo tailscale up --accept-dns=false
   ```
   `--accept-dns=false`: the server only has to be reachable; its own DNS resolution (the
   worker's calls to Riot) is left as it is.
2. In the Tailscale admin console, enable MagicDNS and HTTPS certificates in the tailnet's DNS
   settings.
3. Publish Grafana on port 8443 of the tailnet:
   ```sh
   sudo tailscale serve --bg --https=8443 3001
   ```
   It answers at `https://<machine>.<tailnet>.ts.net:8443/`, with a Let's Encrypt certificate
   Tailscale fetches itself (the first one took about 35 s). `--bg` keeps the setting across
   restarts of `tailscaled` and reboots.
4. Set `GRAFANA_ROOT_URL=https://<machine>.<tailnet>.ts.net:8443/` in `monitoring/.env`, then
   apply it so that Grafana's links and redirects use that address:
   ```sh
   sudo docker compose -f monitoring/docker-compose.yml up -d
   ```
5. Check:
   ```sh
   tailscale serve status
   ```
   shows `https://<machine>.<tailnet>.ts.net:8443 (tailnet only)` → `proxy http://127.0.0.1:3001`.
   While Grafana is not running the address answers 502: Tailscale works, the stack is down.
6. On each device that should reach Grafana, install the Tailscale app and sign in with the same
   account, then open `https://<machine>.<tailnet>.ts.net:8443/`.

To turn it off: `sudo tailscale serve --https=8443 off`. `tailscaled` uses about 45 MB of memory
on the server.

Why 8443 and not 443: the product's Caddy publishes 443 on every address of the host, and
Docker's port forwarding (a DNAT rule for every local address) takes 443 on the Tailscale address
too. With `tailscale serve` on 443, `tailscaled` got no listener and the connection reached Caddy,
which has no certificate for the `ts.net` name (a TLS error). On 8443 `tailscaled` listens on the
Tailscale address (`ss -ltn` shows `100.x.y.z%tailscale0:8443`).

### From one computer: an SSH tunnel

The fallback, from your computer:

```sh
ssh -L 3001:127.0.0.1:3001 <user>@<server>
```

then open `http://localhost:3001`. With `GRAFANA_ROOT_URL` set to the Tailscale address, Grafana's
redirects point to that address.

## Stop, remove, upgrade

- Stop (the data stays): `sudo docker compose -f monitoring/docker-compose.yml down`.
- Remove with its data: `sudo docker compose -f monitoring/docker-compose.yml down -v`.
- Upgrade an image: change its tag in `docker-compose.yml` (an exact version, never `latest`),
  then `sudo docker compose -f monitoring/docker-compose.yml up -d`. The dashboards and the data
  source are provisioned from files: nothing to migrate.
- While Prometheus runs it holds an endpoint on `pick-league_default`: a `docker compose down` of
  the product then warns that it cannot remove that network. Harmless (the next `up` reuses it);
  stop the monitoring first to avoid it. Deploys (`docker compose up -d --build`) are not affected.

## Where the data lives

- `pick-league-monitoring_prometheus-data`: the metrics, kept 180 days or 3 GB, whichever comes
  first (`--storage.tsdb.retention.*`), plus a write-ahead log of the last few hours. At a 30 s
  scrape of a few hundred series the size cap is not expected to be reached.
- `pick-league-monitoring_grafana-data`: Grafana's own database (users, preferences), a few tens
  of MB.

Both are Docker volumes on the host's disk, which the product's database shares.

## Troubleshooting

- A container that restarts by itself has most likely hit its memory limit (Grafana reached
  383 MB after each dashboard was opened twice, hence its 512 MB): check with
  `sudo docker inspect <container> --format '{{.RestartCount}}'` and
  `sudo dmesg | grep -i "out of memory"`.
- Right after the first start the stat tiles show "No data" for a minute or two, until Prometheus
  has scraped a few samples.
- `grafana/provisioning/plugins/.gitkeep` and `grafana/provisioning/alerting/none.yml` provision
  nothing: they only exist so that Grafana finds both directories and logs no error at start.

## Optional: Grafana on the internet through Caddy

Not set up: Grafana is reached through Tailscale or the SSH tunnel, and neither opens it to the
internet. To open Grafana on its own HTTPS port, the trade-off is a login page on the internet
(Grafana locks a user out for a few minutes after repeated failed logins, but the password is the
only defence: keep it long and random). The steps:

1. In `monitoring/docker-compose.override.yml` (git-ignored), put Grafana on the product's network
   as well, and set `GRAFANA_ROOT_URL=https://<PUBLIC_HOST>:3443/` in `monitoring/.env`:
   ```yaml
   services:
     grafana:
       networks: [default, product]
   ```
   and add `-f monitoring/docker-compose.override.yml` after the first `-f` in every command above.
2. In the root `docker-compose.override.yml` (git-ignored), publish `3443:3443` on `caddy`, and
   add a second site block to `deploy/Caddyfile` (the certificate of `PUBLIC_HOST` serves it):
   ```
   {$PUBLIC_HOST}:3443 {
   	tls {
   		issuer acme {
   			profile shortlived
   		}
   	}
   	reverse_proxy grafana:3000
   }
   ```
3. `ufw allow 3443/tcp` is not needed (Docker-published ports bypass ufw), which is exactly why
   this is a decision: once published, the port is open to everyone.

## Alerts

There are none: the dashboards are read by a person. Alert rules would go in a `rule_files`
entry of `prometheus/prometheus.yml` with an Alertmanager service, or in Grafana's alerting with a
contact point; both need a way to reach someone (mail, chat), which this stack does not have.
