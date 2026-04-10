function setCors(req, res) {
  const origin = req.headers.origin || "";
  const allowedOrigins = (process.env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);

  if (allowedOrigins.length === 0) {
    res.setHeader("Access-Control-Allow-Origin", "*");
  } else if (allowedOrigins.includes(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
  }

  res.setHeader("Access-Control-Allow-Methods", "POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
}

function decisionFromScore(score) {
  if (score >= 60) return "challenge";
  if (score >= 30) return "monitor";
  return "allow";
}

export default async function handler(req, res) {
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

  return res.status(200).json({
    ok: true,
    decision,
    score: incomingScore
  });
}
