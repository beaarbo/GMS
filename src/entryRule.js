// Which clubs may enter a competition (competitions.open_to): everyone, Singapore clubs,
// schools of chosen levels, or the clubs its organiser invited. No database here.
const LOCAL_COUNTRY = 'SGP';

const OPEN_TO = {
  international: 'International: every club',
  local: 'Local: Singapore clubs only',
  schools: 'Schools only',
  invite: 'By invite only',
};

// A club can be more than one, as some schools run secondary and JC together.
const SCHOOL_LEVELS = {
  primary: 'Primary',
  secondary: 'Secondary',
  tertiary: 'Tertiary (JC, poly, ITE)',
  university: 'University',
};

// Levels are kept as "primary,secondary", in order, both on clubs and on competitions.
// Reads a form's ticks or a saved value.
function readSchoolLevels(value) {
  const ticked = [].concat(value || []).flatMap((v) => String(v).split(','));
  return Object.keys(SCHOOL_LEVELS).filter((level) => ticked.includes(level)).join(',');
}

const schoolLevelsText = (levels, t = (text) => text) => readSchoolLevels(levels).split(',').filter(Boolean).map((level) => t(SCHOOL_LEVELS[level])).join(', ');

// "Schools only: Primary, Secondary", for pages and the activity log.
function openToText(competition, t = (text) => text) {
  const label = t(OPEN_TO[competition.open_to]);
  return competition.open_to === 'schools' ? `${label}: ${schoolLevelsText(competition.school_levels, t)}` : label;
}

// Why this club can't enter, or null when it can.
function entryBar(competition, club, invited) {
  if (competition.open_to === 'local' && !club.country) return "Only Singapore clubs can enter this competition, and your club's country isn't set yet. Ask the site admin to set it.";
  if (competition.open_to === 'local' && club.country !== LOCAL_COUNTRY) return 'Only Singapore clubs can enter this competition.';
  if (competition.open_to === 'schools') {
    const accepted = readSchoolLevels(competition.school_levels).split(',');
    if (!club.school_levels) return "Only schools can enter this competition, and your club isn't marked as one. If it is a school, ask the site admin to mark it.";
    if (!readSchoolLevels(club.school_levels).split(',').some((level) => accepted.includes(level))) return "This competition doesn't take schools of your level.";
  }
  if (competition.open_to === 'invite' && !invited) return "This competition is by invite only, and your club hasn't been invited. Ask its organiser.";
  return null;
}

module.exports = { OPEN_TO, SCHOOL_LEVELS, readSchoolLevels, schoolLevelsText, openToText, entryBar };
