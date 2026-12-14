FROM node:22-bookworm-slim

RUN npm install -g pnpm@9.12.0 @expo/ngrok@4.1.0

USER user
WORKDIR /home/user

# Warm pnpm store under the runtime user
RUN mkdir -p /tmp/warm && cd /tmp/warm \
 && pnpm init \
 && pnpm add expo@52 react@18.3.1 react-native@0.76.5 \
 && cd /home/user && rm -rf /tmp/warm

CMD ["sleep", "infinity"]
