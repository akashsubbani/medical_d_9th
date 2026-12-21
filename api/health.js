// GET /api/health -> is a database connected, and is a PIN needed?
'use strict';
const { redisConfig, checkPin, send } = require('./_lib/store');

module.exports = (req, res) => {
  send(res, 200, {
    ok: true,
    storage: redisConfig() ? 'redis' : 'none',
    pinRequired: Boolean(process.env.APP_PIN),
    pinOk: checkPin(req),
  });
};
