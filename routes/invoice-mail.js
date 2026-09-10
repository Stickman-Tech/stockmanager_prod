const express = require("express");
const invoiceMailController = require("../controllers/invoice-mail.controller");

const router = express.Router();

router.post("/send-invoice-mail", invoiceMailController.sendInvoiceEmail);

module.exports = router;
