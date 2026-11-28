// Lists every phrase written as a t('...') call in views/ and src/ (string literals
// in the call's first argument, so t(ok ? 'A' : 'B') gives both). Phrases passed
// through a variable, like page titles, can't be found this way.
// Run it to see the list: node scripts/i18n-keys.js
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');

function files(dir, ext) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return files(full, ext);
    return ext.some((x) => e.name.endsWith(x)) ? [full] : [];
  });
}

// The first argument of the call that opens at `start` (just after "t(").
function firstArgument(text, start) {
  let depth = 0;
  for (let i = start; i < text.length; i += 1) {
    const c = text[i];
    if (c === "'" || c === '"' || c === '`') {
      for (i += 1; i < text.length && text[i] !== c; i += text[i] === '\\' ? 2 : 1);
    } else if (c === '(' || c === '[' || c === '{') depth += 1;
    else if (c === ')' || c === ']' || c === '}') {
      if (depth === 0) return text.slice(start, i);
      depth -= 1;
    } else if (c === ',' && depth === 0) return text.slice(start, i);
  }
  return '';
}

function phrasesIn(text) {
  const found = [];
  const call = /(?<![\w$])t\(/g;
  let m;
  while ((m = call.exec(text))) {
    const arg = firstArgument(text, m.index + 2);
    for (const lit of arg.match(/'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"/g) || []) {
      found.push(lit[0] === '"' ? JSON.parse(lit) : lit.slice(1, -1).replace(/\\(.)/g, '$1'));
    }
  }
  return found;
}

function phrases() {
  const all = [...files(path.join(root, 'views'), ['.ejs']), ...files(path.join(root, 'src'), ['.js'])]
    .flatMap((file) => phrasesIn(fs.readFileSync(file, 'utf8')));
  return [...new Set(all)].filter((p) => /[A-Za-z]/.test(p)).sort();
}

module.exports = { phrases, phrasesIn };

if (require.main === module) console.log(phrases().join('\n'));
