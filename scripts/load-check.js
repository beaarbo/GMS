// Imitates phones following a competition, to see how many the server can take:
//   node scripts/load-check.js http://localhost:3000 --phones 200 --seconds 60
// Each phone keeps the bout screen open with its live connection, fetches it again at the
// same moment as all the others every 10 s (and on a real change), as after a result, and
// looks at or searches the bout list about every 30 s. It only reads public pages, so it
// changes nothing. Run it against your own site, when nobody is using it.
const { parseArgs } = require('node:util');
const { performance } = require('node:perf_hooks');

const ARRIVE_MS = 20000; // everyone opens the site within this
const RESULT_MS = 10000;
const BROWSE_MS = 30000;
const TIMEOUT_MS = 30000;
const MAX_PHONES = 1000;
const GOOD_MS = 1000;
const SEARCHES = ['lee', 'tan', 'kim', 'ng', 'dragon'];

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { phones: { type: 'string', default: '200' }, seconds: { type: 'string', default: '60' }, competition: { type: 'string' } },
});
const phones = Number(values.phones);
const seconds = Number(values.seconds);

function stop(message) {
  console.error(message);
  process.exit(2);
}

const times = new Map(); // what was fetched -> response times in ms
const problems = new Map(); // what went wrong -> how often
let streams = 0;
const note = (problem) => problems.set(problem, (problems.get(problem) || 0) + 1);
const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, Math.max(0, ms)); });

async function get(base, kind, path) {
  const started = performance.now();
  try {
    const response = await fetch(base + path, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    const text = await response.text();
    if (!response.ok) note(`${kind}: answered ${response.status}`);
    if (!times.has(kind)) times.set(kind, []);
    times.get(kind).push(performance.now() - started);
    return response.ok ? text : '';
  } catch (error) {
    note(`${kind}: ${error.name === 'TimeoutError' ? `no answer in ${TIMEOUT_MS / 1000} s` : `connection failed (${(error.cause && error.cause.code) || error.name})`}`);
    return '';
  }
}

// The live connection, held until the test ends. onChange runs on a real change.
async function follow(url, ending, onChange) {
  try {
    const response = await fetch(url, { signal: ending });
    if (!response.ok) {
      note(`Live connection: answered ${response.status}`);
      await response.body?.cancel();
      return;
    }
    streams += 1;
    for await (const chunk of response.body) if (Buffer.from(chunk).includes('event: change')) onChange();
    if (!ending.aborted) note('Live connection: dropped');
  } catch (error) {
    if (!ending.aborted) note('Live connection: failed or dropped');
  }
}

async function phone(base, { bouts, screen }, startAt, endAt, ending) {
  await wait(startAt - Date.now() + Math.random() * ARRIVE_MS);
  await get(base, 'Home page', '/');
  await get(base, 'Bout list', bouts);
  await get(base, 'Bout screen', screen);
  const refresh = () => get(base, 'Bout screen, all at once', screen);
  const live = follow(`${base}${screen}/events`, ending, refresh);
  const watch = async () => {
    for (let at = startAt + RESULT_MS; at < endAt; at += RESULT_MS) {
      await wait(at - Date.now());
      await refresh();
    }
  };
  const browse = async () => {
    for (;;) {
      const pause = BROWSE_MS * (0.5 + Math.random());
      if (Date.now() + pause >= endAt) return;
      await wait(pause);
      if (Math.random() < 0.5) await get(base, 'Bout list', bouts);
      else await get(base, 'Bout list search', `${bouts}?q=${SEARCHES[Math.floor(Math.random() * SEARCHES.length)]}`);
    }
  };
  await Promise.all([watch(), browse()]);
  return live;
}

const at = (sorted, share) => Math.round(sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * share) - 1)]);

async function main() {
  if (!positionals[0] || !/^https?:\/\//.test(positionals[0])) stop('Give the site to test, for example: node scripts/load-check.js http://localhost:3000 --phones 200 --seconds 60');
  if (!Number.isInteger(phones) || phones < 1 || phones > MAX_PHONES) stop(`--phones must be 1 to ${MAX_PHONES}.`);
  if (!Number.isInteger(seconds) || seconds < 30 || seconds > 1800) stop('--seconds must be 30 to 1800.');
  if (values.competition && !/^\d+$/.test(values.competition)) stop('--competition must be a number, as in /competitions/5.');
  const base = new URL(positionals[0]).origin;

  const home = await get(base, 'Home page', '/');
  if (!home) stop(`${base} didn't answer: ${[...problems.keys()].join(', ')}`);
  const id = values.competition || (home.match(/\/competitions\/(\d+)\/bouts/) || [])[1];
  if (!id) stop('No competition on the home page has a published bout list. Publish one, or create the demo competition, or name one with --competition.');
  const screen = ((await get(base, 'Live screens list', `/screens/${id}`)).match(/\/screens\/\d+\/main\/\d+/) || [])[0];
  if (!screen || !(await get(base, 'Bout list', `/competitions/${id}/bouts`))) stop(`Competition ${id} has no published bout list to test with.`);
  times.clear();

  console.log(`${phones} phones on ${base}, competition ${id}, for ${seconds} seconds...`);
  const startAt = Date.now();
  const endAt = startAt + seconds * 1000;
  const ending = new AbortController();
  // Every phone listens on this one signal, which is meant.
  require('node:events').setMaxListeners(0, ending.signal);
  // A tiny request each second shows how long anything waits in the server's queue.
  const pulse = (async () => {
    while (Date.now() < endAt) {
      await get(base, 'Health check', '/healthz');
      await wait(1000);
    }
  })();
  const all = Array.from({ length: phones }, () => phone(base, { bouts: `/competitions/${id}/bouts`, screen }, startAt, endAt, ending.signal));
  await Promise.all([pulse, wait(endAt - Date.now())]);
  ending.abort();
  await Promise.all(all);

  const rows = [...times].map(([kind, list]) => {
    const sorted = list.sort((a, b) => a - b);
    return { page: kind, requests: sorted.length, 'middle (ms)': at(sorted, 0.5), '95 of 100 within (ms)': at(sorted, 0.95), 'slowest (ms)': at(sorted, 1) };
  });
  console.table(rows);
  console.log(`Live connections opened: ${streams} of ${phones}`);
  problems.forEach((count, problem) => console.log(`Problem, ${count} times: ${problem}`));
  const slow = rows.filter((r) => r['95 of 100 within (ms)'] > GOOD_MS).map((r) => r.page);
  if (problems.size === 0 && slow.length === 0 && streams === phones) {
    console.log(`Kept up: no errors, and 95 of 100 pages came within ${GOOD_MS / 1000} second.`);
    return;
  }
  console.log(`Did not keep up${slow.length > 0 ? `. Over ${GOOD_MS / 1000} second: ${slow.join(', ')}` : ''}.`);
  process.exitCode = 1;
}

main();
