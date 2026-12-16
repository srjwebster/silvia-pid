FROM node:20-alpine

WORKDIR /app

COPY vps-relay/package.json ./
RUN npm install --omit=dev

COPY vps-relay/server.js ./server.js
COPY index.html ./index.html

ENV PORT=3000
ENV INDEX_HTML_PATH=/app/index.html

EXPOSE 3000

CMD ["node", "server.js"]
