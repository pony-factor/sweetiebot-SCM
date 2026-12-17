"use strict";
const fs = require("node:fs");
const path = require("node:path");
// Checkout and repair sources are siblings of extension/; installed components are children.
const parent = path.resolve(__dirname, "..");
const companionRoot = fs.existsSync(path.join(parent, "extension", "package.json"))
  ? path.join(parent, "extension") : parent;
module.exports = { companionRoot };
