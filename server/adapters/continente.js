// Adapter: Continente (continente.pt) — com duas estratégias
//
// 1) HTTP — undici com HTTP/2 + warm-up de cookies + cheerio. A pesquisa é
//    SERVER-SIDE RENDERED: o HTML bruto (±2,7 MB) vem com os tiles todos
//    embutidos. O fetch nativo do Node fala HTTP/1.1 sem cookies — para o
//    Cloudflare isso é um bot (403); a camada h2+cookies replica um Chrome
//    real (ver "Camada HTTP" abaixo).
// 2) BROWSER — Playwright com perfil persistente (server/browser.js).
//    OPCIONAL (o playwright já não é dependência): só para quando o
//    Cloudflare desafia o IP mesmo com a camada 1) completa.
//    Instalar: npm i playwright && npx playwright install chromium
//
// ESTRUTURA REAL (confirmada com debug/ em out/2026):
//   <div class="product-tile ..." data-product-tile-impression="{"name":…,
//        "id":…, "price":4.29, "brand":"Continente", "category":…}">
//     link:     a[href*="/produto/"]            → /produto/<slug>-<id>.html
//     preço:    .pwc-tile--price-primary        → "4,29€"
//     promo:    .strike-through .value         → texto "4,69€" (preço anterior)
//     unidade:  .pwc-tile--price-secondary     → "5,72€/lt"
//   O JSON do atributo data-product-tile-impression é a fonte principal:
//   nome, preço e marca exatos, sem parsing de texto.

import * as cheerio from 'cheerio';
import { mkdir, writeFile } from 'fs/promises';
import { readFileSync } from 'fs';
import path from 'path';
import { fetchRendered, isBrowserAvailable, getBrowserCookies, getBrowserUA } from '../browser.js';

const BASE = 'https://www.continente.pt';
const SEARCH_URL = (q) => `${BASE}/pesquisa/?q=${encodeURIComponent(q)}`;

// ── Identidade do "browser" HTTP ──────────────────────────────────────────
// Um Chrome real fala HTTP/2, leva cookies de sessão (dwac_, __cf_bm…) e
// navega da homepage para a pesquisa com Referer/sec-fetch-site: same-origin.
// O UA é sorteado no arranque entre versões recentes do Chrome e acompanha
// sempre client hints coerentes (um UA sem hints coerentes é sinal de bot).
// CONTINENTE_UA substitui o UA (útil com cookies manuais — ver seedJar).
const UA_MAJORS = ['124', '126', '128', '131'];
const UA_MAJOR = UA_MAJORS[Math.floor(Math.random() * UA_MAJORS.length)];

const BASE_HEADERS = {
  'user-agent': `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${UA_MAJOR}.0.0.0 Safari/537.36`,
  'accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
  'accept-language': 'pt-PT,pt;q=0.9',
  'sec-ch-ua': `"Chromium";v="${UA_MAJOR}", "Google Chrome";v="${UA_MAJOR}", "Not-A.Brand";v="24"`,
  'sec-ch-ua-mobile': '?0',
  'sec-ch-ua-platform': '"Windows"',
  'sec-fetch-dest': 'document',
  'sec-fetch-mode': 'navigate',
  'sec-fetch-site': 'none',
  'sec-fetch-user': '?1',
  'upgrade-insecure-requests': '1',
};

const MAX_RESULTS = 30;
const strategy = process.env.CONTINENTE_STRATEGY ?? 'auto';

// O HTTP é o caminho principal (a pesquisa é SSR). Quando o Cloudflare serve
// a variante vazia, o modo "auto" COM playwright instalado passa a ir
// diretamente ao browser após 3 falhas seguidas — poupa o fetch+parse em
// cada pesquisa. SEM playwright (por defeito), o HTTP é sempre tentado.
// (Reinicia com o processo; se o HTTP voltar a funcionar, a conta zera.)
let httpMissStreak = 0;
const HTTP_SKIP_AFTER_MISSES = 3;

export async function searchContinente(query) {
  const hasBrowser = (await isBrowserAvailable()) && strategy !== 'http';
  const useHttp =
    strategy === 'http' ||
    (strategy === 'auto' && (!hasBrowser || httpMissStreak < HTTP_SKIP_AFTER_MISSES));

  let httpResult = null;
  if (useHttp) {
    httpResult = await tryHttp(query);
    if (httpResult.offers.length > 0) {
      httpMissStreak = 0; // o HTTP funcionou — volta a ser o caminho rápido
      return httpResult.offers.slice(0, MAX_RESULTS);
    }
    if (!httpResult.error) {
      // página de resultados genuína sem tiles: "sem resultados" é uma
      // resposta válida (0 ofertas), não uma falha
      httpMissStreak = 0;
      return [];
    }
    httpMissStreak++;
  }

  if (strategy === 'http' || (strategy === 'auto' && !hasBrowser)) {
    // 'http' explícito ou 'auto' sem playwright instalado: modo HTTP puro,
    // sem fallback — reporta o erro HTTP real (o retry já correu em tryHttp)
    throw httpResult?.error ?? new Error('HTTP sem resultados');
  }

  try {
    return await searchWithBrowser(query);
  } catch (err) {
    if (httpResult?.error) {
      throw new Error(`HTTP: ${httpResult.error.message} · Browser: ${err.message}`);
    }
    throw err;
  }
}

// ─── Camada HTTP: h2 (undici) + cookies + warm-up ───────────────────────────
// (Espelha a do Intermarché — o racional está documentado lá: HTTP/2 via
// undici Agent, warm-up de cookies na homepage, escape hatch de cookies
// manuais. Os testes podem substituir globalThis.fetch — o NATIVE_FETCH
// capturado no load deteta isso e respeita o stub.)

const NATIVE_FETCH = globalThis.fetch;
let undici = null;
let agent = null;
const undiciReady = import('undici')
  .then((m) => {
    undici = m;
    agent = new m.Agent({ allowH2: true });
  })
  .catch(() => {
    undici = null; // undici não instalado → fetch nativo (h1.1)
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
      console.log(`[continente] HTTP/2 falhou (${err?.message ?? err}) — HTTP/1.1`);
    }
  }
  return NATIVE_FETCH(url, { headers, signal, redirect: 'follow' });
}

// Jar de cookies em memória, semeado com cookies manuais do utilizador:
// escape hatch para bloqueios persistentes do Cloudflare. Copiar os cookies
// do browser (F12 → Application → Cookies) NO MESMO IP do servidor:
//   CONTINENTE_COOKIES="cf_clearance=…; __cf_bm=…"  (ou ficheiro
//   continente-cookies.txt com essa linha). O cf_clearance fica ligado ao
//   par IP+UA — copie também o User-Agent do browser (about://version)
//   para CONTINENTE_UA.
const jar = new Map();
(function seedJar() {
  let raw = (process.env.CONTINENTE_COOKIES ?? '').trim();
  if (!raw) {
    try {
      raw = readFileSync('continente-cookies.txt', 'utf8').trim();
    } catch {
      // sem ficheiro — segue sem cookies
    }
  }
  if (!raw) return;
  for (const pair of raw.split(';')) {
    const i = pair.indexOf('=');
    if (i > 0) jar.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
  }
})();
const hasUserCookies = jar.size > 0;

// ── Bridge browser → HTTP ────────────────────────────────────────────────
// Quando o browser (fallback opcional) passa no Cloudflare, o cf_clearance
// que ele recebe vale para o par IP+UA que ELE usou. Colhemos cookie + UA
// para o caminho HTTP: as pesquisas seguintes voltam ao HTTP puro (rápido,
// sem relançar o Chromium) enquanto o cookie durar — tipicamente horas.
// Persiste em data/continente-bridge.json para sobreviver a reinícios.
const BRIDGE_FILE = path.resolve(process.cwd(), 'data', 'continente-bridge.json');
const BRIDGE_MAX_AGE_MS = 12 * 3600 * 1000;
const BRIDGE_COOKIES = new Set(['cf_clearance', '__cf_bm', '_cfuvid']);
let pinnedUA = null; // UA do browser que ganhou o cf_clearance

(function loadBridge() {
  if (hasUserCookies) return; // cookies manuais mandam sobre o bridge
  try {
    const b = JSON.parse(readFileSync(BRIDGE_FILE, 'utf8'));
    if (Date.now() - b.savedAt > BRIDGE_MAX_AGE_MS) return;
    if (!b.userAgent || !b.cookies) return;
    pinnedUA = b.userAgent;
    for (const [k, v] of Object.entries(b.cookies)) jar.set(k, v);
  } catch {
    // sem bridge gravado — o normal quando o IP não está bloqueado
  }
})();

// Corre depois de uma pesquisa de browser com sucesso (searchWithBrowser):
// atualiza o jar HTTP com o cf_clearance do browser e grava o bridge.
async function saveBridgeFromBrowser() {
  if (hasUserCookies) return; // o utilizador fornece os cookies dele
  try {
    const ua = getBrowserUA();
    const cookies = await getBrowserCookies();
    const keep = {};
    for (const c of cookies) {
      if (BRIDGE_COOKIES.has(c.name)) keep[c.name] = c.value;
    }
    if (!ua || Object.keys(keep).length === 0) return;
    pinnedUA = ua;
    for (const [k, v] of Object.entries(keep)) jar.set(k, v);
    // o HTTP acaba de ganhar cookies novos — voltar a tentá-lo em 'auto'
    httpMissStreak = 0;
    await mkdir(path.dirname(BRIDGE_FILE), { recursive: true });
    await writeFile(
      BRIDGE_FILE,
      JSON.stringify({ savedAt: Date.now(), userAgent: ua, cookies: keep }),
      'utf8',
    );
    if ('cf_clearance' in keep) {
      console.log('[continente] bridge browser→HTTP: cf_clearance colhido — próximas pesquisas por HTTP');
    }
  } catch {
    // best-effort: o bridge é otimização, nunca bloqueia a pesquisa
  }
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

function buildHeaders({ referer } = {}) {
  const h = { ...BASE_HEADERS };
  // CONTINENTE_UA (manual) ou o UA do bridge browser→HTTP: o cf_clearance
  // fica ligado ao par IP+UA — o HTTP tem de apresentar o MESMO UA.
  const uaOverride = process.env.CONTINENTE_UA || pinnedUA;
  if (uaOverride) {
    h['user-agent'] = uaOverride;
    const m = uaOverride.match(/Chrome\/(\d+)/);
    if (m) {
      h['sec-ch-ua'] = `"Chromium";v="${m[1]}", "Google Chrome";v="${m[1]}", "Not-A.Brand";v="24"`;
    } else {
      // UA sem versão de Chrome reconhecível — os client hints mentiriam
      delete h['sec-ch-ua'];
      delete h['sec-ch-ua-mobile'];
      delete h['sec-ch-ua-platform'];
    }
  }
  if (referer) {
    // navegação interna (homepage → pesquisa), como num browser real
    h.referer = referer;
    h['sec-fetch-site'] = 'same-origin';
  }
  const cookie = cookieHeader();
  if (cookie) h.cookie = cookie;
  return h;
}

// Warm-up: a 1.ª visita colhe os cookies da homepage, como um browser faria.
let warmupPromise = null;
function ensureWarmup() {
  if (!warmupPromise) {
    warmupPromise = (async () => {
      if (hasUserCookies) return; // cookies manuais → sem warm-up
      try {
        const res = await httpFetch(`${BASE}/`, {
          headers: buildHeaders(),
          signal: AbortSignal.timeout(8000),
        });
        await res.text(); // drena o corpo (devolve a ligação ao pool)
        harvestCookies(res);
      } catch {
        // best-effort: sem cookies também se tenta a pesquisa
      }
    })();
  }
  // A 1.ª pesquisa espera no máx. 2,5 s pelos cookies (a homepage demora
  // ±1,8 s); se o warm-up demorar mais, segue sem eles — ele continua em
  // background e beneficia as pesquisas seguintes.
  return Promise.race([warmupPromise, new Promise((r) => setTimeout(r, 2500))]);
}

// ─── Estratégia HTTP ────────────────────────────────────────────────────────

// Veredictos Cloudflare que alternam entre pedidos — vale a pena repetir.
const RETRYABLE_STATUS = new Set([403, 429, 503]);

function describeBlock(res) {
  const ray = res.headers.get('cf-ray');
  const rayTxt = ray ? ` (cf-ray ${ray})` : '';
  if (res.status === 403) {
    return (
      `HTTP 403 — o Cloudflare bloqueou o IP deste servidor${rayTxt}. ` +
      'Comum em hosts na cloud/VPN: teste de uma rede residencial. ' +
      'Alternativas: cookies manuais (CONTINENTE_COOKIES, ver .env.example) ' +
      'ou o fallback de browser (npm i playwright).'
    );
  }
  if (res.status === 429) return 'HTTP 429 — demasiados pedidos; aguarde uns instantes e repita.';
  return `HTTP ${res.status}`;
}

async function tryHttp(query) {
  await ensureWarmup();
  // A pesquisa é SSR: 200 com tiles embutidos é o normal. 403/429/503 e a
  // variante vazia alternam — o retry colhe os cookies da própria resposta
  // (o 403 traz um __cf_bm novo) e repete com eles.
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 1200));
    try {
      const res = await httpFetch(SEARCH_URL(query), {
        // depois do warm-up, a pesquisa é uma navegação interna (referer +
        // same-origin), como num browser real
        headers: buildHeaders({ referer: `${BASE}/` }),
        // Sem isto, uma ligação pendurada bloqueia até ao timeout do adapter
        signal: AbortSignal.timeout(8000),
      });
      harvestCookies(res);
      if (!res.ok) {
        if (RETRYABLE_STATUS.has(res.status) && attempt === 0) continue;
        return { offers: [], error: new Error(describeBlock(res)) };
      }
      const html = await res.text();
      const offers = parseOffers(html);
      if (offers.length > 0) return { offers, error: null };
      // 0 tiles mas com página de resultados genuína (o título é
      // "Resultados para …"): pesquisa sem correspondência — resposta VÁLIDA
      // com 0 ofertas, não um bloqueio. Páginas de desafio não têm este título.
      if (/<title>[^<]*Resultados para/i.test(html)) return { offers: [], error: null };
      // 200 sem tiles nem título de resultados: variante vazia — repetir
    } catch (err) {
      return { offers: [], error: err };
    }
  }
  return {
    offers: [],
    error: new Error(
      'HTML sem produtos (Cloudflare serviu a variante vazia — IP possivelmente marcado; ' +
        'fallback opcional: npm i playwright)',
    ),
  };
}

// ─── Estratégia Browser (Playwright) ───────────────────────────────────────

async function searchWithBrowser(query) {
  let page;
  try {
    page = await fetchRendered(SEARCH_URL(query), {
      waitSelector: '[data-product-tile-impression]',
      waitForText: '€',
      acceptCookies: true,
      // domcontentloaded + waitSelector é muito mais rápido que networkidle
      // (analytics/beacons mantêm a rede "ocupada" durante segundos, o que
      // faz o networkidle esperar muito mais do que o necessário)
      waitUntil: 'domcontentloaded',
    });
  } catch (err) {
    if (err.code === 'ERR_MODULE_NOT_FOUND' || /Cannot find module/.test(err.message)) {
      throw new Error(
        'Playwright não instalado — corra: npm i playwright && npx playwright install chromium',
      );
    }
    throw err;
  }

  const offers = parseOffers(page.html);
  if (offers.length === 0) {
    // Só aqui (parse falhou) é que vale a pena guardar o HTML para diagnóstico
    const htmlPath = await saveHtmlDebug(page.html, 'continente-parse');
    throw new Error(
      `A página "${page.title}" tem resultados mas o parser não os reconheceu. ` +
        (htmlPath
          ? `HTML guardado em ${htmlPath} para atualizar os seletores.`
          : 'Reenvie a pesquisa ou ative DEBUG_ARTIFACTS=true para diagnóstico.'),
    );
  }
  // O browser passou: colher o cf_clearance + UA para o caminho HTTP (ver
  // bridge acima) — as próximas pesquisas correm por HTTP, sem browser.
  await saveBridgeFromBrowser();
  return offers.slice(0, MAX_RESULTS);
}

// Grava o HTML em debug/ apenas quando o parsing falha (diagnóstico raro).
async function saveHtmlDebug(html, name) {
  try {
    const dir = path.resolve(process.cwd(), 'debug');
    await mkdir(dir, { recursive: true });
    const p = path.join(dir, `${name}-${Date.now()}.html`);
    await writeFile(p, html, 'utf8');
    return p;
  } catch {
    return null;
  }
}

// ─── Parsing ────────────────────────────────────────────────────────────────

function parseOffers(html) {
  const $ = cheerio.load(html);

  // 1) JSON estruturado em cada tile (fonte principal)
  const fromJson = parseFromTileJson($);
  if (fromJson.length > 0) return dedupe(fromJson);

  // 2) Seletores clássicos de tiles
  const fromTiles = parseFromTiles($);
  if (fromTiles.length > 0) return dedupe(fromTiles);

  // 3) JSON-LD embutido
  const fromLd = parseJsonLd(html);
  if (fromLd.length > 0) return dedupe(fromLd);

  // 4) Genérico: links /produto/ + preço no contentor ascendente
  return dedupe(parseFromLinks($));
}

// <div ... data-product-tile-impression="{"name":…,"price":4.29,"brand":…}">
function parseFromTileJson($) {
  const offers = [];

  $('[data-product-tile-impression]').each((_, el) => {
    const $el = $(el);
    let data;
    try {
      data = JSON.parse($el.attr('data-product-tile-impression'));
    } catch {
      return;
    }
    if (!data?.name || !Number.isFinite(Number(data.price))) return;

    const href = $el.find('a[href*="/produto/"]').first().attr('href') ?? '';
    const secondary = $el.find('.pwc-tile--price-secondary').first().text();
    const unitMatch = secondary.match(/(\d+[,.]\d+)\s*€\s*\/\s*([a-zA-Z]+)/);
    const strike = $el.find('.strike-through .value').first().text().trim();

    offers.push({
      supermarket: 'Continente',
      brand: data.brand || extractBrand(data.name),
      name: data.name,
      price: Number(data.price),
      unitPrice: unitMatch ? Number(unitMatch[1].replace(',', '.')) : undefined,
      unit: unitMatch ? unitMatch[2] : undefined,
      promo: strike ? `antes ${strike}` : undefined,
      url: href ? new URL(href.split('?')[0], BASE).href : undefined,
    });
  });

  return offers;
}

function parseFromTiles($) {
  const offers = [];

  for (const sel of ['.ct-inner-tile-wrap', '.product-tile', '.grid-tile']) {
    const tiles = $(sel);
    if (tiles.length === 0) continue;

    tiles.each((_, el) => {
      const $el = $(el);
      const link = $el.find('a[href*="/produto/"]').first();
      const href = link.attr('href') || '';
      const name = link.text().replace(/\s+/g, ' ').trim();
      if (!href || name.length < 3) return;

      const priceText = $el.find('.pwc-tile--price-primary').first().text();
      const priceMatch = priceText.match(/(\d+[,.]\d+)\s*€/);
      if (!priceMatch) return;

      const secondary = $el.find('.pwc-tile--price-secondary').first().text();
      const unitMatch = secondary.match(/(\d+[,.]\d+)\s*€\s*\/\s*([a-zA-Z]+)/);

      offers.push({
        supermarket: 'Continente',
        brand: extractBrand(name),
        name,
        price: Number(priceMatch[1].replace(',', '.')),
        unitPrice: unitMatch ? Number(unitMatch[1].replace(',', '.')) : undefined,
        unit: unitMatch ? unitMatch[2] : undefined,
        url: new URL(href.split('?')[0], BASE).href,
      });
    });

    if (offers.length > 0) break;
  }

  return offers;
}

function parseFromLinks($) {
  const offers = [];

  $('a[href*="/produto/"]').each((_, el) => {
    const $link = $(el);
    const name = $link.text().replace(/\s+/g, ' ').trim();
    const href = $link.attr('href') || '';
    if (name.length < 4 || !href) return;

    let node = $link.parent();
    let price = null;
    let unit = null;
    for (let i = 0; i < 6 && node.length; i++) {
      const priceText = node.find('.pwc-tile--price-primary').first().text();
      const m = priceText.match(/(\d+[,.]\d+)\s*€/) ??
        node.text().match(/(\d+[,.]\d+)\s*€/);
      if (m && node.text().length < 500) {
        price = Number(m[1].replace(',', '.'));
        const u = node.text().match(/(\d+[,.]\d+)\s*€\s*\/\s*([a-zA-Z]+)/);
        if (u) unit = { value: Number(u[1].replace(',', '.')), unit: u[2] };
        break;
      }
      node = node.parent();
    }
    if (price == null) return;

    offers.push({
      supermarket: 'Continente',
      brand: extractBrand(name),
      name,
      price,
      unitPrice: unit?.value,
      unit: unit?.unit,
      url: new URL(href.split('?')[0], BASE).href,
    });
  });

  return offers;
}

function parseJsonLd(html) {
  const offers = [];
  const re = /<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    try {
      const data = JSON.parse(m[1]);
      const items = Array.isArray(data) ? data : [data];
      for (const item of items) {
        const nodes =
          item?.['@type'] === 'ItemList'
            ? item.itemListElement
            : Array.isArray(item)
              ? item
              : [item];
        for (const n of nodes) {
          const p = n?.item ?? n;
          if (!p?.name || p['@type'] !== 'Product') continue;
          const offer = Array.isArray(p.offers) ? p.offers[0] : p.offers;
          const price = Number(offer?.price ?? NaN);
          if (!Number.isFinite(price)) continue;
          offers.push({
            supermarket: 'Continente',
            brand: p.brand?.name ?? extractBrand(p.name),
            name: p.name,
            price,
            url: p.url ? new URL(p.url, BASE).href : undefined,
          });
        }
      }
    } catch {
      // ignora blocos inválidos
    }
  }
  return offers;
}

function extractBrand(name) {
  if (/^continente\b/i.test(name)) return 'Continente';
  const m = name.match(/^[A-ZÀ-Ý][\wà-ÿ’.-]*/);
  return m ? m[0] : '';
}

function dedupe(offers) {
  const seen = new Set();
  return offers.filter((o) => {
    const key = o.url || o.name;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
