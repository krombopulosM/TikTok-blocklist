FROM node:22-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY server ./server
COPY public ./public
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8080 HARBOR_DATA=/data NODE_OPTIONS=--no-warnings
VOLUME /data
EXPOSE 8080
USER node
CMD ["node", "server/index.js"]
