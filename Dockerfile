FROM node:24
WORKDIR /app
COPY package.json package-lock.json install-hooks.mjs ./
RUN npm ci
COPY . .
