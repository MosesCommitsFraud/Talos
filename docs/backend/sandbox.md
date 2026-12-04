# Code sandbox

Shell, Python and the file tools run in a sandbox container, never in the app.
Its daemon is `sandbox/sandboxd.py`; the app talks to it through
`src/sandbox_client.py`. A *sandbox account* is whose workspace a call is for:
a user, a project (all chats of a project share one workspace) or an external
MCP session.

## Two ways to run it

| | Shared sandbox (default) | One sandbox per account |
|---|---|---|
| Compose | `docker-compose.yml` | add `-f docker-compose.sandbox-per-user.yml` |
| Containers | one, `talos-sandbox` | one per account, started on first use |
| Separation | Linux user per account inside the container | own container per account: own processes, `/tmp`, memory and CPU limit, volume, daemon key |
| For | single company, trusted users | customers, anyone who must not share a kernel's view with others |

### One sandbox per account

`sandbox/manager.py` (service `talos-sandbox-manager`) creates the containers.
It is the only service with the Docker socket, and it does one fixed thing with
it: start the sandbox image for an account with the settings below. The app
reaches it over `sandbox-manager-net` (internal, nothing else on it) with
`TALOS_SANDBOX_MANAGER_KEY`. The sandboxes cannot reach it.

Each account's container

- runs the same image and daemon as the shared sandbox,
- has its own volumes (`<prefix>-<account>-home`, `-state`),
- gets a daemon key derived from the manager key, so one sandbox cannot call
  another's daemon,
- runs with `no-new-privileges`, a reduced capability set, memory, CPU and
  process limits, and optionally another runtime such as gVisor,
- gets an internal network of its own (no internet), with only itself and the
  app on it: one sandbox cannot reach another at all, not even a server a user
  starts in it. The manager connects the app to each of these networks, also
  again after the app container was recreated.

Requests from anywhere on that network to the app are refused
(`core/net_trust.is_sandbox_peer`).

**Setup**

1. Put a long random `TALOS_SANDBOX_MANAGER_KEY` in `.env`.
2. Start with the overlay:
   `docker compose -f docker-compose.yml -f docker-compose.sandbox-per-user.yml up -d`
   (plus the overlays you use anyway).
3. With the dev overlay, which builds `talos-sandbox:dev`, also set
   `TALOS_SANDBOX_IMAGE=talos-sandbox:dev`, so the manager and the sandboxes use
   the image just built.

The first call for an account starts its container (a few seconds, longer when
`TALOS_SANDBOX_APT/PIP/NPM_PACKAGES` install something). Afterwards the app
keeps the address for 30 seconds before asking again.

**Settings** (environment of `talos-sandbox-manager`; the overlay maps the
per-user values)

| Variable | Default | Meaning |
|---|---|---|
| `TALOS_SANDBOX_MEM_PER_USER` | `2g` | memory per sandbox (swap included) |
| `TALOS_SANDBOX_CPUS_PER_USER` | `2` | CPUs per sandbox |
| `TALOS_SANDBOX_PIDS_PER_USER` | `512` | processes per sandbox |
| `TALOS_SANDBOX_MAX` | `50` | sandboxes running at once; more are refused with 503 |
| `TALOS_SANDBOX_IDLE_MINUTES` | `0` (never) | stop a sandbox unused for that long (at least 5); files stay, background jobs end |
| `TALOS_SANDBOX_RUNTIME` | empty | e.g. `runsc` for gVisor, when installed on the host |
| `TALOS_SANDBOX_IMAGE` | the published image | image of manager and sandboxes |
| `TALOS_SANDBOX_NETWORK_MODE` | `per-sandbox` | `shared` puts all sandboxes on `sandbox-net` instead |
| `TALOS_SANDBOX_SUBNET_POOL` | `10.213.0.0/16` | range the per-sandbox networks are cut from (a /28 each, 4,096 in all); must not be used in the host's LAN or VPN |
| `TALOS_SANDBOX_REPLACE_OUTDATED` | `true` | when the manager starts, remove sandboxes on an older image (files stay; the next use starts the new image) |

**Updating the image:** pull or build the new image and recreate the manager
(`docker compose ... up -d`). It removes the sandboxes still on the old image,
with their files kept, and every account gets the new image on its next use.
Running jobs in those sandboxes end, as they would on a restart of the shared
sandbox.

**What changes for users:** nothing visible. Moving a chat into a project copies
its files between two sandboxes through the app; files the project already has
stay. Deleting a project removes its sandbox with its files. An MCP session's
sandbox is removed when the session expires.

**Known limits**

- The per-sandbox networks take their addresses from `TALOS_SANDBOX_SUBNET_POOL`.
  If that range is in use in the company network or a VPN, the host can no
  longer reach those addresses: choose a free one before the first start.
- The shared `talos-sandbox` keeps running in this mode (the app's compose file
  depends on it) but holds no workspaces.
- Existing workspaces are not moved: after switching, every account starts with
  an empty sandbox. Files from the shared sandbox can be downloaded there first.

## Storage per account

Settings → Sandboxes lists every user and project with the storage it uses
and its limit (stopped sandboxes report their volume size without being
started). Opening one shows its workspaces, named by their chat (a workspace
whose chat was deleted shows as such), with search, sorting and paging for long
lists. An admin can

- open a workspace's files, download one file, a workspace or everything as a
  zip, and delete a file, a workspace or everything (processes end, the account
  starts empty on its next use),
- set the storage limit for everyone and, per user or project, an own limit
  (empty = the default, 0 = none).

The limit is enforced by the daemon (`quota_refusal` in `sandbox/sandboxd.py`)
and is soft: above it no code runs and no files are written or uploaded, and
the model is told to delete files first; deleting is always possible. A single
run can still go past it, since hard limits need filesystem quotas the host may
not have. The app sends each account's limit to its daemon on use
(`src/sandbox_client._sync_quota`) and at once when an admin changes it. It
works in both modes.

API (admin): `GET /api/admin/sandboxes`, `GET …/{account}/storage`,
`GET …/{account}/files?workspace=`, `GET …/{account}/download`,
`GET …/{account}/zip`, `DELETE …/{account}/storage`, `PUT …/{account}/quota`,
`PUT /api/admin/sandboxes/settings` (`routes/sandbox_admin_routes.py`).

## Manager API

All calls need `X-Talos-Sandbox-Manager-Key` except `/health`.

| Call | Does |
|---|---|
| `POST /sandboxes/{account}` | start if needed; returns `{url, key}` |
| `DELETE /sandboxes/{account}?volumes=true` | remove the container (and its files) |
| `POST /sandboxes/cleanup` `{prefix, keep}` | remove accounts starting with `prefix` except `keep` |
| `GET /sandboxes?sizes=true` | list containers, their state and (with sizes) the bytes in their home volume |
| `GET /info` | the address range sandboxes are on (refused as a source by the app) |
