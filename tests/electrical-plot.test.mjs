import assert from "node:assert/strict";
import test from "node:test";
import {engineering, traceBounds, traceCsv} from "../web/electrical-plot.js";

test("measured signed curve values and timestamps survive CSV export", () => {
  const points = [{setVoltage: -2, voltage: -.04, current: -.1, powerMilliwatts: 4,
    compliance: true, timestamp: "2026-10-23T10:00:00Z"}];
  const csv = traceCsv(points);
  assert.match(csv, /-2,-0.04,-0.1,4,true,2026/);
  const bounds = traceBounds(points);
  assert.ok(bounds.x[0] < -.04 && bounds.x[1] > 0);
  assert.ok(bounds.y[0] < -.1 && bounds.y[1] > 0);
});

test("zero-current plot has nondegenerate bounds and engineering units", () => {
  const bounds = traceBounds([{voltage: 0, current: 0}]);
  assert.ok(bounds.x[1] > bounds.x[0]);
  assert.ok(bounds.y[1] > bounds.y[0]);
  assert.equal(engineering(.00000225, "A"), "2.25 uA");
});
