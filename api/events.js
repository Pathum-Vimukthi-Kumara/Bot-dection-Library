const rateWindowMs = Number(process.env.RATE_LIMIT_WINDOW_MS || 60000);
const rateMaxRequests = Number(process.env.RATE_LIMIT_MAX || 60);
const memoryRateLimit = new Map();

function getClientIp(req) {
  const xff = req.headers["x-forwarded-for"];
  if (typeof xff === "string" && xff.length > 0) {
    return xff.split(",")[0].trim();
  }
  return req.socket?.remoteAddress || "unknown";
}

function setSecurityHeaders(res) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Permissions-Policy", "geolocation=(), microphone=(), camera=()");
}

function getAllowedOrigins() {
  return (process.env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);
}

function setCors(req, res) {
  const origin = req.headers.origin || "";
  const allowedOrigins = getAllowedOrigins();

  // In production, require an explicit allowlist.
  if (allowedOrigins.length > 0 && allowedOrigins.includes(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
  }

  res.setHeader("Access-Control-Allow-Methods", "POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
}

function isOriginAllowed(req) {
  const origin = req.headers.origin || "";
  const allowedOrigins = getAllowedOrigins();
  if (allowedOrigins.length === 0) {
    return false;
  }
  return allowedOrigins.includes(origin);
}

function applyRateLimit(req) {
  const ip = getClientIp(req);
  const now = Date.now();
  const existing = memoryRateLimit.get(ip);
  if (!existing || now > existing.resetAt) {
    memoryRateLimit.set(ip, { count: 1, resetAt: now + rateWindowMs });
    return { limited: false, remaining: rateMaxRequests - 1, resetAt: now + rateWindowMs };
  }

  existing.count += 1;
  const limited = existing.count > rateMaxRequests;
  return {
    limited,
    remaining: Math.max(0, rateMaxRequests - existing.count),
    resetAt: existing.resetAt
  };
}

function decisionFromScore(score) {
  if (score >= 60) return "challenge";
  if (score >= 30) return "monitor";
  return "allow";
}

async function logEvent(payload) {
  const redisUrl = process.env.UPSTASH_REDIS_REST_URL || "";
  const redisToken = process.env.UPSTASH_REDIS_REST_TOKEN || "";
  const eventsKey = process.env.UPSTASH_EVENTS_KEY || "bot_detect_events";
  const maxEvents = Number(process.env.UPSTASH_MAX_EVENTS || 1000);

  if (!redisUrl || !redisToken) {
    // Fallback log for Vercel observability when DB is not configured.
    // eslint-disable-next-line no-console
    console.log("[bot-detect:event]", JSON.stringify(payload));
    return { persisted: false };
  }

  const endpoint = `${redisUrl}/pipeline`;
  const commands = [
    ["LPUSH", eventsKey, JSON.stringify(payload)],
    ["LTRIM", eventsKey, 0, Math.max(0, maxEvents - 1)]
  ];

  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${redisToken}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify(commands)
  });

  if (!response.ok) {
    throw new Error(`Failed Upstash log: ${response.status}`);
  }

  return { persisted: true };
}

export default async function handler(req, res) {
  setSecurityHeaders(res);
  setCors(req, res);

  if (req.method === "OPTIONS") {
    return res.status(204).end();
  }

  if (req.method === "GET") {
    return res.status(200).json({
      ok: true,
      message: "bot-detect events endpoint is live"
    });
  }

  if (req.method !== "POST") {
    return res.status(405).json({ ok: false, error: "Method not allowed" });
  }

  if (!isOriginAllowed(req)) {
    return res.status(403).json({
      ok: false,
      error: "Origin not allowed. Configure ALLOWED_ORIGINS."
    });
  }

  const rl = applyRateLimit(req);
  res.setHeader("X-RateLimit-Limit", String(rateMaxRequests));
  res.setHeader("X-RateLimit-Remaining", String(rl.remaining));
  res.setHeader("X-RateLimit-Reset", String(rl.resetAt));
  if (rl.limited) {
    return res.status(429).json({
      ok: false,
      error: "Rate limit exceeded"
    });
  }

  const body = req.body || {};
  const expectedSiteKey = process.env.BOT_DETECT_SITE_KEY || "";

  if (expectedSiteKey && body.siteKey !== expectedSiteKey) {
    return res.status(401).json({ ok: false, error: "Invalid site key" });
  }

  const incomingScore =
    body &&
    body.localAssessment &&
    typeof body.localAssessment.score === "number"
      ? body.localAssessment.score
      : 0;

  const decision = decisionFromScore(incomingScore);
  const clientIp = getClientIp(req);

  try {
    await logEvent({
      ts: Date.now(),
      ip: clientIp,
      origin: req.headers.origin || "",
      sessionId: body.sessionId || "",
      siteKey: body.siteKey || "",
      url: body.url || "",
      score: incomingScore,
      decision,
      reasons: (body.localAssessment && body.localAssessment.reasons) || [],
      eventCount: Array.isArray(body.events) ? body.events.length : 0,
      eventSummary: body.eventSummary || {}
    });
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error("[bot-detect] failed to persist event:", String(error.message || error));
  }

  return res.status(200).json({
    ok: true,
    decision,
    score: incomingScore
  });
}
