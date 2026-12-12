import { strictEqual, ok } from "node:assert/strict";
import { average, clamp } from "./math.js";

strictEqual(average([]), 0);
strictEqual(average([1, 2, 3, 4]), 2.5);
strictEqual(clamp(5, 0, 10), 5);
strictEqual(clamp(-3, 0, 10), 0);
strictEqual(clamp(12, 0, 10), 10);
ok(true);
