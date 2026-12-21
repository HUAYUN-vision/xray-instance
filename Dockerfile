# syntax=docker/dockerfile:1

FROM node:24-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts

FROM deps AS build
COPY . .
RUN npm run build && npm prune --omit=dev --ignore-scripts

# В официальном бинарнике Xray v26.11.9 уязвимы Go 1.27.3 и три модуля.
# Собираем тот же коммит с исправленной стандартной библиотекой и зависимостями.
FROM --platform=$BUILDPLATFORM golang:1.27.5-alpine AS xray
ARG XRAY_VERSION=26.11.9
ARG XRAY_COMMIT=676eaf66f8f05d4d558ee7a74b4736623d3feeb9
WORKDIR /src
RUN apk add --no-cache git ca-certificates \
  && git init -q \
  && git fetch --depth 1 https://github.com/XTLS/Xray-core.git "refs/tags/v${XRAY_VERSION}" \
  && git checkout --detach FETCH_HEAD \
  && test "$(git rev-parse HEAD)" = "${XRAY_COMMIT}"

ARG TARGETARCH
ARG COMPRESS_VERSION=v1.20.4
ARG DTLS_VERSION=v3.1.16
ARG X_NET_VERSION=v0.64.0
RUN --mount=type=cache,target=/go/pkg/mod \
    --mount=type=cache,target=/root/.cache/go-build \
    case "${TARGETARCH:-amd64}" in \
       amd64|arm64) GOARCH=${TARGETARCH:-amd64} ;; \
       *) echo "unsupported arch: ${TARGETARCH}" >&2; exit 1 ;; \
     esac \
  && set -- "github.com/klauspost/compress@${COMPRESS_VERSION}" \
            "github.com/pion/dtls/v3@${DTLS_VERSION}" \
            "golang.org/x/net@${X_NET_VERSION}" \
  && go get "$@" \
  && CGO_ENABLED=0 GOOS=linux GOARCH="${GOARCH}" \
     go build -mod=mod -o /out/xray -trimpath -buildvcs=false -gcflags="all=-l=4" \
       -ldflags="-s -w -buildid=" ./main \
  && go version -m /out/xray | awk '$1=="dep" {print $2 "@" $3}' > /tmp/modules \
  && for mod in "$@"; do grep -Fx "$mod" /tmp/modules || exit 1; done

FROM node:24-alpine AS runtime
# GLOBAL_PREFIX пустой: passimx-vpn-bot вызывает POST /commands без /api
ENV NODE_ENV=production \
  GLOBAL_PREFIX=""
WORKDIR /app
# npm/yarn/corepack в runtime не нужны — удаляем, чтобы уменьшить поверхность атаки (и находки Trivy)
# bash/openssl нужны скриптам xray, curl/jq — командам, которые приходят в POST /commands
RUN apk add --no-cache tini bash openssl curl jq ca-certificates \
  && apk upgrade --no-cache \
  && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
    /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /opt/yarn* /usr/local/bin/yarn*
COPY --from=xray /out/xray /usr/bin/xray
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY ./xray/scripts /xray/scripts
RUN sed -i 's/\r$//' /xray/scripts/*.sh && chmod -R 755 /xray/scripts
# Контейнер работает от root: xray слушает порт 443, API — 440 (привилегированные порты),
# а /xray/data на существующих серверах создан root-ом.
EXPOSE 440 443
HEALTHCHECK --interval=30s --timeout=3s --start-period=15s --retries=3 \
  CMD wget -qO- http://127.0.0.1:${API_PORT:-${PORT:-3000}}/health/live || exit 1
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["/bin/bash", "/xray/scripts/start.sh"]
