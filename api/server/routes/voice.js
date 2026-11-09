const express = require('express');
const { createVoiceRouter } = require('@librechat/api');
const { requireJwtAuth, configMiddleware } = require('~/server/middleware');

const router = express.Router();
router.use(requireJwtAuth, configMiddleware);
router.use(createVoiceRouter({ fetch }));
module.exports = router;
