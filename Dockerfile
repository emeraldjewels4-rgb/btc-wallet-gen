FROM node:26-alpine@sha256:454d0b047f8c94058fee4e5c4c05c6ff84eb61989321c334cbb6f343f295a9eb
WORKDIR /app
COPY package.json package-lock.json install-hooks.mjs ./
RUN npm ci --omit=dev
COPY . .
# The runtime needs node and its installed modules, not npm's own bundled
# packages, which are the high-severity findings the image scan gates on.
RUN rm -rf /usr/local/lib/node_modules/npm \
            /usr/local/lib/node_modules/corepack \
            /usr/local/bin/npm \
            /usr/local/bin/npx \
            /usr/local/bin/corepack \
            /usr/local/bin/yarn \
            /usr/local/bin/yarnpkg
# Drop privileges for the runtime.
RUN chown -R node:node /app
USER node
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD node wallet.mjs --help || exit 1
