const MERCHANT_UPI_ID = 'MERCHANT_UPI';

function isMerchantUpiGateway(gateway) {
  return String(gateway || '').toLowerCase() === 'merchant_upi';
}

function isMerchantUpiOrder(order) {
  return String(order?.merchantId || order?.merchant_id || '') === MERCHANT_UPI_ID;
}

function normalizeUpiId(value) {
  return String(value || '').trim();
}

function isValidUpiId(value) {
  return /^[a-zA-Z0-9.\-_]{2,256}@[a-zA-Z][a-zA-Z0-9.\-]{1,63}$/.test(normalizeUpiId(value));
}

function normalizeUtr(value) {
  return String(value || '')
    .trim()
    .replace(/\s+/g, '')
    .toUpperCase();
}

function isValidUtr(value) {
  return /^[A-Z0-9]{8,35}$/.test(normalizeUtr(value));
}

function buildUpiQuery({ upiId, name, amount, orderId }) {
  const params = new URLSearchParams({
    pa: normalizeUpiId(upiId),
    pn: String(name || 'Merchant').slice(0, 50),
    am: Number(amount).toFixed(2),
    cu: 'INR',
    tn: `SARA${orderId}`,
    tr: `SARA${orderId}`,
  });
  return params.toString();
}

function createMerchantUpiPayment({ orderId, amount, upiId, merchantName }) {
  const query = buildUpiQuery({
    upiId,
    name: merchantName,
    amount,
    orderId,
  });
  const upiIntent = `upi://pay?${query}`;
  return {
    imbRef: null,
    payUrl: null,
    qrPayload: upiIntent,
    phonepeLink: `phonepe://pay?${query}`,
    paytmLink: `paytmmp://cash_wallet?${query}&featuretype=money_transfer`,
    checkLink: null,
    merchantId: MERCHANT_UPI_ID,
    mock: false,
  };
}

module.exports = {
  MERCHANT_UPI_ID,
  isMerchantUpiGateway,
  isMerchantUpiOrder,
  normalizeUpiId,
  isValidUpiId,
  normalizeUtr,
  isValidUtr,
  createMerchantUpiPayment,
};
