const crypto = require('crypto');
const { config } = require('../config/env');

const STUN_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
];

const RELAY_TURN_ENDPOINT =
  process.env.RELAY_TURN_ENDPOINT ||
  'https://turn.elixir-webrtc.org/?service=turn&username=sara';

let relayCache = { expiresAt: 0, servers: [] };
let relayInflight = null;

function turnSecret() {
  return (
    process.env.TURN_STATIC_SECRET ||
    process.env.TURN_CREDENTIAL ||
    config.jwt.accessSecret
  );
}

function turnHost() {
  if (process.env.TURN_HOST) return process.env.TURN_HOST;
  try {
    const host = new URL(config.publicBaseUrl).hostname;
    if (host && host !== '127.0.0.1' && host !== 'localhost') return host;
  } catch {
    // ignore
  }
  return process.env.TURN_EXTERNAL_IP || '';
}

function turnUsername() {
  return process.env.TURN_USERNAME || 'sara';
}

function turnCredential() {
  if (process.env.TURN_CREDENTIAL) return process.env.TURN_CREDENTIAL;
  return crypto
    .createHmac('sha1', turnSecret())
    .update(`turn:${turnUsername()}`)
    .digest('hex')
    .slice(0, 24);
}

function iceUrlList(server) {
  const urls = server?.urls;
  if (Array.isArray(urls)) return urls.map(String);
  if (urls) return [String(urls)];
  if (server?.url) return [String(server.url)];
  return [];
}

function isUnusableTurn(server) {
  return iceUrlList(server).some(
    (url) =>
      url.includes('openrelay.metered.ca') ||
      url.includes('192.0.2.1') ||
      url.includes('[100::1]')
  );
}

function hasTurn(servers) {
  return (servers || []).some((server) =>
    iceUrlList(server).some((url) => /^turns?:/i.test(url))
  );
}

function ownTurnServers() {
  const extra = String(process.env.TURN_URLS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const username = process.env.TURN_USERNAME || turnUsername();
  const credential = turnCredential();

  if (extra.length) {
    return extra.map((urls) => ({ urls, username, credential }));
  }

  // Live firewall currently drops 3478. Advertise only when explicitly enabled
  // so ICE gathering does not stall on a closed port.
  if (String(process.env.TURN_ADVERTISE || '') !== 'true') return [];

  const host = turnHost();
  if (!host) return [];
  const port = process.env.TURN_PORT || '3478';
  return [
    { urls: `turn:${host}:${port}`, username, credential },
    { urls: `turn:${host}:${port}?transport=tcp`, username, credential },
  ];
}

async function fetchRelayTurnServers() {
  const now = Date.now();
  if (relayCache.expiresAt > now && relayCache.servers.length) {
    return relayCache.servers;
  }
  if (relayInflight) return relayInflight;

  relayInflight = (async () => {
    try {
      const res = await fetch(RELAY_TURN_ENDPOINT, {
        method: 'POST',
        signal: AbortSignal.timeout(2500),
      });
      if (!res.ok) throw new Error(`relay http ${res.status}`);
      const data = await res.json();
      const username = data.username;
      const credential = data.password || data.credential;
      const uris = Array.isArray(data.uris) ? data.uris : data.urls || [];
      const servers = uris
        .map((urls) => ({ urls, username, credential }))
        .filter((s) => s.urls && s.username && s.credential);
      if (!servers.length) throw new Error('relay empty');
      const ttlMs = Math.max(60, Number(data.ttl) || 600) * 1000;
      relayCache = {
        expiresAt: Date.now() + Math.min(ttlMs * 0.7, 15 * 60 * 1000),
        servers,
      };
      return servers;
    } catch (err) {
      console.error('[ice] relay TURN:', err.message);
      return relayCache.servers;
    } finally {
      relayInflight = null;
    }
  })();

  return relayInflight;
}

async function getIceServers() {
  const servers = [...STUN_SERVERS, ...ownTurnServers()];
  if (!hasTurn(servers)) {
    servers.push(...(await fetchRelayTurnServers()));
  }
  return servers.filter((server) => !isUnusableTurn(server));
}

function prefetchIceServers() {
  return getIceServers().catch((err) => {
    console.error('[ice] prefetch:', err.message);
    return STUN_SERVERS;
  });
}

module.exports = {
  getIceServers,
  prefetchIceServers,
  turnHost,
  turnUsername,
  turnCredential,
  hasTurn,
  isUnusableTurn,
};
