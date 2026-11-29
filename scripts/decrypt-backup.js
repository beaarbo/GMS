// Turns an encrypted off-site backup (.sqlite.enc) back into a .sqlite file you can
// restore with RESTORE_BACKUP. The passphrase is BACKUP_ENCRYPTION_KEY, read from the
// environment so it never sits in your shell history:
//   BACKUP_ENCRYPTION_KEY=... node scripts/decrypt-backup.js gms-20270101-030000-daily.sqlite.enc
const fs = require('fs');
const { decryptBackup } = require('../src/offsite');

const [file] = process.argv.slice(2);
if (!file || !file.endsWith('.enc')) {
  console.error('Usage: node scripts/decrypt-backup.js <backup>.sqlite.enc (with BACKUP_ENCRYPTION_KEY set)');
  process.exit(1);
}
if (!process.env.BACKUP_ENCRYPTION_KEY) {
  console.error('Set BACKUP_ENCRYPTION_KEY to the passphrase the site used.');
  process.exit(1);
}
try {
  const out = file.replace(/\.enc$/, '');
  fs.writeFileSync(out, decryptBackup(fs.readFileSync(file), process.env.BACKUP_ENCRYPTION_KEY));
  console.log(`Saved ${out}`);
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
