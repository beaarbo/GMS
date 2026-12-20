// Bulk club import from an .xlsx or .csv sheet, for admins: the same columns as the Add
// club form. Reading the file is shared with the athlete import. Parsing never touches the
// database: callers pass in the names and emails already on the site.
const writeExcelFile = require('write-excel-file/node').default;
const { ImportError, readRows } = require('./athleteImport');
const { countryCode } = require('./countries');
const { readSchoolLevels } = require('./entryRule');
const { readWhatsapp } = require('./routes/helpers');

const MAX_CLUB_ROWS = 300;
const MAX_CLUB_NAME = 120;

const COLUMNS = [
  { key: 'name', title: 'Club name', aliases: ['clubname', 'club', 'name'], required: true },
  { key: 'country', title: 'Country', aliases: ['country', 'countrycode', 'noc', 'nation'] },
  { key: 'affiliate_email', title: 'Affiliate email', aliases: ['affiliateemail', 'email', 'clubemail', 'emailaddress'], required: true },
  { key: 'whatsapp', title: 'WhatsApp', aliases: ['whatsapp', 'whatsappnumber', 'phone', 'mobile', 'contactnumber'], required: true },
  { key: 'school_levels', title: 'School levels', aliases: ['schoollevels', 'schoollevel', 'levels', 'school'] },
];

// The words a School levels cell may use, for each level the site knows.
const LEVEL_WORDS = {
  primary: ['primary', 'pri'],
  secondary: ['secondary', 'sec'],
  tertiary: ['tertiary', 'jc', 'poly', 'polytechnic', 'ite', 'juniorcollege'],
  university: ['university', 'uni'],
};

function headerKey(value) {
  const text = String(value ?? '').toLowerCase().replace(/[^a-z]/g, '');
  const column = COLUMNS.find((c) => c.aliases.includes(text));
  return column ? column.key : null;
}

function cellText(value) {
  if (value === null || value === undefined) return '';
  return String(value).trim().replace(/\s+/g, ' ');
}

// "Secondary, Tertiary (JC, poly, ITE)" -> "secondary,tertiary"; null when a word isn't known.
function parseSchoolLevels(value) {
  const text = cellText(value).toLowerCase();
  if (!text) return '';
  const words = text.replace(/[()]/g, ',').split(/[,;/&+]|\band\b/).map((w) => w.replace(/[^a-z]/g, '')).filter(Boolean);
  const levels = new Set();
  for (const word of words) {
    const level = Object.keys(LEVEL_WORDS).find((key) => LEVEL_WORDS[key].includes(word));
    if (!level) return null;
    levels.add(level);
  }
  return readSchoolLevels([...levels].join(','));
}

// A WhatsApp number with its country code. A Singapore club's 8-digit number gets +65.
function parseWhatsapp(value, country) {
  const text = cellText(value);
  const digits = text.replace(/[\s().-]/g, '');
  if (country === 'SGP' && /^\d{8}$/.test(digits)) return `+65${digits}`;
  return readWhatsapp(/^\d+$/.test(digits) && !text.startsWith('00') ? `+${digits}` : text);
}

const nameKey = (name) => name.toLowerCase();

// Turns sheet rows into a preview: every row with its values and either errors, a note
// that the club is already on the site, or nothing (ready). existing: { names, emails },
// the club names and login or affiliate emails already in use, in any case.
function previewClubImport(rows, { existing = {} } = {}) {
  const headerIndex = rows.slice(0, 10).findIndex((row) => row.filter((cell) => headerKey(cell)).length >= 3);
  if (headerIndex === -1) {
    throw new ImportError(`No header row found. The first row needs the columns: ${COLUMNS.map((c) => c.title).join(', ')}.`);
  }
  const positions = {};
  rows[headerIndex].forEach((cell, index) => {
    const key = headerKey(cell);
    if (key && positions[key] === undefined) positions[key] = index;
  });
  const missing = COLUMNS.filter((c) => c.required && positions[c.key] === undefined).map((c) => c.title);
  if (missing.length > 0) throw new ImportError(`The sheet is missing these columns: ${missing.join(', ')}.`);

  const names = new Set((existing.names || []).map(nameKey));
  const emails = new Set((existing.emails || []).map((e) => String(e).toLowerCase()));
  const namesInFile = new Set();
  const emailsInFile = new Set();
  const entries = [];
  rows.slice(headerIndex + 1).forEach((row, offset) => {
    const raw = Object.fromEntries(COLUMNS.map((c) => [c.key, positions[c.key] === undefined ? '' : row[positions[c.key]]]));
    if (Object.values(raw).every((value) => cellText(value) === '')) return;
    const country = countryCode(raw.country);
    const club = {
      name: cellText(raw.name),
      country: country || '',
      affiliate_email: cellText(raw.affiliate_email).toLowerCase(),
      whatsapp: parseWhatsapp(raw.whatsapp, country) || '',
      school_levels: parseSchoolLevels(raw.school_levels) ?? '',
    };
    const errors = [];
    if (!club.name) errors.push('Club name is missing.');
    else if (club.name.length > MAX_CLUB_NAME) errors.push(`Club name is over ${MAX_CLUB_NAME} characters.`);
    if (country === null) errors.push('Country is not a known country or three-letter code (SGP, MAS…).');
    if (!club.affiliate_email) errors.push('Affiliate email is missing.');
    else if (club.affiliate_email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(club.affiliate_email)) errors.push('Affiliate email is not a valid email.');
    else if (emails.has(club.affiliate_email)) errors.push('That affiliate email already has an account on the site.');
    else if (emailsInFile.has(club.affiliate_email)) errors.push('That affiliate email is on an earlier row too.');
    if (!cellText(raw.whatsapp)) errors.push('WhatsApp number is missing.');
    else if (!club.whatsapp) errors.push('WhatsApp number needs its country code, for example +65 9123 4567.');
    if (parseSchoolLevels(raw.school_levels) === null) errors.push('School levels must be Primary, Secondary, Tertiary or University, or blank.');
    if (club.name && namesInFile.has(nameKey(club.name))) errors.push('That club is on an earlier row too.');

    const entry = {
      row: headerIndex + offset + 2,
      club,
      shown: { country: cellText(raw.country), whatsapp: cellText(raw.whatsapp), school_levels: cellText(raw.school_levels) },
      errors,
      duplicate: errors.length === 0 && names.has(nameKey(club.name)),
    };
    if (club.name) namesInFile.add(nameKey(club.name));
    if (club.affiliate_email) emailsInFile.add(club.affiliate_email);
    entries.push(entry);
  });
  if (entries.length === 0) throw new ImportError('The sheet has a header row but no clubs under it.');
  if (entries.length > MAX_CLUB_ROWS) throw new ImportError(`The sheet has ${entries.length} clubs. Import at most ${MAX_CLUB_ROWS} at a time.`);
  return { entries, ready: entries.filter((e) => e.errors.length === 0 && !e.duplicate).map((e) => e.club) };
}

const INSTRUCTIONS = [
  ['How to fill in the Clubs sheet'],
  [''],
  ['One club per row, under the header row. Keep the header row as it is.'],
  ['Club name', 'As it should appear on bout lists and results. Clubs already on the site are skipped.'],
  ['Country', 'Optional. The three-letter code (SGP, MAS, INA…) or the country’s name.'],
  ['Affiliate email', 'The club’s own account logs in with it, so it can’t be an email that already logs in to the site.'],
  ['WhatsApp', 'With the country code, for example +65 9123 4567. A Singapore club’s 8-digit number gets +65 added.'],
  ['School levels', 'Only for a school: any of Primary, Secondary, Tertiary (JC, poly, ITE), University, separated by commas. Leave it blank for a club.'],
  [''],
  ['Example row:', 'Lion City Taekwondo | SGP | admin@lioncitytkd.sg | +65 9123 4567 | (blank)'],
  ['Club logos are added on Clubs and coaches after importing.'],
  ['Using Google Sheets? Upload this file to Google Drive, open it with Google Sheets, then use File > Download > .xlsx or .csv.'],
];

async function clubTemplateXlsx() {
  const header = COLUMNS.map((c) => ({ value: c.title, fontWeight: 'bold' }));
  // Text cells, so a phone number like 91234567 or +6591234567 stays as typed.
  const blankRows = Array.from({ length: 50 }, () => COLUMNS.map((c) => (c.key === 'whatsapp' ? { value: null, type: String, format: '@' } : null)));
  return writeExcelFile([
    { sheet: 'Clubs', data: [header, ...blankRows], columns: [{ width: 30 }, { width: 10 }, { width: 30 }, { width: 18 }, { width: 24 }], stickyRowsCount: 1 },
    { sheet: 'Instructions', data: INSTRUCTIONS.map((row, i) => row.map((value) => ({ value, fontWeight: i === 0 ? 'bold' : undefined }))), columns: [{ width: 22 }, { width: 100 }] },
  ]).toBuffer();
}

function clubTemplateCsv() {
  return `${COLUMNS.map((c) => c.title).join(',')}\r\n`;
}

module.exports = { CLUB_COLUMNS: COLUMNS, MAX_CLUB_ROWS, ImportError, readRows, previewClubImport, parseSchoolLevels, clubTemplateXlsx, clubTemplateCsv };
