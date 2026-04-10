const DEFAULTS = {
  endpoint: "",
  siteKey: "",
  autoTrack: true,
  flushIntervalMs: 5000,
  maxBatchSize: 30,
  requestTimeoutMs: 3000,
  debug: false
};

function now() {
  return Date.now();
}

function randomId() {
  return `${Math.random().toString(36).slice(2)}${now().toString(36)}`;
}

function createBaseSignals() {
  const nav = typeof navigator !== "undefined" ? navigator : {};
  const win = typeof window !== "undefined" ? window : {};

  return {
    userAgent: nav.userAgent || "",
    platform: nav.platform || "",
    language: nav.language || "",
    languages: Array.isArray(nav.languages) ? nav.languages.slice(0, 5) : [],
    webdriver: Boolean(nav.webdriver),
    hardwareConcurrency: nav.hardwareConcurrency || 0,
    deviceMemory: nav.deviceMemory || 0,
    cookieEnabled: Boolean(nav.cookieEnabled),
    maxTouchPoints: nav.maxTouchPoints || 0,
    screen: win.screen
      ? {
          width: win.screen.width,
          height: win.screen.height,
          colorDepth: win.screen.colorDepth
        }
      : null,
    timezoneOffset: new Date().getTimezoneOffset()
  };
}

function scoreSession(signals, eventSummary) {
  let score = 0;
  const reasons = [];

  if (signals.webdriver) {
    score += 45;
    reasons.push("navigator.webdriver=true");
  }

  if (!signals.languages || signals.languages.length === 0) {
    score += 10;
    reasons.push("missing_languages");
  }

  if (eventSummary.totalEvents === 0) {
    score += 25;
    reasons.push("no_behavioral_events");
  }

  if (eventSummary.firstInputDelayMs >= 0 && eventSummary.firstInputDelayMs < 40) {
    score += 20;
    reasons.push("unrealistically_fast_first_input");
  }

  if (eventSummary.keyEvents > 0 && eventSummary.avgKeyIntervalMs > 0 && eventSummary.avgKeyIntervalMs < 30) {
    score += 20;
    reasons.push("typing_too_fast");
  }

  if (eventSummary.clickEvents > 8 && eventSummary.mouseMoveEvents === 0) {
    score += 20;
    reasons.push("clicks_without_mouse_moves");
  }

  return { score: Math.min(score, 100), reasons };
}

class BotDetectClient {
  constructor(options = {}) {
    this.options = { ...DEFAULTS, ...options };
    this.startedAt = now();
    this.sessionId = randomId();
    this.baseSignals = createBaseSignals();
    this.eventQueue = [];
    this.listeners = [];
    this.flushTimer = null;
    this.lastKeyTs = null;
    this.keyIntervals = [];
    this.firstInputTs = null;
    this.eventSummary = {
      totalEvents: 0,
      mouseMoveEvents: 0,
      clickEvents: 0,
      keyEvents: 0,
      avgKeyIntervalMs: -1,
      firstInputDelayMs: -1
    };
  }

  log(...args) {
    if (this.options.debug) {
      // eslint-disable-next-line no-console
      console.log("[bot-detect]", ...args);
    }
  }

  start() {
    if (typeof window === "undefined" || typeof document === "undefined") {
      throw new Error("bot-detect only runs in browser environments");
    }

    this.log("starting session", this.sessionId);

    if (this.options.autoTrack) {
      this.trackDefaults();
    }

    this.flushTimer = window.setInterval(() => this.flush(), this.options.flushIntervalMs);

    // Send at least one bootstrap payload quickly.
    this.enqueueEvent("session_start", { path: window.location.pathname });
    this.flush();
    return this;
  }

  stop() {
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }

    for (const { eventName, handler } of this.listeners) {
      window.removeEventListener(eventName, handler, true);
    }
    this.listeners = [];

    this.flush();
    this.log("stopped session", this.sessionId);
  }

  on(eventName, handler) {
    window.addEventListener(eventName, handler, true);
    this.listeners.push({ eventName, handler });
  }

  trackDefaults() {
    this.on("mousemove", () => {
      this.captureFirstInput();
      this.eventSummary.mouseMoveEvents += 1;
      this.enqueueEvent("mousemove", {});
    });

    this.on("click", (event) => {
      this.captureFirstInput();
      this.eventSummary.clickEvents += 1;
      this.enqueueEvent("click", {
        x: event.clientX,
        y: event.clientY,
        button: event.button
      });
    });

    this.on("keydown", (event) => {
      this.captureFirstInput();
      this.eventSummary.keyEvents += 1;

      const ts = now();
      if (this.lastKeyTs != null) {
        this.keyIntervals.push(ts - this.lastKeyTs);
        const total = this.keyIntervals.reduce((sum, v) => sum + v, 0);
        this.eventSummary.avgKeyIntervalMs = Math.round(total / this.keyIntervals.length);
      }
      this.lastKeyTs = ts;

      this.enqueueEvent("keydown", {
        keyLength: String(event.key || "").length,
        repeat: Boolean(event.repeat)
      });
    });

    this.on("visibilitychange", () => {
      this.enqueueEvent("visibilitychange", { hidden: document.hidden });
    });
  }

  captureFirstInput() {
    if (this.firstInputTs != null) return;
    this.firstInputTs = now();
    this.eventSummary.firstInputDelayMs = this.firstInputTs - this.startedAt;
  }

  enqueueEvent(type, data) {
    this.eventSummary.totalEvents += 1;
    this.eventQueue.push({
      type,
      data,
      timestamp: now()
    });

    if (this.eventQueue.length >= this.options.maxBatchSize) {
      this.flush();
    }
  }

  getLocalAssessment() {
    return scoreSession(this.baseSignals, this.eventSummary);
  }

  async flush() {
    if (!this.options.endpoint || this.eventQueue.length === 0) {
      return;
    }

    const events = this.eventQueue.splice(0, this.eventQueue.length);
    const localAssessment = this.getLocalAssessment();

    const payload = {
      siteKey: this.options.siteKey,
      sessionId: this.sessionId,
      url: window.location.href,
      collectedAt: now(),
      signals: this.baseSignals,
      eventSummary: this.eventSummary,
      localAssessment,
      events
    };

    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.options.requestTimeoutMs);

      await fetch(this.options.endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
        keepalive: true
      });

      clearTimeout(timer);
      this.log("sent batch", events.length, "score", localAssessment.score);
    } catch (error) {
      this.log("failed to send batch, restoring queue");
      this.eventQueue.unshift(...events);
      this.enqueueEvent("send_error", { message: String(error && error.message ? error.message : error) });
    }
  }
}

export function initBotDetect(options = {}) {
  const client = new BotDetectClient(options);
  return client.start();
}

export { BotDetectClient, scoreSession };
