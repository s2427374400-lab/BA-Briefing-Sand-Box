FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY server.mjs ./
RUN mkdir -p /data && chown node:node /data
ENV PORT=1234 DATA_DIR=/data NODE_ENV=production
USER node
EXPOSE 1234
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1:1234/health || exit 1
CMD ["node", "server.mjs"]
