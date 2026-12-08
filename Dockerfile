FROM node:24-alpine
WORKDIR /app
COPY package.json package-lock.json install-hooks.mjs ./
RUN npm ci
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
