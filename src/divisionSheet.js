// The poomsae division sheet, for courts that take the next division as they free up:
// one A4 page per performance list or bracket, with the division, its two drawn
// poomsae, the performers in order (or the bracket's bouts) and a QR code that loads
// the whole division onto the court whose mat scans it.
const { PDFDocument } = require('./pdfFonts');
const { drawQr } = require('./athleteCards');

const INK = '#16202e';

// unit: one of poomsaeUnits (services.js). url: what the QR code opens.
function writeDivisionSheet(stream, { competition, unit, url, dateLabel }) {
  const doc = new PDFDocument({ size: 'A4', margin: 48, info: { Title: `${unit.title}: division sheet` } });
  doc.pipe(stream);
  const qr = 120;
  drawQr(doc, url, doc.page.width - 48 - qr, 40, qr);
  doc.fillColor(INK).font('Helvetica-Bold').fontSize(14).text(competition.name, 48, 48, { width: 330 });
  doc.font('Helvetica').fontSize(10).text(`${competition.venue}, ${dateLabel}`, { width: 330 });
  doc.moveDown(1).font('Helvetica-Bold').fontSize(18).text(`POOMSAE ${unit.title.toUpperCase()}`, { width: 330 });
  doc.font('Helvetica').fontSize(12).text(`${unit.stage === 'list' ? 'Performance list' : 'Bracket'} · Day ${unit.day || '-'} · Court: ________`, { width: 330 });
  if (unit.poomsae) doc.font('Helvetica-Bold').text(`Poomsae: ${unit.poomsae.join(' · ')}`, { width: 330 });
  doc.font('Helvetica').fontSize(9).fillColor('#555555').text('Scan the QR code on the court\'s mat page to load this division there.', { width: 330 });

  doc.fillColor(INK).fontSize(12);
  let y = Math.max(doc.y + 20, 40 + qr + 20);
  const row = (cells, bold = false) => {
    doc.font(bold ? 'Helvetica-Bold' : 'Helvetica');
    cells.forEach(([text, x, width]) => doc.text(String(text ?? ''), x, y, { width, lineBreak: false, ellipsis: true }));
    y += 22;
    doc.moveTo(48, y - 6).lineTo(doc.page.width - 48, y - 6).strokeColor('#cccccc').lineWidth(0.5).stroke();
  };
  if (unit.stage === 'list') {
    row([['#', 48, 30], ['Time', 80, 50], ['Athlete', 135, 230], ['Club', 370, 177]], true);
    unit.order.forEach((e) => row([[e.perform_order, 48, 30], [e.perform_time || '', 80, 50], [e.names, 135, 230], [e.club_label || e.club_name, 370, 177]]));
  } else {
    row([['Bout', 48, 40], ['Time', 92, 50], ['Blue', 146, 200], ['Red', 350, 197]], true);
    unit.bouts.forEach((b) => row([[b.number, 48, 40], [b.time || '', 92, 50], [b.blue ? b.blue.name : b.bluePlaceholder, 146, 200], [b.red ? b.red.name : b.redPlaceholder, 350, 197]]));
  }
  doc.end();
}

module.exports = { writeDivisionSheet };
