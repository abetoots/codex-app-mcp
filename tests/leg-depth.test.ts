import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

import { startedByLeg } from "../src/leg-depth.js";

it.each([
  { name: "own marker 1", own: "1", parent: "", grandparent: "", expected: true },
  { name: "own marker 0", own: "0", parent: "", grandparent: "", expected: true },
  { name: "no markers", own: undefined, parent: undefined, grandparent: "", expected: false },
  { name: "empty own marker", own: "", parent: undefined, grandparent: "", expected: false },
  { name: "marker on the grandparent", own: undefined, parent: "", grandparent: "1", expected: true },
  { name: "grandparent marker with an unreadable parent environment", own: undefined, grandparent: "1", expected: true },
  { name: "empty marker on the parent", own: undefined, parent: "", grandparent: undefined, expected: false },
])("$name", ({ own, parent, grandparent, expected }) => {
  const proc = mkdtempSync(join(tmpdir(), "leg-depth-"));
  for (const [pid, ppid, marker] of [[42, 24, parent], [24, 1, grandparent]] as const) {
    const dir = join(proc, String(pid));
    mkdirSync(dir);
    writeFileSync(join(dir, "stat"), `${pid} (child) process) S ${ppid} 0 0`);
    if (marker !== undefined) writeFileSync(join(dir, "environ"), `OTHER=value\0AI_LEG_DEPTH=${marker}\0`);
  }

  expect(startedByLeg({ AI_LEG_DEPTH: own }, proc, 42)).toBe(expected);
});

it("allows a lead without a proc directory", () => {
  const dir = mkdtempSync(join(tmpdir(), "leg-depth-"));
  expect(startedByLeg({}, join(dir, "missing"), 42)).toBe(false);
});
