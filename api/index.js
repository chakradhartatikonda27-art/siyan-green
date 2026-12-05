'use strict';

const { createApp } = require('../server');

let cachedHandler;

module.exports = async (req, res) => {
  if (!cachedHandler) {
    const app = createApp({ disableAutoBackup: true, disableAutoImageFetch: true });
    cachedHandler = app.handler;
  }
  return cachedHandler(req, res);
};
