# O projeto corre 100% HTTP puro — imagem Node leve (±80 MB) basta.
# (Antes usava mcr.microsoft.com/playwright:v1.48.0-jammy, ±2 GB.)
FROM node:20-slim

WORKDIR /app

COPY package.json ./
RUN npm install

COPY . .

# Fallback OPCIONAL de browser (só se o Cloudflare bloquear (403) ou servir a
# variante vazia ao Continente): descomente as duas linhas seguintes. A
# pesquisa do Continente é server-side rendered, pelo que o HTTP puro chega
# para o uso normal. (No Render sem Docker, use o BUILD COMMAND — ver README.)
# COPY --from=mcr.microsoft.com/playwright:v1.48.0-jammy /ms-playwright /ms-playwright
# RUN npm i playwright@1.48.0

ENV PORT=3001
EXPOSE 3001

CMD ["node", "server/index.js"]
