FROM node:22-bookworm-slim AS build
WORKDIR /app
RUN npm install -g pnpm@9.12.0
COPY package*.json tsconfig.json ./
RUN pnpm install --no-frozen-lockfile
COPY src ./src
RUN pnpm build

FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production
RUN npm install -g pnpm@9.12.0
COPY package*.json ./
RUN pnpm install --prod --no-frozen-lockfile
COPY --from=build /app/dist ./dist
EXPOSE 3001
CMD ["node", "dist/main.js"]
