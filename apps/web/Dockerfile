# syntax=docker/dockerfile:1

# Node 22 to match CI and `engines.node` in package.json -- see the long note
# in apps/api/Dockerfile for why the three were made to agree. This stage only
# builds the bundle, but a bundle built on a Node the suite never ran on is
# still a bundle nothing tested.
# Both base images by digest as well as tag; Dependabot moves the digests.
FROM node:22-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a AS build
RUN corepack enable
WORKDIR /app
COPY . .
RUN pnpm install --frozen-lockfile && pnpm --filter @syntra/web build

# The unprivileged nginx image never needs root or NET_BIND_SERVICE. It listens
# on 8080, which lets the Kubernetes deployment enforce runAsNonRoot and drop
# every capability. The useful readiness signal for this service is the API's,
# and
#     docker-compose.yml already gates `web` on `api`'s health check. A probe
#     here would report that nginx is up, which it always is.
#
# The 1.30 stable line: 1.27 was a mainline branch, last rebuilt in June 2025.
FROM nginxinc/nginx-unprivileged:1.31-alpine@sha256:b5047b9b76845eac124358373c6852377c52e4b05834a47647e955dd91cb8f1e AS runtime
# The Alpine fixes published since the pinned base was built; CI's image scan
# fails on a fixable HIGH or CRITICAL.
USER root
RUN apk upgrade --no-cache
COPY --from=build /app/apps/web/dist /usr/share/nginx/html
COPY apps/web/nginx.conf /etc/nginx/conf.d/default.conf

# The base image already defaults to this unprivileged account, but stating it
# explicitly makes the runtime invariant auditable by static image scanners.
USER 101
