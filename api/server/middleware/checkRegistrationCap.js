const { createCheckRegistrationCap } = require('@librechat/api');
const db = require('~/models');
const { getAppConfig } = require('~/server/services/Config');

/** Refuses registration past `registration.maxRegistrations`, invite included. Wiring only:
 *  the cap logic lives in @librechat/api with injected count/config readers. */
module.exports = createCheckRegistrationCap({
  countUsers: () => db.countUsers(),
  getAppConfig: (options) => getAppConfig(options),
});
