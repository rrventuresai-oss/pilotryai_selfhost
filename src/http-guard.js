import net from 'node:net';
import os from 'node:os';

// Never throws: a malformed address must not be able to take the server down.
// The Host header is deliberately ignored, because it comes from the caller.
export function parseRequestUrl(req) {
  const raw = req.url || '/';
  try {
    return raw.startsWith('/') ? new URL(`http://localhost${raw}`) : new URL(raw, 'http://localhost');
  } catch {
    return null;
  }
}

// Sends an error without throwing when a response has already started.
export function failResponse(res, send) {
  if (res.headersSent || res.writableEnded) {
    res.destroy();
    return;
  }
  send();
}

function hostnameOf(hostHeader) {
  try {
    return new URL(`http://${hostHeader}`).hostname.toLowerCase().replace(/^\[|\]$/g, '');
  } catch {
    return '';
  }
}

// The desktop dashboard has no login, so only pages it serves itself may call it.
// Returns true for the dashboard and for local programs (which send no Origin).
export function isTrustedDesktopRequest(req, { host = '' } = {}) {
  // A website can point its own domain name at this computer, so only accept known names.
  // IP addresses are fine: that trick needs a domain name.
  const hostHeader = String(req.headers.host || '').toLowerCase();
  const name = hostnameOf(hostHeader);
  const extra = (process.env.PILOTRYAI_ALLOWED_HOSTS || '').split(',');
  const known = ['localhost', os.hostname(), `${os.hostname()}.local`, host, ...extra].map((h) => String(h).trim().toLowerCase()).filter(Boolean);
  if (!name || !(net.isIP(name) || known.includes(name))) return false;

  if (req.headers['sec-fetch-site'] === 'cross-site' && req.method !== 'GET') return false;

  const origin = req.headers.origin;
  if (origin === undefined) return true;
  try {
    return new URL(origin).host.toLowerCase() === hostHeader;
  } catch {
    return false; // includes "null", sent by sandboxed pages
  }
}
