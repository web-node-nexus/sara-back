const { config } = require('../config/env');
const { getAppSettings, GATEWAYS } = require('./appSettings');

function connectedLabel(gateway) {
  return String(gateway || 'imb').toUpperCase();
}

function assertImbGateway(runtime, kind) {
  if (runtime.gateway === 'imb') return;
  const err = new Error(
    `${connectedLabel(runtime.gateway)} ${kind} gateway is selected but not connected yet. Select IMB.`
  );
  err.status = 503;
  err.code = 'GATEWAY_NOT_CONNECTED';
  throw err;
}

async function getDepositRuntime() {
  const settings = await getAppSettings();
  const apiKey =
    String(settings.depositApiToken || '').trim() || String(config.imb.apiKey || '').trim();
  const redirectUrl =
    String(settings.depositRedirectUrl || '').trim() || String(config.imb.redirectUrl || '').trim();
  return {
    gateway: settings.depositGateway || 'imb',
    apiKey,
    redirectUrl,
    merchantId: config.imb.merchantId,
    merchantUpi: String(settings.depositMerchantUpi || '').trim(),
    merchantUpiEnabled: !!(
      settings.depositMerchantUpiEnabled || settings.depositGateway === 'merchant_upi'
    ),
    merchantName: settings.merchantName || 'Merchant',
    baseUrl: config.imb.baseUrl,
    mock: config.imb.mock,
  };
}

async function getWithdrawRuntime() {
  const settings = await getAppSettings();
  const token =
    String(settings.withdrawApiToken || '').trim() ||
    String(config.imb.payoutToken || '').trim() ||
    String(config.imb.apiKey || '').trim();
  return {
    gateway: settings.withdrawGateway || 'imb',
    token,
    mock: config.imb.mock,
    payoutBaseUrl: config.imb.payoutBaseUrl,
    senderName: config.imb.senderName,
  };
}

module.exports = {
  GATEWAYS,
  assertImbGateway,
  getDepositRuntime,
  getWithdrawRuntime,
};
