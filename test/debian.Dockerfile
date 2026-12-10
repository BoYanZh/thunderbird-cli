FROM node:22-trixie-slim
RUN apt-get update \
    && apt-get install -y --no-install-recommends thunderbird openssl ca-certificates xvfb xauth \
    && rm -rf /var/lib/apt/lists/*
USER node
WORKDIR /project
