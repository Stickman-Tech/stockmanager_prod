const inferSecondHandCategory = (doc = {}) => {
  if (["iPhone", "iPad", "Android", "iWatch", "Airpods"].includes(doc.category)) {
    return doc.category;
  }
  const name = String(doc.productName || doc.phone || "");
  if (/ipad/i.test(name)) return "iPad";
  if (/iphone/i.test(name)) return "iPhone";
  return "Android";
};

const formatSecondHandProduct = (doc = {}) => {
  const category = inferSecondHandCategory(doc);
  const name = doc.productName || doc.phone || "Unknown product";
  const variant =
    category === "iWatch"
      ? [doc.watchType, doc.watchSize].filter(Boolean).join(", ")
      : category === "Airpods"
        ? ""
        : doc.storage || "";
  return variant ? `${name} (${variant})` : name;
};

module.exports = { inferSecondHandCategory, formatSecondHandProduct };
