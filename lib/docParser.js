'use strict';

const zlib = require('node:zlib');

/**
 * Pure Node 24 zero-dependency parser for CSV, TSV, XLSX (OpenXML zip), PDF text streams, and plain text.
 * Extracts { plant, bagSize, qty } requirement lines for Quotation Automation.
 */

function parseCsvLine(line, delim = ',') {
  const out = [];
  let cur = '';
  let inQ = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQ && line[i + 1] === '"') { cur += '"'; i++; }
      else inQ = !inQ;
    } else if (ch === delim && !inQ) {
      out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out;
}

/**
 * Read minimal PKZIP archive entries and inflate compressed XML files inside .xlsx buffers.
 */
function unzipEntries(buf) {
  const entries = {};
  let offset = 0;
  while (offset + 30 <= buf.length) {
    const sig = buf.readUInt32LE(offset);
    if (sig !== 0x04034b50) break;
    const compMethod = buf.readUInt16LE(offset + 8);
    let compSize = buf.readUInt32LE(offset + 18);
    const fnameLen = buf.readUInt16LE(offset + 26);
    const extraLen = buf.readUInt16LE(offset + 28);
    const nameStart = offset + 30;
    const name = buf.toString('utf8', nameStart, nameStart + fnameLen);
    const dataStart = nameStart + fnameLen + extraLen;

    // Handle data descriptor bit (bit 3) if compSize is 0 in local header
    if (compSize === 0 && (buf.readUInt16LE(offset + 6) & 0x08)) {
      let scan = dataStart;
      while (scan + 4 <= buf.length && buf.readUInt32LE(scan) !== 0x04034b50 && buf.readUInt32LE(scan) !== 0x02014b50) {
        scan++;
      }
      if (scan > dataStart + 12) compSize = scan - dataStart - 12;
      else compSize = scan - dataStart;
    }

    const compressed = buf.subarray(dataStart, dataStart + compSize);
    try {
      if (compMethod === 0) entries[name] = compressed.toString('utf8');
      else if (compMethod === 8) entries[name] = zlib.inflateRawSync(compressed).toString('utf8');
    } catch {
      // Skip non-XML/binary entries safely
    }
    offset = dataStart + compSize;
    if (offset + 4 <= buf.length && buf.readUInt32LE(offset) === 0x08074b50) offset += 16;
  }
  return entries;
}

function decodeXmlEntities(s) {
  return String(s || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function parseXlsxRows(buf) {
  const entries = unzipEntries(buf);
  const ssXml = entries['xl/sharedStrings.xml'] || '';
  const shared = [];
  if (ssXml) {
    const siMatches = ssXml.match(/<si>[\s\S]*?<\/si>/g) || [];
    for (const si of siMatches) {
      const texts = [...si.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map(m => decodeXmlEntities(m[1]));
      shared.push(texts.join(''));
    }
  }
  const sheetName = Object.keys(entries).find(k => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k));
  if (!sheetName) return [];
  const sheetXml = entries[sheetName];
  const rows = [];
  const rowMatches = sheetXml.match(/<row\b[^>]*>[\s\S]*?<\/row>/g) || [];
  for (const rXml of rowMatches) {
    const cells = [];
    const cellMatches = rXml.match(/<c\b[^>]*>[\s\S]*?<\/c>/g) || [];
    for (const cXml of cellMatches) {
      const refM = /r="([A-Z]+)\d+"/i.exec(cXml);
      let colIdx = cells.length;
      if (refM) {
        colIdx = 0;
        for (const ch of refM[1]) colIdx = colIdx * 26 + (ch.charCodeAt(0) - 64);
        colIdx -= 1;
      }
      const typeM = /\bt="([^"]+)"/.exec(cXml);
      const t = typeM ? typeM[1] : '';
      let val = '';
      if (t === 'inlineStr') {
        const tm = /<t[^>]*>([\s\S]*?)<\/t>/.exec(cXml);
        val = tm ? decodeXmlEntities(tm[1]) : '';
      } else {
        const vm = /<v[^>]*>([\s\S]*?)<\/v>/.exec(cXml);
        val = vm ? decodeXmlEntities(vm[1]) : '';
        if (t === 's' && shared[Number(val)] !== undefined) val = shared[Number(val)];
      }
      while (cells.length <= colIdx) cells.push('');
      cells[colIdx] = String(val).trim();
    }
    if (cells.some(Boolean)) rows.push(cells);
  }
  return rows;
}

/**
 * Extract readable lines from standard PDF text streams (both uncompressed & FlateDecode streams).
 */
function parsePdfText(buf) {
  const latin = buf.toString('latin1');
  const chunks = [];

  // 1. Decompress FlateDecode content streams if present
  const streamRe = /stream\r?\n([\s\S]*?)endstream/g;
  let m;
  while ((m = streamRe.exec(latin)) !== null) {
    const rawStream = Buffer.from(m[1], 'latin1');
    try {
      chunks.push(zlib.inflateSync(rawStream).toString('utf8'));
    } catch {
      chunks.push(m[1]);
    }
  }
  if (!chunks.length) chunks.push(latin);

  const lines = [];
  for (const chunk of chunks) {
    const btBlocks = chunk.match(/BT[\s\S]*?ET/g) || [chunk];
    for (const blk of btBlocks) {
      const tokens = [...blk.matchAll(/\(([^()]*(?:\\.[^()]*)*)\)\s*(?:Tj|'|")|\[((?:[^[\]]|\([^)]*\))*)\]\s*TJ/g)];
      const lineParts = [];
      for (const tk of tokens) {
        if (tk[1] !== undefined) {
          lineParts.push(tk[1].replace(/\\([()\\])/g, '$1'));
        } else if (tk[2] !== undefined) {
          const inner = [...tk[2].matchAll(/\(([^()]*(?:\\.[^()]*)*)\)/g)].map(x => x[1].replace(/\\([()\\])/g, '$1'));
          lineParts.push(inner.join(''));
        }
      }
      const combined = lineParts.join(' ').replace(/\s+/g, ' ').trim();
      if (combined) lines.push(combined);
    }
  }
  return lines.join('\n');
}

/**
 * Convert tabular array of rows (with optional header row) OR unstructured text lines into { plant, bagSize, qty }[].
 */
function rowsToRequirements(tableRows) {
  if (!tableRows.length) return [];
  const first = tableRows[0].map(c => String(c || '').toLowerCase());
  let startIdx = 0;
  let plantCol = 0;
  let bagCol = 1;
  let qtyCol = 2;

  if (first.some(h => /plant|item|name|species|bag|size|qty|quantity/.test(h))) {
    startIdx = 1;
    const pIdx = first.findIndex(h => /plant|item|name|species|product/.test(h));
    const bIdx = first.findIndex(h => /bag|size|variant|pot/.test(h));
    const qIdx = first.findIndex(h => /qty|quant|nos|count|units/.test(h));
    if (pIdx >= 0) plantCol = pIdx;
    if (bIdx >= 0) bagCol = bIdx;
    if (qIdx >= 0) qtyCol = qIdx;
  }

  const out = [];
  for (let i = startIdx; i < tableRows.length; i++) {
    const r = tableRows[i];
    const plant = String(r[plantCol] || '').trim();
    if (!plant || /^(total|subtotal|grand\s*total|sl\.?\s*no|#)$/i.test(plant)) continue;
    const bagSize = String(r[bagCol] || '').trim();
    const rawQty = String(r[qtyCol] || '1').replace(/,/g, '');
    const qtyMatch = /\d+/.exec(rawQty);
    const qty = qtyMatch ? Math.max(1, Number(qtyMatch[0])) : 1;
    out.push({ plant, bagSize, qty });
  }
  return out;
}

function parseFreeformLines(text) {
  const lines = String(text || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const out = [];
  for (const line of lines) {
    if (/^(plant\s*name|item|sl\.?\s*no|quotation|requirement|date|customer|name\s*[,|\t])/i.test(line)) continue;
    // Tabular line (CSV, TSV, pipe)
    if (/[,|\t;]/.test(line)) {
      const delim = line.includes('\t') ? '\t' : line.includes('|') ? '|' : line.includes(';') ? ';' : ',';
      const cols = parseCsvLine(line, delim).filter(Boolean);
      if (cols.length >= 2) {
        const bagIdx = cols.findIndex(c => /\d+\s*(?:x|×|\*|by)\s*\d+/i.test(c));
        const qtyIdx = cols.findIndex((c, idx) => idx !== bagIdx && /^\d+(?:,\d+)*(?:\s*(?:nos?|pcs?|units?))?$/i.test(c.trim()));
        const plantCol = cols.find((_, idx) => idx !== bagIdx && idx !== qtyIdx) || cols[0];
        const qtyVal = qtyIdx >= 0 ? Number(cols[qtyIdx].replace(/[^\d]/g, '')) || 1 : 1;
        out.push({ plant: plantCol, bagSize: bagIdx >= 0 ? cols[bagIdx] : '', qty: qtyVal });
        continue;
      }
    }

    // Freeform natural requirement line, e.g.:
    // "Areca Palm 15x15 - 100" or "100 nos Areca Palm 15 by 15"
    let work = line;
    let bagSize = '';
    const bm = /(\d{1,2}\s*(?:x|×|\*|by)\s*\d{1,2})(?:\s*(?:bag\s*size|bag|size|inch|in))?/i.exec(work);
    if (bm) {
      bagSize = bm[1];
      work = work.replace(bm[0], ' ');
    }
    let qty = 1;
    const qm = /(?:^|[\s\-–:×x])(\d{1,5})\s*(?:nos?|pcs?|plants?|units?|bags?)?\s*$/i.exec(work)
      || /^(\d{1,5})\s*(?:nos?|pcs?|plants?|units?)?\s+/i.exec(work);
    if (qm) {
      qty = Math.max(1, Number(qm[1]));
      work = work.replace(qm[0], ' ');
    }
    const plant = work.replace(/^\d+[\).\s]+/, '').replace(/[\-–:,|]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (plant) out.push({ plant, bagSize, qty });
  }
  return out;
}

/**
 * Unified entrypoint for parsing requirement files (.xlsx, .csv, .pdf, image OCR text, or raw text).
 */
function parseDocumentRequirements({ filename = 'requirements.txt', contentBase64 = '', rawText = '' }) {
  const ext = String(filename).toLowerCase().split('.').pop();
  let extractedText = String(rawText || '').trim();
  let rows = [];
  let fileType = 'text';
  const isImage = /^data:image\//i.test(String(contentBase64 || ''))
    || ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'heic'].includes(ext);

  if (isImage) {
    fileType = 'image';
    if (extractedText) {
      const lines = extractedText.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
      const hasDelimHeader = lines.length > 1 && /[,|\t]/.test(lines[0]) && /plant|item|bag|size|qty/i.test(lines[0]);
      if (hasDelimHeader) {
        const delim = lines[0].includes('\t') ? '\t' : ',';
        rows = rowsToRequirements(lines.map(l => parseCsvLine(l, delim)));
      } else {
        rows = parseFreeformLines(extractedText);
      }
    }
    return { fileType, extractedText, rows };
  }

  if (contentBase64) {
    const b64 = contentBase64.includes(',') ? contentBase64.split(',').pop() : contentBase64;
    const buf = Buffer.from(b64, 'base64');

    if (ext === 'xlsx' || ext === 'xls' || (buf.length > 4 && buf.readUInt32LE(0) === 0x04034b50)) {
      fileType = 'excel';
      const table = parseXlsxRows(buf);
      rows = rowsToRequirements(table);
      extractedText = table.map(r => r.join(', ')).join('\n');
    } else if (ext === 'pdf' || buf.subarray(0, 4).toString() === '%PDF') {
      fileType = 'pdf';
      extractedText = parsePdfText(buf);
      rows = parseFreeformLines(extractedText);
    } else {
      fileType = ext === 'tsv' ? 'tsv' : 'csv';
      extractedText = buf.toString('utf8');
      const lines = extractedText.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
      const delim = lines[0] && lines[0].includes('\t') ? '\t' : ',';
      const table = lines.map(l => parseCsvLine(l, delim));
      rows = rowsToRequirements(table);
      if (!rows.length) rows = parseFreeformLines(extractedText);
    }
  } else if (extractedText) {
    const lines = extractedText.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    const hasDelimHeader = lines.length > 1 && /[,|\t]/.test(lines[0]) && /plant|item|bag|size|qty/i.test(lines[0]);
    if (hasDelimHeader) {
      fileType = 'csv';
      const delim = lines[0].includes('\t') ? '\t' : ',';
      rows = rowsToRequirements(lines.map(l => parseCsvLine(l, delim)));
    } else {
      rows = parseFreeformLines(extractedText);
    }
  }

  return { fileType, extractedText, rows };
}

module.exports = { parseDocumentRequirements, parseXlsxRows, parsePdfText };
