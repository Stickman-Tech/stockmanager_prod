const { collections, mode } = require("./scan-inventory");

async function getScanPrices(db, orders) {
  const codes = [...new Set(orders.flatMap(order => (order.products1 || [])
    .filter(line => line && !line.is2H && !order.is2H)
    .map(line => String(line.details || "").split("|")[0].replace(/[\p{White_Space}\uFEFF]/gu, ""))
  ).filter(Boolean))];
  if (!codes.length) return {};

  const prices = new Map();
  if (await mode(db) === "legacy") {
    const requested = new Set(codes);
    const products = db.collection("products").aggregate([
      { $match: { codes: { $in: codes } } },
      { $lookup: { from: "scans", localField: "_id", foreignField: "products", as: "receipts" } },
      { $project: { codes: 1, price: 1, is3H: 1, "receipts.is3H": 1 } },
    ]);
    for await (const product of products) {
      const threeH = Boolean(product.is3H || product.receipts.some(scan => scan.is3H));
      for (const code of product.codes) {
        if (!requested.has(code)) continue;
        const key = threeH + ":" + code;
        // A reused code cannot reliably identify a single receipt.
        prices.set(key, prices.has(key) ? null : product.price);
      }
    }
  } else {
    const units = collections(db).units.find(
      { _id: { $in: codes }, removed: { $ne: true } },
      { projection: { price: 1, threeH: 1 } },
    );
    for await (const unit of units) {
      prices.set(Boolean(unit.threeH) + ":" + unit._id, unit.price);
    }
  }
  return Object.fromEntries(prices);
}

async function getSecondHandPrices(firestore, orders) {
  const ids = new Set();
  for (const order of orders) {
    for (const line of order.products1 || []) {
      if ((order.is2H || line?.is2H) && line?.product_id && !line.product_id.includes("/")) {
        ids.add(line.product_id);
      }
    }
  }
  if (!ids.size) return {};
  const purchases = firestore.collection("second_hand_docs");
  const docs = await firestore.getAll(...Array.from(ids, id => purchases.doc(id)), {
    fieldMask: ["purchaseAmount"],
  });
  const prices = {};
  for (const doc of docs) {
    const amount = doc.data()?.purchaseAmount;
    if (amount != null && amount !== "" && Number.isFinite(Number(amount))) {
      prices[doc.id] = Number(amount);
    }
  }
  return prices;
}

module.exports = { getScanPrices, getSecondHandPrices };
