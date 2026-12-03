// Adapter: Auchan (auchan.pt)
//
// As páginas de categoria/pesquisa do auchan.pt são HTML simples (só a
// navegação principal precisa de JS). Seletores confirmados no spider do
// projeto ProductScraper:
//   - tile:       div.product-tile
//   - nome:       a.link
//   - preço:      span.sales span.value[content] (fallback span.list span.value)
//   - preço/unid: span.auc-measures--price-per-unit (ex.: "1,25 €/kg")
//   - desconto:   span.list span.strike-through[content]
//   - ver mais:   button.auc-js-show-more-next-button[data-url]
//
// Nota: pode aparecer um banner de cookies (OneTrust) — os tiles vêm mesmo
// assim no HTML, mas se não vierem, aceitar cookies num browser primeiro
// resolve a questão.

import * as cheerio from 'cheerio';

const BASE = 'https://www.auchan.pt';

const SEARCH_URLS = [
  (q) => `${BASE}/pt/pesquisa?q=${encodeURIComponent(q)}`,
  (q) => `${BASE}/pt/search?q=${encodeURIComponent(q)}`,
  (q) => `${BASE}/pesquisa?q=${encodeURIComponent(q)}`,
];

const HEADERS = {
  'user-agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
  'accept-language': 'pt-PT,pt;q=0.9,en;q=0.8',
  // Client hints coerentes com o UA — um "Chrome/124" sem sec-ch-ua é sinal
  // de bot para a WAF do auchan.pt (passou a recusar alguns IPs com 404).
  'sec-ch-ua': '"Chromium";v="124", "Google Chrome";v="124", "Not-A.Brand";v="24"',
  'sec-ch-ua-mobile': '?0',
  'sec-ch-ua-platform': '"Windows"',
  'sec-fetch-dest': 'document',
  'sec-fetch-mode': 'navigate',
  'sec-fetch-site': 'none',
  'sec-fetch-user': '?1',
  'upgrade-insecure-requests': '1',
};

const MAX_RESULTS = 30;
// Bloqueios transitórios da WAF (403/429 — o 404 é para URLs erradas, não
// vale a repetição): uma 2.ª tentativa depois de uma pausa costuma passar.
const RETRYABLE = new Set([403, 429]);
const RETRY_DELAY_MS = 1500;

export async function searchAuchan(query) {
  let lastError = null;

  for (const buildUrl of SEARCH_URLS) {
    const url = buildUrl(query);
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0) {
        await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
      }
      try {
        const res = await fetch(url, {
          headers: HEADERS,
          // Sem isto, uma ligação pendurada bloqueia até ao timeout do adapter
          signal: AbortSignal.timeout(12000),
        });
        if (!res.ok) {
          // URL final (após redirects) no erro — essencial para diagnosticar
          // bloqueios (ex.: WAF que redireciona para uma página de erro)
          const where = res.url && res.url !== url ? ` → ${res.url}` : '';
          lastError = new Error(`HTTP ${res.status}${where} em ${url}`);
          if (RETRYABLE.has(res.status)) continue; // repetir este URL
          break; // 404/500/… — provar a variante de URL seguinte
        }
        const html = await res.text();
        const offers = parseTiles(html);
        if (offers.length === 0) {
          lastError = new Error(`Resposta sem produtos em ${url}`);
          break; // 200 sem produtos — provar a variante seguinte
        }
        return offers.slice(0, MAX_RESULTS);
      } catch (err) {
        lastError = err;
        break; // erro de rede — probar a variante seguinte
      }
    }
  }

  throw lastError ?? new Error('Sem resultados');
}

function parseTiles(html) {
  const $ = cheerio.load(html);
  const offers = [];

  $('div.product-tile').each((_, el) => {
    const $el = $(el);

    const link = $el.find('a.link').first();
    const name = link.text().replace(/\s+/g, ' ').trim();
    if (!name) return;

    const priceAttr =
      $el.find('span.sales span.value').attr('content') ||
      $el.find('span.list span.value').attr('content');
    const price = parsePrice(priceAttr ?? '');
    if (price == null) return;

    // preço unitário: "1,25 €/kg"
    const unitText = $el.find('span.auc-measures--price-per-unit').first().text().trim();
    let unitPrice, unit;
    const parts = unitText.split(/\s+/);
    if (parts.length >= 2) {
      unitPrice = parsePrice(parts[0]);
      unit = parts[1];
    }

    const before = $el.find('span.list span.strike-through').attr('content');

    offers.push({
      supermarket: 'Auchan',
      brand: extractBrand(name),
      name,
      price,
      unitPrice: unitPrice ?? undefined,
      unit,
      promo: before ? `antes ${before}` : undefined,
      url: link.attr('href')
        ? new URL(link.attr('href'), BASE).href
        : undefined,
    });
  });

  return offers;
}

function extractBrand(name) {
  if (/^auchan\b/i.test(name)) return 'Auchan';
  const m = name.match(/^[A-ZÀ-Ý][\wà-ÿ'’.-]*/);
  return m ? m[0] : '';
}

function parsePrice(text) {
  const m = String(text).replace(/\s/g, '').replace(',', '.').match(/(\d+(\.\d{1,2})?)/);
  return m ? Number(m[1]) : null;
}
