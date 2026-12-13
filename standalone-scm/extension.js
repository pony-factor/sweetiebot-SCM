"use strict";

// Keep the separate development launch on the same runtime as regular installs.
const vscode = require("vscode");
const path = require("node:path");
const runtime = path.join(__dirname, "../extension/standalone-scm");
const { activate } = require("../extension/standalone-scm/extension");

module.exports = {
  activate(context) {
    return activate(context, {
      assetUri: vscode.Uri.file(runtime),
      companionRoot: path.dirname(runtime)
    });
  }
};
