# AIChat 应用容器：Node 24 运行时，监听 3190
FROM node:24-bookworm-slim

ENV NODE_ENV=production \
    PORT=3190 \
    HOST=0.0.0.0

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY . .

EXPOSE 3190

CMD ["node", "server.js"]
