FROM node:24-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json server/package.json
COPY web/package.json web/package.json
RUN npm ci

FROM deps AS build
COPY server server
COPY web web
RUN npm run build --workspace=web
RUN npm run typecheck --workspace=server

FROM node:24-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    PORT=8787 \
    DB_PATH=/app/data/data.sqlite \
    WEB_DIST_PATH=/app/web/dist
COPY package.json package-lock.json ./
COPY server/package.json server/package.json
COPY web/package.json web/package.json
RUN npm ci --omit=dev --workspace=server && npm cache clean --force
COPY --from=build /app/server/src /app/server/src
COPY --from=build /app/web/dist /app/web/dist
RUN mkdir -p /app/data
EXPOSE 8787
VOLUME ["/app/data"]
CMD ["npm", "run", "start", "--workspace=server"]
