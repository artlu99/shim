# shim

The Shim API is a thin Farcaster read layer. It runs on [Bun](https://bun.sh/) and [Elysia](https://elysiajs.com/), stores casts in SQLite, and caches its own network calls through a sibling Redis (`redis:7.2-alpine`) over Bun's native RESP client. Production is Docker Compose on a Debian VPS.

On a Debian VPS, ensure git and rootless Docker Engine + Compose plugin are set up. Then as the deploy user (not root):

```bash
curl -fsSL https://raw.githubusercontent.com/artlu99/shim/main/install.sh | bash
```

Then:

```bash
./upgrade.sh
```

## Development

```bash
bun install
bun dev
bun run test
```

Run the tests through `bun run test` (or plain `bun test` — both are covered): the committed `.env.test` pins `HYPERSNAP_NODES` to empty so the suite exercises the single-endpoint default the stubs were written against, even on a box whose `.env` names the real fleet — `bun test` reads `.env` with precedence over the shell, so an env-var pin alone cannot do it, and the pool module freezes whatever it sees at import.

Open [http://localhost:3000](http://localhost:3000). The local store is `data/shim.sqlite`. A local `.env` needs `REDIS_URL` (e.g. `redis://127.0.0.1:6379` for bare-metal `bun dev`). On a box, `install.sh` writes that; Compose overrides `REDIS_URL` to `redis://redis:6379` for the app container. Hypersnap is reached through `HYPERSNAP_NODES`, a comma-separated list of node base URLs that every call rotates through (see [Hypersnap nodes](#hypersnap-nodes)). Unset, two single-endpoint variables apply instead: `HYPERSNAP_API_ENDPOINT` defaults to Quilibrium's public node and backs `/h`'s hash-only network resolution on a local-index miss; `HAATZ_GATEWAY_ENDPOINT` defaults to the same node and backs the `/v1` gateway that corpus sync, cast resolution, and user hydration use.

Upgrading from v1 (lmdis): drop `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`, and `LMDIS_REST_TOKEN` from `.env`, set `REDIS_URL` if you run outside Compose, then `docker compose up -d --build`. The old `lmdis` / `lmdisdata` resources can be removed after the new stack is healthy (`docker compose rm -sf lmdis`; `docker volume rm` the project’s `lmdisdata` if you no longer need it).

The last Render/Neon tree was the `cloud-final` tag.

## The Snapchain vs Hypersnap fork

Snapchain and Hypersnap are forked (2026-11-12): a message on one is not guaranteed to appear on the other. Cast resolution, corpus sync (`/refresh`, feeds) are Hypersnap `/v1` only — no Snapchain gRPC. User hydration and some name/graph paths still treat a user as valid on either world: Hypersnap is primary, and Snapchain HTTP (crackle) is consulted only on a clean Hypersnap miss or outage. A clean miss answers "not found"; a world that fails without answering is an outage (503), never a false miss.

Following-graph expansion went fork-aware with the other Hypersnap-primary paths: `POST /refresh` with a `username` walks followees via Hypersnap `/v1/linksByFid` first, Snapchain on a clean miss (skipped for native fids). A total outage is not treated as "follows nobody" — the named fid still refreshes, and the response message says so.

Name→fid resolution went fork-aware (2026-11-16): `/f/:username` and the internal username walks resolve through Snapchain proofs first — canonical for the legacy space — and consult Hypersnap's proof registry only on a Snapchain miss. Hypersnap answers are **provisional** and marked as such (`provisional: true`, `origin` field): names are not uniquely owned in Hypersnap world — multiple fids can carry the same name, and what decides is the fid and its social standing, not the registry (think multiple "Muhammed Ali"s). The Hypersnap answer therefore also carries the fork profile's `followerCount` and `profileUsername` so callers can judge contested names. Both registries missing cleanly answers `fid: null`; a registry failing without answering is an outage (503), never a false miss.

Native fids and the 2^32 boundary (2026-11-16): the hard fork allocates "native" fids above the legacy uint32 ceiling (2^32 = 4294967296) so they can never collide with pre-fork fids. A native fid therefore cannot exist on Snapchain or in the Warpcast backend — by construction, not policy — so remaining Snapchain HTTP legs (user fallback, name resolution, verifications) are skipped for one. Cast resolution and corpus sync are Hypersnap-only for every fid; a Hypersnap outage stays a 503. Route params are parsed as canonical decimal strings (`parseFid`) rather than `Number()`-coerced, so fids past `Number.MAX_SAFE_INTEGER` (2^53) answer 400 instead of silently rounding to a neighboring fid; JS numbers stay exact well past the native range, so no BigInt is involved. Both haatz gateways serialize native fids as decimal JSON strings (legacy fids as numbers — measured), so every gateway fid goes through `parseGatewayFid`, which accepts both forms; the `typeof number` checks it replaced silently dropped every native cast from the hash-only index and corpus sync.

## Hypersnap nodes

Every node holds the whole chain and answers the same API, so any node can answer any call — true of the node software, but a host's HTTPS front can route less than the node behind it serves (see the probe note at the end of this section). `HYPERSNAP_NODES` lists the nodes to use, comma-separated:

```
HYPERSNAP_NODES=https://node-1.example,https://node-2.example,https://node-3.example
```

When set, it is the pool for every Hypersnap call — the `/v1` gateway and the `/v2` client API alike — and it replaces `HYPERSNAP_API_ENDPOINT` and `HAATZ_GATEWAY_ENDPOINT`. Whitespace, trailing slashes, duplicates (by host — case differences are the same node), and empty entries are ignored; an entry that is not an `http(s)://` URL, or that carries a query or fragment, is dropped and named in the log at startup — the pool composes paths by concatenation, so a query would swallow the path and the host's 4xx would then be read as the chain's answer. If none is left, shim falls back to the single-endpoint variables and says so.

Calls are spread across the pool DNS-round-robin style:

- **Rotation.** Each call takes the next node in the listed order and wraps. There is no health score and no weighting, and each box keeps its own place in the list. Cached answers are keyed by request, not by node, since the nodes' answers are interchangeable.
- **Failover.** A call that fails without an answer — connection failure, timeout, or a 5xx — is retried on the next node, each node at most once. So are 429 and 408: they beg a retry, and elsewhere is what the pool is for. Any other 4xx is an answer: a 404 on the hash-only index is the authoritative miss and is never second-guessed on another node — so a host whose front does not route an endpoint poisons every call that lands on it (see the probe note below). Only when every node has failed does the call fail, as a 503. Each move to the next node is logged with the node that failed, credentials stripped.
- **One node per paged walk.** Corpus sync and the following-graph walk request pages by a token that the previous page's node issued, so a walk keeps one node for all of its pages and leaves it only if that node fails. The next walk takes the next node. Unleased one-off calls rotate freely. A rescued page carries a token its answerer did not mint: if the rescuer is still catching up, its empty page is indistinguishable from the walk being over, so an empty page from a lease that was rescued during that page is treated as an outage and thrown — a walk ends loudly rather than sealing a short set.

Every attempt has its own timeout (10s), so a node that accepts the connection and never answers costs one timeout before the call moves on. A call that has to fail over through every node therefore takes at most `nodes × 10s` before it gives up.

**Piggybacking.** `GET /hypersnap/next` hands out the next node from the pool over the endpoint's own cursor — never the pools', so consumers racing for answers spread without turning shim's rotation. The answer is a base URL with `Cache-Control: no-store`: append the `/v1` or `/v2` path and call the node directly, with your own failover. Parallel GETs raced against each other burn one cursor slot each and even out on wrap — that is the jitter-randomization racing consumers get for free. The list itself is this README section; the endpoint is the discovery shape for consumers who should not have to parse it out of prose.

**Probe a host's whole surface before adding it.** The failover rule above takes any other 4xx as the chain's answer, and the pool cannot distinguish 'this front does not route the endpoint' from 'not on chain'. Measured 2026-11-28, one probe round with known-good inputs: `ohsnap.schmidtiest.xyz` and `rpc.homiehouse.xyz` answered every `/v1` probe and returned 404 on both `/v2` endpoints. The two gaps fail differently. A 404 on `/v2/farcaster/cast?identifier=<hash>&type=hash` is `/h`'s authoritative miss: every cast that rotates onto the host reads as nonexistent, and the miss is negatively cached for the 60s short TTL. A 404 on `/v2/farcaster/user?fid=<n>` throws, surfacing as a 503 on the fork-profile calls that land there — loud, but failover never rescues it. The gap is fronting, not chain state: homiehouse's node answered both `/v2` probes on its raw node port, so the software behind the front serves the whole API. This is a point-in-time observation and expected to evolve — the two hosts may route `/v2` by the time you read this, and other hosts may carry gaps this round did not find. The durable part is the rule: before adding a host, probe each endpoint shim actually calls against known-good inputs — `/v1/castsByFid`, `/v1/castsByParent`, `/v1/linksByFid`, `/v1/verificationsByFid`, `/v1/userDataByFid`, `/v1/userNameProofsByFid`, `/v1/userNameProofByName`, and the two `/v2` calls above (`/v1/info` is a fine liveness check, but shim never calls it) — and re-probe when its fronting changes.

## Install

`install.sh` runs as the deploy user. It does not use sudo or install packages. Git, Docker Engine, and the Compose plugin must already be installed. The script checks those, then runs `docker info` and looks for rootless mode. Joining the `docker` group is root-equivalent. Rootless setup is documented at <https://docs.docker.com/engine/security/rootless/>. A rootful daemon does not fail the script. It prints a warning, points at rootless setup instructions, and continues. It clones this repo to `$HOME/shim`. The app binds `127.0.0.1:7300`. When `$HOME/shim/.env` is missing it writes one with `REDIS_URL`, `SHIM_PORT`, and `COMPOSE_PROJECT_NAME`, mode `600`. A re-run leaves an existing `.env` in place. It does not start Compose or install cloudflared.

From a checkout: `bash install.sh`. If 7300 is already taken, set `SHIM_PORT` before the first run (`SHIM_PORT=7301 bash install.sh`, or on the `bash` side of the curl pipe). Compose reads that value from `.env`. If `.env` already exists, edit `SHIM_PORT` there instead. The container still listens on 3000.

Compose also names containers and volumes from the project name. The default is `shim`, which is what an existing checkout keeps when `.env` has no `COMPOSE_PROJECT_NAME`. A new `.env` gets `shim-<user>`, so a second account on the same machine does not replace the first account's containers. Do not edit `name:` in `docker-compose.yml`. A later `git pull` would overwrite it. Set `COMPOSE_PROJECT_NAME` in that checkout's `.env` instead.

Then:

```bash
bash ~/shim/upgrade.sh
```

```sh
curl -s localhost:7300/health
```

```sh
curl -s localhost:7300/info
```

Use the port from `.env` in that curl when it is not 7300. `upgrade.sh` fast-forwards this checkout to `origin/main` when the tree is clean, then rebuilds. A dirty tree exits and leaves the stack alone. When the running app's `SHIM_GIT_SHA` already equals `git rev-parse --short HEAD`, it skips the image build and runs `docker compose up -d`, which applies a changed `.env` or compose file and leaves the containers alone when nothing drifted. Otherwise it bakes that SHA in and runs `docker compose up -d --build`. `docker compose down` is not part of an upgrade. Volumes stay.

## Ingress

Point an existing remotely-managed cloudflared public hostname at `http://127.0.0.1:7300`, or at the `SHIM_PORT` in `.env` when that is different. Optional: Cloudflare Access on the path `refresh`, which is the only mutating route. The in-process refresh cron never leaves the box, so Access does not affect it. The host port is bound to loopback, so it is not behind Access.

## Seed and backup (optional)

A new volume starts empty. `VACUUM INTO` is consistent while the app is running; a plain copy of a live WAL database is not.

```bash
docker compose exec app bun -e 'const {Database}=require("bun:sqlite"); new Database(process.env.SQLITE_PATH).exec("VACUUM INTO \'/app/data/backup.sqlite\'")'
```

Copy `backup.sqlite` onto the new volume as `shim.sqlite`. Or leave the file empty and `POST /refresh` for the fids you care about. That path is capped per fid and will not reproduce the full historical corpus.

## Reboot

`restart: unless-stopped` brings the stack back after a reboot. `docker compose stop` stays stopped across reboot until `docker compose start`. `docker compose down` deletes the containers; volumes survive, but nothing starts again until `docker compose up -d`.

## Version

`package.json` `version` is the release. Tag that commit `vX.Y.Z`. `GET /info` reports the version, the `SHIM_GIT_SHA` baked in at image build (`unknown` when unset), the process start time, resident memory, the sqlite file size, and cast counts (stored, live, and distinct fids — the first two are the rowid high-water mark, exact under the append-only write discipline; `fids` is a distinct-fid sample of the latest 50k casts). `sqliteBytes` is null for an in-memory store.
