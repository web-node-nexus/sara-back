/**
 * IMB returns the same UPI payment in several shapes:
 *   upi://pay?pa=...
 *   phonepe://pa=...          (no ?)
 *   paytmmp://cash_wallet?pa=...
 * Google Pay needs a normal upi://pay query with pa=.
 */

function decode(value) {
  try {
    return decodeURIComponent(String(value || '').replace(/\+/g, '%20'));
  } catch {
    return String(value || '');
  }
}

function decodeLink(link) {
  let raw = String(link || '').trim().replace(/&amp;/g, '&');
  if (!raw) return '';
  if (/%3A%2F%2F/i.test(raw) || /^upi%3A/i.test(raw)) {
    raw = decode(raw);
  }
  return raw;
}

function queryFromLink(link) {
  const raw = decodeLink(link);
  if (!raw) return null;
  const qIndex = raw.indexOf('?');
  let query = qIndex >= 0 ? raw.slice(qIndex + 1) : '';
  if (!/(?:^|&)pa=/i.test(query)) {
    const scheme = raw.match(/^[a-z][a-z0-9+.-]*:\/\/(?:[^/?#]*\/)?\??(.*)$/i);
    query = scheme ? scheme[1] : raw;
  }
  query = query.split('#')[0].replace(/&+$/, '').replace(/&amp;/g, '&');
  if (!/(?:^|&)pa=/i.test(query)) return null;
  if (!/(?:^|&)cu=/i.test(query)) query = `${query}&cu=INR`;
  return query;
}

function upiQueryFromLinks(links) {
  for (const link of links || []) {
    const query = queryFromLink(link);
    if (query) return query;
  }
  return null;
}

function upiIntentFromLinks(links) {
  const query = upiQueryFromLinks(links);
  return query ? `upi://pay?${query}` : null;
}

function collectStrings(value, out = []) {
  if (value == null) return out;
  if (typeof value === 'string' || typeof value === 'number') {
    out.push(String(value));
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out);
    return out;
  }
  if (typeof value === 'object') {
    for (const item of Object.values(value)) collectStrings(item, out);
  }
  return out;
}

function extractUpiFromHtml(html) {
  const text = decodeLink(html);
  const patterns = [
    /upi:\/\/pay\?[^"'\\\s<]+/i,
    /intent:\/\/pay\?[^"'\\\s<#]+/i,
    /(?:phonepe|tez|gpay|paytmmp):\/\/[^"'\\\s<]*pa=[^"'\\\s<]+/i,
  ];
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (!match) continue;
    const intent = upiIntentFromLinks([decode(match[0])]);
    if (intent) return intent;
  }
  return null;
}

module.exports = {
  queryFromLink,
  upiQueryFromLinks,
  upiIntentFromLinks,
  extractUpiFromHtml,
  collectStrings,
};
