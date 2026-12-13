"use strict";

const { tr, errorFields } = require("../utils/ui-message");

// Followed channels and playlists. The server's auth and rate limits for /api
// apply to every route here.
function registerSubscriptionRoutes(app, { subscriptionService, logger = require("../utils/logger").logger }) {
  const fail = (res, error, fallback, status = 500) => {
    const clientError = error instanceof TypeError || Boolean(error?.messageKey);
    res.status(clientError ? 400 : status).json(errorFields(error, fallback));
  };

  app.get("/api/subscriptions", async (req, res) => {
    try {
      await subscriptionService.ready;
      res.json({ items: subscriptionService.list() });
    } catch (error) {
      logger.error("[Subscriptions] Could not list:", error);
      fail(res, error, tr("Could not load the channels you follow."));
    }
  });

  app.post("/api/subscriptions", async (req, res) => {
    const {
      url,
      clientId,
      format,
      quality,
      downloadFolder,
      checkEveryHours,
      includeShorts,
      downloadLatest,
      ...settings
    } = req.body || {};
    if (typeof url !== "string" || !url.trim()) {
      return res.status(400).json({ error: tr("Missing video URL.") });
    }
    try {
      const subscription = await subscriptionService.follow({
        url,
        clientId: typeof clientId === "string" ? clientId : null,
        format,
        quality,
        downloadFolder,
        checkEveryHours,
        includeShorts: includeShorts === true,
        downloadLatest,
        settings,
      });
      res.json({ subscription });
    } catch (error) {
      logger.warn("[Subscriptions] Could not follow:", error.message);
      fail(res, error, tr("Could not follow this link."));
    }
  });

  app.patch("/api/subscriptions/:id", async (req, res) => {
    const { paused, checkEveryHours } = req.body || {};
    try {
      res.json({ subscription: await subscriptionService.update(req.params.id, { paused, checkEveryHours }) });
    } catch (error) {
      fail(res, error, tr("Could not save this change."));
    }
  });

  app.post("/api/subscriptions/:id/check", async (req, res) => {
    try {
      res.json({ subscription: await subscriptionService.checkNow(req.params.id) });
    } catch (error) {
      fail(res, error, tr("Could not check for new videos."));
    }
  });

  app.delete("/api/subscriptions/:id", async (req, res) => {
    try {
      res.json(await subscriptionService.unfollow(req.params.id));
    } catch (error) {
      fail(res, error, tr("Could not unfollow."));
    }
  });
}

module.exports = { registerSubscriptionRoutes };
