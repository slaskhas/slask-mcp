# Sandbox image for the `run_shell` tool. Build with: npm run sandbox:build
#
# The container runs as the host user's uid/gid on a read-only root filesystem
# (see src/sandbox.ts), so everything must be installed at build time. Add the
# tools your projects need here, then rebuild.
FROM node:26-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PYTHONDONTWRITEBYTECODE=1

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      build-essential \
      ca-certificates \
      curl \
      git \
      jq \
      less \
      make \
      python3 \
      python3-pip \
      python3-venv \
      ripgrep \
      unzip \
      zip \
 && rm -rf /var/lib/apt/lists/* \
 && ln -s /usr/bin/python3 /usr/local/bin/python

# Get Rust
RUN curl https://sh.rustup.rs -sSf | bash -s -- -y

RUN echo 'source $HOME/.cargo/env' >> $HOME/.bashrc

# git refuses to operate on a bind-mounted repo owned by another uid.
RUN git config --system --add safe.directory /workspace \
 && git config --system --add safe.directory '*'

WORKDIR /workspace
