// Whether an email address could work: its shape, a misspelt well-known provider, and
// (production only) whether its domain takes email. Only the part after the @ is ever
// looked up. A wrong name at a real domain can't be caught here: the confirmation link does that.
const { Resolver } = require('node:dns').promises;
const { domainToASCII } = require('node:url');

const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Listed one by one, not guessed by likeness: ymail.com and mail.com are real, for example.
const MISSPELT = {
  'gmail.com': ['gmial.com', 'gmai.com', 'gmal.com', 'gamil.com', 'gnail.com', 'gmil.com', 'gmaill.com', 'gmali.com', 'gmaul.com', 'gmail.co', 'gmail.cm', 'gmail.om', 'gmail.com.sg'],
  'hotmail.com': ['hotmial.com', 'hotmai.com', 'hotmal.com', 'hotamil.com', 'hotmil.com', 'homtail.com', 'hotnail.com', 'hotmaill.com', 'hotmail.co', 'hotmail.cm'],
  'yahoo.com': ['yaho.com', 'yahooo.com', 'yhaoo.com', 'yahho.com', 'yhoo.com'],
  'outlook.com': ['outlok.com', 'outloo.com', 'outlool.com', 'oulook.com', 'outook.com', 'otulook.com'],
  'icloud.com': ['iclod.com', 'icoud.com', 'iclould.com', 'iclou.com', 'icloud.co'],
};
const MEANT = new Map(Object.entries(MISSPELT).flatMap(([right, wrong]) => wrong.map((domain) => [domain, right])));

const domainOf = (email) => email.slice(email.lastIndexOf('@') + 1).toLowerCase();

// The address they probably meant, or null. None of these endings exist, so ".con" is ".com".
function meantEmail(email) {
  const domain = domainOf(email);
  const ending = domain.replace(/\.(con|cmo|ocm|cpm|vom|comm)$/, '.com');
  const meant = MEANT.get(ending) || ending;
  return meant === domain ? null : `${email.slice(0, email.lastIndexOf('@'))}@${meant}`;
}

// Answers that settle it. Anything else (a timeout, no internet) lets the address through.
const NOTHING_THERE = ['ENOTFOUND', 'ENODATA', 'EBADNAME'];
const LOOKUP_MS = 4000;

// False only when the domain certainly takes no email: it doesn't exist, says so with a
// "null MX" (RFC 7505), or has neither a mail server nor an address to fall back on.
async function domainTakesMail(domain, dns = new Resolver({ timeout: 1500, tries: 2 })) {
  if (MISSPELT[domain]) return true; // the big providers, so most sign-ups need no look-up
  const name = domainToASCII(domain);
  if (!name) return false;
  const lookUp = async () => {
    try {
      return (await dns.resolveMx(name)).some((mx) => mx.exchange !== '' && mx.exchange !== '.');
    } catch (error) {
      if (!NOTHING_THERE.includes(error.code)) return true;
      if (error.code !== 'ENODATA') return false;
    }
    const answers = await Promise.allSettled([dns.resolve4(name), dns.resolve6(name)]);
    return answers.some((a) => a.status === 'fulfilled' || !NOTHING_THERE.includes(a.reason.code));
  };
  let timer;
  const tooLong = new Promise((resolve) => { timer = setTimeout(resolve, LOOKUP_MS, true); });
  return Promise.race([lookUp(), tooLong]).finally(() => clearTimeout(timer));
}

module.exports = { EMAIL_SHAPE, domainOf, meantEmail, domainTakesMail };
