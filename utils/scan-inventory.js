function collections(db) {
  return {
    config: db.collection("scan_inventory_config"),
    units: db.collection("scan_inventory_units"),
  };
}

async function mode(db) {
  if (!db) return "legacy";
  return (await collections(db).config.findOne({ _id: "stock" }))?.mode || "legacy";
}

function inventoryError(message) {
  return Object.assign(new Error(message), { statusCode: 409, title: "Scan inventory" });
}

module.exports = { collections, mode, inventoryError };
