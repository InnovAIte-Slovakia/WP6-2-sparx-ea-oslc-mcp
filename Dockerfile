# Runtime is Bun: the Streamable HTTP transport is built on Bun.serve. Two dependencies
# were incompatible with Bun and killed the server at startup, both fixed in code rather
# than by changing runtime: the Mongo driver (bson) is now loaded only when a Mongo store
# is configured, and ELK runs its worker as a real web worker under Bun.
#
# Fully qualified (docker.io/...): CI builds with buildah, which enforces short-name
# resolution and refuses `oven/bun` because it is not in its alias list.
FROM docker.io/oven/bun:1.3.13-debian AS build
WORKDIR /app

COPY package.json package-lock.json ./
RUN bun install

COPY tsconfig.json ./
COPY src ./src
RUN bun run build

FROM docker.io/oven/bun:1.3.13-debian AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    STREAMABLE_HTTP=true

# Install Python + FreeTDS + pyodbc for Windows Integrated Auth (NTLM) to SQL Server
RUN apt-get update -qq && \
    apt-get install -y -q --no-install-recommends \
        python3 \
        python3-pip \
        unixodbc \
        unixodbc-dev \
        freetds-dev \
        freetds-bin \
        tdsodbc && \
    pip3 install --no-cache-dir pyodbc --break-system-packages && \
    apt-get clean && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
RUN bun install --production

COPY --from=build /app/dist ./dist
COPY --from=build /app/dist/db_bridge.py ./dist/db_bridge.py
COPY .env.example ./.env.example
# The seeder and the public knowledge base, so the graph can be seeded from inside the
# cluster (k8s/seed-job.yaml) where the Neo4j service address resolves. .dockerignore keeps
# every methodology except the public ones out of the build context — .gitignore does not
# apply to a local build, which would otherwise ship an internal methodology in the image.
COPY scripts/seed-kb.mjs ./scripts/seed-kb.mjs
COPY rules-seed ./rules-seed

CMD ["bun", "run", "dist/index.js"]
