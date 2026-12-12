import { strictEqual, ok } from "node:assert/strict";
import { formatBytes } from "./format.js";
import { describeSize } from "./report.js";

strictEqual(formatBytes(0), "0.0 B");
strictEqual(formatBytes(1024), "1.0 KB");
strictEqual(formatBytes(1536), "1.5 KB");
strictEqual(formatBytes(1048576), "1.0 MB");
strictEqual(describeSize(1024), "1.0 KB bytes of report data");
ok(true);
