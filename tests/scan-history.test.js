const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const scanHistory = require("../controllers/scan-history");
const inventoryController = require("../controllers/inventory.controller");
const Inventory1 = require("../models/Inventory");
const Inventory2 = require("../models/Inventory2");
const Inventory4 = require("../models/Inventory4");

function makeCursor(rows) {
  let sorted = [...rows];
  let limitCount = Infinity;
  return {
    sort(spec) {
      const [[field, dir]] = Object.entries(spec);
      sorted.sort((a, b) => {
        const diff = new Date(a[field]).getTime() - new Date(b[field]).getTime();
        if (diff !== 0) return diff * dir;
        return String(a._id) < String(b._id) ? -dir : String(a._id) > String(b._id) ? dir : 0;
      });
      return this;
    },
    limit(n) {
      limitCount = n;
      return this;
    },
    async toArray() {
      return sorted.slice(0, limitCount);
    },
  };
}

function matchesFilter(doc, filter) {
  if (!filter || !Object.keys(filter).length) return true;
  for (const [key, cond] of Object.entries(filter)) {
    if (key === "$and") {
      if (!cond.every((sub) => matchesFilter(doc, sub))) return false;
      continue;
    }
    if (key === "$or") {
      if (!cond.some((sub) => matchesFilter(doc, sub))) return false;
      continue;
    }
    const [root, ...path] = key.split(".");
    const val = path.length
      ? (doc[root]?.[path[0]] || []).map((row) => row[path[1]])
      : doc[key];
    if (cond && typeof cond === "object" && !(cond instanceof Date) && !(cond instanceof mongoose.Types.ObjectId)) {
      if ("$ne" in cond && val === cond.$ne) return false;
      if ("$gte" in cond && !(new Date(val) >= cond.$gte)) return false;
      if ("$lt" in cond) {
        if (cond.$lt instanceof Date && !(new Date(val) < cond.$lt)) return false;
        if (cond.$lt instanceof mongoose.Types.ObjectId && !(String(val) < String(cond.$lt))) return false;
      }
      if ("$lte" in cond && !(new Date(val) <= cond.$lte)) return false;
      if ("$in" in cond && !cond.$in.includes(val)) return false;
      if ("$nin" in cond && cond.$nin.includes(val)) return false;
      if ("$regex" in cond) {
        const re = new RegExp(cond.$regex, cond.$options || "");
        if (!(Array.isArray(val) ? val : [val]).some((value) => re.test(String(value ?? "")))) return false;
      }
      continue;
    }
    if (String(val) !== String(cond)) return false;
  }
  return true;
}

function makeMockDb({ mode = "scan", movements = [], legacyNormal = [], legacy3H = [] }) {
  const map = {
    scan_inventory_config: {
      findOne: async () => ({ _id: "stock", mode }),
    },
    scan_inventory_movements: {
      find: (filter) => makeCursor(movements.filter((row) => matchesFilter(row, filter))),
      distinct: async (field, filter) => [...new Set(movements.filter((row) => matchesFilter(row, filter)).map((row) => row[field]).filter(Boolean))],
    },
    newinventories: {
      find: (filter) => makeCursor(legacyNormal.filter((row) => matchesFilter(row, filter))),
      distinct: async (field) => [...new Set(legacyNormal.map((row) => row[field]).filter(Boolean))],
    },
    newinventory4: {
      find: (filter) => makeCursor(legacy3H.filter((row) => matchesFilter(row, filter))),
      distinct: async (field) => [...new Set(legacy3H.map((row) => row[field]).filter(Boolean))],
    },
  };
  return {
    collection: (name) => map[name],
  };
}

function runHandler(handler, query) {
  return new Promise((resolve, reject) => {
    const req = { query };
    const res = {
      statusCode: 200,
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(payload) {
        resolve({ status: this.statusCode, body: payload });
      },
    };
    handler(req, res, reject);
  });
}

test("hides Cutover from history results and action options", async () => {
  const originalDb = mongoose.connection.db;
  const occurredAt = new Date("2026-06-03T09:00:00Z");
  mongoose.connection.db = makeMockDb({ movements: [
    { _id: new mongoose.Types.ObjectId(), occurredAt, source: "Cutover", action: "Opening Stock", delta: 1 },
    { _id: new mongoose.Types.ObjectId(), occurredAt, source: "Scan", action: "Added", delta: 1 },
  ] });
  try {
    const range = { from: "2026-06-01", to: "2026-06-05" };
    const { body } = await runHandler(scanHistory, range);
    assert.deepEqual(body.items.map((row) => row.source), ["Scan"]);
    assert.deepEqual(body.actions, ["Added"]);
    const filtered = await runHandler(scanHistory, { ...range, action: "Opening Stock" });
    assert.deepEqual(filtered.body.items, []);
  } finally {
    mongoose.connection.db = originalDb;
  }
});

test("returns legacy history even when scan mode is not activated", async () => {
  const originalDb = mongoose.connection.db;
  mongoose.connection.db = makeMockDb({
    mode: "legacy",
    legacyNormal: [
      {
        _id: new mongoose.Types.ObjectId("660000000000000000000001"),
        dateAdded: new Date("2026-06-05T10:00:00Z"),
        pid: "IPH-15",
        name: "iPhone 15",
        desc: "128GB",
        sub: -2,
        prev: 10,
        reason: "stock-decreased",
      },
    ],
    legacy3H: [
      {
        _id: new mongoose.Types.ObjectId("660000000000000000000002"),
        dateAdded: new Date("2026-06-06T10:00:00Z"),
        pid: "IPH-14",
        name: "iPhone 14",
        desc: "256GB",
        sub: 1,
        prev: 5,
        reason: "bill-created",
      },
    ],
  });
  try {
    const { status, body } = await runHandler(scanHistory, {
      from: "2026-06-01",
      to: "2026-06-10",
    });
    assert.equal(status, 200);
    assert.equal(body.active, true);
    assert.equal(body.mode, "legacy");
    assert.equal(body.items.length, 2);
    assert.deepEqual(body.items.map((item) => ({
      action: item.action,
      delta: item.delta,
      prevQty: item.prevQty,
      newQty: item.newQty,
      threeH: item.threeH,
      source: item.source,
    })), [
      { action: "Sold", delta: -1, prevQty: 5, newQty: 4, threeH: true, source: "Legacy" },
      { action: "Removed", delta: -2, prevQty: 10, newQty: 8, threeH: false, source: "Legacy" },
    ]);
    assert.deepEqual(body.actions, ["Removed", "Sold"]);
  } finally {
    mongoose.connection.db = originalDb;
  }
});

test("equivalent actions share labels and filters across history sources", async () => {
  const originalDb = mongoose.connection.db;
  const date = new Date("2026-06-03T09:00:00Z");
  const equivalents = [
    ["Added", "Added", "Scan", "stock-increased"],
    ["Removed", "Scan Removed", "Scan", "stock-decreased"],
    ["Sold", "Sold", "Invoice", "bill-created"],
    ["Bill Deleted", "Bill Deleted · Customer Return", "Invoice", "bill-deleted"],
  ];
  mongoose.connection.db = makeMockDb({
    movements: equivalents.map(([, action, source]) => ({ _id: new mongoose.Types.ObjectId(), occurredAt: date, action, source })),
    legacyNormal: equivalents.map(([, , , reason]) => ({ _id: new mongoose.Types.ObjectId(), dateAdded: date, reason })),
  });
  try {
    for (const [action, , source] of equivalents) {
      const { body } = await runHandler(scanHistory, { from: "2026-06-01", to: "2026-06-05", action });
      assert.deepEqual(body.items.map((row) => [row.action, row.source]), [[action, source], [action, "Legacy"]]);
      assert.deepEqual(body.actions, ["Added", "Bill Deleted", "Removed", "Sold"]);
    }
  } finally {
    mongoose.connection.db = originalDb;
  }
});

test("merges Scan and legacy movements with rich fields, search, source filter, and pagination", async () => {
  const originalDb = mongoose.connection.db;
  const movements = Array.from({ length: 52 }, (_, idx) => ({
    _id: new mongoose.Types.ObjectId(String(670000000000000000000000n + BigInt(idx + 1))),
    occurredAt: new Date(Date.UTC(2026, 5, 10, 12, 0, 52 - idx)),
    action: idx === 0 ? "Sold" : "Scan Updated",
    actionDetail: idx === 0 ? "Sold on Bill #99 to Priya" : "Price: 40000 → 42000",
    threeH: false,
    rawCode: idx === 0 ? "35 8899 0011" : `CODE-${idx}`,
    code: idx === 0 ? "3588990011" : `CODE-${idx}`,
    name: "iPhone 15",
    variant: "128GB",
    category: "iPhone",
    price: 40000,
    salePrice: idx === 0 ? 45000 : undefined,
    warranty: "1 Year",
    dealer: "Alpha Telecom",
    customerName: idx === 0 ? "Priya" : undefined,
    customerMobile: idx === 0 ? 9876501234 : undefined,
    paymentType: idx === 0 ? "UPI" : undefined,
    changes: idx === 0 ? undefined : [{ field: "price", label: "Price", from: 40000, to: 42000 }],
    source: idx === 0 ? "Invoice" : "Scan",
    delta: idx === 0 ? -1 : 0,
    billno: idx === 0 ? 99 : undefined,
  }));
  const legacyNormal = [
    {
      _id: new mongoose.Types.ObjectId("660000000000000000000010"),
      dateAdded: new Date(Date.UTC(2026, 5, 9, 10, 0, 0)),
      pid: "IPH-15",
      name: "iPhone 15",
      desc: "128GB",
      add: 4,
      prev: 2,
      reason: "stock-increased",
    },
  ];
  mongoose.connection.db = makeMockDb({ mode: "scan", movements, legacyNormal });
  try {
    const page1 = await runHandler(scanHistory, { from: "2026-06-01", to: "2026-06-11", stockType: "normal", limit: "50" });
    assert.equal(page1.body.items.length, 50);
    assert.equal(page1.body.limit, 50);
    assert.equal(page1.body.hasMore, true);
    assert.ok(page1.body.nextCursor);
    assert.equal(page1.body.items[0].customerName, "Priya");
    assert.equal(page1.body.items[0].salePrice, 45000);
    assert.equal(page1.body.items[0].dealer, "Alpha Telecom");
    assert.equal(page1.body.items[1].changes[0].to, 42000);

    const page2 = await runHandler(scanHistory, {
      from: "2026-06-01",
      to: "2026-06-11",
      stockType: "normal",
      limit: "50",
      cursor: page1.body.nextCursor,
    });
    assert.equal(page2.body.items.length, 3);
    assert.equal(page2.body.hasMore, false);
    assert.equal(page2.body.nextCursor, null);
    assert.equal(page2.body.items[2].action, "Added");
    assert.equal(page2.body.items[2].prevQty, 2);
    assert.equal(page2.body.items[2].newQty, 6);

    const imeiSearch = await runHandler(scanHistory, {
      from: "2026-06-01",
      to: "2026-06-11",
      q: "35 8899 0011",
    });
    assert.equal(imeiSearch.body.items.length, 1);
    assert.equal(imeiSearch.body.items[0].billno, 99);

    const legacyOnly = await runHandler(scanHistory, {
      from: "2026-06-01",
      to: "2026-06-11",
      source: "Legacy",
    });
    assert.equal(legacyOnly.body.items.length, 1);
    assert.equal(legacyOnly.body.items[0].source, "Legacy");
  } finally {
    mongoose.connection.db = originalDb;
  }
});

test("getHistory reads only legacy records for Normal, 3H, and HOI", async () => {
  const originalDb = mongoose.connection.db;
  const originalFind1 = Inventory1.find;
  const originalFind2 = Inventory2.find;
  const originalFind4 = Inventory4.find;

  Inventory1.find = () => ({
    sort: () => ({
      lean: async () => [{ _id: "leg1", dateAdded: new Date("2026-06-01T10:00:00Z"), name: "iPhone 15", desc: "128GB", sub: 1, prev: 3, reason: "bill-created" }],
    }),
  });
  Inventory2.find = () => ({
    sort: () => ({
      lean: async () => [{ _id: "alt1", dateAdded: new Date("2026-06-02T10:00:00Z"), name: "HOI Phone", desc: "64GB", add: 2, prev: 1, reason: "stock-increased" }],
    }),
  });
  Inventory4.find = () => ({ sort: () => ({ lean: async () => [{ _id: "legacy3h" }] }) });

  mongoose.connection.db = { collection: () => { throw new Error("The legacy archive must not read the Scan ledger"); } };

  try {
    const normal = await runHandler(inventoryController.getHistory, { gte: "2026-06-01", lte: "2026-06-05" });
    assert.deepEqual(normal.body.map((row) => row._id), ["leg1"]);

    const threeH = await runHandler(inventoryController.getHistory, { gte: "2026-06-01", lte: "2026-06-05", threeH: "true" });
    assert.deepEqual(threeH.body.map((row) => row._id), ["legacy3h"]);

    const alt = await runHandler(inventoryController.getHistory, { gte: "2026-06-01", lte: "2026-06-05", alt: "true" });
    assert.equal(alt.body.length, 1);
    assert.equal(alt.body[0]._id, "alt1");
  } finally {
    mongoose.connection.db = originalDb;
    Inventory1.find = originalFind1;
    Inventory2.find = originalFind2;
    Inventory4.find = originalFind4;
  }
});

test("new receipt batches remain one history row and are searchable by any member IMEI", async () => {
  const originalDb = mongoose.connection.db;
  const devices = Array.from({ length: 10 }, (_, index) => ({
    code: "000" + index, rawCode: "000 " + index, available: true,
  }));
  mongoose.connection.db = makeMockDb({
    movements: devices.map((device, index) => ({
      ...device, _id: new mongoose.Types.ObjectId(),
      occurredAt: new Date("2026-06-01T10:00:00Z"),
      action: "Added", source: "Scan", threeH: false, delta: 1,
      prevQty: 4 + index,
      newQty: 5 + index,
      ...(index ? { historyBatchMember: true } : { historyBatch: { delta: 10, devices, prevQty: 4, newQty: 14 } }),
    })),
  });
  try {
    for (const q of [undefined, "000 9"]) {
      const { body } = await runHandler(scanHistory, { from: "2026-06-01", to: "2026-06-01", q });
      assert.equal(body.items.length, 1);
      assert.equal(body.items[0].delta, 10);
      assert.equal(body.items[0].prevQty, 4);
      assert.equal(body.items[0].newQty, 14);
      assert.deepEqual(body.items[0].devices, devices);
    }
  } finally {
    mongoose.connection.db = originalDb;
  }
});

test("defaults to 25 items per page, skips distinct when includeActions=0, and validates limit/date span", async () => {
  const originalDb = mongoose.connection.db;
  let distinctCalls = 0;
  let legacyFindCalls = 0;
  const movements = Array.from({ length: 30 }, (_, idx) => ({
    _id: new mongoose.Types.ObjectId(String(680000000000000000000000n + BigInt(idx + 1))),
    occurredAt: new Date(Date.UTC(2026, 5, 10, 12, 0, 30 - idx)),
    action: "Added",
    threeH: false,
    source: "Scan",
    delta: 1,
    name: `Phone ${idx}`,
  }));
  const mockDb = makeMockDb({ mode: "scan", movements });
  const baseLedger = mockDb.collection("scan_inventory_movements");
  const baseLegacy = mockDb.collection("newinventories");
  mockDb.collection = (name) => {
    if (name === "scan_inventory_movements") {
      return {
        ...baseLedger,
        distinct: async (...args) => {
          distinctCalls += 1;
          return baseLedger.distinct(...args);
        },
      };
    }
    if (name === "newinventories" || name === "newinventory4") {
      return {
        ...baseLegacy,
        find: (...args) => {
          legacyFindCalls += 1;
          return baseLegacy.find(...args);
        },
        distinct: async () => {
          distinctCalls += 1;
          return [];
        },
      };
    }
    return name === "scan_inventory_config" ? { findOne: async () => ({ _id: "stock", mode: "scan" }) } : undefined;
  };
  mongoose.connection.db = mockDb;
  try {
    const first = await runHandler(scanHistory, { from: "2026-06-01", to: "2026-06-11", source: "Scan" });
    assert.equal(first.status, 200);
    assert.equal(first.body.items.length, 25);
    assert.equal(first.body.limit, 25);
    assert.equal(first.body.hasMore, true);
    assert.equal(distinctCalls, 1);
    assert.equal(legacyFindCalls, 0);

    const skipped = await runHandler(scanHistory, {
      from: "2026-06-01",
      to: "2026-06-11",
      source: "Scan",
      includeActions: "0",
    });
    assert.equal(skipped.status, 200);
    assert.equal(skipped.body.actions, undefined);
    assert.equal(distinctCalls, 1);

    const badLimit = await runHandler(scanHistory, { limit: "100" });
    assert.equal(badLimit.status, 400);

    const badSpan = await runHandler(scanHistory, { from: "2024-01-01", to: "2026-06-01" });
    assert.equal(badSpan.status, 400);
  } finally {
    mongoose.connection.db = originalDb;
  }
});
