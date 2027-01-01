"use strict";

const os = require("os");
const path = require("path");
const { Resend } = require("resend");
const { describeFailure } = require("../services/failure-detail");
const { assertMediaUrl } = require("../utils/media-url");
const { tr, errorFields } = require("../utils/ui-message");

function registerApiRoutes(
  app,
  {
    gracefulShutdown,
    checkAndUpdateTools,
    getToolVersion,
    getLastUpdateCheck,
    setLastUpdateCheck,
    getExecutables = () => ({}),
    getVideoInfo,
    historyIndex,
    getRecoverableDownloads,
    getScheduledDownloads,
    createScheduledDownload,
    deleteScheduledDownload,
    getFailedDownloads,
    retryFailedDownload,
    retryAllFailedDownloads,
    dismissDownloadItem,
    previewPlaylist,
    getDownloadRequestsInFlight = () => 0,
    collectDiagnostics = null,
    getCookieHealth = null,
    sendProblemReport = null,
    usageTelemetry = null,
    logger = require("../utils/logger").logger,
  },
) {
  if (usageTelemetry) {
    // Anonymous usage statistics. The backend stays off until the window turns
    // it on (setup guide or Settings); turning it off deletes the local queue
    // and install ID immediately.
    app.get("/api/usage-stats", (req, res) => {
      res.json(usageTelemetry.getStatus());
    });

    app.post("/api/usage-stats", async (req, res) => {
      const enabled = req.body?.enabled;
      if (typeof enabled !== "boolean") {
        return res.status(400).json({ error: "enabled must be true or false." });
      }
      try {
        await usageTelemetry.setEnabled(enabled);
        res.json(usageTelemetry.getStatus());
      } catch (error) {
        logger.error("[UsageStats] Failed to update setting:", error.message);
        res.status(500).json({ error: tr("Could not update the usage statistics setting.") });
      }
    });

    // The support popup was shown, dismissed or its donate button used. Only
    // the action and two counts arrive here, and the statistics service turns
    // the counts into ranges. Nothing is recorded while statistics are off.
    app.post("/api/usage-stats/support-prompt", (req, res) => {
      const { action, completed, timesShown } = req.body || {};
      const recorded = usageTelemetry.recordSupportPrompt({ action, completed, timesShown });
      res.json({ recorded });
    });
  }

  app.post("/api/send-support-email", async (req, res) => {
    const { email, subject = "No Subject", message, type = "Support", clientId = "Unknown" } = req.body || {};
    const fields = [[email, 254], [subject, 200], [message, 20000], [type, 80], [clientId, 128]];
    if (fields.some(([value, limit]) => typeof value !== "string" || value.length > limit) ||
        !/^[^\s<>"'@]+@[^\s<>"'@]+\.[^\s<>"'@]+$/.test(email) || !message.trim() ||
        /[\r\n]/.test(subject + type)) {
      return res.status(400).json({ error: tr("Enter a valid email and message within the supported limits.") });
    }
    const escapeHtml = value => value.replace(/[&<>"']/g, char => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
    })[char]);

    if (!process.env.RESEND_API_KEY) {
      return res
        .status(500)
        .json({ error: tr("Email service not configured (Missing API Key)") });
    }

    const resend = new Resend(process.env.RESEND_API_KEY);

    try {
      const data = await resend.emails.send({
        from: "GetVideosLocally <onboarding@resend.dev>",
        to: [process.env.SUPPORT_EMAIL || "youben2025@gmail.com"],
        subject: `[${type || "Support"}] ${subject || "No Subject"}`,
        replyTo: email,
        html: `
                    <!DOCTYPE html>
                    <html>
                    <head>
                        <meta charset="utf-8">
                        <meta name="viewport" content="width=device-width, initial-scale=1.0">
                    </head>
                    <body style="margin: 0; padding: 0; background-color: #0f1020; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; -webkit-font-smoothing: antialiased; color: #ffffff;">
                        <table width="100%" border="0" cellspacing="0" cellpadding="0" style="background-color: #0f1020;">
                            <tr>
                                <td align="center" style="padding: 40px 20px;">
                                    <div style="max-width: 500px; width: 100%; background: transparent;">
                                        <div style="text-align: center; margin-bottom: 40px;">
                                            <img src="https://raw.githubusercontent.com/FCGLITCHES/simple-yt-downloader/main/assets/Logo%201.png" alt="GetVideosLocally" style="width: 64px; height: auto; border-radius: 12px; box-shadow: 0 4px 20px rgba(0,0,0,0.3);">
                                            <h1 style="margin: 20px 0 5px; font-size: 20px; font-weight: 600; letter-spacing: -0.5px;">Support Request</h1>
                                            <p style="margin: 0; color: #64748b; font-size: 14px;">Incoming message from user</p>
                                        </div>
                                        <div style="background-color: #1a1b2e; border: 1px solid #2d3748; border-radius: 16px; overflow: hidden;">
                                            <div style="padding: 20px 25px; border-bottom: 1px solid #2d3748; background-color: rgba(255,255,255,0.02);">
                                                <table width="100%" border="0" cellspacing="0" cellpadding="0">
                                                    <tr>
                                                        <td style="padding-bottom: 8px; color: #64748b; font-size: 12px; font-weight: 600; text-transform: uppercase; letter-spacing: 1px;">Type</td>
                                                        <td align="right" style="padding-bottom: 8px;">
                                                            <span style="background-color: rgba(214, 0, 23, 0.2); color: #ff4d5e; padding: 4px 10px; border-radius: 20px; font-size: 11px; font-weight: 600; border: 1px solid rgba(214, 0, 23, 0.3);">${escapeHtml(type || "Support")}</span>
                                                        </td>
                                                    </tr>
                                                    <tr>
                                                        <td style="color: #64748b; font-size: 12px; font-weight: 600; text-transform: uppercase; letter-spacing: 1px;">From</td>
                                                        <td align="right" style="color: #ffffff; font-size: 14px; font-weight: 500;">
                                                            ${escapeHtml(email)}
                                                        </td>
                                                    </tr>
                                                </table>
                                            </div>
                                            <div style="padding: 30px 25px;">
                                                <div style="font-size: 15px; line-height: 1.6; color: #e2e8f0; white-space: pre-wrap;">${escapeHtml(message)}</div>
                                            </div>
                                            <div style="padding: 20px 25px; background-color: #161725; border-top: 1px solid #2d3748; text-align: center;">
                                                <a href="mailto:${encodeURIComponent(email)}?subject=${encodeURIComponent(`Re: [${type || "Support"}] ${subject || "No Subject"}`)}&body=${encodeURIComponent(`Hi,\n\nThanks for contacting GetVideosLocally Support.\n\n[YOUR RESPONSE HERE]\n\nBest regards,\nGetVideosLocally Team`)}" style="display: inline-block; background-color: #d60017; color: white; padding: 12px 32px; border-radius: 8px; text-decoration: none; font-size: 14px; font-weight: 600; transition: all 0.2s; box-shadow: 0 4px 12px rgba(214, 0, 23, 0.3);">
                                                    Reply to User
                                                </a>
                                            </div>
                                        </div>
                                        <div style="text-align: center; margin-top: 30px;">
                                            <p style="color: #475569; font-size: 12px; margin: 0;">
                                                Client ID: <span style="font-family: monospace; background: #1a1b2e; padding: 2px 6px; border-radius: 4px;">${escapeHtml(clientId)}</span>
                                            </p>
                                        </div>
                                    </div>
                                </td>
                            </tr>
                        </table>
                    </body>
                    </html>
                `,
      });

      if (data.error) {
        logger.error("Email provider rejected support request:", data.error);
        return res.status(502).json({ error: tr("Email delivery failed. Please try again later.") });
      }
      logger.log("Email sent successfully:", data.data?.id);
      res.status(200).json({ success: true, id: data.data?.id });
    } catch (error) {
      logger.error("Failed to send email:", error);
      res.status(500).json(errorFields(error, tr("Failed to send email")));
    }
  });

  app.post("/video-info", async (req, res) => {
    const { url: videoUrl, clientId, source = "video" } = req.body;
    if (!videoUrl || !clientId) {
      return res.status(400).json({ error: tr("URL and Client ID are required.") });
    }
    try { assertMediaUrl(videoUrl); } catch (error) {
      return res.status(400).json(errorFields(error));
    }

    const tempItemId = `info_${source}_${Date.now()}`;
    try {
      const info = await getVideoInfo(clientId, videoUrl, tempItemId);
      res.json({
        title: info.title,
        thumbnail: info.thumbnail,
        source,
        availableQualities: info.availableQualities,
      });
    } catch (error) {
      logger.error(`Error in /video-info for ${videoUrl}:`, error);
      res
        .status(500)
        .json({ ...errorFields(error, tr("Failed to fetch video info.")), cause: describeFailure(error).detail });
    }
  });

  app.post("/playlist-preview", async (req, res) => {
    const { url: playlistUrl, clientId } = req.body || {};
    if (!playlistUrl || !clientId) {
      return res
        .status(400)
        .json({ error: tr("Playlist URL and clientId are required.") });
    }
    try { assertMediaUrl(playlistUrl); } catch (error) {
      return res.status(400).json(errorFields(error));
    }

    try {
      const preview = await previewPlaylist(String(clientId), String(playlistUrl));
      res.json(preview);
    } catch (error) {
      logger.error("Error in /playlist-preview:", error);
      res
        .status(500)
        .json(errorFields(error, tr("Failed to preview playlist.")));
    }
  });

  app.get("/history-index", (req, res) => {
    const clientId = req.query.clientId;
    if (!clientId) {
      return res.status(400).json({ error: "clientId is required" });
    }

    res.json(historyIndex.getUnifiedHistory());
  });

  app.post("/history-index/sync", async (req, res) => {
    const { clientId, history } = req.body || {};
    if (!clientId) {
      return res.status(400).json({ error: "clientId is required" });
    }

    try {
      const synced = await historyIndex.syncUnifiedHistory(
        String(clientId),
        Array.isArray(history) ? history : [],
      );
      res.json(synced);
    } catch (error) {
      logger.error("[HistoryIndex] Failed to sync client history:", error);
      res.status(500).json({ error: tr("Failed to sync history index") });
    }
  });

  app.get("/recoverable-downloads", (req, res) => {
    const clientId = req.query.clientId;
    if (!clientId) {
      return res.status(400).json({ error: "clientId is required" });
    }

    res.json({
      items: getRecoverableDownloads(String(clientId)),
    });
  });

  app.get("/scheduled-downloads", (req, res) => {
    const clientId = req.query.clientId;
    if (!clientId) {
      return res.status(400).json({ error: "clientId is required" });
    }

    res.json({
      items: getScheduledDownloads(String(clientId)),
    });
  });

  app.post("/scheduled-downloads", async (req, res) => {
    const { clientId, ...requestData } = req.body || {};
    if (!clientId) {
      return res.status(400).json({ error: "clientId is required" });
    }

    try {
      const scheduled = await createScheduledDownload(String(clientId), requestData);
      res.json(scheduled);
    } catch (error) {
      logger.error("Error creating scheduled download:", error);
      res
        .status(500)
        .json(errorFields(error, tr("Failed to create scheduled download.")));
    }
  });

  app.delete("/scheduled-downloads/:scheduleId", async (req, res) => {
    const clientId = req.query.clientId;
    const { scheduleId } = req.params;
    if (!clientId || !scheduleId) {
      return res.status(400).json({ error: "clientId and scheduleId are required" });
    }

    try {
      const deleted = await deleteScheduledDownload(String(clientId), String(scheduleId));
      res.json(deleted);
    } catch (error) {
      logger.error("Error deleting scheduled download:", error);
      res
        .status(500)
        .json(errorFields(error, tr("Failed to delete scheduled download.")));
    }
  });

  app.get("/failed-downloads", (req, res) => {
    const clientId = req.query.clientId;
    if (!clientId) {
      return res.status(400).json({ error: "clientId is required" });
    }

    res.json({
      items: getFailedDownloads(String(clientId)),
    });
  });

  app.delete("/download-items/:itemId", async (req, res) => {
    const clientId = req.query.clientId;
    if (!clientId || !req.params.itemId) {
      return res.status(400).json({ error: "clientId and itemId are required" });
    }
    try {
      res.json(await dismissDownloadItem(String(clientId), String(req.params.itemId)));
    } catch (error) {
      logger.error("Error removing download item:", error);
      res.status(500).json(errorFields(error, tr("Failed to remove download item.")));
    }
  });

  app.post("/failed-downloads/:itemId/retry", async (req, res) => {
    const { itemId } = req.params;
    const { clientId, downloadFolder } = req.body || {};
    if (!clientId || !itemId) {
      return res.status(400).json({ error: "clientId and itemId are required" });
    }

    try {
      const result = await retryFailedDownload(String(clientId), String(itemId),
        typeof downloadFolder === "string" && downloadFolder ? { downloadFolder } : {});
      res.json(result);
    } catch (error) {
      logger.error("Error retrying failed download:", error);
      res
        .status(500)
        .json(errorFields(error, tr("Failed to retry download.")));
    }
  });

  app.post("/failed-downloads/retry-all", async (req, res) => {
    const { clientId } = req.body || {};
    if (!clientId) {
      return res.status(400).json({ error: "clientId is required" });
    }

    try {
      const result = await retryAllFailedDownloads(String(clientId));
      res.json(result);
    } catch (error) {
      logger.error("Error retrying all failed downloads:", error);
      res
        .status(500)
        .json(errorFields(error, tr("Failed to retry failed downloads.")));
    }
  });

  // The desktop app asks this before it restarts itself: a request that is still
  // being prepared (a playlist being read) would be lost.
  app.get("/download-requests/in-flight", (req, res) => {
    res.json({ count: Number(getDownloadRequestsInFlight()) || 0 });
  });

  app.post("/shutdown", (req, res) => {
    res.json({ message: tr("Server shutting down...") });
    setTimeout(() => gracefulShutdown(), 100);
  });

  app.post("/update-tools", async (req, res) => {
    try {
      logger.log("🔄 Manual tool update request received");
      const result = await checkAndUpdateTools(true, true);
      res.json(result);
    } catch (error) {
      logger.error("❌ Error in manual update endpoint:", error);
      res.status(500).json(errorFields(error));
    }
  });

  app.get("/tools-status", async (req, res) => {
    try {
      const { ytdlp: ytdlpExecutable, ffmpeg: ffmpegExecutable } = getExecutables();
      const ytdlpVersion = await getToolVersion(ytdlpExecutable);
      const ffmpegVersion = await getToolVersion(ffmpegExecutable);

      const ytdlpLastCheck = getLastUpdateCheck("ytdlp");
      const ffmpegLastCheck = getLastUpdateCheck("ffmpeg");

      res.json({
        ytdlp: {
          version: ytdlpVersion,
          lastUpdateCheck: ytdlpLastCheck,
          daysSinceLastCheck: Math.round(
            (Date.now() - ytdlpLastCheck) / (1000 * 60 * 60 * 24),
          ),
        },
        ffmpeg: {
          version: ffmpegVersion,
          lastUpdateCheck: ffmpegLastCheck,
          daysSinceLastCheck: Math.round(
            (Date.now() - ffmpegLastCheck) / (1000 * 60 * 60 * 24),
          ),
        },
      });
    } catch (error) {
      logger.error("❌ Error getting tools status:", error);
      res.status(500).json(errorFields(error));
    }
  });

  app.post("/force-update-tools", async (req, res) => {
    try {
      logger.log("🔄 Force update request received");
      const result = await checkAndUpdateTools(true, true);
      res.json(result);
    } catch (error) {
      logger.error("❌ Error in force update endpoint:", error);
      res.status(500).json(errorFields(error));
    }
  });

  // GET works without the app window; POST lets the window add its settings,
  // state and captured UI errors so the report covers both processes.
  async function sendDiagnostics(req, res) {
    try {
      let text;
      if (collectDiagnostics) {
        const body = req.body && typeof req.body === "object" ? req.body : {};
        const renderer = body.renderer && typeof body.renderer === "object" ? body.renderer : null;
        if (renderer && body.settings && typeof body.settings === "object") renderer.settings = body.settings;
        ({ text } = await collectDiagnostics({ renderer }));
      } else {
        const packageJson = require("../../package.json");
        const { ytdlp: ytdlpExecutable, ffmpeg: ffmpegExecutable } = getExecutables();
        text = [
          "# GetVideosLocally Diagnostics Report",
          `Generated: ${new Date().toISOString()} · ${packageJson.name} ${packageJson.version}`,
          `- OS: ${os.type()} ${os.release()} (${process.platform}/${process.arch})`,
          `- yt-dlp: ${await getToolVersion(ytdlpExecutable)} · ${ytdlpExecutable}`,
          `- FFmpeg: ${await getToolVersion(ffmpegExecutable)} · ${ffmpegExecutable}`,
        ].join("\n");
      }

      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="diagnostics-${Date.now()}.txt"`,
      );
      res.send(text);
    } catch (error) {
      logger.error("❌ Error generating diagnostics:", error);
      res.status(500).json(errorFields(error));
    }
  }

  app.get("/diagnostics", sendDiagnostics);
  app.post("/diagnostics", sendDiagnostics);

  // "Report a problem". The diagnostics report is only built and attached
  // when the user ticked the consent box for this report.
  app.post("/api/report-problem", async (req, res) => {
    if (!sendProblemReport) {
      return res.status(503).json({ error: tr("Problem reports are not available in this build.") });
    }
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const { message, email = "", includeDiagnostics = false } = body;
    if (typeof includeDiagnostics !== "boolean") {
      return res.status(400).json({ error: "includeDiagnostics must be true or false." });
    }
    try {
      let diagnostics = null;
      if (includeDiagnostics && collectDiagnostics) {
        const renderer = body.renderer && typeof body.renderer === "object" ? body.renderer : null;
        if (renderer && body.settings && typeof body.settings === "object") renderer.settings = body.settings;
        ({ text: diagnostics } = await collectDiagnostics({ renderer }));
      }
      const result = await sendProblemReport({ message, email, diagnostics });
      logger.info(`📨 Problem report sent${diagnostics ? " with diagnostics" : ""}`);
      res.json({ ok: true, id: result.id, diagnosticsIncluded: Boolean(diagnostics) });
    } catch (error) {
      logger.warn("[ProblemReport] Not sent:", error.message);
      res.status(error.status || 500).json(errorFields(error));
    }
  });

  // Login cookie state for the settings screen and the expiry warning.
  // Reports only states and dates, never cookie names or values.
  app.get("/cookies-status", async (req, res) => {
    try {
      res.json(getCookieHealth ? await getCookieHealth() : { status: "unknown" });
    } catch (error) {
      logger.error("❌ Error reading cookie status:", error);
      res.status(500).json(errorFields(error));
    }
  });
}

module.exports = {
  registerApiRoutes,
};
