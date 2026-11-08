const express = require('express');
const { createSystemOneHandler } = require('@librechat/api');
const { requireJwtAuth, configMiddleware } = require('~/server/middleware');

const router = express.Router();

router.use(requireJwtAuth, configMiddleware);
router.post('/decisions', createSystemOneHandler({ fetch }));

module.exports = router;
