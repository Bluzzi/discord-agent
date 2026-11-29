FROM node:26-alpine
WORKDIR /app

# Install PNPM:
RUN npm install -g pnpm

# Install dependencies:
COPY ./package.json ./pnpm-lock.yaml ./pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

# Copy all folders and files:
COPY . .

# Run the server as PID 1 so it receives SIGTERM and can finish in-flight work before stopping:
CMD ["node", "--import", "@swc-node/register/esm-register", "./src/main.ts"]
