// The TA sheet: the officials' scoring sheet for one kyorugi bout, printed at the
// weigh-in desk once both athletes have made weight and passed inspection. The
// organiser's own form (assets/ta-sheet.pdf, A4) is the template; this writes the
// bout's details into its blanks and leaves the rest for the officials by hand.
// The NOC box shows the athlete's club, with its country code in brackets.
// Hit Level and PSS Size come from the bout's weight class (Setup › Age and weight classes); blank stays blank.
const fs = require('fs');
const path = require('path');
const { PDFDocument, StandardFonts, rgb } = require('pdf-lib');
const { needsWideFont, renderWidePieces } = require('./pdfFonts');
const QRCode = require('qrcode');

const TEMPLATE = path.join(__dirname, '..', 'assets', 'ta-sheet.pdf');
const INK = rgb(0.05, 0.05, 0.1);

// Where each blank is on the form, in PDF points from the bottom-left (measured from
// the template's own label positions).
// The names and clubs sit centred in the NAME and NOC rows' value cells (CHUNG 102-293,
// HONG 357-544).
const SPOTS = {
  event: { centre: 297.6, y: 760, size: 14, cover: { x: 258, y: 755, width: 80, height: 17 } },
  date: { x: 86, y: 724, size: 12, width: 128 },
  day: { x: 262, y: 724, size: 12, width: 115 },
  court: { x: 432, y: 724, size: 12, width: 108 },
  match: { x: 112, y: 695, size: 12, width: 100 },
  weight: { right: 362, y: 695, size: 12 },
  division: { x: 223, y: 681, size: 9, width: 155 },
  // The value cells after "Hit Level:" (to about 462) and "PSS Size:" (to about 546).
  hitLevel: { x: 431, y: 695, size: 12, width: 30 },
  pssSize: { x: 509, y: 695, size: 12, width: 36 },
  blue: { centre: 197.5, y: 625, size: 11, width: 181 },
  red: { centre: 450.5, y: 625, size: 11, width: 177 },
  blueNoc: { centre: 197.5, y: 602, size: 10, width: 181 },
  redNoc: { centre: 450.5, y: 602, size: 10, width: 177 },
};

// The form's WT logo, the template's only picture (88.7 x 47.2 pt at 53.85, 752.14), with a
// point to spare on each side. Nothing else on the form is drawn there.
const LOGO_COVER = { x: 52.5, y: 751, width: 91.5, height: 50 };

// The standard PDF fonts only draw Western European letters: accents that don't fit
// are dropped (é stays, other marks go), and anything else becomes "?". Text in other
// scripts (Chinese, Japanese, Korean...) doesn't come here: writeTaSheets draws it in
// Noto Sans CJK (pdfFonts.js). This is left for the document title.
function printable(text) {
  return [...String(text ?? '')]
    .map((ch) => (ch.charCodeAt(0) <= 0xff ? ch : ch.normalize('NFD').replace(/[̀-ͯ]/g, '')))
    .map((ch) => (ch.length === 1 && ch.charCodeAt(0) <= 0xff ? ch : '?'))
    .join('');
}

const dateText = (date) => (date
  ? new Date(`${date}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })
  : '');

// Where text starts at a spot, by how the spot aligns it.
const startX = (spot, width) => (spot.centre !== undefined ? spot.centre - width / 2 : spot.right !== undefined ? spot.right - width : spot.x);

// Writes text at a spot, shrinking it (to 6pt at least) until it fits the blank.
function writeText(page, font, text, spot) {
  const value = printable(text);
  if (!value) return;
  let size = spot.size;
  while (spot.width && size > 6 && font.widthOfTextAtSize(value, size) > spot.width) size -= 0.5;
  const width = font.widthOfTextAtSize(value, size);
  page.drawText(value, { x: startX(spot, width), y: spot.y, size, font, color: INK });
}

// The bout's QR code in the corner where the WT logo was: scanning it on a mat page
// loads the bout onto that court, and a phone camera opens the bout's page.
function drawQr(page, text, { x, y, height }) {
  const { modules } = QRCode.create(text, { errorCorrectionLevel: 'M' });
  const cell = height / (modules.size + 2);
  for (let row = 0; row < modules.size; row += 1) {
    for (let col = 0; col < modules.size; col += 1) {
      if (modules.get(row, col)) page.drawRectangle({ x: x + (col + 1) * cell, y: y + height - (row + 2) * cell, width: cell, height: cell, color: INK });
    }
  }
}

// One page per bout (see taSheetBouts in services.js for the fields). publicUrl makes
// each sheet's QR code. Returns the PDF's bytes.
async function writeTaSheets(competition, bouts, { publicUrl = '' } = {}) {
  const template = await PDFDocument.load(fs.readFileSync(TEMPLATE));
  const pdf = await PDFDocument.create();
  pdf.setTitle(`TA sheets: ${printable(competition.name)}`);
  const regular = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  // Text is written once every page is made, so text needing the wide font can be drawn
  // in one go: each such piece is a small page from pdfkit, placed on its spot.
  const writes = [];
  const put = (page, font, text, spot) => writes.push({ page, font, text: String(text ?? ''), spot });
  for (const bout of bouts) {
    const [page] = await pdf.copyPages(template, [0]);
    pdf.addPage(page);
    // The organiser's sheets carry no WT logo: the form's own (top left) is painted over.
    page.drawRectangle({ ...LOGO_COVER, color: rgb(1, 1, 1) });
    // The form's "(Event Name)" placeholder gives way to the competition's name.
    page.drawRectangle({ ...SPOTS.event.cover, color: rgb(1, 1, 1) });
    put(page, bold, competition.name, SPOTS.event);
    put(page, regular, dateText(bout.date), SPOTS.date);
    put(page, regular, String(bout.day), SPOTS.day);
    // With courts as they free up the court is written in by hand once the bout is loaded.
    if (bout.court) put(page, regular, String(bout.court), SPOTS.court);
    drawQr(page, `${publicUrl}/admin/competitions/${competition.id}/mat/bout/${bout.id}`, LOGO_COVER);
    put(page, bold, String(bout.bout_number), SPOTS.match);
    put(page, bold, String(bout.weight_class).replace(/\s*kg$/i, ''), SPOTS.weight);
    put(page, regular, bout.division, SPOTS.division);
    if (bout.hit_level) put(page, bold, String(bout.hit_level), SPOTS.hitLevel);
    if (bout.pss_size) put(page, bold, String(bout.pss_size), SPOTS.pssSize);
    put(page, bold, bout.blue, SPOTS.blue);
    put(page, bold, bout.red, SPOTS.red);
    put(page, regular, bout.blueNoc, SPOTS.blueNoc);
    put(page, regular, bout.redNoc, SPOTS.redNoc);
  }
  const wide = writes.filter((w) => needsWideFont(w.text));
  if (wide.length > 0) {
    const { bytes, placed } = await renderWidePieces(wide.map((w) => ({ text: w.text, size: w.spot.size, width: w.spot.width })));
    const pieces = await pdf.embedPdf(bytes, wide.map((w, i) => i));
    wide.forEach((w, i) => {
      const { width, height, baseline } = placed[i];
      w.page.drawPage(pieces[i], { x: startX(w.spot, width), y: w.spot.y - baseline, width, height });
    });
  }
  writes.filter((w) => !needsWideFont(w.text)).forEach((w) => writeText(w.page, w.font, w.text, w.spot));
  return pdf.save();
}

module.exports = { writeTaSheets, printable };
