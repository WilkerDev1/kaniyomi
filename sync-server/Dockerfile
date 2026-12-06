# syntax=docker/dockerfile:1
#
# Kaniyomi Sync Server — multi-stage build.
# Builder is pinned to the bookworm flavour of rust:1-slim so the binary links
# against the same glibc as the debian:bookworm-slim runtime.

FROM rust:1-slim-bookworm AS builder
WORKDIR /src

# 1) Dependency layer (cached until Cargo.toml / Cargo.lock change).
COPY Cargo.toml Cargo.lock ./
RUN mkdir src && echo 'fn main() {}' > src/main.rs \
 && cargo build --release --locked \
 && cargo clean --release --locked -p kaniyomi-sync \
 && rm -rf src

# 2) Application.
COPY src ./src
# touch: COPY keeps host mtimes, which can look older than the stub build.
RUN touch src/main.rs \
 && cargo build --release --locked \
 && install -m 0755 target/release/kaniyomi-sync /kaniyomi-sync

FROM debian:bookworm-slim AS runtime
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd --system --gid 10001 kaniyomi \
 && useradd --system --uid 10001 --gid kaniyomi --home-dir /data --no-create-home --shell /usr/sbin/nologin kaniyomi \
 && mkdir -p /data/custom-extensions \
 && chown -R kaniyomi:kaniyomi /data

COPY --from=builder /kaniyomi-sync /usr/local/bin/kaniyomi-sync

ENV KANIYOMI_DATA_DIR=/data \
    KANIYOMI_LISTEN=0.0.0.0:8787 \
    RUST_LOG=info

USER kaniyomi
VOLUME ["/data"]
EXPOSE 8787

# Built-in probe (no curl/wget needed in the image).
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["/usr/local/bin/kaniyomi-sync", "healthcheck"]

ENTRYPOINT ["/usr/local/bin/kaniyomi-sync"]
