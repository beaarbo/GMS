// What makes a password acceptable: long enough, and not easy to guess. No rules about
// capitals or symbols, which push people to "Password1!". No database or web imports.

const MIN_PASSWORD_LENGTH = 10;
const MAX_PASSWORD_LENGTH = 72;
const TOO_EASY = 'That password is too easy to guess. Use a few unrelated words, without your name, your email or a common password.';

// Words and key runs that common passwords are built from. What counts is what's left
// once they're taken out, so "taekwondo2026" fails and "taekwondo-purple-kettle" doesn't.
const COMMON = [
  'password', 'passwort', 'passcode', 'qwertyuiop', 'qwerty', 'azerty', 'asdfghjkl', 'asdfgh', 'zxcvbnm', 'zxcvbn',
  '1qaz2wsx3edc', '1qaz2wsx', '1q2w3e4r5t6y', '1q2w3e4r5t', '1q2w3e4r', 'q1w2e3r4t5', 'q1w2e3r4', 'abcdefghijklmnopqrstuvwxyz', 'abcdefghij', 'abcdef', 'abc123', 'abcd',
  'iloveyou', 'letmein', 'welcome', 'administrator', 'admin', 'changeme', 'default', 'secret', 'login', 'master', 'superman', 'batman',
  'football', 'baseball', 'basketball', 'princess', 'sunshine', 'monkey', 'dragon', 'shadow', 'pokemon', 'starwars', 'trustno', 'whatever', 'computer', 'internet', 'samsung', 'google',
  'singapore', 'malaysia', 'taekwondo', 'kyorugi', 'poomsae', 'kukkiwon', 'blackbelt', 'gmstkd', 'tkd', 'gms', 'coach', 'official', 'organiser', 'competition',
];
// The usual letter swaps: P@ssw0rd is still "password".
const SWAPS = { a: '[a@4]', e: '[e3]', i: '[i1!]', o: '[o0]', s: '[s$5]', t: '[t7]' };
const patternOf = (word) => new RegExp([...word].map((c) => SWAPS[c] || c.replace(/[^\p{L}\p{N}]/gu, '\\$&')).join(''), 'gu');
const COMMON_PATTERNS = [...COMMON].sort((a, b) => b.length - a.length).map(patternOf);

// The words of a person's name, email or account name that are long enough to matter.
const personalWords = (personal) => personal
  .filter((text) => typeof text === 'string')
  .flatMap((text) => text.toLowerCase().split('@')[0].split(/[^\p{L}\p{N}]+/u))
  .filter((word) => [...word].length >= 3)
  .sort((a, b) => b.length - a.length);

function isEasy(password, personal = []) {
  const lower = password.toLowerCase();
  if (new Set(lower).size < 5 || /^[\d\s.\-/+]+$/.test(lower)) return true;
  const left = [...personalWords(personal).map(patternOf), ...COMMON_PATTERNS]
    .reduce((text, pattern) => text.replace(pattern, ' '), lower)
    .replace(/[^\p{L}\p{N}]/gu, '');
  return (left.match(/\p{L}/gu) || []).length < 3 && left.length < 8;
}

// Returns an error message, or null if the password is acceptable. `personal` is what
// others know about the account: its name, email or account name.
function passwordError(password, personal = []) {
  if (password.length < MIN_PASSWORD_LENGTH) return `Use a password of at least ${MIN_PASSWORD_LENGTH} characters.`;
  if (password.length > MAX_PASSWORD_LENGTH) return `Use a password of at most ${MAX_PASSWORD_LENGTH} characters.`;
  return isEasy(password, personal) ? TOO_EASY : null;
}

module.exports = { passwordError, MIN_PASSWORD_LENGTH, MAX_PASSWORD_LENGTH };
