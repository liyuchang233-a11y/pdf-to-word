const fs = require('fs');
const path = require('path');

// Lazy-loaded modules (only loaded when needed)
let _pdfParse = null;
let _docx = null;
let _tesseract = null;

function getPdfParse() {
  if (!_pdfParse) _pdfParse = require('pdf-parse');
  return _pdfParse;
}
function getDocx() {
  if (!_docx) _docx = require('docx');
  return _docx;
}
function getTesseract() {
  if (!_tesseract) {
    try {
      _tesseract = require('tesseract.js');
    } catch {
      _tesseract = require(path.resolve(__dirname, 'node_modules', 'tesseract.js', 'src', 'index.js'));
    }
  }
  return _tesseract;
}

/**
 * Convert a PDF file to a DOCX file.
 *
 * @param {string}   pdfPath    - Absolute path to input PDF
 * @param {string}   docxPath   - Absolute path for output DOCX
 * @param {function} [onProgress] - Callback({stage, progress, current?, total?})
 */
async function convertPdfToDocx(pdfPath, docxPath, onProgress) {
  const pdfParse = getPdfParse();
  const { Document, Packer, Paragraph, TextRun } = getDocx();
  const report = (data) => { try { onProgress?.(data); } catch {} };

  // ── 1. Load PDF ──────────────────────────────────────────────────────────
  const pdfBuffer = fs.readFileSync(pdfPath);

  // Quick size sanity
  if (pdfBuffer.length > 100 * 1024 * 1024) {
    throw new Error('文件过大，请上传小于 100MB 的 PDF');
  }

  let parser;
  try {
    parser = new pdfParse.PDFParse({ verbosity: 0, data: new Uint8Array(pdfBuffer) });
    await parser.load();
  } catch (loadErr) {
    if (loadErr.message?.includes?.('password') || loadErr.message?.includes?.('encrypted')) {
      throw new Error('该 PDF 已加密，请先解密后再上传');
    }
    throw new Error(`无法解析 PDF：${loadErr.message}`);
  }

  // ── 2. Try text extraction ──────────────────────────────────────────────
  report({ stage: 'analyzing', progress: 5 });

  let textResult;
  try {
    textResult = await parser.getText();
  } catch {
    textResult = { pages: [], text: '' };
  }

  const pages = textResult.pages || [];
  const totalPages = pages.length || 1;

  // ── 3. Determine if scanned PDF ─────────────────────────────────────────
  report({ stage: 'analyzing', progress: 10 });

  /*
   * Heuristic: if EVERY page has fewer than 5 meaningful characters
   * (non-whitespace, non-digit, non-punctuation), the PDF is scanned.
   */
  const emptyPages = pages.filter((p) => {
    const clean = (p.text || '').replace(/[\s\d\W_]+/g, '').trim();
    return clean.length < 5;
  }).length;

  const isScanned = pages.length > 0 && emptyPages === pages.length;

  // ── 4. Extract text ─────────────────────────────────────────────────────
  let pageTexts = [];

  if (isScanned) {
    // ── 4a. OCR path ─────────────────────────────────────────────────────
    const tessdataDir = path.resolve(__dirname, 'tessdata');
    const Tesseract = getTesseract();

    report({ stage: 'ocr', progress: 15, current: 0, total: totalPages });

    const worker = await Tesseract.createWorker('eng', 1, { langPath: tessdataDir });

    try {
      for (let i = 1; i <= totalPages; i++) {
        const pct = 15 + Math.round((i / totalPages) * 70);
        report({ stage: 'ocr', progress: pct, current: i, total: totalPages });

        let pageText = '';

        // Render page to image
        try {
          const screenshot = await parser.getScreenshot({ pageNumber: i });
          const pageData = screenshot.pages?.[0];

          if (pageData?.dataUrl) {
            const imgBuffer = Buffer.from(pageData.dataUrl.split(',')[1], 'base64');
            const result = await worker.recognize(imgBuffer);
            pageText = result.data.text || '';
          }
        } catch (ssErr) {
          // Silent per-page fallback – one bad page doesn't kill the job
          pageText = `[第 ${i} 页 OCR 失败]`;
        }

        pageTexts.push(pageText);
      }
    } finally {
      await worker.terminate();
    }
  } else {
    // ── 4b. Direct text path ───────────────────────────────────────────────
    report({ stage: 'analyzing', progress: 20 });
    pageTexts = pages.map((p) => p.text || '');
  }

  // ── 5. Build DOCX ───────────────────────────────────────────────────────
  report({ stage: 'generating', progress: 90 });

  const fullText = pageTexts.join('\n\n');
  const paragraphs = fullText
    .split(/\n+/)
    .map((l) => l.trim())
    .filter(Boolean);

  const children = paragraphs.map((text) => {
    const isHeading = text.length < 60 && !/[.?!，。！？]$/.test(text);
    return new Paragraph({
      spacing: { after: 120, line: 360 },
      children: [
        new TextRun({
          text,
          bold: isHeading,
          size: isHeading ? 28 : 24,
          font: 'Microsoft YaHei',
        }),
      ],
    });
  });

  const doc = new Document({
    styles: {
      default: {
        document: {
          run: { font: 'Microsoft YaHei', size: 24 },
          paragraph: { spacing: { after: 120, line: 360 } },
        },
      },
    },
    sections: [{ children }],
  });

  const buffer = await Packer.toBuffer(doc);
  fs.writeFileSync(docxPath, buffer);

  report({ stage: 'generating', progress: 100 });
}

module.exports = { convertPdfToDocx };
