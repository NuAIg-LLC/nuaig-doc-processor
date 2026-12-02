"use strict";

/**
 * Pre-OCR checks. Everything here is cheap and deterministic, and it runs
 * before any money is spent on OCR or the model. A rejected file never
 * reaches the classifier, so it can never put data under a key.
 *
 * Codes are stable so the UI and tests can rely on them.
 */

const path = require("path");

const SUPPORTED = {
  pdf: { mime: "application/pdf", label: "PDF" },
  png: { mime: "image/png", label: "PNG" },
  jpg: { mime: "image/jpeg", label: "JPEG" },
  tiff: { mime: "image/tiff", label: "TIFF" },
  bmp: { mime: "image/bmp", label: "BMP" },
  heif: { mime: "image/heif", label: "HEIF" },
  docx: { mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", label: "Word" },
  xlsx: { mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", label: "Excel" },
  pptx: { mime: "application/vnd.openxmlformats-officedocument.presentationml.presentation", label: "PowerPoint" },
  html: { mime: "text/html", label: "HTML" },
};

const EXT_TO_KIND = {
  ".pdf": "pdf", ".png": "png", ".jpg": "jpg", ".jpeg": "jpg", ".tif": "tiff", ".tiff": "tiff",
  ".bmp": "bmp", ".heif": "heif", ".heic": "heif", ".docx": "docx", ".xlsx": "xlsx",
  ".pptx": "pptx", ".html": "html", ".htm": "html",
};

const ACCEPT = Object.keys(EXT_TO_KIND).join(",");

/** Identify the real type from the leading bytes, ignoring the filename. */
function sniff(buf) {
  if (buf.length < 4) return null;
  const head = buf.subarray(0, 16);
  const ascii = head.toString("latin1");
  if (ascii.startsWith("%PDF")) return "pdf";
  if (head[0] === 0x89 && ascii.slice(1, 4) === "PNG") return "png";
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return "jpg";
  if ((head[0] === 0x49 && head[1] === 0x49 && head[2] === 0x2a && head[3] === 0x00) ||
      (head[0] === 0x4d && head[1] === 0x4d && head[2] === 0x00 && head[3] === 0x2a)) return "tiff";
  if (ascii.startsWith("BM")) return "bmp";
  if (ascii.slice(4, 8) === "ftyp" && /hei|mif1|msf1/.test(ascii.slice(8, 16))) return "heif";
  if (head[0] === 0x50 && head[1] === 0x4b) return "zip"; // docx / xlsx / pptx
  const text = buf.subarray(0, 512).toString("utf8").trimStart().toLowerCase();
  if (text.startsWith("<!doctype html") || text.startsWith("<html")) return "html";
  return null;
}

/** For OOXML containers, look at the central directory for the part names. */
function ooxmlKind(buf) {
  const tail = buf.toString("latin1");
  if (tail.includes("word/")) return "docx";
  if (tail.includes("xl/")) return "xlsx";
  if (tail.includes("ppt/")) return "pptx";
  return null;
}

function reject(code, message, extra = {}) {
  return { ok: false, code, message, ...extra };
}

/**
 * @returns {{ok:true, kind:string, label:string, notes:string[]} | {ok:false, code:string, message:string}}
 */
function checkFile(name, buf, maxBytes) {
  const ext = path.extname(name || "").toLowerCase();

  if (!buf || buf.length === 0) {
    return reject("empty_file", "The file is empty (0 bytes).");
  }
  if (buf.length > maxBytes) {
    return reject(
      "too_large",
      `The file is ${(buf.length / 1048576).toFixed(1)} MB. The limit is ${(maxBytes / 1048576).toFixed(1)} MB.`,
    );
  }

  const declared = EXT_TO_KIND[ext];
  if (!declared && ext !== ".txt") {
    // fall through to sniffing: a file with no usable extension may still be fine
  }
  if (ext === ".txt" || ext === ".csv" || ext === ".md" || ext === ".json") {
    return reject(
      "unsupported_type",
      `${ext} files are not supported. Accepted formats: PDF, Word, Excel, PowerPoint, HTML and images (PNG, JPEG, BMP, TIFF, HEIF).`,
    );
  }

  let real = sniff(buf);
  if (real === "zip") real = ooxmlKind(buf);
  if (!real) {
    return reject(
      "unsupported_type",
      "The file's contents do not match any supported format, so it cannot be read.",
    );
  }

  const notes = [];
  if (declared && declared !== real) {
    // e.g. a JPEG saved as .pdf. Trust the bytes, tell the user.
    notes.push(
      `The file is named like a ${SUPPORTED[declared].label} but its contents are ${SUPPORTED[real].label}. It was processed as ${SUPPORTED[real].label}.`,
    );
  }

  if (real === "pdf") {
    const sample = buf.toString("latin1");
    if (/\/Encrypt\b/.test(sample)) {
      return reject(
        "encrypted",
        "This PDF is password-protected. Remove the password and upload it again.",
      );
    }
    if (!/%%EOF\s*$/.test(sample.slice(-64)) || !/startxref/.test(sample.slice(-2048))) {
      return reject(
        "corrupt",
        "This PDF appears to be damaged or incomplete (its end-of-file markers are missing). Please re-export it.",
      );
    }
  }

  return { ok: true, kind: real, label: SUPPORTED[real].label, mime: SUPPORTED[real].mime, notes };
}

module.exports = { checkFile, ACCEPT, SUPPORTED };
