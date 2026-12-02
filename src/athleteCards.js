// Athlete cards for competition day: one card per page at CR80 size (85.6 × 53.98 mm,
// an ID card), for a card printer or to print and cut out. Each card's QR code opens the athlete's page for officials (weigh-in,
// bouts, poomsae). The code holds only a link with ids, no personal data.
const PDFDocument = require('pdfkit');
const QRCode = require('qrcode');
const { GENDERS } = require('./divisions');
const { poomsaeDivisionTitle } = require('./poomsae');
const { REGISTRATION_SELECT } = require('./services');
const { clubInitials } = require('./documents');

// Everyone with an approved, not withdrawn kyorugi registration or an approved
// poomsae entry, by club then name. clubId limits it to one club.
function cardAthletes(db, competition, { clubId = null } = {}) {
  const athletes = new Map();
  const add = (fighter, line) => {
    if (!athletes.has(fighter.fighter_id)) {
      // The club as the bout list shows it, its country code first.
      const club = fighter.club_country ? `${fighter.club_country} · ${fighter.club_name}` : fighter.club_name;
      athletes.set(fighter.fighter_id, { fighterId: fighter.fighter_id, firstName: fighter.first_name, lastName: fighter.last_name, club, clubId: fighter.club_id, clubName: fighter.club_name, lines: [] });
    }
    athletes.get(fighter.fighter_id).lines.push(line);
  };
  db.prepare(`${REGISTRATION_SELECT} WHERE r.competition_id = ? AND r.status = 'approved' AND r.withdrawn_at IS NULL ${clubId ? 'AND r.club_id = ?' : ''}`)
    .all(...[competition.id, clubId].filter(Boolean))
    .forEach((r) => add(r, `Kyorugi: ${r.age_group} · ${GENDERS[r.gender]} · ${r.belt_group} · ${r.weight_class}`));
  db.prepare(
    `SELECT m.fighter_id, f.first_name, f.last_name, e.club_id, c.name AS club_name, c.country AS club_country, e.event, e.gender, a.name AS age_group, b.name AS belt_group
     FROM poomsae_entries e
     JOIN poomsae_members m ON m.entry_id = e.id
     JOIN fighters f ON f.id = m.fighter_id
     JOIN clubs c ON c.id = e.club_id
     JOIN poomsae_age_groups a ON a.id = e.age_group_id
     JOIN belt_groups b ON b.id = e.belt_group_id
     WHERE e.competition_id = ? AND e.status = 'approved' ${clubId ? 'AND e.club_id = ?' : ''}
     ORDER BY e.id`
  )
    .all(...[competition.id, clubId].filter(Boolean))
    .forEach((p) => add(p, `Poomsae: ${poomsaeDivisionTitle(p)}`));
  return [...athletes.values()].sort((a, b) => a.club.localeCompare(b.club) || a.lastName.localeCompare(b.lastName) || a.firstName.localeCompare(b.firstName));
}

// Clubs with at least one approved athlete, in either event: the choices for printing one club's cards.
function cardClubs(db, competitionId) {
  return db.prepare(
    `SELECT c.id, c.name FROM clubs c
     WHERE c.id IN (SELECT club_id FROM registrations WHERE competition_id = ? AND status = 'approved' AND withdrawn_at IS NULL)
        OR c.id IN (SELECT club_id FROM poomsae_entries WHERE competition_id = ? AND status = 'approved')
     ORDER BY c.name`
  ).all(competitionId, competitionId);
}

// The officials' page a card's code opens.
function cardUrl(publicUrl, competitionId, fighterId) {
  return `${publicUrl}/admin/competitions/${competitionId}/athletes/${fighterId}`;
}

// Draws a QR code as filled squares, so it stays sharp when printed.
function drawQr(doc, text, x, y, size) {
  const { modules } = QRCode.create(text, { errorCorrectionLevel: 'M' });
  const quiet = 2;
  const cell = size / (modules.size + quiet * 2);
  doc.save().fillColor('#000000');
  for (let row = 0; row < modules.size; row += 1) {
    for (let col = 0; col < modules.size; col += 1) {
      if (modules.get(row, col)) doc.rect(x + (col + quiet) * cell, y + (row + quiet) * cell, cell, cell);
    }
  }
  doc.fill().restore();
}

// CR80 in points (1 mm = 72 / 25.4 pt), landscape.
const CR80 = [(85.6 * 72) / 25.4, (53.98 * 72) / 25.4];

// The athlete's photo in a circle, or a plain person shape when there's none (or it can't be read).
function drawPhoto(doc, photo, x, y, size) {
  const r = size / 2;
  if (photo) {
    try {
      doc.save().circle(x + r, y + r, r).clip();
      doc.image(photo, x, y, { cover: [size, size], align: 'center', valign: 'center' });
      doc.restore();
      doc.save().lineWidth(0.5).strokeColor('#c9ced6').circle(x + r, y + r, r).stroke().restore();
      return;
    } catch (error) {
      doc.restore();
    }
  }
  const u = size / 24;
  doc.save().circle(x + r, y + r, r).clip();
  doc.rect(x, y, size, size).fill('#eceef3');
  doc.fillColor('#9aa1ab').circle(x + 12 * u, y + 9 * u, 4.2 * u).fill();
  doc.ellipse(x + 12 * u, y + 22 * u, 8.5 * u, 8.2 * u).fill();
  doc.restore();
}

// The club's icon in a small circle, or its initials when it has none (or the
// icon is a type pdfkit can't draw, which is anything but JPG and PNG).
function drawClubIcon(doc, icon, name, x, y, size) {
  const r = size / 2;
  if (icon) {
    try {
      doc.save().circle(x + r, y + r, r).clip();
      doc.image(icon, x, y, { cover: [size, size], align: 'center', valign: 'center' });
      doc.restore();
      return;
    } catch (error) {
      doc.restore();
    }
  }
  doc.save().circle(x + r, y + r, r).fill('#eff4ff');
  doc.fillColor('#1e40af').font('Helvetica-Bold').fontSize(size * 0.42)
    .text(clubInitials(name), x, y + size * 0.3, { width: size, align: 'center', lineBreak: false });
  doc.restore();
}

function drawCard(doc, athlete, { x, y, width, height, competition, publicUrl, photo, clubIcon }) {
  // Sized for CR80; card printers may not reach the very edge, so everything keeps pad clear.
  const pad = 8;
  const qrSize = 92;
  const photoSize = 70;
  // The coloured stripe of the site's mark, red over blue.
  doc.save().rect(x, y, width / 2, 4).fill('#c62828').rect(x + width / 2, y, width / 2, 4).fill('#1565c0').restore();

  const textWidth = width - qrSize - pad * 3;
  doc.fillColor('#555555').font('Helvetica').fontSize(6.5)
    .text(competition.name, x + pad, y + pad + 1, { width: textWidth, height: 9, ellipsis: true, lineBreak: false });
  // The name across the top, then the photo with the club beside it.
  doc.fillColor('#111111').font('Helvetica-Bold').fontSize(14)
    .text(`${athlete.lastName} ${athlete.firstName}`, x + pad, y + pad + 11, { width: textWidth, height: 17, ellipsis: true, lineBreak: false });
  const photoY = y + pad + 33;
  drawPhoto(doc, photo, x + pad, photoY, photoSize);
  const clubX = x + pad + photoSize + 6;
  const iconSize = 16;
  drawClubIcon(doc, clubIcon, athlete.clubName, clubX, photoY + 2, iconSize);
  doc.fillColor('#333333').font('Helvetica').fontSize(8)
    .text(athlete.club, clubX, photoY + iconSize + 6, { width: x + pad + textWidth - clubX, height: 44, ellipsis: true });
  // Divisions under the photo, as many as fit above the bottom edge.
  let lineY = photoY + photoSize + 6;
  doc.fontSize(7.5).fillColor('#222222');
  athlete.lines.forEach((line) => {
    if (lineY + 9 > y + height - pad) return;
    doc.text(line, x + pad, lineY, { width: width - pad * 2, height: 9, ellipsis: true, lineBreak: false });
    lineY += 10;
  });

  drawQr(doc, cardUrl(publicUrl, competition.id, athlete.fighterId), x + width - qrSize - pad, y + pad + 2, qrSize);
  doc.fillColor('#555555').font('Helvetica').fontSize(6)
    .text('Officials: scan at the weigh-in and court', x + width - qrSize - pad, y + pad + qrSize + 3, { width: qrSize, align: 'center' });
}

// photoFor(fighterId) returns that athlete's photo (JPG or PNG bytes) or null,
// and clubIconFor(clubId) the club's icon or null.
// Photos are read one card at a time, so a big club never sits in memory at once.
function writeAthleteCards(stream, { competition, athletes, publicUrl, photoFor = () => null, clubIconFor = () => null }) {
  const doc = new PDFDocument({ size: CR80, autoFirstPage: false, margin: 0, info: { Title: `Athlete cards - ${competition.name}` } });
  doc.pipe(stream);
  const [width, height] = CR80;
  if (athletes.length === 0) {
    doc.addPage();
    doc.font('Helvetica').fontSize(9).text('No approved athletes yet.', 10, 10);
  }
  athletes.forEach((athlete) => {
    doc.addPage();
    drawCard(doc, athlete, {
      x: 0,
      y: 0,
      width,
      height,
      competition,
      publicUrl,
      photo: photoFor(athlete.fighterId),
      clubIcon: clubIconFor(athlete.clubId),
    });
  });
  doc.end();
}

module.exports = { cardAthletes, cardClubs, cardUrl, writeAthleteCards, drawQr };
