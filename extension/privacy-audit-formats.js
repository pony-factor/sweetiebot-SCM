"use strict";

const { inflateRawSync } = require("node:zlib");

const maxEntries = 256;
const maxExpanded = 32 * 1024 * 1024;
const maxMember = 8 * 1024 * 1024;

// Never extract onto disk. Central-directory sizes and local headers are
// checked before bounded decompression; encrypted/ZIP64/unsupported members
// become explicit gaps rather than being treated as clean.
function inspectZip(buffer) {
  const entries = [];
  let incomplete = false;
  try {
    let end = -1;
    for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 65557); i--) {
      if (buffer.readUInt32LE(i) === 0x06054b50 &&
          i + 22 + buffer.readUInt16LE(i + 20) === buffer.length) { end = i; break; }
    }
    if (end < 0) throw Error("Invalid archive");
    const count = buffer.readUInt16LE(end + 10);
    const start = buffer.readUInt32LE(end + 16);
    const directoryEnd = start + buffer.readUInt32LE(end + 12);
    if (buffer.readUInt16LE(end + 4) || buffer.readUInt16LE(end + 6) ||
        buffer.readUInt16LE(end + 8) !== count || count === 65535 || directoryEnd > end) throw Error("Unsupported archive");
    let offset = start, total = 0;
    for (let i = 0; i < Math.min(count, maxEntries); i++) {
      if (offset + 46 > directoryEnd || buffer.readUInt32LE(offset) !== 0x02014b50) throw Error("Invalid directory");
      const flags = buffer.readUInt16LE(offset + 8);
      const method = buffer.readUInt16LE(offset + 10);
      const compressed = buffer.readUInt32LE(offset + 20);
      const size = buffer.readUInt32LE(offset + 24);
      const nameLength = buffer.readUInt16LE(offset + 28);
      const extra = buffer.readUInt16LE(offset + 30);
      const comment = buffer.readUInt16LE(offset + 32);
      const local = buffer.readUInt32LE(offset + 42);
      const next = offset + 46 + nameLength + extra + comment;
      if (next > directoryEnd) throw Error("Invalid directory");
      const name = buffer.toString("utf8", offset + 46, offset + 46 + nameLength);
      offset = next;
      if (name.endsWith("/")) continue;
      if (flags & 1 || ![0, 8].includes(method) || size > maxMember ||
          total + size > maxExpanded || local + 30 > start ||
          buffer.readUInt32LE(local) !== 0x04034b50) { incomplete = true; continue; }
      const dataOffset = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
      if (dataOffset + compressed > start || (method === 0 && compressed !== size)) { incomplete = true; continue; }
      try {
        const raw = buffer.subarray(dataOffset, dataOffset + compressed);
        const content = method === 0 ? raw : inflateRawSync(raw, { maxOutputLength: Math.max(1, size) });
        if (content.length !== size) { incomplete = true; continue; }
        total += content.length;
        entries.push({ name, content });
      } catch { incomplete = true; }
    }
    if (count > maxEntries || offset !== directoryEnd) incomplete = true;
  } catch { incomplete = true; }
  return { entries, incomplete };
}

function textFromXml(text) {
  // No XML parser, external entities, network, or document execution.
  return text.replace(/<[^>]{1,2048}>/g, " ")
    .replace(/&(?:amp|lt|gt|quot|apos);|&#(?:x[0-9a-f]+|\d+);/gi, value => {
      const entities = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&apos;": "'" };
      if (entities[value]) return entities[value];
      const n = value[2].toLowerCase() === "x" ? parseInt(value.slice(3, -1), 16) : Number(value.slice(2, -1));
      return Number.isInteger(n) && n <= 0x10ffff && n >= 0 ? String.fromCodePoint(n) : " ";
    });
}

function validCard(text) {
  for (const match of text.matchAll(/(?<!\d)(?:\d[ -]?){13,19}(?!\d)/g)) {
    const digits = match[0].replace(/\D/g, "");
    if (new Set(digits).size < 2) continue;
    let sum = 0;
    for (let i = digits.length - 1, double = false; i >= 0; i--, double = !double) {
      let n = Number(digits[i]);
      if (double) n = n * 2 > 9 ? n * 2 - 9 : n * 2;
      sum += n;
    }
    if (sum % 10 === 0 && /^(?:[3456]\d|2[2-7])/.test(digits)) return true;
  }
  return false;
}

function validStellarSeed(text) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  for (const match of text.matchAll(/\bS[A-Z2-7]{55}\b/g)) {
    let bits = 0, value = 0;
    const bytes = [];
    for (const c of match[0]) {
      value = (value << 5) | alphabet.indexOf(c);
      bits += 5;
      if (bits >= 8) { bits -= 8; bytes.push((value >>> bits) & 255); }
    }
    if (bytes.length !== 35 || bytes[0] !== 144) continue;
    let crc = 0;
    for (const byte of bytes.slice(0, 33)) {
      crc ^= byte << 8;
      for (let i = 0; i < 8; i++) crc = ((crc << 1) ^ (crc & 0x8000 ? 0x1021 : 0)) & 0xffff;
    }
    if (bytes[33] === (crc & 255) && bytes[34] === (crc >>> 8)) return true;
  }
  return false;
}

module.exports = { inspectZip, textFromXml, validCard, validStellarSeed };
