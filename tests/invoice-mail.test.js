const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const ejs = require("ejs");

test("invoice email template renders successfully with data", async () => {
  const templatePath = path.join(__dirname, "../templates/invoice-email.ejs");
  const html = await ejs.renderFile(templatePath, {
    invoiceNumber: "INV-2026-001",
    customerName: "Rahul Sharma",
    orderId: "ORD-9988",
    issuedOn: "10 Sep 2026",
    totalAmount: 45999.00,
    message: "Thank you for purchasing with Marvans.",
    attachmentCount: 2,
  });

  assert.ok(html.includes("VIJAY SALES &amp; SOLUTION"));
  assert.ok(html.includes("Marvans VS Bill"));
  assert.ok(html.includes("07CVCPN8092C1ZH"));
  assert.ok(html.includes("INV-2026-001"));
  assert.ok(html.includes("ORD-9988"));
  assert.ok(html.includes("45,999.00"));
  assert.ok(html.includes("Rahul Sharma"));
  assert.ok(html.includes("2 Pages Attached"));
  assert.ok(html.includes("border: 1px dashed"));
  assert.ok(html.includes("Thank you for purchasing with Marvans."));
});

test("invoice email template renders gracefully with minimal/empty data", async () => {
  const templatePath = path.join(__dirname, "../templates/invoice-email.ejs");
  const html = await ejs.renderFile(templatePath, {
    invoiceNumber: "",
    customerName: "",
    orderId: "",
    issuedOn: "",
    totalAmount: null,
    message: "",
    attachmentCount: 1,
  });

  assert.ok(html.includes("VIJAY SALES &amp; SOLUTION"));
  assert.ok(html.includes("Marvans VS Bill"));
  assert.ok(html.includes("1 Page Attached"));
});
