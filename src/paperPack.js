// The competition-day paper pack: everything needed to carry on with pen and paper
// if the site or the internet goes down at the venue. One PDF, printed the evening
// before: a cover with what to do, each court's running order with blank columns for
// results, every bracket and performance order, and every athlete by club.
const { PDFDocument } = require('./pdfFonts');
const { addDivisionPage } = require('./boutlistPdf');

const INK = '#16202e';
const MUTED = '#5b6474';
const RULE = '#b8bec8';
const MARGIN = 30;
const PAD = 4;
const SIZE = 8.5;

// A decided bout's result as one line: the winner, then how and the score.
function resultText(bout) {
  if (bout.noContest) return 'No contest';
  if (!bout.winner) return '';
  return [bout.winner.name, bout.walkover ? 'walkover' : bout.winType, bout.score].filter(Boolean).join(' · ');
}

// Each day's courts in running order, kyorugi and poomsae together, the way the courts
// run them: court_order says which event goes first on a court. With courts as they
// free up, kyorugi has one running order per day ("Any court"). Pure, for tests.
function runningOrders({ bouts, poomsaeItems, freeMode = false, poomsaeFirst = false, dayLabel = (day) => `Day ${day}` }) {
  const groups = new Map();
  const add = (day, court, row, part) => {
    const key = `${day}|${court}`;
    if (!groups.has(key)) groups.set(key, { day, court, dayLabel: dayLabel(day), courtLabel: court ? `Court ${court}` : 'Any court, in this order', parts: [[], []] });
    groups.get(key).parts[part].push(row);
  };
  bouts.forEach((b) => add(b.day, freeMode ? 0 : b.court || 0, {
    number: b.number, time: b.time || '', event: 'Kyorugi', division: b.title,
    blue: b.blue ? b.blue.name : b.bluePlaceholder || '', blueClub: b.blue ? b.blue.club : '',
    red: b.red ? b.red.name : b.redPlaceholder || '', redClub: b.red ? b.red.club : '',
    result: resultText(b),
  }, 0));
  poomsaeItems.forEach((i) => add(i.day, i.court || 0, i.kind === 'perform'
    ? {
      number: '', time: i.time || '', event: 'Poomsae', division: i.title,
      blue: i.name, blueClub: i.club, red: `Performs ${i.place} of ${i.of}`, redClub: '',
      result: i.disqualified ? 'Disqualified' : i.score !== null && i.score !== undefined ? `Score ${Number(i.score).toFixed(2)}` : '',
    }
    : {
      number: i.number || '', time: i.time || '', event: 'Poomsae', division: i.title,
      blue: i.blue ? i.blue.name : i.bluePlaceholder || '', blueClub: i.blue ? i.blue.club : '',
      red: i.red ? i.red.name : i.redPlaceholder || '', redClub: i.red ? i.red.club : '',
      result: resultText(i),
    }, 1));
  return [...groups.values()]
    .sort((a, b) => a.day - b.day || (a.court || 99) - (b.court || 99))
    .map((g) => {
      const [kyorugi, poomsae] = [g.parts[0].sort((a, b) => a.number - b.number), g.parts[1]];
      return { day: g.day, dayLabel: g.dayLabel, court: g.court, courtLabel: g.courtLabel, rows: poomsaeFirst ? [...poomsae, ...kyorugi] : [...kyorugi, ...poomsae] };
    });
}

// Every athlete in the drawn programme, by club, with the divisions they're in.
function athletesByClub(programme) {
  const clubs = new Map();
  const add = (side, division) => {
    if (!side || !side.name) return;
    const club = side.club || 'No club';
    if (!clubs.has(club)) clubs.set(club, new Map());
    const athletes = clubs.get(club);
    if (!athletes.has(side.name)) athletes.set(side.name, new Set());
    athletes.get(side.name).add(division);
  };
  programme.forEach((part) => {
    if (part.performers) part.performers.forEach((p) => add(p, part.title));
    (part.bouts || []).forEach((b) => {
      add(b.blue, part.title);
      add(b.red, part.title);
    });
  });
  return [...clubs.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, athletes]) => ({
      name,
      athletes: [...athletes.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([athlete, divisions]) => ({ name: athlete, divisions: [...divisions] })),
    }));
}

// A table that carries on over pages, repeating its header row.
function drawTable(doc, { columns, rows, top, heading }) {
  const bottom = doc.page.height - MARGIN;
  const width = columns.reduce((n, c) => n + c.width, 0);
  const header = (y) => {
    let x = MARGIN;
    doc.font('Helvetica-Bold').fontSize(SIZE).fillColor(INK);
    columns.forEach((c) => {
      doc.text(c.label, x + PAD, y + PAD, { width: c.width - PAD * 2, lineBreak: false });
      x += c.width;
    });
    const end = y + doc.currentLineHeight() + PAD * 2;
    doc.moveTo(MARGIN, end).lineTo(MARGIN + width, end).lineWidth(1).strokeColor(INK).stroke();
    return end;
  };
  let y = header(top);
  rows.forEach((row) => {
    doc.font('Helvetica').fontSize(SIZE);
    const height = Math.max(22, ...columns.map((c) => doc.heightOfString(String(row[c.key] ?? ''), { width: c.width - PAD * 2 }) + PAD * 2));
    if (y + height > bottom) {
      doc.addPage({ size: 'A4', layout: 'landscape', margin: MARGIN });
      doc.font('Helvetica-Bold').fontSize(11).fillColor(INK).text(`${heading} (continued)`, MARGIN, MARGIN);
      y = header(doc.y + 4);
    }
    let x = MARGIN;
    columns.forEach((c) => {
      doc.font(c.bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(SIZE).fillColor(c.muted ? MUTED : INK)
        .text(String(row[c.key] ?? ''), x + PAD, y + PAD, { width: c.width - PAD * 2 });
      if (c.box) doc.rect(x + 2, y + 2, c.width - 4, height - 4).lineWidth(0.5).strokeColor(RULE).stroke();
      x += c.width;
    });
    y += height;
    doc.moveTo(MARGIN, y).lineTo(MARGIN + width, y).lineWidth(0.5).strokeColor(RULE).stroke();
  });
}

const ORDER_COLUMNS = [
  { label: 'No.', key: 'number', width: 32, bold: true },
  { label: 'Time', key: 'time', width: 38 },
  { label: 'Division', key: 'division', width: 170, muted: true },
  { label: 'Blue / athlete', key: 'blueText', width: 140 },
  { label: 'Red', key: 'redText', width: 140 },
  { label: 'Winner / score (write in)', key: 'result', width: 155, box: true },
  { label: 'Notes', key: 'notes', width: 106, box: true },
];

function writePaperPack(stream, { competition, dateLabel, printedAt, orders, programme, clubs }) {
  const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margin: MARGIN, autoFirstPage: false, info: { Title: `Paper pack - ${competition.name}` } });
  doc.pipe(stream);

  // Cover: what this is and what to do with it.
  doc.addPage({ size: 'A4', layout: 'portrait', margin: 50 });
  doc.fillColor(INK).font('Helvetica-Bold').fontSize(22).text('Competition-day paper pack');
  doc.moveDown(0.3).font('Helvetica-Bold').fontSize(14).text(competition.name);
  doc.font('Helvetica').fontSize(11).fillColor(MUTED).text(`${competition.venue}, ${dateLabel}`).text(`Printed ${printedAt}. Results after this time are not on it.`);
  doc.moveDown(1.2).fillColor(INK).font('Helvetica-Bold').fontSize(13).text('If the site or the internet goes down');
  doc.font('Helvetica').fontSize(11).list([
    'Keep running each court from its running order below, in the same order.',
    'Write each winner (and how they won and the score) in the boxes, or the poomsae score beside each athlete.',
    'Fill the winner into the next bout on the bracket pages, so everyone knows who fights next.',
    'Call athletes by bout number and name; the athletes by club pages help find who is from where.',
    'When the site is back, enter the written results on the Results page, oldest first. Keep these sheets until every result is in.',
  ], { bulletRadius: 2, paragraphGap: 4 });
  doc.moveDown(1.2).font('Helvetica-Bold').fontSize(13).text('In this pack');
  const boutCount = orders.reduce((n, o) => n + o.rows.length, 0);
  doc.font('Helvetica').fontSize(11).list([
    `Running orders: ${orders.length} court${orders.length === 1 ? '' : 's'} by day, ${boutCount} bouts and performances`,
    `Brackets and performance orders: ${programme.length} page${programme.length === 1 ? '' : 's'}`,
    `Athletes by club: ${clubs.length} club${clubs.length === 1 ? '' : 's'}`,
  ], { bulletRadius: 2, paragraphGap: 4 });
  if (orders.length === 0) doc.moveDown().fillColor(MUTED).text('Nothing is drawn or scheduled yet: print the pack again once the bout list is drawn.');

  // One running order per court per day, each starting on its own page.
  orders.forEach((order) => {
    doc.addPage({ size: 'A4', layout: 'landscape', margin: MARGIN });
    const heading = `${order.courtLabel} · Day ${order.dayLabel}`;
    doc.fillColor(INK).font('Helvetica-Bold').fontSize(14).text(heading, MARGIN, MARGIN);
    doc.font('Helvetica').fontSize(9).fillColor(MUTED).text(`${competition.name} · running order, printed ${printedAt}`);
    const rows = order.rows.map((r) => ({
      ...r,
      blueText: r.blueClub ? `${r.blue}\n${r.blueClub}` : r.blue,
      redText: r.redClub ? `${r.red}\n${r.redClub}` : r.red,
      division: `${r.event}: ${r.division}`,
    }));
    drawTable(doc, { columns: ORDER_COLUMNS, rows, top: doc.y + 8, heading });
  });

  programme.forEach((division) => addDivisionPage(doc, { competition, dateLabel }, division));

  if (clubs.length) {
    doc.addPage({ size: 'A4', layout: 'landscape', margin: MARGIN });
    doc.fillColor(INK).font('Helvetica-Bold').fontSize(14).text('Athletes by club', MARGIN, MARGIN);
    const rows = clubs.flatMap((club) => club.athletes.map((a, i) => ({ club: i === 0 ? club.name : '', name: a.name, divisions: a.divisions.join('\n') })));
    drawTable(doc, {
      columns: [
        { label: 'Club', key: 'club', width: 190, bold: true },
        { label: 'Athlete', key: 'name', width: 180 },
        { label: 'Divisions', key: 'divisions', width: 411, muted: true },
      ],
      rows,
      top: doc.y + 8,
      heading: 'Athletes by club',
    });
  }
  doc.end();
}

module.exports = { writePaperPack, runningOrders, athletesByClub, resultText };
