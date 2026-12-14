"use strict";
const fs = require("node:fs");
const path = require("node:path");
const installed = path.resolve(__dirname, "../components");
const root = fs.existsSync(installed) ? installed : path.resolve(__dirname, "../../components");
const componentPath = (...parts) => path.join(root, ...parts);
module.exports = { componentPath };
