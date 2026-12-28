import dns from 'node:dns';
import net from 'node:net';

function isPrivateIpv4(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true; // 0.0.0.0/8, 10.0.0.0/8, 127.0.0.0/8
  if (a === 169 && b === 254) return true; // link-local and metadata addresses
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 192 && b === 0 && parts[2] === 0) return true; // 192.0.0.0/24
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a >= 224) return true; // multicast & reserved
  return false;
}

// Expands an IPv6 address into its 8 numbers, so every spelling of an address is judged the same way.
function ipv6Groups(ip) {
  let text = ip.toLowerCase().split('%')[0];
  const dotted = text.match(/^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (dotted) {
    const [a, b, c, d] = dotted.slice(2).map(Number);
    text = `${dotted[1]}${(a * 256 + b).toString(16)}:${(c * 256 + d).toString(16)}`;
  }
  const [head, tail] = text.split('::').map((half) => (half ? half.split(':') : []));
  const groups = tail ? [...head, ...Array(8 - head.length - tail.length).fill('0'), ...tail] : head;
  return groups.map((g) => parseInt(g, 16));
}

function isPrivateIpv6(ip) {
  const g = ipv6Groups(ip);
  const v4 = (hi, lo) => isPrivateIpv4([hi >> 8, hi & 255, lo >> 8, lo & 255].join('.'));
  const leadingZeros = (count) => g.slice(0, count).every((n) => n === 0);

  if (leadingZeros(5) && g[5] === 0xffff) return v4(g[6], g[7]); // IPv4 written as IPv6, ::ffff:0:0/96
  if (leadingZeros(4)) return true; // ::, ::1 and other reserved forms
  if (g[0] === 0x64 && g[1] === 0xff9b) {
    return g.slice(2, 6).every((n) => n === 0) ? v4(g[6], g[7]) : true; // IPv4 reached through NAT64
  }
  if (g[0] === 0x2002) return v4(g[1], g[2]); // IPv4 inside 6to4
  if (g[0] === 0x2001 && g[1] === 0) return true; // Teredo tunnels
  if ((g[0] & 0xfe00) === 0xfc00) return true; // unique local fc00::/7
  if (g[0] >= 0xfe80) return true; // link-local, old site-local, multicast
  return false;
}

export function isPrivateIp(address) {
  const family = net.isIP(address);
  if (family === 4) return isPrivateIpv4(address);
  if (family === 6) return isPrivateIpv6(address);
  return true;
}

export async function assertSafePublicUrl(rawUrl, { resolveDns = true } = {}) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    throw new Error('Please provide a valid URL starting with https:// or http://.');
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Only http:// and https:// URLs are allowed.');
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host) {
    throw new Error('URL must include a hostname.');
  }

  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === 'metadata.google.internal'
  ) {
    throw new Error('Blocked private or local network URL for security.');
  }

  if (net.isIP(host)) {
    if (isPrivateIp(host)) {
      throw new Error('Blocked private or local IP address for security.');
    }
    return parsed.toString();
  }

  if (resolveDns) {
    try {
      const records = await dns.promises.lookup(host, { all: true });
      for (const rec of records) {
        if (isPrivateIp(rec.address)) {
          throw new Error('Blocked URL resolving to a private or internal network address.');
        }
      }
    } catch (err) {
      if (err.message.includes('Blocked URL')) throw err;
      throw new Error(`Could not resolve hostname "${host}".`);
    }
  }

  return parsed.toString();
}

// fetch() that checks every address it is sent to, including redirects.
export async function safeFetch(rawUrl, options = {}, validateUrl = assertSafePublicUrl) {
  let current = String(rawUrl);
  let headers = new Headers(options.headers || {});
  for (let hop = 0; hop <= 5; hop += 1) {
    await validateUrl(current);
    const res = await fetch(current, { ...options, headers, redirect: 'manual' });
    const location = res.headers.get('location');
    if (![301, 302, 303, 307, 308].includes(res.status) || !location) return res;
    await res.body?.cancel().catch(() => {});
    const next = new URL(location, current);
    if (next.origin !== new URL(current).origin) {
      // Never hand a saved key to a different site.
      headers = new Headers({
        'Content-Type': headers.get('content-type') || 'application/json',
        Accept: headers.get('accept') || '*/*',
      });
    }
    current = next.toString();
  }
  throw new Error('Too many redirects.');
}
