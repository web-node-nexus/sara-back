/**
 * Service providers must not see full customer phone numbers. For provider
 * sessions every JSON response is rewritten so phone-like values under contact
 * keys (phone, userPhone, mobile, loginId, ...) come out masked. Admins are untouched.
 * Search still runs server-side on the full number.
 */
const { maskPhone } = require('../utils/maskPhone');

const CONTACT_KEY = /phone|mobile|loginid/i;
const MAX_DEPTH = 8;

function maskDeep(value, depth = 0) {
  if (depth > MAX_DEPTH || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => maskDeep(item, depth + 1));
  if (value instanceof Date || Buffer.isBuffer(value)) return value;

  const out = {};
  for (const [key, v] of Object.entries(value)) {
    out[key] = CONTACT_KEY.test(key) && (typeof v === 'string' || typeof v === 'number')
      ? maskPhone(v)
      : maskDeep(v, depth + 1);
  }
  return out;
}

function maskCustomerContactsForProviders(req, res, next) {
  const json = res.json.bind(res);
  res.json = (body) => (req.user?.role === 'provider' ? json(maskDeep(body)) : json(body));
  next();
}

module.exports = { maskCustomerContactsForProviders, maskDeep };
