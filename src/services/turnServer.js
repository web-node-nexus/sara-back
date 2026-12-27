const { turnHost, turnUsername, turnCredential } = require('./iceServers');

let started = false;

function startTurnServer() {
  if (started) return;
  if (String(process.env.TURN_DISABLED || '') === 'true') {
    console.log('[turn] disabled');
    return;
  }

  let Turn;
  try {
    Turn = require('node-turn');
  } catch (err) {
    console.error('[turn] node-turn missing:', err.message);
    return;
  }

  const port = Number(process.env.TURN_PORT || 3478);
  const username = turnUsername();
  const credential = turnCredential();
  const externalIp = process.env.TURN_EXTERNAL_IP || turnHost() || undefined;

  try {
    const server = new Turn({
      listeningPort: port,
      listeningIps: ['0.0.0.0'],
      relayIps: externalIp ? [externalIp] : undefined,
      externalIps: externalIp || undefined,
      authMech: 'long-term',
      credentials: { [username]: credential },
      debugLevel: 'ERROR',
    });
    server.start();
    started = true;
    console.log(
      `[turn] listening on ${port}${externalIp ? ` external ${externalIp}` : ''}`
    );
  } catch (err) {
    console.error('[turn] start failed:', err.message);
  }
}

module.exports = { startTurnServer };
