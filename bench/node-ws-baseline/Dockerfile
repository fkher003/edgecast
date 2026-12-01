FROM node:22-alpine

WORKDIR /app
COPY bench/node-ws-baseline/package.json ./
RUN npm install --omit=dev
COPY bench/node-ws-baseline/server.mjs ./

ENV NODE_ENV=production
ENV PORT=8081
EXPOSE 8081

CMD ["node", "server.mjs"]
