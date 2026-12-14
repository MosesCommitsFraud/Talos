# ---- Stage 1: build the new React UI (web/ → web/dist) ----
FROM node:24-alpine AS webbuild
WORKDIR /web
# corepack picks the pnpm version pinned in package.json ("packageManager")
RUN corepack enable
COPY web/package.json web/pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY web/ ./
RUN pnpm run build

# ---- Stage 1b: build the documentation site (docs/ → docs_build) ----
# The docs are optional: a copy of the code without docs/ and mkdocs.yml still
# builds, the image then has an empty docs_build and the app serves no /docs
# (app.py mounts it only when index.html exists). COPY would fail on a missing
# source, so the stage reads the build context through a bind mount instead.
# That mount makes the step rerun on every context change; the pip cache mount
# keeps the rerun to the mkdocs build itself.
FROM python:3.12-slim AS docsbuild
WORKDIR /docs
RUN --mount=type=bind,target=/context \
    --mount=type=cache,target=/root/.cache/pip \
    set -eu; \
    mkdir -p docs_build; \
    if [ -f /context/mkdocs.yml ] && [ -d /context/docs ]; then \
        pip install -r /context/requirements-docs.txt; \
        cp -r /context/mkdocs.yml /context/docs .; \
        mkdocs build; \
    else \
        echo "no docs/ or mkdocs.yml in the build context: image is built without /docs"; \
    fi

# ---- Stage 1c: Node runtime for stdio MCP servers ----
# Debian's nodejs is too old for current MCP servers (REA needs >=22.19), so the
# app image takes node/npm/npx from the official multi-arch Node 24 image
# instead. glibc-based (not alpine) so the binary runs on python:3.12-slim.
FROM node:24-bookworm-slim AS noderuntime

# ---- Stage 2: the Talos app ----
FROM python:3.12-slim

# System deps for the Talos web/API container. Agent code execution happens in
# the separate talos-sandbox container, not in this app container.
# gosu lets the entrypoint drop privileges cleanly so signals still reach
# uvicorn directly (no extra shell layer like `su`/`sudo` would add).
#
# The apt dance below exists because deb.debian.org is a Fastly CDN that resets
# the connection when apt pipelines many small .debs at once. Pipeline-Depth 0 serialises
# the requests. Acquire::Retries does NOT rescue this on its own: it doesn't
# cover the OpenSSL "connection reset by peer" error class, which is why a build
# with Retries=5 already set still died on a single .deb. Hence the retry loop.
# The Verify-Peer bypass is one-shot, for the two bootstrap commands only: the
# base image can't verify the https sources we just rewrote until
# ca-certificates exists.
RUN set -eu; \
    sed -i 's|http://deb.debian.org|https://deb.debian.org|g' /etc/apt/sources.list.d/debian.sources; \
    printf '%s\n' \
        'Acquire::Retries "5";' \
        'Acquire::http::Pipeline-Depth "0";' \
        'Acquire::https::Pipeline-Depth "0";' \
        > /etc/apt/apt.conf.d/99-talos-apt-resilience; \
    apt-get update -o Acquire::https::Verify-Peer=false -o Acquire::https::Verify-Host=false; \
    apt-get install -y --no-install-recommends \
        -o Acquire::https::Verify-Peer=false -o Acquire::https::Verify-Host=false \
        ca-certificates; \
    ok=0; \
    for attempt in 1 2 3; do \
        if apt-get update && apt-get install -y --no-install-recommends \
            build-essential \
            curl \
            ffmpeg \
            git \
            gosu \
            libglib2.0-0 \
            libgl1 \
            libgomp1 \
            libsm6 \
            libxext6 \
            libxrender1 \
            libxcb1; \
        then ok=1; break; fi; \
        echo "apt install failed (attempt $attempt/3), retrying in 10s"; \
        sleep 10; \
    done; \
    [ "$ok" = 1 ]; \
    rm -rf /var/lib/apt/lists/*

# Node is NOT just build tooling: src/builtin_mcp.py and the admin-added MCP
# servers (Settings → MCP connections) launch stdio servers via `npx` at runtime.
COPY --from=noderuntime /usr/local/bin/node /usr/local/bin/node
COPY --from=noderuntime /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
    && node --version && npm --version

# MSSQL connectivity uses the pymssql / FreeTDS stack (see _build_external_sql_url:
# `mssql+pymssql://`). The pinned pymssql wheel bundles FreeTDS statically, so no
# unixodbc / msodbcsql / FreeTDS system packages are needed here. This matches the
# sandbox image (freetds-dev + pymssql). pyodbc / Microsoft ODBC are NOT used.

WORKDIR /app

# Install Python deps first (layer cache). Optional extras (PyMuPDF AGPL, etc.)
# are opt-in so the default image stays MIT-core; see requirements-optional.txt.
ARG INSTALL_OPTIONAL=false
# Large ARM64 wheels can stall on the package CDN. pip >=25.2 resumes
# interrupted downloads; connection retries alone do not cover that case.
# Keep downloaded wheels across failed builds without adding them to the image.
ARG PIP_DEFAULT_TIMEOUT=120
ARG PIP_RETRIES=10
ARG PIP_RESUME_RETRIES=10
RUN --mount=type=cache,target=/root/.cache/pip \
    python -m pip install --upgrade 'pip>=25.2,<27'
COPY requirements.txt requirements-optional.txt ./
RUN --mount=type=cache,target=/root/.cache/pip \
    python -m pip install -r requirements.txt \
    && if [ "$INSTALL_OPTIONAL" = "true" ]; then python -m pip install -r requirements-optional.txt; fi

# The BM25 sparse model of the hybrid search (Qdrant/bm25: stopwords and
# config, well under 1 MB) ships in the image. Otherwise fastembed fetches it
# from the HF Hub into /tmp on the first search after every container start —
# about a second added to that search, and a dependency on internet access at
# runtime. fastembed looks in its cache first, so nothing is fetched then.
# Own folder rather than FASTEMBED_CACHE_PATH, which also moves the local dense
# embedding fallback (src/embeddings.py) out of the data volume. Readable and
# writable for the PUID the entrypoint drops to.
ENV RAG_SPARSE_CACHE_DIR=/opt/talos-sparse-models
RUN python -c "from fastembed import SparseTextEmbedding; SparseTextEmbedding('Qdrant/bm25', cache_dir='/opt/talos-sparse-models')" \
    && chmod -R a+rwX /opt/talos-sparse-models

# LibreOffice (headless, no GUI) converts legacy .doc/.ppt/.rtf for RAG ingest
# (src/rag_formats.py). Part of the optional extras: it adds several hundred MB.
# Same CDN retry loop as the base packages above.
RUN if [ "$INSTALL_OPTIONAL" = "true" ]; then \
        set -eu; ok=0; \
        for attempt in 1 2 3; do \
            if apt-get update && apt-get install -y --no-install-recommends \
                libreoffice-writer-nogui libreoffice-impress-nogui libreoffice-calc-nogui; \
            then ok=1; break; fi; \
            echo "libreoffice install failed (attempt $attempt/3), retrying in 10s"; \
            sleep 10; \
        done; \
        [ "$ok" = 1 ]; \
        rm -rf /var/lib/apt/lists/*; \
    fi

# Copy app code
COPY . .

# React UI bundle (served at /)
COPY --from=webbuild /web/dist ./web/dist

# Documentation site (served at /docs)
COPY --from=docsbuild /docs/docs_build ./docs_build

# Create data directory (mount a volume here for persistence)
RUN mkdir -p data logs services/cache/search

# Entrypoint that drops to PUID/PGID (default 1000:1000) and repairs
# ownership on the bind-mounted /app/data and /app/logs. Without this,
# the container runs as root and writes root-owned files into host
# bind mounts — any later non-root run (or a host user trying to
# update them) silently fails on EPERM, breaking skill extraction,
# prefs persistence, mail attachments, etc.
COPY docker/entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh

# Build identity. Baked in last so a new commit doesn't invalidate any layer
# above it. TALOS_BUILD_HASH is the git sha CI built from; TALOS_IMAGE_TAG is
# the immutable GHCR tag that carries this build. Both stay at their dev
# defaults for local `docker compose -f docker-compose.dev.yml build`, which is
# how /api/version reports whether it's serving a released image or a local one.
ARG TALOS_BUILD_HASH=dev-build
ARG TALOS_IMAGE_TAG=dev
# The release tag CI built from ("v0.2.0"), or "dev" for anything else. This is
# the only place a version number exists — there is no literal in the source.
ARG TALOS_VERSION=dev
ENV TALOS_BUILD_HASH=${TALOS_BUILD_HASH} \
    TALOS_IMAGE_TAG=${TALOS_IMAGE_TAG} \
    TALOS_VERSION=${TALOS_VERSION}

EXPOSE 7000

ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
CMD ["uvicorn", "app:app", "--host", "0.0.0.0", "--port", "7000"]
