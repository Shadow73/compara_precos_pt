// Adapter: Intermarché (intermarche.pt) — HTTP puro, SEM Playwright
//
// DESCOBERTA (nov/2026, verificada contra o site real): a pesquisa é
// server-side rendering em
//     https://intermarche.pt/search/<termo>
// e os produtos vêm EMBUTIDOS no HTML: tiles no formato "Marca - Nome",
// preço "0,90 €", preço por unidade "0,90 €/L" | "3,90 €/Kg" | "4,99 €/Unidade"
// e promos "Artigo de Folheto" + "Oferta válida … até dd/mm/aaaa" e
// "15% a acumular no cartão". Cada produto tem um link /product/<slug>/<ean> —
// esse padrão de href é a âncora da extração (independente de classes CSS,
// que mudam com frequência).
//
// PREÇOS: nacionais/online ("As compras online ao mesmo preço que na sua
// loja"), sem seleção de loja.
//
// BLOQUEIOS (verificados nov/2026):
//   • IPs de datacenter: a borda (Google Cloud LB) responde um 502 nu — até
//     robots.txt. Bloqueio por IP, não há nada a fazer por HTTP; em Render a
//     superfície falha rápido e as restantes seguem (a API trata bem isso).
//   • IPs residenciais com cliente "não-navegador": HTTP 403. O site usa
//     proteção anti-bot (DataDome) que avalia TLS, protocolo, headers e
//     cookies. O fetch nativo do Node fala HTTP/1.1 com TLS de OpenSSL — é
//     detetável. Mitigações implementadas (tudo sem Playwright, por ordem):
//       1. HTTP/2 via undici (Agent allowH2) — um Chrome real fala h2;
//          falar h1.1 com UA do Chrome é um sinal de bot. Sem undici (ou se
//          o h2 falhar), cai para o fetch nativo.
//       2. Warm-up: à 1.ª visita vai à homepage colher cookies (Set-Cookie)
//          e reenvia-os na pesquisa, com Referer — como um browser.
//       3. Cookie "datadome" do utilizador: DATADOME_COOKIE ou o ficheiro
//          datadome-cookie.txt (copiar do DevTools do browser; costuma valer
//          dias/semanas). É o caminho garantido quando persistem 403.
//   INTERMARCHE_DEBUG=true mostra no terminal status, cookies e trecho do
//   corpo das respostas (essencial para diagnosticar novos bloqueios).
//   INTERMARCHE_UA substitui o User-Agent (útil quando se usa o cookie
//   "datadome", que fica ligado ao UA do browser que o emitiu).
//
// EXTRAÇÃO em cascata (a 1.ª que produza ofertas ganha):
//   1) padrão href /product/… + texto do tile (principal — independe do
//      framework e de classes CSS)
//   2) JSON-LD (Product/ItemList)
//   3) ilhas JSON embutidas (__NUXT_DATA__/__NEXT_DATA__/outros)
//
// Detalhe importante dos preços (verificado em nov/2026): no tile, o preço
// atual vem imediatamente ANTES do preço por unidade, colado a ele
// ("0,90 €0,90 €/L"). O extrator escolhe como preço o valor € que termina
// mesmo antes do €/unidade — assim um eventual preço antigo riscado no tile
// nunca é confundido com o preço real.

import { readFileSync } from 'node:fs';

const BASE = 'https://intermarche.pt';
const MAX_RESULTS = 30;
const RETRIES = 2; // 2.ª tentativa só para erros de rede transitórios
const RETRY_SLEEP_MS = 600;
const HTTP_TIMEOUT_MS =
  Number(process.env.INTERMARCHE_TIMEOUT_MS) > 0
    ? Number(process.env.INTERMARCHE_TIMEOUT_MS)
    : 12000;
const WARMUP_TIMEOUT_MS = 8000;
const DEBUG = /^(true|1|yes)$/i.test(process.env.INTERMARCHE_DEBUG ?? '');

const HEADERS = {
  'user-agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  accept:
    'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
  'accept-language': 'pt-PT,pt;q=0.9,en;q=0.8',
  'sec-ch-ua': '"Chromium";v="131", "Google Chrome";v="131", "Not-A.Brand";v="99"',
  'sec-ch-ua-mobile': '?0',
  'sec-ch-ua-platform': '"Windows"',
  'sec-fetch-dest': 'document',
  'sec-fetch-mode': 'navigate',
  'sec-fetch-site': 'none',
  'sec-fetch-user': '?1',
  'upgrade-insecure-requests': '1',
};

const BLOCKED_RE =
  /captcha-delivery|datadome|temporariamente restrito|just a moment/i;
// Erros que valem uma 2.ª tentativa (falha de rede/trânsito). Um bloqueio da
// borda (HTTP 502/anti-bot) NÃO é transitório — repetir só atrasaria o erro.
const TRANSIENT_RE =
  /timeout|timed out|aborted|network|fetch failed|socket|enotfound|econnreset|eai_again|incomplete|unexpected end/i;

// ─── Camada HTTP: h2 (undici) + cookies + warm-up ───────────────────────────

// Os testes substituem globalThis.fetch por um stub; capturamos o nativo no
// load do módulo para detetar a substituição e respeitar o stub (que não
// aceita dispatcher). Fora dos testes, usamos o fetch do undici com Agent
// (HTTP/2) — o do npm, para garantir compatibilidade Agent/fetch.
const NATIVE_FETCH = globalThis.fetch;
let undici = null;
let agent = null;
const undiciReady = import('undici')
  .then((m) => {
    undici = m;
    agent = new m.Agent({ allowH2: true });
  })
  .catch(() => {
    undici = null; // undici não instalado → segue com o fetch nativo (h1.1)
    agent = null;
  });

async function httpFetch(url, { headers, signal }) {
  const fetchNow = globalThis.fetch;
  if (fetchNow !== NATIVE_FETCH) {
    return fetchNow(url, { headers, signal, redirect: 'follow' });
  }
  await undiciReady;
  if (undici) {
    try {
      return await undici.fetch(url, {
        headers,
        signal,
        redirect: 'follow',
        dispatcher: agent,
      });
    } catch (err) {
      // Timeout é do próprio pedido — não faz sentido repetir em h1.1.
      if (err?.name === 'TimeoutError' || err?.name === 'AbortError') throw err;
      console.log(`[intermarche] HTTP/2 falhou (${err?.message ?? err}) — tentando HTTP/1.1`);
    }
  }
  return NATIVE_FETCH(url, { headers, signal, redirect: 'follow' });
}

// ── Jar de cookies em memória (com o cookie "datadome" do utilizador) ───────

const jar = new Map();
(function seedJar() {
  const dd = readUserDatadome();
  if (dd) jar.set('datadome', dd);
})();

function readUserDatadome() {
  let v = (process.env.DATADOME_COOKIE ?? '').trim();
  if (!v) {
    try {
      v = readFileSync('datadome-cookie.txt', 'utf8').trim();
    } catch {
      // sem ficheiro — segue sem cookie
    }
  }
  if (!v) return null;
  v = v.replace(/^["']+|["']+$/g, ''); // aspas copiadas por acidente
  const m = v.match(/^datadome=(.+)$/i); // valor com prefixo "datadome="
  return (m ? m[1] : v) || null;
}

function harvestCookies(res) {
  try {
    for (const sc of res.headers.getSetCookie?.() ?? []) {
      const pair = sc.split(';')[0];
      const i = pair.indexOf('=');
      if (i > 0) jar.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
    }
  } catch {
    // Response de teste sem getSetCookie — ignora
  }
}

function cookieHeader() {
  return [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
}

// ── Warm-up: 1.ª visita colhe cookies, como um browser faria ────────────────

let warmupPromise = null;
function ensureWarmup() {
  if (!warmupPromise) {
    warmupPromise = (async () => {
      if (jar.size > 0) return; // cookie do utilizador presente → sem warm-up
      try {
        const res = await httpFetch(`${BASE}/`, {
          headers: buildHeaders(),
          signal: AbortSignal.timeout(WARMUP_TIMEOUT_MS),
        });
        await res.text(); // drena o corpo (devolve a ligação ao pool)
        harvestCookies(res);
      } catch {
        // best-effort: sem cookies também se tenta a pesquisa
      }
    })();
  }
  // A pesquisa espera no máx. 1,5 s pelos cookies; se o warm-up demorar mais,
  // segue sem eles (o warm-up continua em background e beneficia as seguintes).
  return Promise.race([warmupPromise, new Promise((r) => setTimeout(r, 1500))]);
}

function buildHeaders({ referer } = {}) {
  const h = { ...HEADERS };
  if (process.env.INTERMARCHE_UA) {
    h['user-agent'] = process.env.INTERMARCHE_UA;
    // sem a versão exata do Chrome do utilizador, os client hints mentiriam
    delete h['sec-ch-ua'];
    delete h['sec-ch-ua-mobile'];
    delete h['sec-ch-ua-platform'];
  }
  if (referer) {
    h.referer = referer;
    h['sec-fetch-site'] = 'same-origin';
  }
  const cookie = cookieHeader();
  if (cookie) h.cookie = cookie;
  return h;
}

// ─── Pesquisa ───────────────────────────────────────────────────────────────

export async function searchIntermarche(query) {
  const url = `${BASE}/search/${encodeURIComponent(query)}`;
  await ensureWarmup();

  let last = null;
  for (let attempt = 1; attempt <= RETRIES; attempt++) {
    const http = await tryHttp(url);
    if (http.offers.length > 0) {
      const filtered = filterByQuery(http.offers, query);
      return dedupe(filtered).slice(0, MAX_RESULTS);
    }
    last = http;
    if (attempt < RETRIES && TRANSIENT_RE.test(http.reason)) {
      await new Promise((r) => setTimeout(r, RETRY_SLEEP_MS));
      continue;
    }
    break;
  }

  if (DEBUG) debugFailure(last);
  console.log(`[intermarche] falhou: ${last.reason}`);
  throw new Error(failureMessage(last));
}

async function tryHttp(url) {
  try {
    const res = await httpFetch(url, {
      headers: buildHeaders({ referer: `${BASE}/` }),
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
    const body = await res.text();
    harvestCookies(res);
    const challenged = BLOCKED_RE.test(body);
    if (!res.ok) {
      return { offers: [], status: res.status, challenged, reason: `HTTP ${res.status}`, body };
    }
    if (challenged) {
      return { offers: [], status: res.status, challenged: true, reason: 'desafio anti-bot no HTML', body };
    }
    const offers = extractOffers(body);
    return {
      offers,
      status: res.status,
      challenged: false,
      reason: offers.length ? 'ok' : 'sem produtos no HTML',
      body,
    };
  } catch (err) {
    return { offers: [], status: 0, challenged: false, reason: err?.message ?? 'erro de rede' };
  }
}

function debugFailure(http) {
  const snippet = http.body
    ? stripTags(http.body).replace(/\s+/g, ' ').trim().slice(0, 300)
    : '(sem corpo)';
  console.log(
    `[intermarche][debug] status=${http.status || 'n/d'} desafio=${http.challenged} cookies=${jar.size} corpo: ${snippet}`,
  );
}

function failureMessage(http) {
  const cookieHint =
    `Para ultrapassar sem Playwright: copie o cookie "datadome" do seu navegador ` +
    `(F12 → Application → Cookies → https://intermarche.pt) para a variável ` +
    `DATADOME_COOKIE ou para o ficheiro datadome-cookie.txt, na raiz do projeto.`;
  if (http.challenged) {
    return (
      `O Intermarché respondeu com um desafio anti-bot (DataDome) a clientes que não ` +
      `parecem um navegador. ${cookieHint} Se persistir, defina também INTERMARCHE_UA ` +
      `com o User-Agent do seu navegador.`
    );
  }
  if ((http.status ?? 0) >= 500) {
    return (
      `A pesquisa no intermarche.pt falhou (${http.reason}). A borda do site recusa ` +
      `este IP (típico de datacenter/VPN — verificado: até robots.txt responde 502). ` +
      `De uma rede residencial deve funcionar.`
    );
  }
  if (http.status === 403 || http.status === 429) {
    return (
      `O intermarche.pt recusou o pedido (HTTP ${http.status}). Pode ser a proteção ` +
      `anti-bot (DataDome) ou um limite temporário de pedidos. ${cookieHint} ` +
      `Se falhar sempre, INTERMARCHE_DEBUG=true mostra detalhes no terminal.`
    );
  }
  return `A pesquisa no intermarche.pt falhou (${http.reason ?? 'motivo desconhecido'}). Verifique a rede ou suba INTERMARCHE_TIMEOUT_MS.`;
}

// ─── Extração em cascata ────────────────────────────────────────────────────

function extractOffers(html) {
  // 1) padrão href/texto — principal: só depende do href /product/<slug>/<ean>
  const offers = extractFromProductLinks(html);
  if (offers.length > 0) return offers;

  // 2) JSON-LD (Product / ItemList)
  const ld = parseJsonLd(html);
  if (ld.length > 0) return ld;

  // 3) ilhas JSON (framework) — objeto genérico {name/title, price, url}
  return extractFromJsonIslands(html);
}

// ── 1) href /product/… + texto do tile ──────────────────────────────────────

// Aceita href relativo ou absoluto (com ou sem www), capturando o caminho
// /product/…. matchAll em vez de exec: regexes /g partilhadas entre pesquisas
// paralelas têm lastIndex comum (bug clássico de concorrência — ver lidl.js).
const ANCHOR_RE =
  /<a\b[^>]*href="(?:https?:\/\/(?:www\.)?intermarche\.pt)?(\/product\/[^"#?]+)"[^>]*>([\s\S]*?)<\/a>/gi;

// Preço "standalone": € NÃO seguido de "/" — os preços por unidade vêm sempre
// como "€/L", "€/Kg", "€/Unidade", pelo que o lookahead exclui os unitários e
// sobra apenas o preço do produto. O lookbehind impede que o número comece a
// meio de outro (sem ele, "…até 12/11/20260,90 €" — data colada ao preço —
// seria lido como "60,90 €"). Versão /g só para matchAll (que clona o regex —
// não sofre do lastIndex partilhado entre pesquisas paralelas); para .test()
// usa-se HAS_PRICE_RE, sem /g.
const PRICE_TOKEN_RE = /(?<![\d.,])(\d{1,3}(?:[. ]\d{3})*,\d{2})\s*€(?!\s*\/)/g;
const HAS_PRICE_RE = /(?<![\d.,])\d{1,3}(?:[. ]\d{3})*,\d{2}\s*€(?!\s*\/)/;

const UNIT_RE =
  /(?<![\d.,])(\d{1,3}(?:[. ]\d{3})*,\d{2})\s*€\s*\/\s*(unidade|un|kilo|kg|litro|l)\b/i;

function extractFromProductLinks(html) {
  const anchors = [...html.matchAll(ANCHOR_RE)].map((m) => ({
    href: m[1],
    inner: m[2],
    end: m.index + m[0].length,
    start: m.index,
  }));
  if (anchors.length === 0) return [];

  const offers = [];
  for (let i = 0; i < anchors.length; i++) {
    const a = anchors[i];
    // texto do tile = texto do link + o que o segue até ao próximo link
    // (preço, €/unidade e promoções ficam entre os dois <a>)
    const nextStart = i + 1 < anchors.length ? anchors[i + 1].start : Math.min(html.length, a.end + 3000);
    const seg = stripTags(`${a.inner} ${html.slice(a.end, Math.max(a.end, nextStart))}`);

    if (/dispon[ií]vel brevemente/i.test(seg) && !HAS_PRICE_RE.test(seg)) continue; // sem preço → salta

    const unitM = seg.match(UNIT_RE);
    const priceM = pickPrice(seg, unitM);
    if (!priceM) continue;
    const price = parsePrice(priceM[1]);
    if (!Number.isFinite(price) || price <= 0) continue;

    const ean = (a.href.match(/\/(\d{6,})$/) || [])[1];

    // Promoções (verificadas no site real, nov/2026):
    //   "Artigo de Folheto" + "Oferta válida na compra deste produto até 12/11/2026"
    //   "15% a acumular no cartão: na compra deste produto até 18/11/2026"
    const promoBits = [];
    if (/artigo de folheto/i.test(seg)) {
      const until = seg.match(/oferta v[áa]lida[^\d]{0,60}(\d{2}\/\d{2}\/\d{4})/i);
      promoBits.push(until ? `folheto até ${until[1]}` : 'artigo de folheto');
    }
    const acum = seg.match(/(\d{1,2})\s*%\s*a acumular no cart/i);
    if (acum) promoBits.push(`${acum[1]}% a acumular no cartão`);

    // texto do link: "Marca - Nome" (convenção do site) — pode incluir o
    // preço se o tile for todo link, por isso corta no primeiro €
    let linkText = stripTags(a.inner).replace(/\s+/g, ' ').trim();
    const euroCut = linkText.search(/\d{1,3}(?:[. ]\d{3})*,\d{2}\s*€/);
    if (euroCut > 0) linkText = linkText.slice(0, euroCut).trim();
    const dash = linkText.indexOf(' - ');
    const brand = dash > 0 ? linkText.slice(0, dash).trim() : '';
    const name = dash > 0 ? linkText.slice(dash + 3).trim() : linkText;

    if (!name || name.length < 3) continue;

    offers.push({
      supermarket: 'Intermarché',
      brand,
      name,
      price,
      unitPrice: unitM ? parsePrice(unitM[1]) : undefined,
      unit: unitM ? normalizeUnit(unitM[2]) : undefined,
      promo: promoBits.length ? promoBits.join(' · ') : undefined,
      url: new URL(a.href.split('?')[0], BASE).href,
      _key: ean ?? undefined,
    });
  }
  return offers;
}

// O preço do produto é o valor € que termina imediatamente antes do €/unidade
// ("0,90 €0,90 €/L" — padrão real do site). Se houver preço antigo riscado no
// tile ("1,07 € … 0,90 €0,90 €/L"), só o adjacente ao unitário é escolhido.
function pickPrice(seg, unitM) {
  const tokens = [...seg.matchAll(PRICE_TOKEN_RE)];
  if (tokens.length === 0) return null;
  if (!unitM) return tokens[0];
  const before = tokens.filter((t) => t.index + t[0].length <= unitM.index);
  return before.length > 0 ? before[before.length - 1] : tokens[0];
}

function parsePrice(s) {
  return Number(String(s).replace(/[. ]/g, '').replace(',', '.'));
}

function normalizeUnit(u) {
  const s = u.toLowerCase();
  if (s === 'unidade' || s === 'un') return 'un';
  if (s === 'kilo') return 'kg';
  if (s === 'litro') return 'l';
  return s;
}

function stripTags(s) {
  return String(s)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/[ \t]+/g, ' ');
}

// ── 2) JSON-LD ──────────────────────────────────────────────────────────────

function parseJsonLd(html) {
  const offers = [];
  const re = /<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g;
  for (const m of html.matchAll(re)) {
    try {
      const data = JSON.parse(m[1]);
      const items = Array.isArray(data) ? data : [data];
      for (const item of items) {
        const nodes = item?.['@type'] === 'ItemList' ? item.itemListElement : [item];
        for (const n of nodes) {
          const p = n?.item ?? n;
          if (p?.['@type'] !== 'Product' || !p?.name) continue;
          const offer = Array.isArray(p.offers) ? p.offers[0] : p.offers;
          const price = Number(offer?.price ?? NaN);
          if (!Number.isFinite(price)) continue;
          offers.push({
            supermarket: 'Intermarché',
            brand: p.brand?.name ?? guessBrand(p.name),
            name: p.name,
            price,
            url: offer?.url || p.url
              ? new URL(String(offer?.url ?? p.url), BASE).href
              : undefined,
          });
        }
      }
    } catch {
      // ignora
    }
  }
  return offers;
}

// ── 3) ilhas JSON do framework (objetos com nome+preço) ─────────────────────

const ISLAND_RE =
  /<script[^>]*(?:id="__NUXT_DATA__"|id="__NEXT_DATA__"|type="application\/json")[^>]*>([\s\S]*?)<\/script>/g;

function extractFromJsonIslands(html) {
  const offers = [];
  for (const m of html.matchAll(ISLAND_RE)) {
    try {
      const json = JSON.parse(m[1]);
      walk(json, 0, offers);
    } catch {
      // payload grande ou devalue — ignora
    }
  }
  return offers;
}

function walk(node, depth, out) {
  if (depth > 12 || node == null) return;
  if (Array.isArray(node)) {
    for (const item of node) walk(item, depth + 1, out);
    return;
  }
  if (typeof node !== 'object') return;

  const name = node.name ?? node.title ?? node.productName ?? node.designation;
  if (typeof name === 'string' && name.length > 3 && !/^(produtos?|resultados)/i.test(name)) {
    const price = Number(node.price ?? node.currentPrice ?? node.priceValue ?? node.price?.value);
    if (Number.isFinite(price) && price > 0) {
      const url = node.url ?? node.productUrl ?? node.slug;
      out.push({
        supermarket: 'Intermarché',
        brand: (typeof node.brand === 'string' ? node.brand : node.brand?.name) ?? '',
        name,
        price,
        unitPrice: Number.isFinite(Number(node.unitPrice ?? node.pricePerUnit))
          ? Number(node.unitPrice ?? node.pricePerUnit)
          : undefined,
        url: typeof url === 'string' ? new URL(url, BASE).href : undefined,
      });
    }
  }
  for (const v of Object.values(node)) walk(v, depth + 1, out);
}

// ─── Utilitários ────────────────────────────────────────────────────────────

function filterByQuery(offers, query) {
  const words = normalize(query).split(/\s+/).filter(Boolean);
  if (words.length === 0) return offers;
  const matched = offers.filter((o) => {
    const hay = normalize(`${o.brand ?? ''} ${o.name}`);
    return words.every((w) => hay.includes(w));
  });
  return matched.length > 0 ? matched : offers;
}

function normalize(s) {
  return String(s)
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '');
}

function guessBrand(name) {
  const m = String(name).match(/^[A-ZÀ-Ý][\wà-ÿ’.-]*/);
  return m ? m[0] : '';
}

function dedupe(offers) {
  const seen = new Set();
  return offers.filter((o) => {
    const key = o._key || o.url || `${o.name}|${o.price}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
