// Names and words in Chinese, Japanese or Korean in the PDFs. The built-in PDF fonts
// (Helvetica) only have Western European letters, so text with anything else is drawn
// in Noto Sans CJK (assets/fonts, SIL Open Font License), which also has Latin letters.
// Text that fits Helvetica keeps it, so ordinary PDFs look as before; each PDF embeds
// only the characters it uses.
const fs = require('fs');
const path = require('path');
const PDFKit = require('pdfkit');

const WIDE_FONT = path.join(__dirname, '..', 'assets', 'fonts', 'NotoSansCJKsc-Regular.otf');
const WIDE = 'gms-wide';
let wideBytes = null;
const wideFont = () => {
  if (!wideBytes) wideBytes = fs.readFileSync(WIDE_FONT);
  return wideBytes;
};

// The characters Helvetica draws: Latin-1, plus the Windows-1252 extras (curly quotes, dashes, €...).
const WIN_ANSI_EXTRA = new Set('€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ');
function needsWideFont(text) {
  for (const ch of String(text ?? '')) {
    const code = ch.codePointAt(0);
    if (code >= 0x100 && !WIN_ANSI_EXTRA.has(ch)) return true;
  }
  return false;
}

// pdfkit's document, switching to the wide font for any text() or measurement whose text
// needs it, and back to the font last chosen with font() afterwards. Measurements pdfkit
// makes while laying text out are left alone, so a line keeps one font.
class PDFDocument extends PDFKit {
  font(...args) {
    this.gmsChosen = args;
    this.gmsWide = false;
    return super.font(...args);
  }

  gmsPick(text) {
    if (this.gmsBusy || typeof text !== 'string') return;
    const wide = needsWideFont(text);
    if (wide && !this.gmsWide) {
      if (!this.gmsRegistered) {
        this.registerFont(WIDE, wideFont());
        this.gmsRegistered = true;
      }
      const chosen = this._font;
      super.font(WIDE);
      // Placed and spaced with the chosen font's line metrics (Noto's are taller), so a
      // name sits on the same baseline and takes the same height as one in Helvetica.
      if (chosen) Object.assign(this._font, { ascender: chosen.ascender, descender: chosen.descender, lineGap: chosen.lineGap });
      this.gmsWide = true;
    } else if (!wide && this.gmsWide) {
      super.font(...(this.gmsChosen || ['Helvetica']));
      this.gmsWide = false;
    }
  }

  gmsAround(text, run) {
    if (this.gmsBusy) return run();
    this.gmsPick(text);
    this.gmsBusy = true;
    try {
      return run();
    } finally {
      this.gmsBusy = false;
    }
  }

  text(text, ...rest) {
    return this.gmsAround(text, () => super.text(text, ...rest));
  }

  widthOfString(text, ...rest) {
    return this.gmsAround(text, () => super.widthOfString(text, ...rest));
  }

  heightOfString(text, ...rest) {
    return this.gmsAround(text, () => super.heightOfString(text, ...rest));
  }
}

// For pdf-lib, which can't embed this font itself: each piece of text drawn on a page of
// its own, sized to fit, in one pdfkit PDF. pieces: [{ text, size, width? }] (width: the
// most room, shrinking to 6pt to fit). Resolves to { bytes, placed: [{ size, width,
// height, baseline }] } in the same order: page i holds piece i, its baseline `baseline`
// above the page's bottom edge.
function renderWidePieces(pieces) {
  return new Promise((resolve, reject) => {
    const doc = new PDFKit({ autoFirstPage: false, margin: 0 });
    doc.registerFont(WIDE, wideFont());
    doc.font(WIDE);
    const chunks = [];
    doc.on('data', (chunk) => chunks.push(chunk));
    doc.on('error', reject);
    const placed = pieces.map(({ text, size: start, width: room }) => {
      let size = start;
      while (room && size > 6 && doc.fontSize(size).widthOfString(text) > room) size -= 0.5;
      doc.fontSize(size);
      const width = Math.max(1, doc.widthOfString(text));
      const baseline = size * 0.3;
      const height = size * 1.4;
      doc.addPage({ size: [width, height], margin: 0 });
      doc.text(text, 0, height - baseline, { lineBreak: false, baseline: 'alphabetic' });
      return { size, width, height, baseline };
    });
    doc.on('end', () => resolve({ bytes: Buffer.concat(chunks), placed }));
    doc.end();
  });
}

module.exports = { PDFDocument, needsWideFont, renderWidePieces, WIDE_FONT };
