FROM node:24-bookworm AS build
WORKDIR /app
RUN npm install --global pnpm@10.30.3
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY tsconfig.json ./
COPY src ./src
COPY examples ./examples
RUN pnpm build && CI=true pnpm prune --prod

FROM node:24-bookworm-slim
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
RUN mkdir data && chown node:node data
USER node
ENV HOST=0.0.0.0 PORT=4380 NODE_ENV=production
EXPOSE 4380
CMD ["node", "dist/examples/server.js"]
