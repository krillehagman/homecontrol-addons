# A fixed base image: the Supervisor passes its own BUILD_FROM (an image without Node), so the
# Dockerfile must not read that build argument. build.yaml is deprecated and is not used.
FROM node:24-alpine

# Same relative layout as the source repository, so the recorder's imports resolve unchanged.
WORKDIR /app
COPY app/ /app/
RUN chmod -R a-w /app

ENV NODE_ENV=production
# node runs as PID 1 and stops cleanly on SIGTERM (history is closed, coverage marked).
CMD ["node", "--no-warnings=ExperimentalWarning", "/app/addon.ts"]
