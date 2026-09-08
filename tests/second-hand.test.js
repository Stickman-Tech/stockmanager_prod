const test = require("node:test");
const assert = require("node:assert/strict");
const {
  formatSecondHandProduct,
  inferSecondHandCategory,
} = require("../utils/second-hand");

test("legacy report records remain readable", () => {
  const record = { phone: "iPhone 13", storage: "128 GB" };
  assert.equal(inferSecondHandCategory(record), "iPhone");
  assert.equal(formatSecondHandProduct(record), "iPhone 13 (128 GB)");
});

test("new report records use category-specific variants", () => {
  assert.equal(
    formatSecondHandProduct({
      category: "iWatch",
      productName: "Watch Series 9",
      watchType: "GPS",
      watchSize: "45mm",
    }),
    "Watch Series 9 (GPS, 45mm)",
  );
  assert.equal(
    formatSecondHandProduct({ category: "Airpods", productName: "AirPods Pro 2" }),
    "AirPods Pro 2",
  );
});
