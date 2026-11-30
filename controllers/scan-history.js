const mongoose = require("mongoose");
const { mode } = require("../utils/scan-inventory");
const Inventory = require("../models/Inventory");
const Inventory4 = require("../models/Inventory4");

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const datePattern = /^\d{4}-\d{2}-\d{2}$/;
const day = 86400000;
const DEFAULT_PAGE_SIZE = 25;
const MAX_PAGE_SIZE = 50;
const MAX_RANGE_DAYS = 366;
const QUERY_MAX_TIME_MS = 8000;
const ACTION_CACHE_TTL_MS = 60000;

const indexPromisesByDb = new WeakMap();
const actionCacheByDb = new WeakMap();

function ensureHistoryIndexes(db, legacyNormalCol, legacy3HCol) {
  if (!db) return Promise.resolve();
  if (indexPromisesByDb.has(db)) return indexPromisesByDb.get(db);
  const ledger = db.collection("scan_inventory_movements");
  const tasks = [];
  if (typeof ledger?.createIndex === "function") {
    tasks.push(
      ledger.createIndex({ historyBatchMember: 1, occurredAt: -1, _id: -1 }, { background: true }),
      ledger.createIndex({ historyBatchMember: 1, threeH: 1, occurredAt: -1, _id: -1 }, { background: true }),
      ledger.createIndex({ historyBatchMember: 1, source: 1, occurredAt: -1, _id: -1 }, { background: true }),
      ledger.createIndex({ historyBatchMember: 1, action: 1, occurredAt: -1, _id: -1 }, { background: true }),
    );
  }
  for (const col of [legacyNormalCol, legacy3HCol]) {
    if (typeof col?.createIndex === "function") {
      tasks.push(col.createIndex({ dateAdded: -1, _id: -1 }, { background: true }));
    }
  }
  const promise = Promise.all(tasks).catch((err) => {
    indexPromisesByDb.delete(db);
    console.warn("scan-history index check warning:", err.message);
  });
  indexPromisesByDb.set(db, promise);
  return promise;
}

function applyMaxTime(mongoCursor) {
  return typeof mongoCursor?.maxTimeMS === "function"
    ? mongoCursor.maxTimeMS(QUERY_MAX_TIME_MS)
    : mongoCursor;
}

const VALID_STOCK_TYPES = ["all", "normal", "3h"];
const VALID_SOURCES = ["", "Scan", "Invoice", "Reconciliation", "Legacy"];

const LEGACY_REASON_LABELS = {
  "stock-increased": "Added",
  "stock-decreased": "Removed",
  "bill-created": "Sold",
  "bill-deleted": "Bill Deleted",
};

const SCAN_ACTION_LABELS = new Map([
  ["Scan Removed", "Removed"],
  ["Bill Deleted · Customer Return", "Bill Deleted"],
]);

const mapScanAction = (action) => SCAN_ACTION_LABELS.get(action) || action;

const STREAM_RANK = {
  scan: 2,
  legacy3h: 1,
  legacyNormal: 0,
};

function mapLegacyReason(reason) {
  return LEGACY_REASON_LABELS[reason] || "Stock Adjusted";
}

function legacyReasonFilterForAction(action) {
  if (!action) return {};
  const matched = Object.entries(LEGACY_REASON_LABELS)
    .filter(([, label]) => label === action)
    .map(([key]) => key);
  if (matched.length) return { reason: { $in: matched } };
  if (action === "Stock Adjusted") {
    return { reason: { $nin: Object.keys(LEGACY_REASON_LABELS) } };
  }
  return null;
}

function normalizeLegacyDoc(doc, threeH) {
  const delta = doc.add != null
    ? Number(doc.add)
    : doc.sub != null
      ? -Math.abs(Number(doc.sub))
      : 0;
  const prevQty = doc.prev != null && Number.isFinite(Number(doc.prev)) ? Number(doc.prev) : undefined;
  const newQty = prevQty != null ? prevQty + delta : undefined;
  const action = mapLegacyReason(doc.reason);
  const parts = [];
  if (prevQty != null) parts.push(`Stock qty: ${prevQty} → ${newQty}`);
  if (doc.reason && !LEGACY_REASON_LABELS[doc.reason]) parts.push(`Reason: ${doc.reason}`);

  return {
    _id: doc._id,
    occurredAt: doc.dateAdded,
    action,
    actionDetail: parts.join(" · ") || undefined,
    threeH,
    pid: doc.pid,
    name: doc.name,
    variant: doc.desc,
    source: "Legacy",
    entryOrigin: "legacy",
    delta,
    ...(prevQty != null ? { prevQty, newQty } : {}),
    ...(doc.reason ? { rawReason: doc.reason } : {}),
    _streamRank: threeH ? STREAM_RANK.legacy3h : STREAM_RANK.legacyNormal,
  };
}

function parseCursor(cursor) {
  if (!cursor) return null;
  const parts = cursor.split(",");
  if (parts.length !== 2 && parts.length !== 3) return undefined;
  const timestamp = parts[0];
  const rankRaw = parts.length === 3 ? parts[1] : String(STREAM_RANK.scan);
  const id = parts.length === 3 ? parts[2] : parts[1];
  if (!/^\d{1,15}$/.test(timestamp || "") || !/^[012]$/.test(rankRaw) || !/^[a-f\d]{24}$/i.test(id || "")) {
    return undefined;
  }
  return {
    date: new Date(Number(timestamp)),
    rank: Number(rankRaw),
    id: new mongoose.Types.ObjectId(id),
  };
}

function applyCursorClause(clauses, dateField, streamRank, parsedCursor) {
  if (!parsedCursor) return;
  if (streamRank > parsedCursor.rank) {
    clauses.push({ [dateField]: { $lt: parsedCursor.date } });
  } else if (streamRank === parsedCursor.rank) {
    clauses.push({
      $or: [
        { [dateField]: { $lt: parsedCursor.date } },
        { [dateField]: parsedCursor.date, _id: { $lt: parsedCursor.id } },
      ],
    });
  } else {
    clauses.push({ [dateField]: { $lte: parsedCursor.date } });
  }
}

function buildScanSearchClause(search) {
  const code = search.replace(/[\p{White_Space}\uFEFF]/gu, "");
  const pattern = { $regex: escape(search), $options: "i" };
  const matches = [
    { code: { $regex: escape(code), $options: "i" } },
    { rawCode: pattern },
    { "historyBatch.devices.code": { $regex: escape(code), $options: "i" } },
    { "historyBatch.devices.rawCode": pattern },
    { "historyBatch.devices.name": pattern },
    { "historyBatch.devices.variant": pattern },
    { name: pattern },
    { variant: pattern },
    { category: pattern },
    { dealer: pattern },
    { customerName: pattern },
    { action: pattern },
    { actionDetail: pattern },
    { reason: pattern },
  ];
  if (/^\d+$/.test(search) && Number.isSafeInteger(Number(search))) {
    const num = Number(search);
    matches.push({ billno: num }, { customerMobile: num });
  }
  if (/^\d{4,}$/.test(code)) {
    matches.push({ customerMobile: { $regex: escape(code) } });
  }
  return { $or: matches };
}

function buildLegacySearchClause(search) {
  const pattern = { $regex: escape(search), $options: "i" };
  const regex = new RegExp(escape(search), "i");
  const matches = [
    { name: pattern },
    { desc: pattern },
    { pid: pattern },
    { reason: pattern },
  ];
  const matchedReasons = Object.entries(LEGACY_REASON_LABELS)
    .filter(([, label]) => regex.test(label))
    .map(([key]) => key);
  if (matchedReasons.length) {
    matches.push({ reason: { $in: matchedReasons } });
  }
  if (regex.test("Stock Adjusted")) {
    matches.push({ reason: { $nin: Object.keys(LEGACY_REASON_LABELS) } });
  }
  return { $or: matches };
}

function compareItemsDesc(a, b) {
  const timeDiff = new Date(b.occurredAt).getTime() - new Date(a.occurredAt).getTime();
  if (timeDiff !== 0) return timeDiff;
  if (b._streamRank !== a._streamRank) return b._streamRank - a._streamRank;
  const aId = String(a._id);
  const bId = String(b._id);
  return aId < bId ? 1 : aId > bId ? -1 : 0;
}

const SCAN_PROJECTION = {
  historyBatch: 1,
  occurredAt: 1,
  action: 1,
  actionDetail: 1,
  threeH: 1,
  rawCode: 1,
  code: 1,
  name: 1,
  variant: 1,
  category: 1,
  price: 1,
  salePrice: 1,
  warranty: 1,
  dealer: 1,
  receiptDate: 1,
  tag: 1,
  previousTag: 1,
  changes: 1,
  reason: 1,
  resolutionStatus: 1,
  fromThreeH: 1,
  toThreeH: 1,
  source: 1,
  delta: 1,
  prevQty: 1,
  newQty: 1,
  billno: 1,
  billId: 1,
  scanId: 1,
  productId: 1,
  customerName: 1,
  customerMobile: 1,
  paymentType: 1,
};

module.exports = async (req, res, next) => {
  try {
    const {
      stockType = "all",
      from,
      to,
      action,
      source = "",
      q,
      cursor,
      limit,
      includeActions,
    } = req.query;
    const validDay = (value) => typeof value === "string" && datePattern.test(value) &&
      Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
    if (!VALID_STOCK_TYPES.includes(stockType) ||
        !VALID_SOURCES.includes(source) ||
        (from !== undefined && !validDay(from)) || (to !== undefined && !validDay(to)) ||
        [action, q, cursor].some((value) => value !== undefined && (typeof value !== "string" || value.length > 160))) {
      return res.status(400).json({ msg: "Invalid inventory history filters." });
    }

    const pageSize = limit === undefined || limit === "" ? DEFAULT_PAGE_SIZE : Number(limit);
    if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > MAX_PAGE_SIZE) {
      return res.status(400).json({ msg: "Invalid inventory history page size." });
    }

    const parsedCursor = parseCursor(cursor);
    if (parsedCursor === undefined) {
      return res.status(400).json({ msg: "Invalid inventory history page." });
    }

    const today = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
    const end = new Date(Date.parse((to || today) + "T00:00:00+05:30") + day);
    const start = from ? new Date(from + "T00:00:00+05:30") : new Date(end - 30 * day);
    if (start >= end) return res.status(400).json({ msg: "Start date must be on or before the end date." });
    if (end - start > MAX_RANGE_DAYS * day) {
      return res.status(400).json({ msg: `Date range cannot exceed ${MAX_RANGE_DAYS} days.` });
    }

    const db = mongoose.connection.db;
    const currentMode = await mode(db);
    const search = q?.trim();
    const ledger = db.collection("scan_inventory_movements");
    const legacyNormalCol = db.collection(Inventory.collection.name);
    const legacy3HCol = db.collection(Inventory4.collection.name);
    await ensureHistoryIndexes(db, legacyNormalCol, legacy3HCol);

    const includeScan = source !== "Legacy";
    const includeLegacy = !source || source === "Legacy";
    const legacyActionFilter = legacyReasonFilterForAction(action);

    const streamQueries = [];

    if (includeScan) {
      const scanFilter = {
        occurredAt: { $gte: start, $lt: end },
        historyBatchMember: { $ne: true },
        source: source || { $ne: "Cutover" },
      };
      const scanClauses = [];
      if (stockType !== "all") scanFilter.threeH = stockType === "3h";
      if (action) {
        const storedActions = [...SCAN_ACTION_LABELS].filter(([, label]) => label === action).map(([stored]) => stored);
        scanFilter.action = storedActions.length ? { $in: [action, ...storedActions] } : action;
      }
      if (search) scanClauses.push(buildScanSearchClause(search));
      applyCursorClause(scanClauses, "occurredAt", STREAM_RANK.scan, parsedCursor);
      if (scanClauses.length) scanFilter.$and = scanClauses;
      streamQueries.push(
        applyMaxTime(
          ledger.find(scanFilter, { projection: SCAN_PROJECTION })
            .sort({ occurredAt: -1, _id: -1 })
            .limit(pageSize + 1),
        )
          .toArray()
          .then((rows) => rows.map(({ historyBatch, ...row }) => ({
            ...row,
            action: mapScanAction(row.action),
            ...(historyBatch ? {
              delta: historyBatch.delta,
              devices: historyBatch.devices,
              prevQty: historyBatch.prevQty,
              newQty: historyBatch.newQty,
            } : {}),
            entryOrigin: "scan",
            _streamRank: STREAM_RANK.scan,
          }))),
      );
    }

    if (includeLegacy && legacyActionFilter !== null) {
      const legacyTargets = [];
      if (stockType === "all" || stockType === "normal") {
        legacyTargets.push({ col: legacyNormalCol, threeH: false, rank: STREAM_RANK.legacyNormal });
      }
      if (stockType === "all" || stockType === "3h") {
        legacyTargets.push({ col: legacy3HCol, threeH: true, rank: STREAM_RANK.legacy3h });
      }
      for (const target of legacyTargets) {
        const legacyFilter = { dateAdded: { $gte: start, $lt: end }, ...legacyActionFilter };
        const legacyClauses = [];
        if (search) legacyClauses.push(buildLegacySearchClause(search));
        applyCursorClause(legacyClauses, "dateAdded", target.rank, parsedCursor);
        if (legacyClauses.length) legacyFilter.$and = legacyClauses;
        streamQueries.push(
          applyMaxTime(
            target.col.find(legacyFilter)
              .sort({ dateAdded: -1, _id: -1 })
              .limit(pageSize + 1),
          )
            .toArray()
            .then((rows) => rows.map((doc) => normalizeLegacyDoc(doc, target.threeH))),
        );
      }
    }

    const streamResults = await Promise.all(streamQueries);
    const merged = streamResults.flat().sort(compareItemsDesc);
    const hasMore = merged.length > pageSize;
    const pageRows = merged.slice(0, pageSize);
    const last = pageRows[pageRows.length - 1];
    const nextCursor = hasMore
      ? `${new Date(last.occurredAt).getTime()},${last._streamRank},${last._id}`
      : null;
    const items = pageRows.map(({ _streamRank, ...rest }) => rest);

    let actions;
    const shouldIncludeActions = !cursor && includeActions !== "0" && includeActions !== "false";
    if (shouldIncludeActions) {
      const cacheKey = `${stockType}|${source}|${currentMode}`;
      let dbCache = actionCacheByDb.get(db);
      if (!dbCache) {
        dbCache = new Map();
        actionCacheByDb.set(db, dbCache);
      }
      const cached = dbCache.get(cacheKey);
      if (cached && cached.expiresAt > Date.now()) {
        actions = cached.actions;
      } else {
        const distinctQueries = [];
        if (includeScan) {
          const scanActionFilter = { historyBatchMember: { $ne: true }, source: source || { $ne: "Cutover" } };
          if (stockType !== "all") scanActionFilter.threeH = stockType === "3h";
          distinctQueries.push(ledger.distinct("action", scanActionFilter));
        } else {
          distinctQueries.push(Promise.resolve([]));
        }
        if (includeLegacy && (stockType === "all" || stockType === "normal")) {
          distinctQueries.push(legacyNormalCol.distinct("reason"));
        }
        if (includeLegacy && (stockType === "all" || stockType === "3h")) {
          distinctQueries.push(legacy3HCol.distinct("reason"));
        }
        const [scanActions, ...legacyReasonLists] = await Promise.all(distinctQueries);
        const legacyActions = legacyReasonLists.flat().map(mapLegacyReason);
        actions = [...new Set([...scanActions.map(mapScanAction), ...legacyActions].filter(Boolean))].sort();
        dbCache.set(cacheKey, { actions, expiresAt: Date.now() + ACTION_CACHE_TTL_MS });
      }
    }

    res.json({
      active: true,
      mode: currentMode,
      items,
      actions,
      nextCursor,
      hasMore,
      limit: pageSize,
    });
  } catch (error) {
    error.statusCode ||= 500;
    next(error);
  }
};
