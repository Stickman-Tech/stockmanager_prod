const mongoose = require("mongoose");
const scan = require("../utils/scan-inventory");
const InventoryController = require("../controllers/inventory.controller");
const authController = require("../controllers/auth.controller");
const products = require("../controllers/products");

const express = require("express");
const isAdmin = require("../utils/is-admin");
const router = express.Router();

async function legacyStockWrite(req, res, next) {
  try {
    const { alt, sunil, threeH } = req.body || {};
    const enabled = (value) => value === true || value === "true";
    if (req.body) Object.assign(req.body, { alt: enabled(alt), sunil: enabled(sunil), threeH: enabled(threeH) });
    if ((enabled(threeH) || (!enabled(alt) && !enabled(sunil))) && await scan.mode(mongoose.connection.db) !== "legacy") {
      throw scan.inventoryError("Normal and 3H stock are managed in Scan.");
    }
    next();
  } catch (error) {
    next(error);
  }
}
router.get("/scan-stock-mode", async (req, res, next) => {
  try {
    res.json({ mode: await scan.mode(mongoose.connection.db) });
  } catch (error) {
    error.statusCode = 503;
    next(error);
  }
});
router.post("/add-stock", isAdmin, legacyStockWrite, InventoryController.addStock);
router.post("/sub-stock", isAdmin, legacyStockWrite, InventoryController.subStock);
router.get("/scan-stock-snapshot", isAdmin, async (req, res, next) => {
  try {
    const db = mongoose.connection.db;
    if (await scan.mode(db) !== "scan") return res.json(null);
    const rows = await scan.collections(db).units.find({ available: true }).sort({ receiptDate: -1, _id: 1 }).toArray();
    res.json(rows.map((unit) => ({ date: unit.receiptDate, name: unit.dealer, is3H: unit.threeH,
      products: [{ name: unit.name, details: unit.variant, price: unit.price, codes: [unit.rawCode] }],
    })));
  } catch (error) {
    error.statusCode ||= 503;
    next(error);
  }
});
router.get("/daily-scan-entries", isAdmin, require("../controllers/operations-reports").scan);
router.get("/udhar-report", isAdmin, require("../controllers/operations-reports").udhar);
router.get("/scan-inventory-history", isAdmin, require("../controllers/scan-history"));
router.get("/get-history", isAdmin, InventoryController.getHistory);
router.post("/get-token", authController.getToken);
router.post("/add-product", isAdmin, products.addProduct);
router.post("/edit-product", isAdmin, products.editProduct);
router.post("/delete-product", isAdmin, products.deleteProduct);
router.post("/get-single-product", isAdmin, products.getSingleProduct);
router.get("/get-products", isAdmin, products.getProducts);

module.exports = router;
