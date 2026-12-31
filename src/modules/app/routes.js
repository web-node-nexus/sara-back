const express = require('express');
const {
  getAppSettings,
  withdrawPublicConfig,
  bidPublicConfig,
  supportPublicConfig,
} = require('../../services/appSettings');
const { listAllRates, publicByKind } = require('../../services/gameRates');
const { requireAuth } = require('../../middleware/auth');
const { getPublicNotices } = require('../../services/noticeService');
const {
  getCalculatorGateSettings,
  publicConfig,
  logAttempt,
} = require('../../services/calculatorGate');
const { z } = require('zod');

const router = express.Router();

/** Public app config — contact links shown in player app */
router.get('/config', async (_req, res, next) => {
  try {
    const s = await getAppSettings();
    const gameRates = publicByKind(await listAllRates());
    res.json({
      ok: true,
      config: {
        callNumber: s.callNumber,
        whatsappNumber: s.whatsappNumber,
        support: supportPublicConfig(s),
        telegramLink: s.telegramLink,
        website: s.website,
        howToPlayVideoUrl: s.howToPlayVideoUrl || '',
        gameStatus: s.gameStatus,
        gamePlayOff: !!s.gamePlayOff,
        registrationOpen: s.registrationOpen !== false,
        welcomeBonus: s.welcomeBonus,
        deposit: {
          autoDepositStatus: s.autoDepositStatus,
          autoDepositText: s.autoDepositText,
          minDeposit: s.minDeposit,
          maxDeposit: s.maxDeposit,
          merchantCode: s.merchantCode,
          merchantName: s.merchantName,
          merchantUpiEnabled: !!(
            s.depositMerchantUpiEnabled || s.depositGateway === 'merchant_upi'
          ),
          imbCheckoutEnabled: s.depositGateway !== 'merchant_upi',
          gpayIntentEnabled: s.depositGpayIntent !== false,
          phonepeIntentEnabled: s.depositPhonepeIntent !== false,
          paytmIntentEnabled: s.depositPaytmIntent !== false,
          offlinePaymentStatus: s.offlinePaymentStatus,
          offlineUpiId: s.offlineUpiId,
          offlineInstructions: s.offlineInstructions,
          offlineQrUrl: s.offlineQrUrl,
          offlineTips: s.offlineTips,
        },
        withdraw: withdrawPublicConfig(s),
        bid: bidPublicConfig(s),
        gameRates,
      },
    });
  } catch (err) {
    next(err);
  }
});

/** Lightweight public status — polled by the player app, even before login. */
router.get('/status', async (_req, res, next) => {
  try {
    const s = await getAppSettings();
    res.set('Cache-Control', 'no-store');
    res.json({
      ok: true,
      gamePlayOff: !!s.gamePlayOff,
      gameStatus: !!s.gameStatus,
      registrationOpen: s.registrationOpen !== false,
    });
  } catch (err) {
    next(err);
  }
});

/** App lock — public, needed before login. ?app=provider for the service provider app. */
router.get('/calculator-gate', async (req, res, next) => {
  try {
    const target =
      String(req.query.app || '').toLowerCase() === 'provider' ? 'provider' : 'admin';
    const settings = await getCalculatorGateSettings(target);
    res.set('Cache-Control', 'no-store');
    res.json({ ok: true, calculatorGate: publicConfig(settings) });
  } catch (err) {
    next(err);
  }
});

router.post('/calculator-gate/log', async (req, res, next) => {
  try {
    const body = z
      .object({
        success: z.boolean(),
        displayValue: z.string().max(64).optional(),
        deviceHint: z.string().max(120).optional(),
      })
      .parse(req.body);
    await logAttempt({
      userId: null,
      deviceHint: body.deviceHint,
      success: body.success,
      displayValue: body.displayValue,
    });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

/** Player app — flash popup, marquee, notice board */
router.get('/notices', requireAuth, async (_req, res, next) => {
  try {
    const notices = await getPublicNotices();
    res.json({ ok: true, notices });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
