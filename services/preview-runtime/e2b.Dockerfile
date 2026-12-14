FROM node:20-bookworm-slim

ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH

RUN corepack enable && corepack prepare pnpm@9.12.0 --activate \
 && npm install -g @expo/ngrok@4.1.0

RUN useradd -m -u 1000 app
USER app
WORKDIR /home/app

# Warm the pnpm store + Expo caches so per-session installs are near-instant.
RUN mkdir -p /tmp/warm && cd /tmp/warm \
 && pnpm init \
 && pnpm add expo@52 react@18.3.1 react-native@0.76.5 \
 && pnpm store prune \
 && rm -rf /tmp/warm

# Pre-download Expo Go / Metro native bits so first `expo start` is fast.
RUN npx --yes expo-cli@latest --version || true

CMD ["sleep", "infinity"]