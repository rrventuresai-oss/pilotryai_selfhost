// Telegram is sent as plain text (no parse_mode). Models still emit HTML or Markdown,
// and without this those tags and entities show up as junk on the owner's phone.

const NAMED_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

function decodeEntitiesOnce(text) {
  return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]+);/g, (match, entity) => {
    if (entity[0] === '#') {
      const hex = entity[1] === 'x' || entity[1] === 'X';
      const code = Number.parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10);
      if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return match;
      try {
        return String.fromCodePoint(code);
      } catch {
        return match;
      }
    }
    return NAMED_ENTITIES[entity.toLowerCase()] ?? match;
  });
}

export function decodeHtmlEntities(text) {
  let current = String(text || '');
  for (let i = 0; i < 3; i += 1) {
    const next = decodeEntitiesOnce(current);
    if (next === current) break;
    current = next;
  }
  return current;
}

function htmlToPlain(text) {
  let s = String(text || '');
  s = s.replace(/<!--[\s\S]*?-->/g, '');
  s = s.replace(/<\s*br\s*\/?\s*>/gi, '\n');
  s = s.replace(/<\/\s*(p|div|h[1-6]|li|tr|blockquote|pre|section|article)\s*>/gi, '\n');
  s = s.replace(/<\s*li\b[^>]*>/gi, '- ');
  s = s.replace(/<\s*a\b[^>]*href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>([\s\S]*?)<\/\s*a\s*>/gi, (_, d, q, bare, label) => {
    const href = String(d || q || bare || '').trim();
    const name = String(label || '').replace(/<\/?[a-zA-Z][^>]*>/g, '').trim();
    if (name && href && name !== href) return `${name} (${href})`;
    return name || href;
  });
  // Tag names start with a letter, so emails like <owner@example.com> stay intact.
  s = s.replace(/<\/?[a-zA-Z][a-zA-Z0-9:-]*(?:\s[^>]*)?>/g, '');
  return s;
}

function markdownToPlain(text) {
  let s = String(text || '');
  s = s.replace(/```[\w-]*\n?([\s\S]*?)```/g, '$1');
  s = s.replace(/`([^`]+)`/g, '$1');
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, (_, label, url) => (label === url ? url : `${label} (${url})`));
  s = s.replace(/^#{1,6}\s+/gm, '');
  s = s.replace(/^\s{0,3}>\s?/gm, '');
  s = s.replace(/\*\*([^*]+)\*\*/g, '$1');
  s = s.replace(/__([^_]+)__/g, '$1');
  s = s.replace(/~~([^~]+)~~/g, '$1');
  return s;
}

function tidyPlainText(text) {
  return String(text || '')
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function toTelegramPlainText(text) {
  const raw = String(text ?? '');
  if (!raw.trim()) return '';
  try {
    const decoded = decodeHtmlEntities(raw);
    return tidyPlainText(markdownToPlain(htmlToPlain(decoded)));
  } catch {
    return raw.trim();
  }
}

export function prepareTelegramText(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return '';
  const plain = toTelegramPlainText(raw);
  return plain || raw;
}
