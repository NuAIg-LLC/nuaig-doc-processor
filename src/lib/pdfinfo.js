"use strict";

/** Real page count of a PDF, so we can tell when OCR returned fewer pages. */

const { PDFDocument } = require("pdf-lib");

async function pdfPageCount(buf) {
  try {
    const doc = await PDFDocument.load(buf, { ignoreEncryption: true, updateMetadata: false, throwOnInvalidObject: false });
    const n = doc.getPageCount();
    return n > 0 ? n : null;
  } catch {
    return null; // unknown: do not guess
  }
}

module.exports = { pdfPageCount };
