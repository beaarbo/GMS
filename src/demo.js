// A ready-to-show demo competition for the live site: twenty clubs with a coach
// each, 300 athletes, and a competition with kyorugi and poomsae that is
// closed, drawn, given its poomsae and published, with no results yet, so results,
// screens and bout calling can be shown live. Everything it makes is listed in
// site_settings.demo_data, so removeDemoData deletes exactly that and nothing else.
// Coach emails use the reserved .invalid domain, so no email reaches a real person.
const crypto = require('crypto');
const zlib = require('zlib');
const {
  createCompetition, createClub, createCoachAccount, applyToClub, approveApplication, enterFighter, enterPoomsae,
  loadDivisionSetup, saveFighterDocument, saveCompetitionLogo, saveClubIcon, generateBoutList, savePoomsaeDivision,
  drawPoomsaeBracket, generatePoomsaeOrder, drawDivisionPoomsae, deleteCompetition, listPoomsaeEntries,
} = require('./services');
const { divisionOptions, findWeightClass } = require('./divisions');

const KEY = 'demo_data';
const DAY = 86400000;

// A small PNG made with zlib alone (RGBA, no filter), for the logo and club badges.
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buffer) {
  let c = 0xffffffff;
  for (const byte of buffer) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}
function png(size, colourAt) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8; // bit depth
  header[9] = 6; // RGBA
  const rows = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) colourAt(x, y).forEach((v, i) => { rows[y * (size * 4 + 1) + 1 + x * 4 + i] = v; });
  }
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', header), chunk('IDAT', zlib.deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}
const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
// A disc: red over blue across the diagonal (the site's mark), or one colour with a white ring.
function badge(size, top, bottom = top) {
  const r = size / 2;
  return png(size, (x, y) => {
    const d = Math.hypot(x + 0.5 - r, y + 0.5 - r);
    if (d > r - 1) return [0, 0, 0, 0];
    if (d > r * 0.8 && d < r * 0.88) return [250, 250, 248, 255];
    return [...hex(x + y < size ? top : bottom), 255];
  });
}

// A badge colour for each club, spread round the colour wheel (HSL with 60% saturation, 42% lightness).
function hueHex(hue) {
  const k = (n) => (n + hue / 30) % 12;
  const a = 0.6 * Math.min(0.42, 0.58);
  const f = (n) => Math.round(255 * (0.42 - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1))));
  return `#${[0, 8, 4].map((n) => f(n).toString(16).padStart(2, '0')).join('')}`;
}

// Twenty clubs. Athletes' names are made from each club's first names and surnames
// (every first name with every surname gives 16 different names per gender).
const CLUBS = [
  ['lioncity', 'Lion City Taekwondo', 'SGP', 'Ethan Ryan Aaron Marcus', 'Chloe Megan Sophia Hannah', 'Tan Lim Ng Teo'],
  ['harimau', 'Harimau Taekwondo Club', 'MAS', 'Aiman Haziq Danial Irfan', 'Aisyah Hajar Farah Balqis', 'Rahman Ismail Yusof Azman'],
  ['garuda', 'Garuda Taekwondo', 'INA', 'Budi Rizky Agus Fajar', 'Putri Dewi Sari Ayu', 'Santoso Pratama Wijaya Lestari'],
  ['siam', 'Siam Tigers Taekwondo', 'THA', 'Somchai Anan Krit Narong', 'Ploy Nattaya Siriporn Kanya', 'Srisuk Chaiyaphum Wongsa Boonmee'],
  ['manila', 'Manila Eagles Taekwondo', 'PHI', 'Miguel Paolo Carlo Joshua', 'Angela Bea Patricia Kristine', 'Reyes Santos Cruz Garcia'],
  ['saigon', 'Saigon Dragons', 'VIE', 'Minh Duc Huy Khang', 'Linh Thao Mai Ngoc', 'Nguyen Tran Le Pham'],
  ['hanbit', 'Hanbit Dojang', 'KOR', 'Minjun Seojun Jiho Hyunwoo', 'Seoyeon Jiwoo Minseo Yuna', 'Kim Lee Park Choi'],
  ['sakura', 'Sakura Taekwondo', 'JPN', 'Haruto Sota Ren Yuto', 'Yui Hina Aoi Mio', 'Sato Suzuki Takahashi Tanaka'],
  ['formosa', 'Formosa Taekwondo', 'TPE', 'Chen-Wei Yu-Ting Po-Han Chia-Hao', 'Yi-Chen Hsin-Yi Pei-Shan Ya-Ting', 'Chen Lin Huang Chang'],
  ['harbour', 'Victoria Harbour Taekwondo', 'HKG', 'Jason Kelvin Ivan Derek', 'Cherry Karen Winnie Fiona', 'Chan Wong Leung Cheung'],
  ['greatwall', 'Great Wall Taekwondo', 'CHN', 'Hao Jun Lei Tao', 'Mei Xin Yan Ling', 'Wang Zhang Liu Zhao'],
  ['southerncross', 'Southern Cross Taekwondo', 'AUS', 'Jack Oliver Noah Liam', 'Olivia Charlotte Mia Ava', 'Smith Jones Brown Wilson'],
  ['bengal', 'Bengal Taekwondo Academy', 'IND', 'Arjun Rohan Vikram Aditya', 'Priya Ananya Kavya Divya', 'Sharma Patel Singh Kumar'],
  ['borneo', 'Borneo Taekwondo', 'BRU', 'Hakim Amir Syafiq Rafiq', 'Nadia Aqilah Hani Syazwani', 'Abdullah Hassan Salleh Bakar'],
  ['angkor', 'Angkor Taekwondo', 'CAM', 'Dara Vuthy Sokha Rithy', 'Sreymom Bopha Chanthy Sophea', 'Sok Chan Kim Heng'],
  ['mekong', 'Mekong Taekwondo', 'LAO', 'Somsak Khamla Vilay Bounmy', 'Noy Phet Malai Douangta', 'Phommasack Keomany Sisavath Vongsa'],
  ['lanka', 'Lanka Taekwondo', 'SRI', 'Kasun Nuwan Dinesh Chamara', 'Nimali Sanduni Dilini Tharushi', 'Perera Silva Fernando Jayasuriya'],
  ['steppe', 'Steppe Taekwondo', 'KAZ', 'Nursultan Arman Daniyar Yerlan', 'Aruzhan Dana Madina Aigerim', 'Akhmetov Nurlanov Seitkali Bekov'],
  ['maple', 'Maple Leaf Taekwondo', 'CAN', 'Ethan Logan Owen Nathan', 'Emma Sophie Abigail Zoe', 'Martin Tremblay Roy Campbell'],
  ['iberia', 'Iberia Taekwondo', 'ESP', 'Pablo Javier Diego Alvaro', 'Lucia Carmen Elena Paula', 'Garcia Martinez Lopez Sanchez'],
].map(([slug, name, country, M, F, last], i) => ({
  name, country, email: `${slug}.coach@demo.invalid`, colour: hueHex(i * 18),
  M: M.split(' '), F: F.split(' '), last: last.split(' '), coach: `Coach ${last.split(' ')[0]}`,
}));

// The athlete a club enters n-th of a gender: every (first name, surname) pair once.
function athleteName(club, gender, n) {
  const firsts = club[gender];
  if (n >= firsts.length * club.last.length) throw new Error(`${club.name} has run out of ${gender} names.`);
  return [firsts[n % firsts.length], club.last[(n + Math.floor(n / firsts.length)) % club.last.length]];
}

// Who fights, 300 athletes in all: gender, age at the event, belt (4 Blue, 5 Red, 6 Poom, 7 Black),
// a weight (the same weight puts them in the same division) and how many. poomsae:
// these athletes also enter individual poomsae; 'bracket' makes that a head-to-head division.
const COHORTS = [
  // Kids
  ['M', 9, 4, 27, 8, 'list'], ['M', 9, 4, 33, 6], ['M', 10, 5, 37, 5], ['F', 9, 4, 25, 6], ['F', 10, 4, 29, 7], ['F', 10, 5, 35, 4],
  // Cadets
  ['M', 13, 4, 40, 8], ['M', 13, 5, 44, 14, 'list'], ['M', 13, 5, 52, 7], ['M', 13, 6, 48, 6], ['M', 13, 6, 60, 5],
  ['F', 13, 4, 36, 7], ['F', 13, 5, 43, 9], ['F', 13, 5, 50, 5], ['F', 13, 6, 46, 6],
  // Juniors
  ['M', 16, 5, 50, 6], ['M', 16, 5, 58, 8], ['M', 16, 7, 55, 10], ['M', 16, 7, 62, 12], ['M', 16, 7, 67, 9], ['M', 16, 7, 80, 4],
  ['F', 16, 5, 48, 6], ['F', 16, 7, 45, 8, 'bracket'], ['F', 16, 7, 51, 10], ['F', 16, 7, 58, 7],
  // Seniors
  ['M', 22, 7, 53, 9], ['M', 22, 7, 57, 16], ['M', 22, 7, 62, 16], ['M', 22, 7, 67, 12], ['M', 22, 7, 73, 10, 'list'], ['M', 22, 7, 85, 6], ['M', 22, 5, 70, 5],
  ['F', 22, 7, 48, 13], ['F', 22, 7, 52, 10, 'list'], ['F', 22, 7, 56, 9], ['F', 22, 7, 61, 7], ['F', 22, 5, 55, 4],
].map(([gender, age, belt, weight, count, poomsae]) => ({ gender, age, belt, weights: Array(count).fill(weight), poomsae }));

// A placeholder the entries need while the demo is built, replaced by giveSampleCards afterwards.
const DOCUMENT = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

// A readable sample card for a made-up athlete: a small PDF grading card or black belt
// certificate with their name, birth date and belt, marked as a sample. Each is a different
// file, so Check cards shows something to compare and doesn't flag them as the same card.
function sampleCard(fighter) {
  const { PDFDocument } = require('./pdfFonts');
  const { documentLabel, documentTypeFor } = require('./documents');
  const { beltName } = require('./divisions');
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A6', layout: 'landscape', margin: 24, info: { Title: 'Sample card (demo data)' } });
    const chunks = [];
    doc.on('data', (chunk) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    const width = doc.page.width - 48;
    doc.rect(12, 12, doc.page.width - 24, doc.page.height - 24).lineWidth(2).stroke('#1f2a44');
    doc.fillColor('#1f2a44').font('Helvetica-Bold').fontSize(16).text(documentLabel(documentTypeFor(fighter.belt_rank)).toUpperCase(), 24, 30, { width, align: 'center' });
    doc.font('Helvetica').fontSize(8).fillColor('#a12020').text('SAMPLE FOR DEMONSTRATION ONLY: NOT A REAL CERTIFICATE', { width, align: 'center' });
    doc.moveDown(1.2).fillColor('#1f2a44');
    [['Name', `${fighter.first_name} ${fighter.last_name}`], ['Year of birth', String(fighter.date_of_birth).slice(0, 4)], ['Belt', beltName(fighter.belt_rank)], ['Number', `DEMO-${String(fighter.id).padStart(5, '0')}`]]
      .forEach(([label, value]) => {
        doc.font('Helvetica').fontSize(9).text(label, 40, doc.y, { continued: true, width }).font('Helvetica-Bold').fontSize(12).text(`   ${value}`);
        doc.moveDown(0.4);
      });
    doc.end();
  });
}

// Gives each of these athletes their own sample card. An athlete with an approved entry
// has it marked checked, as an admin would have checked it to approve them.
async function giveSampleCards(db, fighterIds) {
  const { saveFighterDocument, markCardChecked, hasApprovedRegistration } = require('./services');
  for (const id of fighterIds) {
    const fighter = db.prepare('SELECT * FROM fighters WHERE id = ?').get(id);
    saveFighterDocument(db, fighter, { data: await sampleCard(fighter), contentType: 'application/pdf' });
    if (hasApprovedRegistration(db, id)) markCardChecked(db, id, null);
  }
}

function loadDemo(db) {
  const row = db.prepare('SELECT value FROM site_settings WHERE key = ?').get(KEY);
  return row ? JSON.parse(row.value) : null;
}

// Builds the demo. Refuses while one exists. Returns { ok, competitionId, coaches: [{ email, club }], password }.
async function createDemoCompetition(db) {
  if (loadDemo(db)) return { ok: false, error: 'A demo competition already exists. Remove it first to make a new one.' };
  const today = new Date();
  const iso = (days) => new Date(today.getTime() + days * DAY).toISOString().slice(0, 10);
  const eventDate = iso(30);
  const eventYear = Number(eventDate.slice(0, 4));
  const password = crypto.randomBytes(9).toString('base64url');
  const made = { competitionId: null, clubIds: [], userIds: [] };

  // Coaches first (hashing is slow), outside the transaction that builds the rest. They share
  // one password, so the first coach's hash is reused for the others.
  const coachIds = [await createCoachAccount(db, { full_name: CLUBS[0].coach, phone: '', email: CLUBS[0].email, password })];
  const { password_hash: hash } = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(coachIds[0]);
  const addCoach = db.prepare("INSERT INTO users (email, password_hash, role, full_name, phone) VALUES (?, ?, 'coach', ?, '')");
  CLUBS.slice(1).forEach((club) => coachIds.push(Number(addCoach.run(club.email, hash, club.coach).lastInsertRowid)));
  made.userIds = coachIds;

  try {
    db.transaction(() => {
      const id = createCompetition(db, {
        name: `Demo Open ${eventYear}`,
        event_date: eventDate,
        registration_deadline: iso(20),
        venue: 'Demo Sports Hall',
        description: 'A demonstration competition with made-up clubs and athletes, to show how the site runs a competition from entry to medal. Kyorugi and poomsae share six courts.',
        status: 'open',
        events: 'both',
        poomsae_format: 'score',
        bout_courts: 6,
        poomsae_courts: 1,
      });
      made.competitionId = id;
      saveCompetitionLogo(db, id, { data: badge(256, '#C62828', '#1565C0'), contentType: 'image/png' });
      const competition = db.prepare('SELECT * FROM competitions WHERE id = ?').get(id);
      const setup = loadDivisionSetup(db, id);

      const clubs = CLUBS.map((club, i) => {
        const clubId = createClub(db, { name: club.name, country: club.country });
        made.clubIds.push(clubId);
        saveClubIcon(db, clubId, { data: badge(128, club.colour), contentType: 'image/png' });
        applyToClub(db, coachIds[i], clubId);
        approveApplication(db, db.prepare("SELECT id FROM club_applications WHERE user_id = ? AND status = 'pending'").get(coachIds[i]).id);
        return { ...club, id: clubId, next: { M: 0, F: 0 } };
      });

      let turn = 0;
      COHORTS.forEach((cohort) => {
        const athletes = cohort.weights.map((weight) => {
          const club = clubs[turn % clubs.length];
          turn += 1;
          const [first, last] = athleteName(club, cohort.gender, club.next[cohort.gender]++);
          const fighterId = db.prepare('INSERT INTO fighters (club_id, first_name, last_name, gender, date_of_birth, belt_rank) VALUES (?, ?, ?, ?, ?, ?)')
            .run(club.id, first, last, cohort.gender, `${eventYear - cohort.age}-01-01`, cohort.belt).lastInsertRowid;
          const fighter = db.prepare('SELECT * FROM fighters WHERE id = ?').get(fighterId);
          saveFighterDocument(db, fighter, { data: DOCUMENT, contentType: 'image/png' });
          const weightClass = findWeightClass(divisionOptions({ fighter, competition, ...setup }).classes, weight);
          if (!weightClass) throw new Error(`No weight class for ${first} ${last} at ${weight} kg.`);
          const entered = enterFighter(db, competition, fighter, weightClass.id);
          if (!entered.ok) throw new Error(`${first} ${last}: ${entered.error}`);
          return { fighter, clubId: club.id };
        });
        if (cohort.poomsae) {
          athletes.forEach(({ fighter, clubId }) => {
            const entered = enterPoomsae(db, competition, clubId, 'individual', [fighter]);
            if (!entered.ok) throw new Error(`${fighter.first_name} ${fighter.last_name} (poomsae): ${entered.error}`);
          });
        }
      });

      // Everyone approved, registration closed, both events drawn and published.
      db.prepare("UPDATE registrations SET status = 'approved' WHERE competition_id = ?").run(id);
      db.prepare("UPDATE poomsae_entries SET status = 'approved' WHERE competition_id = ?").run(id);
      db.prepare("UPDATE competitions SET status = 'closed' WHERE id = ?").run(id);
      generateBoutList(db, id);
      const closed = () => db.prepare('SELECT * FROM competitions WHERE id = ?').get(id);
      const keyOf = (e) => [e.event, e.gender, e.age_group_id, e.belt_group_id].join('-');
      const bracketAthletes = new Set(COHORTS.filter((c) => c.poomsae === 'bracket').map((c) => `${c.gender}:${c.age}`));
      const divisionKeys = [...new Set(listPoomsaeEntries(db, id).map(keyOf))];
      divisionKeys.forEach((key) => {
        const entry = listPoomsaeEntries(db, id).find((e) => keyOf(e) === key);
        if (bracketAthletes.has(`${entry.gender}:${entry.athletes[0].age_at_event}`)) {
          savePoomsaeDivision(db, closed(), key, { format: 'elimination', cut: null, day: null });
          drawPoomsaeBracket(db, closed(), key);
          drawDivisionPoomsae(db, closed(), key, 'bracket');
        }
      });
      generatePoomsaeOrder(db, closed(), 'all');
      divisionKeys.forEach((key) => drawDivisionPoomsae(db, closed(), key, 'list'));
      db.prepare("UPDATE competitions SET bouts_published_at = datetime('now'), poomsae_published_at = datetime('now'), poomsae_brackets_published_at = datetime('now') WHERE id = ?").run(id);
      db.prepare('INSERT INTO site_settings (key, value) VALUES (?, ?)').run(KEY, JSON.stringify(made));
    })();
  } catch (error) {
    // Nothing half-made stays behind: the transaction rolled back, so only the coaches remain.
    db.prepare(`DELETE FROM users WHERE role = 'coach' AND id IN (${coachIds.map(() => '?').join(',')})`).run(...coachIds);
    throw error;
  }
  // Each athlete's own readable card, swapped in for the placeholder the entries needed.
  await giveSampleCards(db, db.prepare(`SELECT id FROM fighters WHERE club_id IN (${made.clubIds.map(() => '?').join(',')})`).all(...made.clubIds).map((f) => f.id));
  return { ok: true, competitionId: made.competitionId, password, coaches: CLUBS.map((c) => ({ email: c.email, club: c.name })) };
}

// Deletes everything the demo made: its competition, clubs (and their athletes) and coaches.
// A demo club entered in another competition since is kept (`kept` counts them), or its
// entries there would go with it.
function removeDemoData(db) {
  const demo = loadDemo(db);
  if (!demo) return { ok: false, error: 'There is no demo competition to remove.' };
  const kept = db.transaction(() => {
    if (demo.competitionId && db.prepare('SELECT 1 FROM competitions WHERE id = ?').get(demo.competitionId)) deleteCompetition(db, demo.competitionId);
    const list = (ids) => ids.map(() => '?').join(',') || 'NULL';
    db.prepare(`DELETE FROM users WHERE role = 'coach' AND id IN (${list(demo.userIds)})`).run(...demo.userIds);
    db.prepare(`DELETE FROM clubs WHERE id IN (${list(demo.clubIds)})
      AND NOT EXISTS (SELECT 1 FROM registrations r WHERE r.club_id = clubs.id)
      AND NOT EXISTS (SELECT 1 FROM poomsae_entries e WHERE e.club_id = clubs.id)`).run(...demo.clubIds);
    db.prepare('DELETE FROM site_settings WHERE key = ?').run(KEY);
    return db.prepare(`SELECT COUNT(*) AS n FROM clubs WHERE id IN (${list(demo.clubIds)})`).get(...demo.clubIds).n;
  })();
  return { ok: true, kept };
}

module.exports = { createDemoCompetition, removeDemoData, loadDemo, png, sampleCard, giveSampleCards };
