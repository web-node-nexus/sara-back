/**
 * Phone masking for staff that may not see full customer numbers.
 * 9876543210 -> 987****210; a country prefix stays visible (919876543210 -> 91987****210).
 */
const PHONE_LIKE = /^\+?[\d\s-]{8,20}$/;

function isPhoneLike(value) {
  if (typeof value === 'number') return Number.isInteger(value) && String(value).length >= 8;
  if (typeof value !== 'string' || !PHONE_LIKE.test(value.trim())) return false;
  const digits = value.replace(/\D/g, '');
  return digits.length >= 8 && digits.length <= 15;
}

function maskPhone(value) {
  if (!isPhoneLike(value)) return value;
  const raw = String(value).trim();
  const plus = raw.startsWith('+') ? '+' : '';
  const digits = raw.replace(/\D/g, '');
  const local = digits.length > 10 ? digits.slice(-10) : digits;
  const prefix = digits.slice(0, digits.length - local.length);
  const keepHead = local.length >= 10 ? 3 : 2;
  const keepTail = local.length >= 10 ? 3 : 2;
  const hidden = local.length - keepHead - keepTail;
  return `${plus}${prefix}${local.slice(0, keepHead)}${'*'.repeat(hidden)}${local.slice(-keepTail)}`;
}

module.exports = { isPhoneLike, maskPhone };
