const express = require('express');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const { v4: uuidv4 } = require('uuid');
const { z } = require('zod');
const { requireAuth, requireRole } = require('../../middleware/auth');
const { query } = require('../../config/db');
const { config } = require('../../config/env');
const {
  getAppSettings,
  updateProfile,
  updateAppSettings,
  updateDepositAuto,
  updateDepositLimits,
  updateMerchant,
  updateDepositGateway,
  updateDepositMerchantUpi,
  updateDepositIntents,
  updateOfflinePayment,
  updateWithdrawSettings,
  updateWithdrawGateway,
  updateWithdrawPaymentMethods,
  updateWithdrawTerms,
  updateBidSettings,
  updateSupportChatSettings,
  updateHowToPlayVideo,
  withdrawPublicConfig,
  bidPublicConfig,
} = require('../../services/appSettings');
const {
  getCalculatorGateSettings,
  updateCalculatorGateSettings,
  logAttempt,
} = require('../../services/calculatorGate');
const { getDepositRuntime, getWithdrawRuntime } = require('../../services/paymentGateway');

async function withLiveGateway(settings) {
  const [deposit, withdraw] = await Promise.all([
    getDepositRuntime(),
    getWithdrawRuntime(),
  ]);
  return {
    ...settings,
    depositApiToken: settings.depositApiToken || deposit.apiKey || '',
    depositRedirectUrl: settings.depositRedirectUrl || deposit.redirectUrl || '',
    withdrawApiToken: settings.withdrawApiToken || withdraw.token || '',
  };
}

const router = express.Router();

const howToPlayDir = path.join(__dirname, '../../../uploads/howtoplay');
fs.mkdirSync(howToPlayDir, { recursive: true });

const howToPlayUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, howToPlayDir),
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname || '').slice(0, 12) || '.mp4';
      cb(null, `${Date.now()}_${uuidv4()}${ext}`);
    },
  }),
  limits: { fileSize: 80 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const mime = String(file.mimetype || '').toLowerCase();
    const name = String(file.originalname || '').toLowerCase();
    const okMime = mime.startsWith('video/') || mime === 'application/octet-stream';
    const okExt = /\.(mp4|mov|m4v|webm|mkv|3gp)$/i.test(name);
    if (okMime || okExt) return cb(null, true);
    const err = new Error('Upload an MP4 / MOV / WEBM video');
    err.status = 400;
    err.code = 'INVALID_VIDEO';
    cb(err);
  },
});

function publicUploadUrl(req, folder, filename) {
  const host = req.get('x-forwarded-host') || req.get('host') || '127.0.0.1:4000';
  const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'http')
    .toString()
    .split(',')[0]
    .trim();
  const forwardedPrefix = String(req.headers['x-forwarded-prefix'] || '')
    .split(',')[0]
    .trim()
    .replace(/\/$/, '');
  const publicBase =
    config.publicBaseUrl && !/127\.0\.0\.1|localhost/i.test(config.publicBaseUrl)
      ? config.publicBaseUrl.replace(/\/$/, '')
      : `${proto}://${host}${forwardedPrefix}`;
  return `${publicBase}/uploads/${folder}/${filename}`;
}

router.get(
  '/',
  requireAuth,
  requireRole('admin'),
  async (_req, res, next) => {
    try {
      const settings = await withLiveGateway(await getAppSettings());
      res.json({ ok: true, settings });
    } catch (err) {
      next(err);
    }
  }
);

router.patch(
  '/profile',
  requireAuth,
  requireRole('admin'),
  async (req, res, next) => {
    try {
      const body = z
        .object({
          callNumber: z.string().max(20).optional(),
          whatsappNumber: z.string().max(24).optional(),
          telegramLink: z.string().max(255).optional(),
          website: z.string().max(255).optional(),
        })
        .parse(req.body);

      const settings = await withLiveGateway(await updateProfile(body));
      res.json({ ok: true, settings, message: 'Profile updated' });
    } catch (err) {
      next(err);
    }
  }
);

router.patch(
  '/support',
  requireAuth,
  requireRole('admin'),
  async (req, res, next) => {
    try {
      const body = z
        .object({
          whatsappChatStatus: z.boolean().optional(),
          supportChatStatus: z.boolean().optional(),
        })
        .parse(req.body);
      const settings = await withLiveGateway(await updateSupportChatSettings(body));
      res.json({
        ok: true,
        settings,
        message: 'Support screen updated',
      });
    } catch (err) {
      next(err);
    }
  }
);

router.patch(
  '/app',
  requireAuth,
  requireRole('admin'),
  async (req, res, next) => {
    try {
      const body = z
        .object({
          welcomeBonus: z.number().min(0).max(1000000).optional(),
          gameStatus: z.boolean().optional(),
          gamePlayOff: z.boolean().optional(),
          autoApprove: z.boolean().optional(),
          registrationOpen: z.boolean().optional(),
          autoResult: z.boolean().optional(),
          disawarAutoResult: z.boolean().optional(),
          starlineAutoResult: z.boolean().optional(),
          jackpotAutoResult: z.boolean().optional(),
          dpbossAutoResult: z.boolean().optional(),
          personalAutoResult: z.boolean().optional(),
          otherAutoResult: z.boolean().optional(),
        })
        .parse(req.body);

      const settings = await withLiveGateway(await updateAppSettings(body));
      res.json({ ok: true, settings });
    } catch (err) {
      next(err);
    }
  }
);

router.patch(
  '/deposit/auto',
  requireAuth,
  requireRole('admin'),
  async (req, res, next) => {
    try {
      const body = z
        .object({
          autoDepositStatus: z.boolean(),
          autoDepositText: z.string().max(4000).optional(),
        })
        .parse(req.body);
      const settings = await withLiveGateway(await updateDepositAuto(body));
      res.json({ ok: true, settings, message: 'Auto deposit updated' });
    } catch (err) {
      next(err);
    }
  }
);

router.patch(
  '/deposit/limits',
  requireAuth,
  requireRole('admin'),
  async (req, res, next) => {
    try {
      const body = z
        .object({
          minDeposit: z.number().min(1).max(1000000),
          maxDeposit: z.number().min(1).max(1000000),
        })
        .parse(req.body);
      const settings = await withLiveGateway(await updateDepositLimits(body));
      res.json({ ok: true, settings, message: 'Deposit limits updated' });
    } catch (err) {
      next(err);
    }
  }
);

router.patch(
  '/deposit/merchant',
  requireAuth,
  requireRole('admin'),
  async (req, res, next) => {
    try {
      const body = z
        .object({
          merchantCode: z.string().max(64).optional(),
          merchantName: z.string().max(120).optional(),
        })
        .parse(req.body);
      const settings = await withLiveGateway(await updateMerchant(body));
      res.json({ ok: true, settings, message: 'Merchant info updated' });
    } catch (err) {
      next(err);
    }
  }
);

router.patch(
  '/deposit/gateway',
  requireAuth,
  requireRole('admin'),
  async (req, res, next) => {
    try {
      const body = z
        .object({
          depositGateway: z.enum([
            'imb',
            'merchant_upi',
            'nxt',
            'primepay',
            'zakopay',
            'tpipay',
            'webit',
          ]),
          depositApiToken: z.string().max(255).optional(),
          depositRedirectUrl: z.string().max(500).optional(),
          depositMerchantUpi: z.string().max(120).optional(),
        })
        .parse(req.body);
      const { isValidUpiId } = require('../payments/merchantUpi');
      if (body.depositGateway === 'merchant_upi') {
        const upi = String(body.depositMerchantUpi || '').trim();
        if (!isValidUpiId(upi)) {
          return res.status(400).json({
            ok: false,
            error: 'INVALID_UPI',
            message: 'Enter a valid merchant UPI ID, for example name@bank',
          });
        }
      }
      const settings = await withLiveGateway(await updateDepositGateway(body));
      res.json({ ok: true, settings, message: 'Payment gateway updated' });
    } catch (err) {
      next(err);
    }
  }
);

router.patch(
  '/deposit/merchant-upi',
  requireAuth,
  requireRole('admin'),
  async (req, res, next) => {
    try {
      const body = z
        .object({
          depositMerchantUpi: z.string().max(120).optional(),
          depositMerchantUpiEnabled: z.boolean(),
        })
        .parse(req.body);
      const { isValidUpiId } = require('../payments/merchantUpi');
      const current = await getAppSettings();
      const upi = String(
        body.depositMerchantUpi != null
          ? body.depositMerchantUpi
          : current.depositMerchantUpi || ''
      ).trim();
      if (body.depositMerchantUpiEnabled && !isValidUpiId(upi)) {
        return res.status(400).json({
          ok: false,
          error: 'INVALID_UPI',
          message: 'Enter a valid merchant UPI ID, for example name@bank',
        });
      }
      const settings = await withLiveGateway(
        await updateDepositMerchantUpi({
          depositMerchantUpi: upi,
          depositMerchantUpiEnabled: body.depositMerchantUpiEnabled,
        })
      );
      res.json({
        ok: true,
        settings,
        message: body.depositMerchantUpiEnabled
          ? 'Users can now pay this merchant from the app'
          : 'Merchant UPI payment turned off',
      });
    } catch (err) {
      next(err);
    }
  }
);

router.patch(
  '/deposit/intents',
  requireAuth,
  requireRole('admin'),
  async (req, res, next) => {
    try {
      const body = z
        .object({
          depositGpayIntent: z.boolean().optional(),
          depositPhonepeIntent: z.boolean().optional(),
          depositPaytmIntent: z.boolean().optional(),
        })
        .parse(req.body);
      if (
        body.depositGpayIntent === undefined &&
        body.depositPhonepeIntent === undefined &&
        body.depositPaytmIntent === undefined
      ) {
        return res.status(400).json({
          ok: false,
          error: 'NO_INTENT',
          message: 'Choose at least one UPI app to update',
        });
      }
      const settings = await withLiveGateway(await updateDepositIntents(body));
      res.json({
        ok: true,
        settings,
        message: 'UPI app intents updated',
      });
    } catch (err) {
      next(err);
    }
  }
);

router.patch(
  '/deposit/offline',
  requireAuth,
  requireRole('admin'),
  async (req, res, next) => {
    try {
      const body = z
        .object({
          offlinePaymentStatus: z.boolean(),
          offlineUpiId: z.string().max(120).optional(),
          offlineInstructions: z.string().max(4000).optional(),
          offlineQrUrl: z.string().max(2000).optional(),
          offlineTips: z.string().max(4000).optional(),
        })
        .parse(req.body);
      const settings = await withLiveGateway(await updateOfflinePayment(body));
      res.json({ ok: true, settings, message: 'Offline payment updated' });
    } catch (err) {
      next(err);
    }
  }
);

router.patch(
  '/withdraw',
  requireAuth,
  requireRole('admin'),
  async (req, res, next) => {
    try {
      const body = z
        .object({
          withdrawStatus: z.boolean(),
          withdrawAllowedPerDay: z.number().int().min(1).max(20),
          withdrawMinAmount: z.number().min(1).max(10000000),
          withdrawMaxAmount: z.number().min(1).max(10000000),
          withdrawOpenTime: z.string().max(12),
          withdrawCloseTime: z.string().max(12),
          withdrawInstruction: z.string().max(4000).optional(),
          withdrawCloseText: z.string().max(255).optional(),
          withdrawUpiStatus: z.boolean(),
          withdrawPlayDays: z.array(z.enum(['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'])).optional(),
        })
        .parse(req.body);
      const settings = await withLiveGateway(await updateWithdrawSettings(body));
      res.json({ ok: true, settings, message: 'Withdrawal settings updated' });
    } catch (err) {
      next(err);
    }
  }
);

router.patch(
  '/withdraw/gateway',
  requireAuth,
  requireRole('admin'),
  async (req, res, next) => {
    try {
      const body = z
        .object({
          withdrawGateway: z.enum(['imb', 'nxt', 'primepay', 'zakopay', 'tpipay', 'webit']),
          withdrawApiToken: z.string().max(255).optional(),
        })
        .parse(req.body);
      const settings = await withLiveGateway(await updateWithdrawGateway(body));
      res.json({ ok: true, settings, message: 'Payout gateway updated' });
    } catch (err) {
      next(err);
    }
  }
);

router.patch(
  '/withdraw/payment-methods',
  requireAuth,
  requireRole('admin'),
  async (req, res, next) => {
    try {
      const body = z
        .object({
          bank: z.boolean(),
          upi: z.boolean(),
          gpay: z.boolean(),
          phonepe: z.boolean(),
          paytm: z.boolean(),
        })
        .parse(req.body);
      const settings = await withLiveGateway(await updateWithdrawPaymentMethods(body));
      res.json({ ok: true, settings, message: 'Payment methods updated' });
    } catch (err) {
      next(err);
    }
  }
);

router.patch(
  '/withdraw/terms',
  requireAuth,
  requireRole('admin'),
  async (req, res, next) => {
    try {
      const body = z.object({ withdrawTerms: z.string().max(8000) }).parse(req.body);
      const settings = await withLiveGateway(await updateWithdrawTerms(body.withdrawTerms));
      res.json({ ok: true, settings, message: 'Withdrawal terms updated' });
    } catch (err) {
      next(err);
    }
  }
);

router.patch(
  '/bid',
  requireAuth,
  requireRole('admin'),
  async (req, res, next) => {
    try {
      const body = z
        .object({
          bidStatus: z.boolean(),
          minBid: z.number().min(1).max(1000000),
          maxBid: z.number().min(1).max(1000000),
        })
        .parse(req.body);
      if (body.minBid >= body.maxBid) {
        return res.status(400).json({
          ok: false,
          error: 'INVALID_RANGE',
          message: 'Min bid must be less than max bid amount',
        });
      }
      const settings = await withLiveGateway(await updateBidSettings(body));
      res.json({ ok: true, settings, message: 'Bid settings updated' });
    } catch (err) {
      next(err);
    }
  }
);

function calculatorTarget(value) {
  return String(value || '').toLowerCase() === 'provider' ? 'provider' : 'admin';
}

router.get(
  '/calculator',
  requireAuth,
  requireRole('admin'),
  async (req, res, next) => {
    try {
      const target = calculatorTarget(req.query.target);
      const settings = await getCalculatorGateSettings(target);
      res.json({ ok: true, settings, target });
    } catch (err) {
      next(err);
    }
  }
);

router.patch(
  '/calculator',
  requireAuth,
  requireRole('admin'),
  async (req, res, next) => {
    try {
      const body = z
        .object({
          gateEnabled: z.boolean().optional(),
          triggerValue: z.number().finite().optional(),
          unlockAction: z.enum(['app', 'secret']).optional(),
          allowAdd: z.boolean().optional(),
          allowSub: z.boolean().optional(),
          allowMul: z.boolean().optional(),
          allowDiv: z.boolean().optional(),
          maxAttempts: z.number().int().min(0).max(999).optional(),
          lockMinutes: z.number().int().min(1).max(120).optional(),
          showOnResume: z.boolean().optional(),
          superadminOnly: z.boolean().optional(),
          visualTheme: z.enum(['neon', 'classic', 'dark']).optional(),
          displayMode: z.enum(['fullscreen', 'modal']).optional(),
          target: z.enum(['admin', 'provider']).optional(),
        })
        .parse(req.body);
      const target = calculatorTarget(body.target);
      const settings = await updateCalculatorGateSettings(body, target);
      res.json({ ok: true, settings, target, message: 'Calculator settings saved' });
    } catch (err) {
      next(err);
    }
  }
);

router.patch(
  '/how-to-play',
  requireAuth,
  requireRole('admin'),
  async (req, res, next) => {
    try {
      const body = z
        .object({
          videoUrl: z.string().max(500).optional(),
        })
        .parse(req.body);
      const settings = await withLiveGateway(await updateHowToPlayVideo(body.videoUrl || ''));
      res.json({
        ok: true,
        settings,
        message: settings.howToPlayVideoUrl
          ? 'How to Play video saved'
          : 'How to Play video removed',
      });
    } catch (err) {
      next(err);
    }
  }
);

router.post(
  '/how-to-play-video',
  requireAuth,
  requireRole('admin'),
  (req, res, next) => {
    howToPlayUpload.single('file')(req, res, (err) => {
      if (!err) return next();
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(400).json({
          ok: false,
          error: 'FILE_TOO_LARGE',
          message: 'Video must be 80 MB or smaller',
        });
      }
      return res.status(err.status || 400).json({
        ok: false,
        error: err.code || 'UPLOAD_FAILED',
        message: err.message || 'Video upload failed',
      });
    });
  },
  async (req, res, next) => {
    try {
      if (!req.file) {
        return res.status(400).json({
          ok: false,
          error: 'NO_FILE',
          message: 'Choose a video file to upload',
        });
      }
      const publicUrl = publicUploadUrl(req, 'howtoplay', req.file.filename);
      try {
        await query(
          `ALTER TABLE media_files
             MODIFY kind ENUM('image','file','audio','video') NOT NULL`
        );
      } catch {
        /* already migrated */
      }
      try {
        await query(
          `INSERT INTO media_files
            (user_id, kind, original_name, mime, size_bytes, storage_path, public_url)
           VALUES
            (:userId, 'video', :name, :mime, :size, :path, :url)`,
          {
            userId: req.user.id,
            kind: 'video',
            name: req.file.originalname || req.file.filename,
            mime: req.file.mimetype || 'video/mp4',
            size: req.file.size || null,
            path: req.file.path,
            url: publicUrl,
          }
        );
      } catch (insertErr) {
        if (insertErr.code !== 'WARN_DATA_TRUNCATED' && insertErr.code !== 'ER_TRUNCATED_WRONG_VALUE_FOR_FIELD') {
          console.error('[howtoplay] media_files insert:', insertErr.message);
        }
      }
      const settings = await withLiveGateway(await updateHowToPlayVideo(publicUrl));
      res.status(201).json({
        ok: true,
        settings,
        uri: publicUrl,
        name: req.file.originalname || req.file.filename,
        size: req.file.size,
        message: 'How to Play video uploaded',
      });
    } catch (err) {
      next(err);
    }
  }
);

router.post(
  '/calculator/log',
  requireAuth,
  requireRole('admin'),
  async (req, res, next) => {
    try {
      const body = z
        .object({
          success: z.boolean(),
          displayValue: z.string().max(64).optional(),
          deviceHint: z.string().max(120).optional(),
        })
        .parse(req.body);
      await logAttempt({
        userId: req.user.id,
        deviceHint: body.deviceHint,
        success: body.success,
        displayValue: body.displayValue,
      });
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  }
);

module.exports = router;
