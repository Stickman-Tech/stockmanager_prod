const express = require("express");
const invoiceMailController = require("../controllers/invoice-mail.controller");

const router = express.Router();

router.post("/send-invoice-mail", (req, res, next) => {
  if (process.env.INVENTORY_LOCAL_TEST === "true") return res.json({ success: true });
  return invoiceMailController.sendInvoiceEmail(req, res, next);
});

module.exports = router;
