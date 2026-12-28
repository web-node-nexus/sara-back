/**
 * Agora RTC "007" (AccessToken2) tokens for 1:1 voice calls.
 *
 * Same wire format as Agora's official `agora-token` RtcTokenBuilder2, built
 * with node's crypto/zlib so deploys don't need a new package. Only the join
 * and publish-audio privileges are granted.
 */
const crypto = require('crypto');
const zlib = require('zlib');
const { config } = require('../config/env');

const VERSION = '007';
const SERVICE_RTC = 1;
const PRIVILEGE_JOIN_CHANNEL = 1;
const PRIVILEGE_PUBLISH_AUDIO = 2;
const HEX32 = /^[0-9a-f]{32}$/i;

function uint16(n) {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(n);
  return b;
}

function uint32(n) {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n >>> 0);
  return b;
}

function bytes(value) {
  const buf = Buffer.isBuffer(value) ? value : Buffer.from(String(value), 'utf8');
  return Buffer.concat([uint16(buf.length), buf]);
}

function hmac(key, message) {
  return crypto.createHmac('sha256', key).update(message).digest();
}

function packPrivileges(privileges) {
  const keys = Object.keys(privileges)
    .map(Number)
    .sort((a, b) => a - b);
  return Buffer.concat([
    uint16(keys.length),
    ...keys.flatMap((k) => [uint16(k), uint32(privileges[k])]),
  ]);
}

/**
 * @param {{ appId: string, appCertificate: string, channel: string, uid: number,
 *           expireSec: number, issueTs?: number, salt?: number }} input
 */
function buildRtcToken({ appId, appCertificate, channel, uid, expireSec, issueTs, salt }) {
  const ts = Math.floor(issueTs ?? Date.now() / 1000);
  const saltValue = salt ?? crypto.randomInt(1, 99999999);
  const account = Number(uid) === 0 ? '' : String(uid);

  const service = Buffer.concat([
    uint16(SERVICE_RTC),
    packPrivileges({
      [PRIVILEGE_JOIN_CHANNEL]: expireSec,
      [PRIVILEGE_PUBLISH_AUDIO]: expireSec,
    }),
    bytes(channel),
    bytes(account),
  ]);

  const signingInfo = Buffer.concat([
    bytes(appId),
    uint32(ts),
    uint32(expireSec),
    uint32(saltValue),
    uint16(1),
    service,
  ]);
  const signingKey = hmac(uint32(saltValue), hmac(uint32(ts), appCertificate));
  const signature = hmac(signingKey, signingInfo);
  const content = Buffer.concat([bytes(signature), signingInfo]);
  return `${VERSION}${zlib.deflateSync(content).toString('base64')}`;
}

function isAgoraConfigured() {
  const { appId, appCertificate } = config.agora;
  return HEX32.test(appId || '') && HEX32.test(appCertificate || '');
}

/** Channel names are per call so a token can never open someone else's call. */
function agoraChannelFor(callId) {
  return `sara_${String(callId).replace(/[^A-Za-z0-9_-]/g, '')}`;
}

/**
 * Media encryption (AES-128-GCM2) material shared by both ends of one call.
 * Derived from the App Certificate so it is never stored and never guessable.
 */
function callEncryption(callId) {
  const secret = config.agora.appCertificate;
  return {
    encryptionKey: hmac(secret, `key:${callId}`).toString('hex').slice(0, 32),
    encryptionSalt: hmac(secret, `salt:${callId}`).toString('base64'),
  };
}

/** Credentials for one participant of one call. */
function agoraCredentials({ callId, uid }) {
  if (!isAgoraConfigured()) {
    const err = new Error('Voice calling is not set up on the server yet.');
    err.status = 503;
    err.code = 'CALLS_UNAVAILABLE';
    throw err;
  }
  const expireSec = config.agora.tokenTtlSec;
  const channel = agoraChannelFor(callId);
  return {
    appId: config.agora.appId,
    channel,
    uid: Number(uid),
    token: buildRtcToken({
      appId: config.agora.appId,
      appCertificate: config.agora.appCertificate,
      channel,
      uid,
      expireSec,
    }),
    expiresAt: Date.now() + expireSec * 1000,
    ...callEncryption(callId),
  };
}

module.exports = {
  buildRtcToken,
  isAgoraConfigured,
  agoraChannelFor,
  agoraCredentials,
};
