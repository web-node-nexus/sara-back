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

function queryFromLink(link) {
  const raw = String(link || '').trim();
  if (!raw) return null;
  const qIndex = raw.indexOf('?');
  let query = qIndex >= 0 ? raw.slice(qIndex + 1) : '';
  if (!/(?:^|&)pa=/i.test(query)) {
    const scheme = raw.match(/^[a-z][a-z0-9+.-]*:\/\/(?:[^/?#]*\/)?\??(.*)$/i);
    query = scheme ? scheme[1] : raw;
  }
  query = query.split('#')[0].replace(/&+$/, '').replace(/&amp;/g, '&');
  if (!/(?:^|&)pa=/i.test(query)) return null;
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

function extractUpiFromHtml(html) {
  const text = String(html || '');
  const match = text.match(/upi:\/\/pay\?[^"'\\\s<]+/i);
  if (!match) return null;
  return upiIntentFromLinks([decode(match[0].replace(/&amp;/g, '&'))]);
}

module.exports = {
  queryFromLink,
  upiQueryFromLinks,
  upiIntentFromLinks,
  extractUpiFromHtml,
};
