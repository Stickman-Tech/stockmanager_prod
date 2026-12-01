const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const reports = require("../controllers/operations-reports");

async function run(handler, query, rows) {
  let pipeline, body, status = 200;
  const previous = mongoose.connection.db;
  mongoose.connection.db = { collection: () => ({
    aggregate: (stages) => {
      pipeline = stages;
      return { toArray: async () => rows };
    },
  }) };
  const response = { status(code) { status = code; return this; }, json(value) { body = value; } };
  try {
    await handler({ query }, response, (error) => { throw error; });
    return { pipeline, body, status };
  } finally {
    mongoose.connection.db = previous;
  }
}

test("daily receipts use the inclusive IST day without availability filters", async () => {
  const { pipeline } = await run(reports.scan, { date: "2026-12-01" }, []);
  assert.deepEqual(pipeline[0].$match.date, {
    $gte: new Date("2026-11-30T18:30:00Z"), $lt: new Date("2026-12-01T18:30:00Z"),
  });
  assert.equal((await run(reports.scan, { date: "2026-02-30" }, [])).status, 400);
});

test("Udhar summaries span all matches and paging uses bill date plus identifier", async () => {
  const stamp = new Date("2026-12-01T00:00:00Z");
  const items = Array.from({ length: 26 }, (_, n) => ({
    _id: new mongoose.Types.ObjectId((26 - n).toString(16).padStart(24, "0")),
    order_date: stamp,
  }));
  const result = await run(reports.udhar, { from: "2022-01-01", to: "2026-12-01", status: "all" },
    [{ items, totals: [{ count: 5000, paid: 3000, outstanding: 12000 }] }]);
  assert.equal(result.body.items.length, 25);
  assert.equal(result.body.totals.count, 5000);
  const next = await run(reports.udhar, { cursor: result.body.nextCursor, export: "1", search: "[bill]" }, []);
  assert.equal(+next.pipeline[1].$match.$or[0].order_date.$lt, +stamp);
  assert.deepEqual(next.pipeline.find((stage) => stage.$limit), { $limit: 251 });
  assert.equal(next.pipeline.find((stage) => stage.$match?.$or?.[0]?.name).$match.$or[0].name.$regex, "\\[bill\\]");
  assert.equal(await run(reports.udhar, { cursor: "bad" }, []).then((r) => r.status), 400);
});
