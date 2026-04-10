import { scoreSession } from "../src/index.js";

const assessment = scoreSession(
  {
    webdriver: true,
    languages: []
  },
  {
    totalEvents: 0,
    firstInputDelayMs: 0,
    keyEvents: 0,
    avgKeyIntervalMs: -1,
    clickEvents: 0,
    mouseMoveEvents: 0
  }
);

if (assessment.score < 50) {
  throw new Error("Smoke test failed: expected higher bot score");
}

console.log("Smoke test passed:", assessment);
