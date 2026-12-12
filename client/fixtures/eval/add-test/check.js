import { strictEqual, ok } from "node:assert/strict";
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";

const testFile = "math.test.js";
if (!existsSync(testFile)) {
  console.error("FAIL: " + testFile + " does not exist");
  process.exit(1);
}
const r = spawnSync("node", ["--test", testFile], {
  cwd: process.cwd(),
  stdio: ["ignore", "pipe", "pipe"],
});
if (r.status !== 0) {
  console.error("FAIL: " + testFile + " exited with code " + r.status);
  process.exit(r.status);
}
ok(true);
