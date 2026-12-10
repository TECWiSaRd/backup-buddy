# The accounts service. Build from the project root:
#   docker build -f accounts/Dockerfile .
FROM node:24-slim
WORKDIR /app
COPY lib/util.js lib/auth.js lib/netcrypto.js ./lib/
COPY accounts/server.js ./accounts/
RUN mkdir /data && chown node:node /data
USER node
ENV DATA_DIR=/data PORT=8090
EXPOSE 8090
CMD ["node", "--disable-warning=ExperimentalWarning", "accounts/server.js"]
