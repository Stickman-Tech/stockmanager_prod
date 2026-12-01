const mongoose = require("mongoose");
const DAY = 86400000;

function date(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const utc = new Date(value);
  if (!Number.isFinite(+utc) || utc.toISOString().slice(0, 10) !== value) return null;
  return new Date(+utc - 19800000);
}

exports.scan = async (req, res, next) => {
  const start = date(req.query.date);
  if (!start) return res.status(400).json({ msg: "Choose a valid receipt date." });
  try {
    const items = await mongoose.connection.db.collection("scans").aggregate([
      { $match: { date: { $gte: start, $lt: new Date(+start + DAY) } } },
      { $lookup: { from: "products", localField: "products", foreignField: "_id", as: "products" } },
      { $project: { name: 1, is3H: 1, "products.name": 1, "products.details": 1,
        "products.price": 1, "products.codes": 1, "products.is3H": 1 } },
    ], { maxTimeMS: 15000 }).toArray();
    res.json({ items });
  } catch (error) {
    error.statusCode ||= 500;
    next(error);
  }
};

exports.udhar = async (req, res, next) => {
  const { from, to, status = "outstanding", search = "", cursor } = req.query;
  const start = date(from), end = date(to);
  if (((from !== undefined || to !== undefined) && (!start || !end || start > end))
      || !["all", "paid", "outstanding"].includes(status)
      || typeof search !== "string" || search.length > 160) {
    return res.status(400).json({ msg: "Invalid Udhar filters." });
  }
  const match = { order_date: start ? { $gte: start, $lt: new Date(+end + DAY) } : { $type: "date" } };
  if (status !== "all") match.balance = status === "paid" ? { $lte: 0 } : { $gt: 0 };
  const page = [];
  if (cursor !== undefined) {
    const parts = typeof cursor === "string" && /^(\d{1,15}),([a-f\d]{24})$/i.exec(cursor);
    if (!parts) return res.status(400).json({ msg: "Invalid page cursor." });
    const at = new Date(Number(parts[1]));
    page.push({ $match: { $or: [
      { order_date: { $lt: at } },
      { order_date: at, _id: { $lt: new mongoose.Types.ObjectId(parts[2]) } },
    ] } });
  }
  const customer = [
    { $lookup: { from: "customers", localField: "customer", foreignField: "_id", as: "person" } },
    { $set: { person: { $arrayElemAt: ["$person", 0] } } },
    { $set: { name: { $ifNull: ["$person.name", { $ifNull: ["$billName", "$username"] }] },
      phone: { $ifNull: ["$person.mobile", "$mobile"] } } },
  ];
  const pipeline = [{ $match: match }, ...page, { $sort: { order_date: -1, _id: -1 } }];
  const query = search.trim();
  if (query) {
    const pattern = { $regex: query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), $options: "i" };
    const matches = [{ name: pattern }, { phoneText: pattern }, { billText: pattern }];
    pipeline.push(...customer, { $set: { phoneText: { $toString: "$phone" }, billText: { $toString: "$billno" } } });
    if (/^\d+$/.test(query) && Number.isSafeInteger(Number(query))) {
      pipeline.push({ $lookup: {
        from: "orders", as: "ctpinMatches",
        pipeline: [
          { $match: { "products1.ctpin": Number(query), billno: { $type: "number" } } },
          { $project: { _id: 0, billno: 1 } },
        ],
      } });
      matches.push({ $expr: { $in: ["$billno", "$ctpinMatches.billno"] } });
    }
    pipeline.push({ $match: { $or: matches } });
  }
  const cents = (field) => ({ $round: [{ $multiply: [field, 100] }, 0] });
  const amounts = { $set: {
    total: { $cond: [{ $isNumber: "$total" }, cents("$total"), null] },
    paid: { $cond: [{ $isNumber: "$total_paid" }, cents("$total_paid"), null] },
    outstanding: { $cond: [{ $isNumber: "$balance" }, cents({ $max: ["$balance", 0] }), null] },
    status: { $cond: [{ $isNumber: "$balance" }, { $cond: [{ $gt: ["$balance", 0] }, "Outstanding", "Paid"] }, "Unknown"] },
  } };
  const size = req.query.export === "1" ? 250 : 25;
  const rows = [{ $limit: size + 1 }, ...(query ? [] : customer), amounts,
    { $project: { order_date: 1, billno: 1, name: 1, phone: 1, total: 1, paid: 1, outstanding: 1, status: 1 } }];
  const withSummary = !cursor && req.query.export !== "1";
  if (withSummary) pipeline.push({ $facet: { items: rows, totals: [amounts, { $group: {
    _id: null, count: { $sum: 1 }, total: { $sum: "$total" }, paid: { $sum: "$paid" },
    outstanding: { $sum: "$outstanding" },
  } }] } });
  else pipeline.push(...rows);
  try {
    const result = await mongoose.connection.db.collection("loans").aggregate(pipeline, {
      maxTimeMS: 15000, allowDiskUse: true,
    }).toArray();
    const items = withSummary ? result[0].items : result;
    const more = items.length > size;
    if (more) items.pop();
    const last = items[items.length - 1];
    res.json({ items, nextCursor: more ? `${+last.order_date},${last._id}` : null,
      ...(withSummary && { totals: result[0].totals[0] || { count: 0, total: 0, paid: 0, outstanding: 0 } }),
    });
  } catch (error) {
    error.statusCode ||= 500;
    next(error);
  }
};
