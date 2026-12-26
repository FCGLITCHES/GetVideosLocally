"use strict";

const { tr } = require("../utils/ui-message");

const ERROR_CATEGORIES = Object.freeze({
  auth: "auth",
  cookies: "cookies",
  download: "download",
  network: "network",
  rateLimit: "rate_limit",
  state: "state",
  tooling: "tooling",
  unknown: "unknown",
});

const ERROR_CODES = Object.freeze({
  authRequired: "AUTH_REQUIRED",
  circuitOpen: "CIRCUIT_OPEN",
  cookieExpired: "COOKIE_EXPIRED",
  cookieInvalid: "COOKIE_INVALID",
  downloadEmpty: "DOWNLOAD_EMPTY",
  downloadMissing: "DOWNLOAD_MISSING",
  network: "NETWORK",
  networkBlocked: "NETWORK_BLOCKED",
  rateLimited: "RATE_LIMITED",
  sponsorBlockUnavailable: "SPONSORBLOCK_UNAVAILABLE",
  stateCorrupt: "STATE_CORRUPT",
  streamForbidden: "STREAM_FORBIDDEN",
  tooling: "TOOLING",
  toolReplaced: "TOOL_REPLACED",
  unknown: "UNKNOWN",
  verificationRequired: "VERIFICATION_REQUIRED",
});

function normalizeMessage(value) {
  return String(value || "").trim();
}

function includesAny(message, patterns) {
  return patterns.some((pattern) => message.includes(pattern));
}

// yt-dlp prints [SponsorBlock] / [ModifyChapters] lines, and warnings and
// errors about the SponsorBlock API, when a download asks for SponsorBlock.
// They describe SponsorBlock's own server, never the video site, so an
// "HTTP Error 429" or "403" in them must not read as YouTube rate limiting or
// a cookie problem.
function isSponsorBlockOutputLine(line) {
  return /sponsorblock|\[modifychapters\]/i.test(String(line || ""));
}

function withoutSponsorBlockLines(text) {
  return String(text || "")
    .split(/\r?\n/)
    .filter((line) => !isSponsorBlockOutputLine(line))
    .join("\n");
}

// When the SponsorBlock API cannot be reached, yt-dlp still saves the file
// but exits with "ERROR: Preprocessing: Unable to communicate with SponsorBlock
// API". Running it again without SponsorBlock reuses that file and succeeds.
function isSponsorBlockApiFailure(text) {
  return String(text || "")
    .split(/\r?\n|; /)
    .some(
      (line) =>
        /error:/i.test(line) &&
        /unable to communicate with sponsorblock api/i.test(line),
    );
}

// messageKey/messageVars: the English source and {placeholder} values of
// `message` (see utils/ui-message). When no rule matches and the message itself
// is shown, they travel on as userMessageKey/userMessageVars so the window can
// translate it.
function classifyRuntimeError({
  message,
  messageKey,
  messageVars,
  stderr,
  code,
  hasCookies = false,
  siteKey = "generic",
} = {}) {
  const normalizedMessage = normalizeMessage(message);
  const normalizedStderr = normalizeMessage(stderr);
  const sponsorBlockFailed = isSponsorBlockApiFailure(
    `${normalizedMessage}\n${normalizedStderr}`,
  );
  const combined = withoutSponsorBlockLines(
    `${normalizedMessage}\n${normalizedStderr}`,
  )
    .trim()
    .toLowerCase();

  const baseResult = {
    category: ERROR_CATEGORIES.unknown,
    code: code || ERROR_CODES.unknown,
    retryable: false,
    shouldBackoff: false,
    shouldOpenCircuit: false,
    userMessage:
      normalizedMessage || tr("The request failed for an unknown reason."),
  };

  if (sponsorBlockFailed) {
    // A genuine rate limit from the site in the same run still needs its
    // backoff, so it wins over the SponsorBlock-only result.
    const siteResult = classifyRuntimeError({
      message: withoutSponsorBlockLines(normalizedMessage),
      stderr: withoutSponsorBlockLines(normalizedStderr),
      code,
      hasCookies,
      siteKey,
    });
    if (siteResult.category === ERROR_CATEGORIES.rateLimit) {
      return siteResult;
    }
    return {
      ...baseResult,
      category: ERROR_CATEGORIES.network,
      code: ERROR_CODES.sponsorBlockUnavailable,
      retryable: true,
      userMessage:
        tr("Couldn't reach SponsorBlock. Try again later, or set Sponsor segments to Keep in Settings."),
    };
  }

  if (!combined) {
    return baseResult;
  }

  if (
    includesAny(combined, [
      "yt_circuit_open",
      "rate-limit protection is active",
      "circuit is open",
    ])
  ) {
    return {
      ...baseResult,
      category: ERROR_CATEGORIES.rateLimit,
      code: ERROR_CODES.circuitOpen,
      retryable: false,
      userMessage:
        tr("YouTube rate-limit protection is active. Wait for the cooldown before retrying."),
    };
  }

  if (
    includesAny(combined, [
      "invalid netscape format",
      "no valid cookies",
      "cookiejar.loaderror",
      "cookies file found but appears invalid",
    ])
  ) {
    return {
      ...baseResult,
      category: ERROR_CATEGORIES.cookies,
      code: ERROR_CODES.cookieInvalid,
      retryable: false,
      userMessage:
        tr("The imported cookies file is invalid. Re-import a fresh cookies.txt file."),
    };
  }

  // A 403 on the media stream itself (after extraction succeeded) is YouTube's
  // stream protection, not a sign-in problem, so it must not blame the cookies.
  if (
    includesAny(combined, [
      "unable to download video data: http error 403",
      "media stream was refused",
    ])
  ) {
    return {
      ...baseResult,
      category: ERROR_CATEGORIES.download,
      code: ERROR_CODES.streamForbidden,
      retryable: true,
      userMessage:
        tr("YouTube refused the media stream (HTTP 403). This is YouTube's stream protection, not your cookies. Retry later or update yt-dlp in Settings."),
    };
  }

  // YouTube's "Sign in to confirm you're not a bot", with no sign-in sent,
  // means YouTube is refusing this network for a while (a VPN, a shared
  // network, many downloads in a row). Its page has no check to complete, so
  // the verification window cannot help. Matched by YouTube's own wording:
  // the site key is "youtube" for every link from the main box.
  if (!hasCookies && combined.includes("sign in to confirm") && combined.includes("not a bot")) {
    return {
      ...baseResult,
      category: ERROR_CATEGORIES.auth,
      code: ERROR_CODES.networkBlocked,
      retryable: false,
      userMessage:
        tr("YouTube is blocking downloads from your network for now. Turn off any VPN or proxy, or wait a while, then retry. If it keeps happening, connect the browser extension or import cookies."),
    };
  }

  // The site wants a person to pass its own bot check. The user does that in
  // the verification window; the app never solves or skips a check itself.
  // With imported cookies, YouTube's "sign in to confirm" means that session
  // was rejected, which the next rule explains.
  if (
    includesAny(combined, [
      "not a bot",
      "not a robot",
      "captcha",
      "anti-bot challenge",
    ]) &&
    !(hasCookies && combined.includes("sign in to confirm"))
  ) {
    return {
      ...baseResult,
      category: ERROR_CATEGORIES.auth,
      code: ERROR_CODES.verificationRequired,
      retryable: false,
      userMessage:
        tr("The site asked to confirm you are not a bot. Open the verification window, complete the check yourself, then retry."),
    };
  }

  if (
    includesAny(combined, [
      "sign in to confirm",
      "requires authentication",
      "account username missing",
      "authentication failed despite cookies",
      "cookies appear to be expired",
      "provided youtube account cookies are no longer valid",
      "saved cookie session was rejected",
    ])
  ) {
    return {
      ...baseResult,
      category: hasCookies
        ? ERROR_CATEGORIES.cookies
        : ERROR_CATEGORIES.auth,
      code: hasCookies ? ERROR_CODES.cookieExpired : ERROR_CODES.authRequired,
      retryable: false,
      userMessage: hasCookies
        ? tr("The saved cookie session was rejected. It may have expired or changed in your browser. Export fresh cookies and retry.")
        : tr("This media requires login. Import cookies before retrying."),
    };
  }

  if (
    includesAny(combined, [
      "429",
      "too many requests",
      "rate limit",
      "throttled",
      "temporarily unavailable",
      "requested content is not available from your location due to rate limiting",
    ])
  ) {
    return {
      ...baseResult,
      category: ERROR_CATEGORIES.rateLimit,
      code: ERROR_CODES.rateLimited,
      retryable: siteKey === "youtube",
      shouldBackoff: siteKey === "youtube",
      shouldOpenCircuit: siteKey === "youtube",
      userMessage:
        tr("Rate limiting was detected. The backend will slow down and retry conservatively."),
    };
  }

  if (
    includesAny(combined, [
      "did not get any data blocks",
      "network is unreachable",
      "timed out",
      "timeout",
      "connection reset",
      "remote end closed connection",
      "unable to download webpage",
      "temporary failure in name resolution",
    ])
  ) {
    return {
      ...baseResult,
      category: ERROR_CATEGORIES.network,
      code: ERROR_CODES.network,
      retryable: true,
      userMessage:
        tr("A network error interrupted the request. Check connectivity and retry."),
    };
  }

  // yt-dlp.exe was replaced while this process was reading its bundled
  // modules (an in-place self-update). The new binary is fine, so a fresh
  // attempt succeeds.
  if (
    includesAny(combined, [
      "while decompressing data: incorrect header check",
      "error -3 while decompressing",
      "zlib.error",
    ])
  ) {
    return {
      ...baseResult,
      category: ERROR_CATEGORIES.tooling,
      code: ERROR_CODES.toolReplaced,
      retryable: true,
      userMessage:
        tr("yt-dlp was updated while this download was running. Retrying with the updated version."),
    };
  }

  if (
    includesAny(combined, [
      "no such option",
      "unrecognized arguments",
      "process failed to start",
      "enoent",
      "spawn",
      "ffmpeg conversion failed",
    ])
  ) {
    return {
      ...baseResult,
      category: ERROR_CATEGORIES.tooling,
      code: ERROR_CODES.tooling,
      retryable: false,
      userMessage:
        tr("The yt-dlp or FFmpeg toolchain failed. Update tools and retry."),
    };
  }

  if (includesAny(combined, ["output file not found", "download missing"])) {
    return {
      ...baseResult,
      category: ERROR_CATEGORIES.download,
      code: ERROR_CODES.downloadMissing,
      retryable: true,
      userMessage:
        tr("yt-dlp reported success, but the final file was not created."),
    };
  }

  if (includesAny(combined, ["file is empty", "0 bytes", "download empty"])) {
    return {
      ...baseResult,
      category: ERROR_CATEGORIES.download,
      code: ERROR_CODES.downloadEmpty,
      retryable: true,
      userMessage:
        tr("The output file was created but is empty. The download is not valid."),
    };
  }

  if (
    includesAny(combined, [
      "unexpected token",
      "failed to load history index",
      "state_corrupt",
    ])
  ) {
    return {
      ...baseResult,
      category: ERROR_CATEGORIES.state,
      code: ERROR_CODES.stateCorrupt,
      retryable: false,
      userMessage:
        tr("Saved backend state is corrupt or incompatible. Reset the stored state before retrying."),
    };
  }

  if (normalizedMessage && messageKey) {
    return {
      ...baseResult,
      userMessageKey: messageKey,
      ...(messageVars ? { userMessageVars: messageVars } : {}),
    };
  }
  return baseResult;
}

function createClassifiedError({
  message,
  messageKey,
  messageVars,
  stderr,
  code,
  hasCookies = false,
  siteKey = "generic",
} = {}) {
  const classification = classifyRuntimeError({
    message,
    messageKey,
    messageVars,
    stderr,
    code,
    hasCookies,
    siteKey,
  });
  const error = new Error(message || classification.userMessage);
  error.classification = classification;
  return error;
}

module.exports = {
  ERROR_CATEGORIES,
  ERROR_CODES,
  classifyRuntimeError,
  createClassifiedError,
  isSponsorBlockApiFailure,
  withoutSponsorBlockLines,
};
