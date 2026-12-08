FROM node:24-bookworm-slim
WORKDIR /app
RUN mkdir -p /data && chown node:node /data
COPY package.json ./
COPY src/ ./src/
USER node
ENTRYPOINT ["node", "src/job-cli.js"]
CMD ["health"]
