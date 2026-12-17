FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production PORT=8000 DB_PATH=/data/analytics.db TRUST_PROXY=1
COPY package.json server.js geoip.js mailer.js telegram.js monitor.js legal.js gaimport.js ./
COPY public ./public
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 8000
VOLUME ["/data"]
CMD ["node", "--disable-warning=ExperimentalWarning", "server.js"]
