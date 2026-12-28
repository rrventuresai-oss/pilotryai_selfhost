import { assertSafePublicUrl } from '../net-guard.js';

const BROWSER_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export function normalizeUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) throw new Error('Please provide a website URL.');
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return trimmed;
  if (/^[a-z0-9-]+(\.[a-z0-9-]+)+([/:?#]|$)/i.test(trimmed)) {
    return `https://${trimmed}`;
  }
  return trimmed;
}

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    });
}

function stripTags(html) {
  return decodeHtmlEntities(String(html || '').replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

export function extractPageData(html, finalUrl) {
  const raw = String(html || '');

  const titleMatch = raw.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? stripTags(titleMatch[1]) : '';

  const metaDescMatch =
    raw.match(/<meta[^>]+name=["']description["'][^>]*content=["']([^"']*)["']/i) ||
    raw.match(/<meta[^>]+content=["']([^"']*)["'][^>]*name=["']description["']/i) ||
    raw.match(/<meta[^>]+property=["']og:description["'][^>]*content=["']([^"']*)["']/i) ||
    raw.match(/<meta[^>]+content=["']([^"']*)["'][^>]*property=["']og:description["']/i);
  const description = metaDescMatch ? decodeHtmlEntities(metaDescMatch[1]).trim() : '';

  const headings = [];
  const headingRegex = /<h([1-3])[^>]*>([\s\S]*?)<\/h\1>/gi;
  let hm;
  while ((hm = headingRegex.exec(raw)) !== null && headings.length < 25) {
    const text = stripTags(hm[2]);
    if (text) headings.push(text);
  }

  const links = [];
  const seenUrls = new Set();
  const linkRegex = /<a\s+[^>]*href=["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let lm;
  while ((lm = linkRegex.exec(raw)) !== null && links.length < 40) {
    const href = decodeHtmlEntities(lm[1]).trim();
    if (!href || /^(javascript|mailto|tel|data):/i.test(href)) continue;
    let abs = '';
    try {
      const resolved = new URL(href, finalUrl);
      if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') continue;
      abs = resolved.toString();
    } catch {
      continue;
    }
    if (seenUrls.has(abs)) continue;
    seenUrls.add(abs);
    const label = stripTags(lm[2]).slice(0, 100);
    links.push({ text: label || abs, url: abs });
  }

  const cleanedHtml = raw
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|noscript|svg|template)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<(br|hr)\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6]|tr|section|article|header|footer|nav|main|blockquote|pre)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');

  const textFull = decodeHtmlEntities(cleanedHtml)
    .split(/\r?\n/)
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');

  const maxChars = 14000;
  const text = textFull.slice(0, maxChars);
  const truncated = textFull.length > maxChars;

  const hasSpaRoot = /id=["'](root|app|__next)["']|__NEXT_DATA__/i.test(raw);
  const spaHint = hasSpaRoot && textFull.length < 180;

  return {
    title,
    description,
    headings,
    text,
    links,
    truncated,
    spaHint,
  };
}

export async function browseWebsite(rawUrl, { cloudMode = false, timeoutMs = 15000, maxRedirects = 5 } = {}) {
  let currentUrl = normalizeUrl(rawUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('Website request timed out.')), timeoutMs);

  try {
    let res = null;
    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      if (cloudMode) {
        currentUrl = await assertSafePublicUrl(currentUrl);
      }
      res = await fetch(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        headers: {
          'User-Agent': BROWSER_USER_AGENT,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.9',
        },
        signal: controller.signal,
      });

      const location = res.headers.get('location');
      if (res.status >= 300 && res.status < 400 && location) {
        if (hop === maxRedirects) {
          throw new Error('Too many redirects while visiting that website.');
        }
        currentUrl = new URL(location, currentUrl).toString();
        continue;
      }
      break;
    }

    const contentType = String(res.headers.get('content-type') || '').toLowerCase();
    const rawBody = await res.text();

    if (contentType.includes('application/json')) {
      let pretty = rawBody;
      try {
        pretty = JSON.stringify(JSON.parse(rawBody), null, 2);
      } catch {
        // leave raw
      }
      const text = pretty.slice(0, 14000);
      return {
        url: currentUrl,
        status: res.status,
        contentType,
        title: '',
        description: '',
        headings: [],
        text,
        links: [],
        truncated: pretty.length > 14000,
        spaHint: false,
      };
    }

    if (contentType.includes('text/html') || contentType.includes('application/xhtml') || /<html|<!doctype html/i.test(rawBody.slice(0, 400))) {
      const parsed = extractPageData(rawBody, currentUrl);
      return {
        url: currentUrl,
        status: res.status,
        contentType,
        ...parsed,
      };
    }

    const text = rawBody.slice(0, 14000);
    return {
      url: currentUrl,
      status: res.status,
      contentType,
      title: '',
      description: '',
      headings: [],
      text,
      links: [],
      truncated: rawBody.length > 14000,
      spaHint: false,
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function searchWeb(query, { cloudMode = false, maxResults = 8, timeoutMs = 15000 } = {}) {
  const cleanQuery = String(query || '').trim();
  if (!cleanQuery) return { query: '', results: [] };

  let searchUrl = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(cleanQuery)}`;
  if (cloudMode) {
    searchUrl = await assertSafePublicUrl(searchUrl);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('Web search timed out.')), timeoutMs);

  try {
    const res = await fetch(searchUrl, {
      method: 'GET',
      headers: {
        'User-Agent': BROWSER_USER_AGENT,
        Accept: 'text/html,application/xhtml+xml',
        'Accept-Language': 'en-US,en;q=0.9',
      },
      signal: controller.signal,
    });
    const html = await res.text();
    const results = [];

    const linkRegex = /<a[^>]*class=["'][^"']*result__a[^"']*["'][^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
    const snippetRegex = /<(?:a|div)[^>]*class=["'][^"']*result__snippet[^"']*["'][^>]*>([\s\S]*?)<\/(?:a|div)>/gi;
    const snippets = [];
    let sm;
    while ((sm = snippetRegex.exec(html)) !== null) {
      snippets.push(stripTags(sm[1]));
    }

    let lm;
    let idx = 0;
    while ((lm = linkRegex.exec(html)) !== null && results.length < maxResults) {
      let href = decodeHtmlEntities(lm[1]).trim();
      const title = stripTags(lm[2]);
      try {
        const parsed = new URL(href, 'https://duckduckgo.com');
        const uddg = parsed.searchParams.get('uddg');
        if (uddg) href = uddg;
      } catch {
        // leave href as-is
      }
      if (/^https?:\/\//i.test(href)) {
        results.push({
          title,
          url: href,
          snippet: snippets[idx] || '',
        });
      }
      idx += 1;
    }

    return { query: cleanQuery, results };
  } finally {
    clearTimeout(timer);
  }
}
