// Helper partilhado: instância única de browser Playwright (Chromium headless)
// reutilizada entre pesquisas.
//
// OPCIONAL desde nov/2026: a pesquisa do Continente é server-side rendered e
// TODOS os adapters correm por HTTP puro — o playwright já não é dependência
// do package.json. Este módulo só faz sentido instalado à parte
//   (npm i playwright && npx playwright install chromium)
// como fallback para quando o Cloudflare serve a variante vazia a um IP
// marcado. Sem o pacote, isBrowserAvailable() = false e o servidor corre
// em modo HTTP puro sem erro nenhum.
//
// PERFIL PERSISTENTE (browser-profile/ na raiz do projeto): os cookies e o
// estado de consentimento ficam guardados entre execuções. Isto é essencial
// para sites com anti-bot:
//   - Continente (Cookiebot): o banner de cookies deixa de aparecer
//
// Nota: Lidl e Intermarché NÃO usam este helper — são adapters HTTP puro
// (ver adapters/lidl.js e adapters/intermarche.js).
//
// Opções de ambiente:
//   BROWSER_HEADED=true — corre o Chromium com janela visível (útil para
//                         depurar bloqueios anti-bot)
//
// Diagnóstico: passe debugName a fetchRendered — grava screenshot + HTML
// em debug/<nome>-<timestamp>.{png,html} QUANDO ALGO FALHA. Para gravar
// também no caminho feliz, use DEBUG_ARTIFACTS=true (desligado por defeito:
// escrever 2 ficheiros por pesquisa é I/O desnecessário).

import { mkdir, rm, writeFile } from 'fs/promises';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'path';

let context = null; // BrowserContext persistente (BrowserContext direto)

// FINGERPRINT CONSISTENTE (crítico contra o Cloudflare, nov/2026): o Chromium
// headless envia por defeito sec-ch-ua: "HeadlessChrome"/v=<real> e
// platform: "Linux", mas o UA era forçado a "Chrome/124 … Windows" — três
// contradições que qualquer anti-bot apanha (foi o que passou a valer 403 no
// Continente). A versão descobre-se a partir do Chromium instalado e o UA,
// os client hints e o JS (navigator.userAgentData/platform) ficam TODOS
// alinhados com ela. BROWSER_UA_VERSION permite fixar (ex.: "143").
let uaConfig = null;

// ── Auto-instalação do Chromium ─────────────────────────────────────────────
// A cache de browsers (~/.cache/ms-playwright) é PARTILHADA entre projetos e
// por versões do playwright: se outro projeto instalar a dele (build mais
// recente) ou a cache for limpa, este projeto procura o build exato que a
// SUA versão do playwright espera (ex.: chromium-1140) e não o encontra —
// "browserType.launch: Executable doesn't exist". O ensureBrowserInstalled
// deteta isso e instala com o CLI do playwright LOCAL (o build certo, portanto).
// Corre UMA vez por processo; em Docker o browser já vem na imagem → no-op.
let installPromise = null;
export function ensureBrowserInstalled() {
  if (!installPromise) installPromise = runInstallIfNeeded();
  return installPromise;
}

async function runInstallIfNeeded() {
  let chromium;
  try {
    chromium = await loadChromium();
  } catch (err) {
    if (isModuleMissing(err)) {
      console.log(
        '[browser] playwright não instalado — modo HTTP puro ' +
          '(fallback de browser opcional: npm i playwright && npx playwright install chromium)',
      );
    }
    return; // sem módulo não há nada a instalar; o lançamento reporta o resto
  }
  let exe;
  try {
    exe = chromium.executablePath();
  } catch {
    return; // registo indisponível — o lançamento produz o erro real
  }
  if (typeof exe !== 'string' || existsSync(exe)) return; // já instalado

  console.log(
    '[browser] Chromium em falta — a instalar com o playwright local ' +
      '(±170 MB, só corre esta vez; em Docker já vem na imagem)...',
  );
  const cli = path.join(process.cwd(), 'node_modules', 'playwright', 'cli.js');
  if (!existsSync(cli)) {
    console.warn(`[browser] ${cli} não existe — corra manualmente: npx playwright install chromium`);
    return;
  }
  const ok = await new Promise((resolve) => {
    spawn(process.execPath, [cli, 'install', 'chromium'], { stdio: 'inherit' })
      .on('close', (code) => resolve(code === 0))
      .on('error', (err) => {
        console.warn(`[browser] instalação falhou: ${err.message}`);
        resolve(false);
      });
  });
  if (ok) {
    console.log('[browser] Chromium instalado com sucesso.');
  } else {
    console.warn('[browser] instalação automática falhou — corra: npx playwright install chromium');
  }
}

async function buildUaConfig() {
  if (uaConfig) return uaConfig;
  const chromium = await loadChromium();
  let major = process.env.BROWSER_UA_VERSION || '130';
  try {
    // Lança só para perguntar a versão (fecha já — o perfil fica intacto).
    // Se faltar o browser, o erro real aparece no lançamento do perfil,
    // a seguir — a sonda não deve lançar erro cru nenhum.
    const probe = await chromium.launch({ headless: true });
    major = process.env.BROWSER_UA_VERSION || probe.version().split('.')[0];
    await probe.close();
  } catch (err) {
    console.warn(`[browser] sonda de versão falhou: ${String(err?.message ?? err).split('\n')[0]}`);
  }

  const ua = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
  uaConfig = {
    userAgent: ua,
    extraHTTPHeaders: {
      'sec-ch-ua': `"Chromium";v="${major}", "Google Chrome";v="${major}", "Not-A.Brand";v="24"`,
      'sec-ch-ua-mobile': '?0',
      'sec-ch-ua-platform': '"Windows"',
    },
    initScript: `
      try {
        const v = ${JSON.stringify(major)};
        const brands = [
          { brand: 'Chromium', version: v },
          { brand: 'Google Chrome', version: v },
          { brand: 'Not-A.Brand', version: '24' },
        ];
        Object.defineProperty(navigator, 'userAgentData', {
          get: () => ({ brands, mobile: false, platform: 'Windows' }),
        });
        Object.defineProperty(navigator, 'platform', { get: () => 'Win32' });
      } catch (e) {}
    `,
  };
  return uaConfig;
}

// Botões comuns de aceitação de cookies (OneTrust, Didomi, Cookiebot, etc.)
const COOKIE_ACCEPTORS = [
  '#CybotCookiebotDialogBodyLevelButtonLevelOptinAllowAll', // Continente
  '#onetrust-accept-btn-handler',
  '#didomi-notice-agree-button',
  'button:has-text("Aceitar todos")',
  'button:has-text("Permitir todos")',
  'button:has-text("Aceitar")',
  'button:has-text("Accept")',
];

const DEBUG_DIR = path.resolve(process.cwd(), 'debug');
const PROFILE_DIR = path.resolve(process.cwd(), 'browser-profile');
const ALWAYS_SAVE_DEBUG = process.env.DEBUG_ARTIFACTS === 'true';

// Cookies de anti-bot/Cloudflare: o cf_clearance é ligado AO IP do cliente —
// num host na cloud (Render, etc.) o IP muda a cada deploy e o cookie antigo
// passa a ser recusado com 403. Estes nomes são limpos quando isso acontece
// (ver clearChallengeCookies + fetchRendered).
const CF_COOKIE_NAMES_RE = /^(cf_clearance|__cf_bm|_cfuvid|__cfruid)$/;

// Carrega o Chromium — stealth (playwright-extra) SÓ quando USE_STEALTH=true
// (desenvolvimento local, contra anti-bots agressivos). Em produção usa-se o
// playwright simples, garantindo correspondência com a imagem Docker e o
// browser embutido.
let chromiumPromise = null;
function loadChromium() {
  if (!chromiumPromise) {
    chromiumPromise = (async () => {
      if (process.env.USE_STEALTH === 'true') {
        try {
          const mod = await import('playwright-extra');
          const stealthMod = await import('puppeteer-extra-plugin-stealth');
          mod.chromium.use(stealthMod.default());
          console.log('[browser] playwright-extra + stealth ativo');
          return mod.chromium;
        } catch {
          console.log('[browser] stealth pedido mas pacotes em falta — playwright simples');
        }
      }
      const { chromium } = await import('playwright');
      return chromium;
    })();
  }
  return chromiumPromise;
}

// O playwright é OPCIONAL desde nov/2026: a pesquisa do Continente é SSR e
// todos os adapters correm por HTTP puro. Este módulo (fallback de browser)
// só é usado quando o pacote está instalado — sem ele, o servidor corre em
// modo HTTP puro e os adapters reportam apenas o erro HTTP real.
const isModuleMissing = (err) =>
  err?.code === 'ERR_MODULE_NOT_FOUND' || /Cannot find module/.test(String(err?.message ?? err));

let browserAvailable; // undefined = ainda não verificado
export async function isBrowserAvailable() {
  if (browserAvailable === undefined) {
    browserAvailable = await loadChromium().then(
      () => true,
      (err) => !isModuleMissing(err), // módulo existe mas falhou por outra razão → true
    );
  }
  return browserAvailable;
}

// Bridge browser → HTTP (usado pelo adapter do Continente): depois de uma
// pesquisa por browser passar o Cloudflare, o cf_clearance que ele recebe é
// válido para o par IP+UA que o browser usou — exatamente o que o caminho
// HTTP precisa para deixar de levar 403 sem relançar o browser em cada
// pesquisa. Estes dois getters expõem essa identidade.
export function getBrowserUA() {
  return uaConfig?.userAgent ?? null;
}

export async function getBrowserCookies(url = 'https://www.continente.pt') {
  if (!context) return [];
  try {
    return await context.cookies(url);
  } catch {
    return [];
  }
}

export async function getContext() {
  if (context) return context;

  const chromium = await loadChromium();
  await ensureBrowserInstalled(); // instala o Chromium se faltar (no-op senão)
  const ua = await buildUaConfig();
  const launchOptions = {
    headless: process.env.BROWSER_HEADED === 'true' ? false : true,
    args: ['--disable-blink-features=AutomationControlled'],
    userAgent: ua.userAgent,
    extraHTTPHeaders: ua.extraHTTPHeaders,
    locale: 'pt-PT',
    timezoneId: 'Europe/Lisbon',
    viewport: { width: 1366, height: 900 },
  };

  try {
    context = await chromium.launchPersistentContext(PROFILE_DIR, launchOptions);
  } catch (err) {
    // Só o trinco de perfil (sessão anterior mal terminada) se resolve
    // limpando ficheiros: "ProcessSingleton", SingletonLock, perfil em uso.
    const isProfileLock = /singleton|profile.{0,40}(in use|being used|locked)|address already in use/i.test(
      err.message ?? '',
    );
    if (!isProfileLock) {
      // Executável em falta, dependências do sistema, disco cheio… — reportar
      // o erro REAL. A mensagem antiga ("perfil bloqueado") mascarava tudo e
      // tornava estes casos impossíveis de diagnosticar.
      const installHint = /executable doesn't exist/i.test(err.message ?? '')
        ? ' — instale com: npx playwright install chromium (ou reinicie o servidor, que o instala sozinho)'
        : '';
      throw new Error(`Falha ao lançar o browser: ${err.message}${installHint}`);
    }
    console.warn('[browser] perfil em uso, a limpar trinco e a repetir...');
    try {
      for (const f of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
        await rm(path.join(PROFILE_DIR, f), { force: true });
      }
      context = await chromium.launchPersistentContext(PROFILE_DIR, launchOptions);
    } catch (err2) {
      throw new Error(
        `Não foi possível abrir o browser (perfil bloqueado ou processo zombie). ` +
        `Solução: 1) pkill -f ms-playwright 2) rm -rf browser-profile 3) reinicie o servidor. ` +
        `Erro: ${err2.message}`,
      );
    }
  }

  // Fingerprint ao nível de JS (navigator.userAgentData / navigator.platform):
  // alinhado com o UA/headers enviados — sem isto, o HeadlessChrome real
  // entrega "HeadlessChrome;v=143 … platform: Linux" a qualquer script anti-bot.
  await context.addInitScript(ua.initScript).catch(() => {});

  context.on('close', () => {
    context = null;
  });
  return context;
}

async function saveDebugArtifacts(page, debugName, note = '') {
  try {
    await mkdir(DEBUG_DIR, { recursive: true });
    const stamp = `${debugName}-${Date.now()}`;
    const png = path.join(DEBUG_DIR, `${stamp}.png`);
    const htmlPath = path.join(DEBUG_DIR, `${stamp}.html`);
    await page.screenshot({ path: png, fullPage: false }).catch(() => {});
    const html = await page.content().catch(() => '');
    await writeFile(htmlPath, html, 'utf8').catch(() => {});
    return `debug/${stamp}.png (+ .html)${note ? ` — ${note}` : ''}`;
  } catch {
    return null;
  }
}

/**
 * Navega até `url` num browser real e devolve { html, title, finalUrl, debugPath }.
 */
export async function fetchRendered(
  url,
  { waitSelector, waitForText, acceptCookies = false, debugName, timeout = 25000, challengeTimeoutMs, waitUntil = 'networkidle' } = {},
) {
  const ctx = await getContext();
  const page = await ctx.newPage();
  try {
    let res;
    try {
      res = await page.goto(url, { waitUntil, timeout });
    } catch (err) {
      if (debugName) {
        const dbg = await saveDebugArtifacts(page, debugName, `falha na navegação: ${err.message}`);
        if (dbg) err.message += ` | diagnóstico: ${dbg}`;
      }
      throw err;
    }
    // ── Bloqueios e desafios anti-bot (Cloudflare/DataDome "Just a moment…") ──
    // 'ok' | 'challenge' (auto-resolve em segundos) | 'blocked' (recusa seca,
    // esperar/repetir não serve de nada)
    const classify = () =>
      page
        .evaluate(() => {
          const t = (document.body?.innerText ?? '').trim();
          if (t.length >= 600) return 'ok';
          if (/you have been blocked|you are unable to access|attention required|access denied|banned/i.test(t)) {
            return 'blocked';
          }
          if (
            /just a moment|checking your browser|checking if the site connection|verify you are human|enable javascript and cookies|temporariamente restrito|captcha-delivery|datadome|cloudflare/i.test(t)
          ) {
            return 'challenge';
          }
          return 'ok';
        })
        .catch(() => 'ok'); // contexto destruído = página a navegar ≠ desafio
    const isChallenge = async () => (await classify()) === 'challenge';

    // Desafios JS resolvem-se sozinhos em segundos (e navegam para a página
    // real) — o goto devolve a resposta do DESAFIO (403/503), pelo que o
    // estado final se avalia pelo conteúdo da página, não pelo status inicial.
    const waitAutoSolve = async (maxMs) => {
      const stepMs = 2000;
      let waited = 0;
      let reloaded = false;
      while (waited < maxMs) {
        if (!(await isChallenge())) return true;
        if (!reloaded && waited >= maxMs / 2) {
          reloaded = true;
          await page.reload({ waitUntil, timeout: 15000 }).catch(() => {});
        }
        await page.waitForTimeout(stepMs);
        waited += stepMs;
      }
      return !(await isChallenge());
    };

    const status = res?.status() ?? 0;
    const headed = process.env.BROWSER_HEADED === 'true';
    const maxMs = challengeTimeoutMs ?? (headed ? 150000 : 20000);
    const kind = await classify();
    const softBlock = status === 403 || status === 429 || status === 503;

    if (!res?.ok()) {
      // 404/500/… não são desafios — erro direto.
      if (!softBlock) {
        throw new Error(`HTTP ${status || 'sem resposta'}`);
      }

      if (kind === 'blocked') {
        // "Sorry, you have been blocked" — recusa seca. Repetir/limpar cookies
        // não muda nada: falhar já com a mensagem certa.
        const err = new Error(
          `HTTP ${status} — IP bloqueado pelo site (anti-bot). Não é um desafio ` +
          `auto-resolvível: o IP deste servidor está recusado. Se o backend correr ` +
          `num host partilhado da cloud (Render, etc.), reiniciar o serviço atribui ` +
          `um novo IP; senão, tente de outra rede.`,
        );
        if (debugName) {
          const dbg = await saveDebugArtifacts(page, debugName, err.message);
          if (dbg) err.message += ` | diagnóstico: ${dbg}`;
        }
        throw err;
      }

      if (kind !== 'challenge') {
        // 403 seco, sem página de desafio: o site recusou sem propor o desafio.
        // Pode ser o cookie cf_clearance de um IP antigo — vale tentar limpar
        // e repetir UMA vez antes de desistir.
        const cleared = await clearChallengeCookies(ctx);
        if (cleared > 0) {
          console.log(`[browser] ${cleared} cookie(s) anti-bot limpos — a repetir ${url}`);
          try {
            res = await page.goto(url, { waitUntil, timeout });
          } catch {
            // mantém a resposta original
          }
        }
        if (!res?.ok()) {
          const err = new Error(
            `HTTP ${res?.status() ?? status} — bloqueio direto (sem desafio): este IP ` +
              `está recusado pelo site.`,
          );
          if (debugName) {
            const dbg = await saveDebugArtifacts(page, debugName, err.message);
            if (dbg) err.message += ` | diagnóstico: ${dbg}`;
          }
          throw err;
        }
      }

      if (headed) {
        console.log(
          `[browser] Anti-bot detectado em ${url} — se aparecer um CAPTCHA, ` +
          `resolva-o na janela do browser (a aguardar até ${maxMs / 1000}s)...`,
        );
      }
      // 1.ª espera CURTA: desafios normais auto-resolvem em segundos.
      let solved = await waitAutoSolve(Math.min(maxMs, 8000));

      // O Cloudflare liga o cookie cf_clearance AO IP do cliente — num host na
      // cloud (Render, etc.) o IP muda a cada deploy e o cookie antigo passa a
      // ser recusado com 403 (é o que quebra o acesso "de repente"). Limpar os
      // cookies anti-bot e repetir força um desafio fresco, que o Chromium
      // resolve sozinho, re-emitiindo o cookie para o IP atual. Repetimos a
      // navegação mesmo sem cookies para limpar: 403 transitórios existem.
      if (!solved) {
        const cleared = await clearChallengeCookies(ctx);
        if (cleared > 0) {
          console.log(`[browser] ${cleared} cookie(s) anti-bot limpos — a repetir ${url}`);
        }
        try {
          res = await page.goto(url, { waitUntil, timeout });
          if (res?.ok()) solved = true;
          else if ((await classify()) === 'challenge') solved = await waitAutoSolve(20000);
          // senão: bloqueio seco de novo — mantém solved=false
        } catch {
          // mantém o diagnóstico do primeiro bloqueio
        }
      }

      if (!solved && (!res?.ok() || (await classify()) !== 'ok')) {
        const err = new Error(
          `HTTP ${res?.status() ?? status} — o site bloqueou o acesso (anti-bot/Cloudflare). ` +
          `O desafio não auto-resolveu; limpámos os cookies do perfil e repetimos, sem sucesso. ` +
          `Se o backend correr num host partilhado da cloud (ex.: Render), o IP pode estar ` +
          `recusado — reiniciar o serviço (novo IP) ou corra local/de outra rede.`,
        );
        if (debugName) {
          const dbg = await saveDebugArtifacts(page, debugName, err.message);
          if (dbg) err.message += ` | diagnóstico: ${dbg}`;
        }
        throw err;
      }
    } else if (kind === 'challenge') {
      // 200 com página de desafio (raro): só esperar resolver
      if (headed) {
        console.log(`[browser] Desafio anti-bot em ${url} — a aguardar até ${maxMs / 1000}s...`);
      }
      const solved = await waitAutoSolve(maxMs);
      if (!solved) {
        const err = new Error('Página de desafio anti-bot não resolveu (timeout).');
        if (debugName) {
          const dbg = await saveDebugArtifacts(page, debugName, err.message);
          if (dbg) err.message += ` | diagnóstico: ${dbg}`;
        }
        throw err;
      }
    }

    if (acceptCookies) await acceptCookiesBanner(page);

    if (waitSelector) {
      try {
        await page.waitForSelector(waitSelector, { timeout: 10000 });
      } catch (err) {
        if (debugName) {
          const dbg = await saveDebugArtifacts(page, debugName, `seletor não apareceu: ${waitSelector}`);
          if (dbg) err.message += ` | diagnóstico: ${dbg}`;
        }
        throw err;
      }
    } else {
      await page.waitForTimeout(1000);
    }

    if (waitForText) {
      try {
        await page.waitForFunction(
          (t) => document.body?.innerText?.includes(t),
          waitForText,
          { timeout: 10000 },
        );
      } catch (err) {
        if (debugName) {
          const dbg = await saveDebugArtifacts(page, debugName, `texto não apareceu: ${waitForText}`);
          if (dbg) err.message += ` | diagnóstico: ${dbg}`;
        }
        throw err;
      }
    }

    const debugPath =
      debugName && ALWAYS_SAVE_DEBUG ? await saveDebugArtifacts(page, debugName) : null;
    return {
      html: await page.content(),
      title: await page.title(),
      finalUrl: page.url(),
      debugPath,
    };
  } finally {
    await page.close().catch(() => {});
  }
}

// Espera curta por QUALQUER botão de cookies conhecido — todos os seletores
// EM PARALELO (não em sequência) e clica no primeiro que aparecer. Sem banner,
// custa no máximo o timeout único de 2,5s; com banner, sai assim que ele
// renderiza (antes podia falhar se o banner aparecesse depois do check).
async function acceptCookiesBanner(page) {
  const races = COOKIE_ACCEPTORS.map((sel) =>
    page
      .locator(sel)
      .first()
      .waitFor({ state: 'visible', timeout: 2500 })
      .then(() => sel),
  );
  const found = await Promise.any(races).catch(() => null);
  if (!found) return false;
  try {
    await page.locator(found).first().click({ timeout: 2000 });
    return true;
  } catch {
    return false;
  }
}


/**
 * Limpa cookies de anti-bot/Cloudflare do perfil persistente. Usado quando o
 * site responde 403/429/503: cookies cf_clearance gravados para um IP antigo
 * (ex.: antes de um redeploy no Render) fazem o Cloudflare recusar o novo IP.
 */
async function clearChallengeCookies(ctx) {
  try {
    const cookies = await ctx.cookies();
    const bad = cookies.filter((c) => CF_COOKIE_NAMES_RE.test(c.name));
    if (bad.length === 0) return 0;
    await ctx.clearCookies({ name: CF_COOKIE_NAMES_RE });
    return bad.length;
  } catch {
    return 0;
  }
}

/**
 * Injeta cookies no contexto persistente (ex.: um cookie de consentimento ou
 * anti-bot copiado de um browser real).
 * `cookies`: [{ name, value, domain }] — domain com ponto inicial cobre
 * todos os subdomínios (ex.: ".exemplo.pt").
 */
export async function injectCookies(cookies) {
  if (!cookies?.length) return;
  const ctx = await getContext();
  const expires = Math.floor(Date.now() / 1000) + 7 * 24 * 3600; // 7 dias
  await ctx.addCookies(
    cookies.map((c) => ({
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: '/',
      expires,
    })),
  );
}

/** Chamado no shutdown do processo para não deixar o browser pendurado. */
export async function closeBrowser() {
  if (context) {
    await context.close().catch(() => {});
    context = null;
  }
}
