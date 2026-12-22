# The program people install on their own machines, for every system it runs on: the pod puts it into the packages
# they download, and runs it itself as its way to a device's daemon.
FROM golang:1.26-alpine AS device
WORKDIR /src
COPY device ./
ARG DEVICE_VERSION=dev
# Override when proxy.golang.org is unreachable: docker compose build --build-arg GOPROXY=https://goproxy.cn,direct
ARG GOPROXY=https://proxy.golang.org,direct
ENV GOPROXY=$GOPROXY
RUN --mount=type=cache,target=/root/.cache/go-build --mount=type=cache,target=/go/pkg/mod VERSION=$DEVICE_VERSION sh build.sh

# One image for the pod: Node runs the TypeScript sources as they are. The agents' loops run here; what they do to
# files and with commands happens on the service's own machine, which the pod reaches by ssh, and on people's devices,
# which connect to it themselves.
FROM node:24-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends openssh-client ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY src ./src
COPY web ./web
COPY prompts ./prompts
COPY skills ./skills
COPY --from=device /src/bin ./device/bin

RUN useradd --uid 10001 --create-home superpi && mkdir -p /var/lib/superpi && chown superpi /var/lib/superpi
USER superpi
ENV DATA_DIR=/var/lib/superpi PORT=8080
EXPOSE 8080
CMD ["node", "--no-warnings", "src/main.ts"]
