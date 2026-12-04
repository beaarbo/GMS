// Athlete cards for competition day: portrait cards 90 × 130 mm, four to an A4
// page at exact size, to cut out and hand to clubs.
// Each card's QR code opens the athlete's page for officials (weigh-in, bouts,
// poomsae). The code holds only a link with ids, no personal data.
const { PDFDocument } = require('./pdfFonts');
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

// The card in points (1 mm = 72 / 25.4 pt), portrait, and A4: two across and two
// down, edge to edge so one cut serves two cards, centred on the page.
const MM = 72 / 25.4;
const CARD = { width: 90 * MM, height: 130 * MM };
const A4 = { width: 595.28, height: 841.89, columns: 2, rows: 2 };
// The size drawCard's measurements are written for (a portrait ID card); other sizes scale them.
const BASE = { width: 53.98 * MM, height: 85.6 * MM };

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
  // Every measurement below is for BASE, scaled by k to this card; extra height goes to the divisions.
  const k = Math.min(width / BASE.width, height / BASE.height);
  // Everything keeps pad clear of the edges, so a slightly off cut loses nothing.
  const pad = 7 * k;
  const inner = width - pad * 2;
  const centre = (text, top, size, { bold = false, color = '#111111', lines = 1 } = {}) => {
    doc.fillColor(color).font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(size)
      .text(text, x + pad, top, { width: inner, align: 'center', height: size * 1.2 * lines, ellipsis: true, lineBreak: lines > 1 });
  };
  doc.save().dash(3, { space: 3 }).lineWidth(0.5).strokeColor('#9aa1ab').rect(x, y, width, height).stroke().restore();
  // The coloured stripe of the site's mark, red beside blue.
  doc.save().rect(x, y, width / 2, 4 * k).fill('#c62828').rect(x + width / 2, y, width / 2, 4 * k).fill('#1565c0').restore();

  centre(competition.name, y + pad + k, 6 * k, { color: '#555555' });
  const photoSize = 58 * k;
  drawPhoto(doc, photo, x + (width - photoSize) / 2, y + 19 * k, photoSize);
  centre(`${athlete.lastName} ${athlete.firstName}`, y + 81 * k, 10.5 * k, { bold: true, lines: 2 });
  // The club's icon beside its name, the pair centred.
  const iconSize = 10 * k;
  const gap = 3 * k;
  const clubTop = doc.y + 4 * k;
  doc.font('Helvetica').fontSize(7 * k);
  const clubWidth = Math.min(doc.widthOfString(athlete.club), inner - iconSize - gap);
  const clubX = x + (width - (iconSize + gap + clubWidth)) / 2;
  drawClubIcon(doc, clubIcon, athlete.clubName, clubX, clubTop - 1.5 * k, iconSize);
  doc.fillColor('#333333').font('Helvetica').fontSize(7 * k)
    .text(athlete.club, clubX + iconSize + gap, clubTop, { width: clubWidth + 1, height: 9 * k, ellipsis: true, lineBreak: false });

  // The code along the bottom, and the divisions in the space above it.
  const qrSize = 74 * k;
  const qrTop = y + height - pad - 8 * k - qrSize;
  let lineY = clubTop + 13 * k;
  doc.fontSize(6 * k).fillColor('#222222');
  athlete.lines.forEach((line) => {
    if (lineY + 8 * k > qrTop) return;
    doc.text(line, x + pad, lineY, { width: inner, align: 'center', height: 8 * k, ellipsis: true, lineBreak: false });
    lineY += 8 * k;
  });
  drawQr(doc, cardUrl(publicUrl, competition.id, athlete.fighterId), x + (width - qrSize) / 2, qrTop, qrSize);
  centre('Officials: scan at the weigh-in and court', y + height - pad - 7 * k, 5.5 * k, { color: '#555555' });
}

// photoFor(fighterId) returns that athlete's photo (JPG or PNG bytes) or null,
// and clubIconFor(clubId) the club's icon or null.
// Photos are read one card at a time, so a big club never sits in memory at once.
function writeAthleteCards(stream, { competition, athletes, publicUrl, photoFor = () => null, clubIconFor = () => null }) {
  const doc = new PDFDocument({ size: 'A4', autoFirstPage: false, margin: 0, info: { Title: `Athlete cards - ${competition.name}` } });
  doc.pipe(stream);
  const perPage = A4.columns * A4.rows;
  const left = (A4.width - A4.columns * CARD.width) / 2;
  const top = (A4.height - A4.rows * CARD.height) / 2;
  if (athletes.length === 0) {
    doc.addPage();
    doc.font('Helvetica').fontSize(12).text('No approved athletes yet.', left, top);
  }
  athletes.forEach((athlete, i) => {
    if (i % perPage === 0) doc.addPage();
    const slot = i % perPage;
    drawCard(doc, athlete, {
      x: left + (slot % A4.columns) * CARD.width,
      y: top + Math.floor(slot / A4.columns) * CARD.height,
      width: CARD.width,
      height: CARD.height,
      competition,
      publicUrl,
      photo: photoFor(athlete.fighterId),
      clubIcon: clubIconFor(athlete.clubId),
    });
  });
  doc.end();
}

module.exports = { cardAthletes, cardClubs, cardUrl, writeAthleteCards, drawQr };
