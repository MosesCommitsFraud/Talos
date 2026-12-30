# Agent plugins

Talos installs services from a Git repository and keeps them running, each in a
container of its own: **Administration → Plugins** (`#/admin/plugins`), primary
admin only (`TALOS_ADMIN_USER`).

The packages follow the [Agent Plugins format](https://agent-plugins.org/specification)
1.1. Talos uses the MCP server of a plugin if `mcp.json` starts it with
`docker run`. Skills, hooks and other kinds of servers in a plugin are not used.

## Setting it up

1. Add `TALOS_PLUGIN_RUNNER_KEY=<openssl rand -hex 32>` to `.env`. With locally
   built images also `TALOS_SANDBOX_IMAGE=talos-sandbox:dev`.
2. Add the overlay to the compose files in use:

    ```sh
    docker compose -f docker-compose.yml -f docker-compose.plugins.yml up -d
    ```

    To update a Talos built from a checkout use `bash scripts/update.sh`. Plain
    `docker compose up` without this file switches the plugins off again; the
    script writes the files in use to `.env` as `COMPOSE_FILE`.

3. On the page, enter the repository, choose the plugin and install it.
4. Choose a model server if the plugin uses one, and enter its variables.

| Variable | Default | Meaning |
|---|---|---|
| `TALOS_PLUGIN_RUNNER_KEY` | required | shared by the app and the runner |
| `TALOS_PLUGIN_IMAGES` | `ghcr.io/mosescommitsfraud/` | beginnings of the image names that may run, comma-separated |
| `TALOS_PLUGIN_MEM`, `_CPUS`, `_PIDS` | `512m`, `1`, `256` | limits per container |
| `TALOS_PLUGIN_PREFIX` | `<project>-plugin` | names of containers, volumes and the network |

Plugins restart whenever Talos starts, with the current model and speech servers.
One that was stopped on the page stays stopped.

## How it works

```mermaid
flowchart LR
  A[Admin page] --> T[talos-app]
  T -->|key, own network| R[talos-plugin-runner]
  R -->|Docker socket| P[Plugin container]
  P -->|OpenAI-compatible| M[Model server]
```

- `src/agent_plugins.py` reads the repository and the `docker run` line. It is
  not executed. Host folders, ports, `--network`, `--privileged` and every other
  flag except `-i`, `--rm`, `--init`, `-e` and `-v` with a named volume are refused.
- `sandbox/plugin_runner.py` holds the Docker socket, checks again and starts the
  container: read-only, without capabilities, on a network apart from Qdrant,
  Redis and the other services. It has a way out to the internet and the LAN.
- The container runs all the time (`restart: unless-stopped`), also while Talos
  restarts. Talos talks MCP to it over its standard input and output.
- **Tools are only on the admin page, never in the chat.** One of them may hand
  out access.
- If the variables include `AI_BASE_URL` and `AI_API_KEY`, a model server from
  Talos can be chosen for them. Values entered by hand win. A changed model
  server reaches the plugin when it is stopped and started again.
- If they include `DICTATION_BASE_URL`, the plugin gets the speech server of Talos
  by itself, from the RAG settings (`video_asr_url`) or `VIDEO_ASR_URL`. No model
  name comes along unless one is set by hand (`video_asr_model`,
  `VIDEO_ASR_MODEL`): the plugin asks the server, as Talos does
  (`src/speech_model.py`). Only for addresses ending in
  `/v1/audio/transcriptions`; the `/transcribe` service answers in another form.
  It can be switched off, an own address wins. The plugin is on a network of its
  own, so the address must be one of the host, not a container name. A change
  reaches the plugin when it is stopped and started again.
- Settings are in `data/agent_plugins.json`, entered values encrypted.
- Removing a plugin keeps its volume `<prefix>-<plugin>-<volume>`. To delete the
  data for good: `docker volume rm`.
- An image that exists on the host is not downloaded, so one built there under
  the plugin's image name works as well.

## Pages and updates

- A plugin can bring a page of its own ([MCP Apps](https://github.com/modelcontextprotocol/ext-apps)):
  a tool names it in `_meta.ui.resourceUri` (`ui://…`), and Talos reads it with
  `resources/read`. It appears in place of the single tools, which stay below it
  together with the variables. What there is to manage is up to the plugin;
  Talos knows nothing about it.
- The page is foreign code. `GET /api/admin/plugins/{name}/page` serves it with
  `Content-Security-Policy: sandbox allow-scripts; default-src 'none'; …`: an
  origin of its own, no cookies, no Talos API, no network. It talks to
  `PluginPage.tsx` over `postMessage` and can only call the tools of its own
  plugin, plus colours and language. External domains a page asks for
  (`_meta.ui.csp`) are not granted.
- **Update** looks into the repository the plugin came from. If the version
  there is another one, the button installs it; settings and data stay. If the
  new image can not be downloaded, the running container stays as it is.

## Mindpalace

The gateway for the Mindpalace apps is such a plugin. It stores the encrypted
notes, lets a person's devices sync, and passes AI requests to the model server.
It needs outgoing connections only (UDP, and HTTPS to a relay).

1. Repository `https://github.com/MosesCommitsFraud/mindpalace`, plus the branch
   if the plugin is not on the default one yet. Install **Mindpalace Gateway**.
2. Choose the model server. Empty `AI_MODEL` uses the first model it names, so a
   model change needs nothing here.
3. `RELAY_URL`: empty uses the public iroh relays, an `https://` address one's
   own. `off` does not work here: without a relay an invitation only holds the
   container's internal address, which no device reaches. In a company network,
   clear the outgoing connection to the relay with IT first.
4. From version 0.4.0 the plugin shows its own page: storage, files, people,
   team codes, settings. Create a team code there; everybody enters it under
   *Mehr › Geräte*. Further devices of a person are added from a paired one.

To try it from another computer: `gateway try <code>`.
