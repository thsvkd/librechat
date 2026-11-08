const { createAccessLogin, createHardenedOAuthFetch } = require('@librechat/api');
const { setAuthTokens } = require('~/server/services/AuthService');
const { getAppConfig } = require('~/server/services/Config');
const { findUser } = require('~/models');

module.exports = createAccessLogin({
  getAppConfig,
  findUser,
  setAuthTokens,
  fetch: createHardenedOAuthFetch(),
});
