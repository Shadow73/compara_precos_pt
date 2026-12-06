# Comparador de preços de supermercados

Pesquisa e compara preços no **Auchan, Pingo Doce, Continente e Lidl** — e
cesta de compras com o total por superfície. Backend Node/Express (porta
3001) + frontend Vite/React; o zip corre tudo num único servidor.

## Correr

```bash
npm install
npm start        # API em :3001 e o frontend servido pelo mesmo servidor
```

Todas as opções (estratégias, cookies, fallback de browser) estão documentadas
no `.env.example`.

## Como os preços são obtidos

| Superfície | Método | Notas |
|---|---|---|
| Auchan | HTTP + JSON embutido | funciona de qualquer IP |
| Pingo Doce | HTTP + JSON-LD | funciona de qualquer IP |
| Lidl | HTTP + HTML estático | funciona de qualquer IP |
| Continente | HTTP/2 + cookies (undici) | atrás do Cloudflare — ver secção seguinte |
| Intermarché | HTTP/2 + cookies, browser opcional | a borda recusa IPs de datacenter (502); em rede residencial funciona |

O Intermarché está desligado por defeito (ver `ENABLE_INTERMARCHE` no
`.env.example`) porque de IPs de datacenter nunca passa.

## No Render (ou outra cloud) o Continente dá 403 — e agora?

O continente.pt está atrás do **Cloudflare**, que pontua o IP de quem chama.
Os IPs de saída do Render são de datacenter e **partilhados por todos os
serviços da região** — a reputação é da gama, não tua. (Em out/2025 o Render
trocou as gamas de IP de saída; as atuais tendem a chegar "quentes" ao
Cloudflare.) O pedido nem chega ao site: morre na borda da CF — o `cf-ray` na
mensagem de erro mostra o nó onde (ex. `CDG` = Paris). Nenhum User-Agent,
cookie ou HTTP/2 contorna um bloqueio de reputação de IP; é o mesmo motivo
pelo qual o Intermarché dá 502 no Render.

Em ordem de esforço:

1. **Redeploy uma vez.** O IP concreto do serviço muda dentro da gama
   partilhada — se calhar numa com reputação limpa, o Continente volta a
   responder de imediato. (Se "funcionava no passado", é porque as gamas do
   Render conseguem passar; o bloqueio é intermitente, não universal.)
2. **Fallback de browser + bridge — a via prática no Render.** O playwright
   NÃO está nas dependências; instale-o no BUILD COMMAND do serviço:
   ```
   npm install && npx playwright install --with-deps chromium
   ```
   Com ele presente, o Chromium só lança quando o HTTP leva 403 (ou a variante
   vazia); ao passar no desafio, o `cf_clearance` é colhido automaticamente e
   gravado em `data/continente-bridge.json` — o HTTP fica desbloqueado durante
   horas e o browser raramente é preciso mais de uma vez. O `--with-deps`
   instala as bibliotecas de sistema do Chromium (requer build com root; em
   ambiente sem root, instale as libs com `apt-get` no build command).
   Atenção à RAM: no plano gratuito (512 MB) uma passagem de browser fica
   apertada (se o container morrer por memória, o serviço reinicia e tenta de
   novo); com 1 GB ou mais fica confortável.
3. **Aceitar o modo degradado.** Auchan/Pingo Doce/Lidl funcionam no Render; o
   Continente completo quando o backend corre localmente (IP residencial, sem
   VPN) — nesse cenário o Intermarché também passa a responder.

## Frontend no Vercel + backend no Render

O backend serve o frontend estático (basta apontar o domínio ao serviço) e
expõe `/api/search` e `/api/basket`. Para Vercel separado, defina
`CORS_ORIGIN` no backend (ver `.env.example`).
