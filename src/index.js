const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../.env') });
const { config } = require('./config/env');
const { createApp } = require('./app');
const { startScrapeJob, prepareDailyRows } = require('./jobs/scrapeMarkets');
const { startDailyMarketSyncJob } = require('./jobs/dailyMarketSync');
const { startMarketResetJob } = require('./jobs/resetMarkets');
const { startStarlineJob } = require('./jobs/starlineResults');
const { startJackpotJob } = require('./jobs/jackpotResults');
const { startPersonalMarketResultJob } = require('./jobs/personalMarketResults');
const { startDepositReconcileJob } = require('./jobs/reconcileDeposits');
const { settleDeclaredPendingBids } = require('./services/settleMarketBids');
const { startTurnServer } = require('./services/turnServer');
const { prefetchIceServers } = require('./services/iceServers');
const { startCallExpiryJob } = require('./services/callLifecycle');
const { startWithdrawReconcileJob } = require('./services/withdrawals');

const app = createApp();
app.listen(config.port, () => {
  console.log(
    `SARA567 API listening on :${config.port} (timeout ${config.apiTimeoutMs}ms)`
  );
  startMarketResetJob(prepareDailyRows);
  startScrapeJob();
  startDailyMarketSyncJob();
  startStarlineJob();
  startJackpotJob();
  startPersonalMarketResultJob();
  startDepositReconcileJob();
  startTurnServer();
  prefetchIceServers();
  startCallExpiryJob();
  require('./services/pushNotifications').warmUpPush();
  startWithdrawReconcileJob();
  settleDeclaredPendingBids().catch((err) =>
    console.error('[settle] Startup catch-up failed:', err.message)
  );
  setInterval(() => {
    settleDeclaredPendingBids().catch((err) =>
      console.error('[settle] Catch-up failed:', err.message)
    );
  }, 2 * 60 * 1000);
});
