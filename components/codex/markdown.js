"use strict";

const path = require("node:path");
const { companionRoot } = require("../companion");
module.exports = require(path.join(companionRoot, "agents/markdown"));
