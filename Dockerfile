# SMART RAD – Laufzeit-Image. Keine npm-Abhängigkeiten: es werden nur package.json und src/ kopiert.
# Feste Node-Version: Updates kommen bewusst (Dockerfile ändern, testen, ./update.sh), nie zufällig beim Build.
FROM node:24.22.1-alpine3.24
WORKDIR /app
ENV NODE_ENV=production PORT=3000
COPY package.json ./package.json
COPY src/ ./src/
# Ohne Root-Rechte (compose.yaml setzt zusätzlich die UID/GID des Datenordners).
USER node
EXPOSE 3000
CMD ["node", "src/server.js"]
