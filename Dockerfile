# =========================================================================
# ShipPulse image — built by BOTH pipelines (Jenkins and GitHub Actions).
# The build stamp is passed as build-args so the running container can say
# exactly which commit, build and CI system produced it:
#   docker build --build-arg GIT_SHA=$(git rev-parse HEAD) --build-arg BUILT_BY=local -t shippulse:dev .
# MCA Trimester 5 - DevOps Lab 7 — Achindra Sharma (2547105)
# =========================================================================
FROM node:22-alpine

ARG APP_VERSION=1.0.0
ARG GIT_SHA=unknown
ARG BUILD_NUMBER=
ARG BUILT_BY=local
ARG BUILD_TIME=

LABEL org.opencontainers.image.title="ShipPulse" \
      org.opencontainers.image.source="https://github.com/Achindra2003/devops-lab7-cicd-shippulse" \
      org.opencontainers.image.revision="${GIT_SHA}" \
      org.opencontainers.image.version="${APP_VERSION}" \
      org.opencontainers.image.authors="Achindra Sharma <2547105>"

ENV NODE_ENV=production PORT=3000 \
    APP_VERSION=${APP_VERSION} GIT_SHA=${GIT_SHA} BUILD_NUMBER=${BUILD_NUMBER} \
    BUILT_BY=${BUILT_BY} BUILD_TIME=${BUILD_TIME}

WORKDIR /app
# Source is copied last-but-one so a code change never invalidates the base layers.
COPY --chown=node:node package.json server.js ./
COPY --chown=node:node public ./public

# Numeric UID: Kubernetes runAsNonRoot can only verify numeric users.
USER 1000
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/healthz || exit 1
# exec form: node is PID 1 and receives SIGTERM directly
CMD ["node", "server.js"]
