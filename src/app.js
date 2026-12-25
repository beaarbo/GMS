const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const rateLimit = require('express-rate-limit');
const express = require('express');
const helmet = require('helmet');
const multer = require('multer');
const session = require('express-session');
const { BELTS, GENDERS, beltName, formatEventDates, WT_KYORUGI_GROUPS, wtGroupFor, bornRange } = require('./divisions');
const { OPEN_TO, SCHOOL_LEVELS, schoolLevelsText, openToText } = require('./entryRule');
const { EVENT_TYPES, POOMSAE_EVENTS, POOMSAE_GENDERS, POOMSAE_FORMATS, MAX_CUT, JUDGE_COUNTS, AGE_FAMILIES, hasKyorugi, hasPoomsae, poomsaeDivisionTitle, formatScore, placeText } = require('./poomsae');
const { mapEmbedUrl, mapOpenUrl } = require('./maps');
const { WIN_TYPES } = require('./bracket');
const { createMailer } = require('./mailer');
const { createPush } = require('./push');
const { logActivity } = require('./activity');
const { createLiveUpdates } = require('./live');
const { MAX_BACKUP_UPLOAD_BYTES } = require('./backups');
const { MAX_DOCUMENT_BYTES, MAX_ICON_BYTES, MAX_ATTACHMENT_BYTES, MAX_NEWS_FILES, MAX_NEW_COMPETITION_FILES, MAX_COMPETITION_PHOTOS, MAX_COMPETITION_PHOTO_BYTES, BATCH_UPLOAD_FILES, BATCH_UPLOAD_BYTES, documentLabel, documentTypeFor, clubInitials } = require('./documents');
const { MAX_IMPORT_BYTES } = require('./athleteImport');
const { officialAccess, officialExpired, organisedIds, competitionStage, isRegistrationOpen, today, timeLeft, closeExpiredCompetitions, getEventDates, getClubIcon, clubIconVersions, competitionLogoVersions } = require('./services');
const { LANGUAGES, LANGUAGE_COOKIE, isLanguage, localeOf, translator, labelTranslator, pickLanguage, readCookie } = require('./i18n');
const publicRoutes = require('./routes/public');
const authRoutes = require('./routes/auth');
const clubRoutes = require('./routes/club');
const coachHomeRoutes = require('./routes/coachHome');
const { cached } = require('./cache');
const coachRoutes = require('./routes/coach');
const accountRoutes = require('./routes/account');
const adminRoutes = require('./routes/admin');
const competitionDayRoutes = require('./routes/competitionDay');
const officialRoutes = require('./routes/official');
const screenRoutes = require('./routes/screens');
const adminClubRoutes = require('./routes/adminClubs');
const adminNewsRoutes = require('./routes/adminNews');
const adminBackupRoutes = require('./routes/adminBackups');
const adminSystemRoutes = require('./routes/adminSystem');
const adminEmailRoutes = require('./routes/adminEmail');
const adminSettingsRoutes = require('./routes/adminSettings');
const notificationRoutes = require('./routes/notifications');
const { loadSettings } = require('./settings');
const { EMAIL_KINDS } = require('./notifications');
const { isBackground, sessionLeft, otherLogins, endOtherLogins } = require('./logins');
const { organiserGate } = require('./routes/helpers');
const { AUDIENCES, formatBody, summary } = require('./news');

const SESSION_MAX_AGE_MS = 1000 * 60 * 60 * 12;
const TOUCH_MS = 5 * 60 * 1000;
// How often a session notes that it's in use (a database write each time).
const SEEN_MS = 60 * 1000;
// Pages that need an account: an ended login goes to the login page from these.
const NEEDS_LOGIN = /^\/(admin|club|coach|home|official|account|notifications)(\/|$)/;
const CSRF_COOKIE = 'gms.csrf';

class SqliteSessionStore extends session.Store {
  constructor(db) {
    super();
    this.db = db;
    this.touched = new Map();
    this.db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now());
  }

  get(sid, callback) {
    try {
      const row = this.db.prepare('SELECT sess, expires_at FROM sessions WHERE sid = ?').get(sid);
      if (!row || row.expires_at < Date.now()) return callback(null, null);
      return callback(null, JSON.parse(row.sess));
    } catch (error) {
      return callback(error);
    }
  }

  set(sid, sess, callback = () => {}) {
    try {
      const expires = sess.cookie && sess.cookie.expires ? new Date(sess.cookie.expires).getTime() : Date.now() + SESSION_MAX_AGE_MS;
      this.db
        .prepare('INSERT INTO sessions (sid, sess, expires_at) VALUES (?, ?, ?) ON CONFLICT(sid) DO UPDATE SET sess = excluded.sess, expires_at = excluded.expires_at')
        .run(sid, JSON.stringify(sess), expires);
      callback(null);
    } catch (error) {
      callback(error);
    }
  }

  destroy(sid, callback = () => {}) {
    try {
      this.db.prepare('DELETE FROM sessions WHERE sid = ?').run(sid);
      callback(null);
    } catch (error) {
      callback(error);
    }
  }

  // Keeping a session alive moves its expiry on every request; writing that each
  // time costs a database write per page, so it's written at most every TOUCH_MS.
  touch(sid, sess, callback = () => {}) {
    try {
      const now = Date.now();
      if (now - (this.touched.get(sid) || 0) >= TOUCH_MS) {
        const expires = sess.cookie && sess.cookie.expires ? new Date(sess.cookie.expires).getTime() : now + SESSION_MAX_AGE_MS;
        this.db.prepare('UPDATE sessions SET expires_at = ? WHERE sid = ?').run(expires, sid);
        this.touched.set(sid, now);
        if (this.touched.size > 10000) this.touched.clear();
      }
      callback(null);
    } catch (error) {
      callback(error);
    }
  }
}

function tokensMatch(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function formatDate(value, locale = 'en-GB') {
  if (!value) return '';
  return new Date(`${value}T00:00:00Z`).toLocaleDateString(locale, {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

function createApp({
  db,
  sessionSecret,
  production = false,
  mailer = createMailer({ production }),
  // Phone notifications (src/push.js); off unless the VAPID keys are given.
  push = createPush(),
  // Whether a domain takes email (src/emailCheck.js). server.js gives the real look-up in
  // production; without it (tests, development) every domain passes.
  domainTakesMail = async () => true,
  publicUrl = 'http://localhost:3000',
  // { dir, keep }: where backups go and how many to keep. No dir, no backups.
  backups = { dir: null },
  // Proxy hops to trust for the visitor's address (rate limits, secure cookies).
  trustProxy = production ? 1 : false,
  // Ends the process so server.js swaps in a backup chosen on the Backups page. Tests and
  // apps without one say to restart the server by hand.
  restart = null,
}) {
  const app = express();
  app.locals.backups = backups;
  app.locals.restart = restart;
  app.locals.domainTakesMail = domainTakesMail;
  app.locals.production = production;
  const live = createLiveUpdates();
  app.locals.live = live;
  app.set('views', path.join(__dirname, '..', 'views'));
  app.set('view engine', 'ejs');
  // Includes are written from the views folder ('/partials/top'), so EJS finds them from
  // root without checking the disk on every include: a page with a partial per row made
  // thousands of file checks per render.
  app.set('view options', { root: app.get('views') });
  // For templates that build HTML in a string: the same escaping as <%= %>.
  app.locals.escapeHtml = require('ejs').escapeXML;
  app.locals.db = db;
  // Links in emails use this set address, never the request's Host header, which
  // a caller could fake to send a reset link pointing at their own site.
  app.locals.notify = { db, mailer, push, publicUrl: publicUrl.replace(/\/+$/, '') };
  if (trustProxy) app.set('trust proxy', trustProxy);
  // Visitors who typed http:// go to https:// (the proxy says which they used). Requests
  // without that header, like the update script's local /healthz check, are left alone.
  // Sent to PUBLIC_URL, never the request's Host header, which a caller could fake.
  const httpsBase = publicUrl.replace(/\/+$/, '');
  if (production && trustProxy && httpsBase.startsWith('https://')) {
    app.use((req, res, next) => (req.get('x-forwarded-proto') && !req.secure ? res.redirect(308, `${httpsBase}${req.originalUrl}`) : next()));
  }

  app.use(
    helmet({
      hsts: production,
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'"],
          imgSrc: ["'self'", 'data:', 'blob:'],
          formAction: ["'self'"],
          objectSrc: ["'none'"],
          // Google's map embed, for each competition's location (src/maps.js), and the
          // site's own athlete cards on the Check cards page.
          frameSrc: ["'self'", 'https://www.google.com', 'blob:'],
          frameAncestors: ["'none'"],
          baseUri: ["'self'"],
          upgradeInsecureRequests: production ? [] : null,
        },
      },
    })
  );
  // Links to the main files (app.js, styles.css, theme.js) carry a hash of their
  // contents (`asset` in templates), so browsers keep them for a year and fetch the
  // new one after a deploy. Anything else is checked on each use, as before.
  const publicDir = path.join(__dirname, '..', 'public');
  const versions = {};
  app.locals.asset = (file) => {
    if (!(file in versions)) {
      try {
        versions[file] = crypto.createHash('sha256').update(require('fs').readFileSync(path.join(publicDir, file))).digest('hex').slice(0, 10);
      } catch (error) {
        versions[file] = '';
      }
    }
    return versions[file] ? `${file}?v=${versions[file]}` : file;
  };
  const keptStatic = express.static(publicDir, { maxAge: '365d', immutable: true });
  app.use((req, res, next) => (req.query.v ? keptStatic(req, res, next) : next()));
  app.use(express.static(publicDir));
  // Everything below is built per request, often for one account. Unless a route says
  // otherwise, no shared cache may keep it: Cloudflare (in front of the home server) caches
  // any .pdf, .csv or .xlsx address that doesn't say so, and would hand one club's bout list,
  // or an admin's athlete cards, to the next person asking for the same address.
  app.use((req, res, next) => {
    res.setHeader('Cache-Control', 'private, no-cache');
    next();
  });
  // The QR decoder for the weigh-in's Scan card, for browsers without BarcodeDetector.
  app.get('/vendor/jsQR.js', (req, res) => res.sendFile(require.resolve('jsqr/dist/jsQR.js'), { maxAge: '7d' }));
  // Proves the GMS Android app (android/) belongs to this site, so Android opens it full
  // screen without an address bar. Made when the app is built; until then there's none.
  const assetLinks = path.join(__dirname, '..', 'android', 'assetlinks.json');
  app.get('/.well-known/assetlinks.json', (req, res, next) => (require('fs').existsSync(assetLinks) ? res.type('json').sendFile(assetLinks) : next()));
  // For an uptime monitor: answers once the database does, with no session or page.
  app.get('/healthz', (req, res) => {
    db.prepare('SELECT 1').get();
    res.set('Cache-Control', 'no-store').type('text').send('ok');
  });
  app.use(express.urlencoded({ extended: true, limit: '1mb', parameterLimit: 10000 }));

  app.use(
    session({
      name: 'gms.sid',
      secret: sessionSecret,
      store: new SqliteSessionStore(db),
      resave: false,
      saveUninitialized: false,
      rolling: true,
      cookie: { httpOnly: true, sameSite: 'lax', secure: production, maxAge: SESSION_MAX_AGE_MS },
    })
  );

  // Upload forms aren't URL-encoded, so they are read here, ahead of the CSRF
  // check that needs their token. Only logged-in users can reach them, and the
  // file stays in memory until the route has checked who they are and what it is.
  const uploads = [
    { path: /^\/club\/fighters\/\d+\/document$/, field: 'document', maxBytes: MAX_DOCUMENT_BYTES, tooBig: 'That file is over the 5 MB limit.' },
    { path: /^\/club\/fighters\/import$/, field: 'sheet', maxBytes: MAX_IMPORT_BYTES, tooBig: 'That file is over the 1 MB limit.' },
    { path: /^\/club\/icon$/, field: 'icon', maxBytes: MAX_ICON_BYTES, tooBig: 'That picture is over the 1 MB limit.' },
    { path: /^\/club\/fighters\/\d+\/photo$/, field: 'photo', maxBytes: MAX_ICON_BYTES, tooBig: 'That photo is over the 1 MB limit.' },
    { path: /^\/admin\/competitions\/\d+\/logo$/, field: 'logo', maxBytes: MAX_ICON_BYTES, tooBig: 'That logo is over the 1 MB limit.' },
    { path: /^\/admin\/competitions\/\d+\/files$/, field: 'file', maxBytes: MAX_ATTACHMENT_BYTES, tooBig: 'That file is over the 10 MB limit.' },
    { path: /^\/admin\/settings\/logo$/, field: 'logo', maxBytes: MAX_ICON_BYTES, tooBig: 'That logo is over the 1 MB limit.' },
    // Many clubs at once from a spreadsheet (admins).
    { path: /^\/admin\/clubs\/import$/, field: 'sheet', maxBytes: MAX_IMPORT_BYTES, tooBig: 'That file is over the 1 MB limit.' },
    // The new-club form's optional logo.
    { path: /^\/admin\/clubs$/, field: 'logo', maxBytes: MAX_ICON_BYTES, tooBig: 'That logo is over the 1 MB limit.', fields: 10 },
  ].map((upload) => ({
    ...upload,
    read: multer({ storage: multer.memoryStorage(), limits: { fileSize: upload.maxBytes, files: 1, fields: upload.fields || 5 } }).single(upload.field),
  }));
  // A competition's photos, several at once.
  uploads.push({
    path: /^\/admin\/competitions\/\d+\/photos$/,
    tooBig: 'A photo is over the 5 MB limit.',
    read: multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_COMPETITION_PHOTO_BYTES, files: MAX_COMPETITION_PHOTOS, fields: 5 } }).array('photos', MAX_COMPETITION_PHOTOS),
  });
  // A news post's form, new or edited, with up to MAX_NEWS_FILES documents.
  uploads.push({
    path: /^\/admin\/news(\/\d+)?$/,
    tooBig: 'A file is over the 10 MB limit.',
    tooMany: `A post can have at most ${MAX_NEWS_FILES} documents.`,
    read: multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_ATTACHMENT_BYTES, files: MAX_NEWS_FILES, fields: 10 } }).array('files', MAX_NEWS_FILES),
  });
  // A new athlete with their card and photo, both optional. The route checks the photo's 1 MB.
  uploads.push({
    path: /^\/club\/fighters$/,
    tooBig: 'A file is over the 5 MB limit. Documents can be up to 5 MB and photos up to 1 MB.',
    read: multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_DOCUMENT_BYTES, files: 2, fields: 12 } }).fields([{ name: 'document', maxCount: 1 }, { name: 'photo', maxCount: 1 }]),
  });
  // A club's batch of athlete documents and photos: fields document_<id> and photo_<id>.
  // Each file may be a 5 MB document; the route checks photos' own 1 MB limit.
  uploads.push({
    path: /^\/club\/fighters\/upload$/,
    tooBig: 'A file is over the 5 MB limit. Documents can be up to 5 MB and photos up to 1 MB.',
    tooMany: `Save at most ${BATCH_UPLOAD_FILES} files at a time.`,
    maxRequest: BATCH_UPLOAD_BYTES,
    back: '/club/fighters/upload',
    read: multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_DOCUMENT_BYTES, files: BATCH_UPLOAD_FILES, fields: 5 } }).any(),
  });
  // The new-competition form carries an optional logo, files and photos.
  // The route checks the logo's and photos' own, smaller limits.
  uploads.push({
    path: /^\/admin\/competitions$/,
    tooBig: 'A file is over the 10 MB limit.',
    read: multer({
      storage: multer.memoryStorage(),
      limits: { fileSize: MAX_ATTACHMENT_BYTES, files: MAX_NEW_COMPETITION_FILES + MAX_COMPETITION_PHOTOS + 1, fields: 40 },
    }).fields([{ name: 'logo', maxCount: 1 }, { name: 'files', maxCount: MAX_NEW_COMPETITION_FILES }, { name: 'photos', maxCount: MAX_COMPETITION_PHOTOS }]),
  });
  // An uploaded database backup: big, so written straight to a temporary file in the
  // backup folder. The route moves it in once checked; anything left is deleted when the
  // answer is sent, whatever happened (a refused CSRF token, the wrong account, a bad file).
  if (backups.dir) {
    uploads.push({
      path: /^\/admin\/backups\/upload$/,
      tooBig: 'That file is over the 2 GB limit.',
      read: multer({
        storage: multer.diskStorage({
          destination: (req, file, done) => {
            fs.mkdirSync(backups.dir, { recursive: true });
            done(null, backups.dir);
          },
          filename: (req, file, done) => done(null, `.upload-${crypto.randomBytes(8).toString('hex')}.partial`),
        }),
        limits: { fileSize: MAX_BACKUP_UPLOAD_BYTES, files: 1, fields: 5 },
      }).single('backup'),
      cleanUp: true,
    });
  }
  // Who may send each upload, checked before a byte is read, so nobody else can make the
  // server hold or write a big body. The routes check again, more closely.
  const mayUpload = (user, path) => {
    if (!user) return false;
    if (path.startsWith('/club/')) return user.role === 'coach' && Boolean(user.club_id);
    if (path === '/admin/backups/upload') return user.role === 'admin' && Boolean(user.owner);
    if (/^\/admin\/competitions\/\d+\//.test(path)) return ['admin', 'organiser'].includes(user.role);
    return user.role === 'admin';
  };
  app.use((req, res, next) => {
    if (req.method !== 'POST' || !req.session.userId || !req.is('multipart/form-data')) return next();
    const upload = uploads.find((u) => u.path.test(req.path));
    if (!upload) return next();
    // Not theirs to send: left unread, so the CSRF check below refuses it.
    if (!mayUpload(db.prepare('SELECT role, owner, club_id FROM users WHERE id = ?').get(req.session.userId), req.path)) return next();
    // Too big as a whole, or of no stated size (chunked): read it through without keeping
    // it, then say so. Nothing is saved, so this needs no CSRF check.
    if (upload.maxRequest && !(Number(req.headers['content-length']) <= upload.maxRequest)) {
      req.session.flash = [...(req.session.flash || []), { type: 'error', text: `That's too much at once. Save at most ${BATCH_UPLOAD_FILES} files (${BATCH_UPLOAD_BYTES / 1024 / 1024} MB) at a time.` }];
      req.on('end', () => res.redirect(upload.back));
      req.resume();
      return undefined;
    }
    if (upload.cleanUp) {
      res.on('close', () => {
        if (req.file && req.file.path) fs.rm(req.file.path, { force: true }, () => {});
      });
    }
    return upload.read(req, res, (error) => {
      if (error) {
        const tooMany = upload.tooMany || `Attach at most ${MAX_NEW_COMPETITION_FILES} files and ${MAX_COMPETITION_PHOTOS} photos at once.`;
        const messages = {
          LIMIT_FILE_SIZE: upload.tooBig,
          LIMIT_FILE_COUNT: tooMany,
          LIMIT_UNEXPECTED_FILE: tooMany,
        };
        req.uploadError = messages[error.code] || 'That upload could not be read. Please try again.';
      }
      next();
    });
  });

  // CSRF: a random value in its own cookie, and every form carries an HMAC of it
  // (with the site's secret, and the account once logged in). Visitors need no
  // session for it, so reading a page never writes to the database.
  app.use((req, res, next) => {
    let seed = readCookie(req.headers.cookie, CSRF_COOKIE);
    if (!/^[a-f0-9]{64}$/.test(seed || '')) {
      seed = crypto.randomBytes(32).toString('hex');
      // Like the session cookie: in production only over HTTPS, where a Secure cookie sticks.
      if (!production || req.secure) res.cookie(CSRF_COOKIE, seed, { httpOnly: true, sameSite: 'lax', secure: production, maxAge: 365 * 24 * 3600 * 1000 });
    }
    req.csrfFor = (userId) => crypto.createHmac('sha256', sessionSecret).update(`${seed}|${userId || ''}`).digest('hex');
    req.csrfToken = req.csrfFor(req.session.userId);
    if (req.method === 'POST' && !tokensMatch(req.body && req.body._csrf, req.csrfToken)) {
      return res.status(403).render('error', {
        ...baseLocals(req),
        title: 'Form expired',
        message: 'This form has expired. Go back, refresh the page and try again.',
      });
    }
    return next();
  });

  function baseLocals(req) {
    // The language before the account is known (pages drawn early, like Form expired).
    const lang = pickLanguage({ cookie: readCookie(req.headers.cookie, LANGUAGE_COOKIE), acceptLanguage: req.headers['accept-language'] });
    return {
      lang,
      t: translator(lang),
      languages: LANGUAGES,
      currentUrl: req.originalUrl,
      // The Settings page: site name, footer, privacy and registration rules.
      site: loadSettings(db),
      emailKinds: EMAIL_KINDS,
      // The site's own address (PUBLIC_URL), for links that must be absolute, like link previews.
      publicUrl: app.locals.notify.publicUrl,
      user: null,
      otherLogins: [],
      csrf: req.csrfToken,
      flash: [],
      BELTS,
      GENDERS,
      WT_KYORUGI_GROUPS,
      wtGroupFor,
      bornRange,
      EVENT_TYPES,
      POOMSAE_EVENTS,
      AGE_FAMILIES,
      POOMSAE_GENDERS,
      POOMSAE_FORMATS,
      MAX_CUT,
      JUDGE_COUNTS,
      mapEmbedUrl,
      WIN_TYPES,
      mapOpenUrl,
      hasKyorugi,
      hasPoomsae,
      poomsaeDivisionTitle,
      formatScore,
      placeText,
      beltName,
      formatDate,
      isRegistrationOpen,
      OPEN_TO,
      SCHOOL_LEVELS,
      schoolLevelsText,
      openToText,
      today,
      timeLeft,
      currentPath: req.path,
      // "pending" becomes "Pending" for display.
      statusLabel: (status) => `${String(status).charAt(0).toUpperCase()}${String(status).slice(1)}`,
      documentLabel,
      documentTypeFor,
      clubInitials,
      clubIconUrl: () => null,
      siteLogoUrl: () => null,
      competitionLogoUrl: () => null,
      maxNewFiles: MAX_NEW_COMPETITION_FILES,
      maxPhotos: MAX_COMPETITION_PHOTOS,
      fileSize: (bytes) => (bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`),
      newsAudiences: AUDIENCES,
      formatBody,
      newsSummary: summary,
      // created_at is SQLite UTC "YYYY-MM-DD HH:MM:SS"; shown as a date in the server's TZ.
      postDate: (value) => new Date(`${String(value).replace(' ', 'T')}Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }),
      eventDatesText: (c) => formatEventDates(getEventDates(db, c.competition_id ?? c.id)),
      deadlineText: (c) => `${formatDate(c.registration_deadline)}, ${c.registration_deadline_time}`,
      // Where a competition is and what to do next, for the bar under its tabs.
      stageOf: (c) => competitionStage(db, c),
    };
  }

  app.use((req, res, next) => {
    Object.assign(res.locals, baseLocals(req));
    if (req.session.userId) {
      let user = db
        .prepare(
          `SELECT u.id, u.email, u.role, u.full_name, u.club_id, c.name AS club_name, u.theme, u.language,
             u.totp_secret IS NOT NULL AS two_step, u.owner, u.must_change_password, u.club_admin, u.email_unconfirmed,
             u.account_name, u.official_permissions, u.official_competitions, u.official_station,
             (SELECT COUNT(*) FROM notifications n WHERE n.user_id = u.id AND n.read_at IS NULL) AS unread,
             CASE WHEN u.club_admin = 1 THEN (SELECT COUNT(*) FROM club_applications a WHERE a.club_id = u.club_id AND a.status = 'pending') ELSE 0 END AS waiting_coaches
           FROM users u LEFT JOIN clubs c ON c.id = u.club_id WHERE u.id = ?`
        )
        .get(req.session.userId);
      // An official whose competitions have all ended is logged out here, and told why.
      if (user && user.role === 'official' && officialExpired(db, user)) {
        delete req.session.userId;
        req.session.flash = [...(req.session.flash || []), { type: 'error', text: 'This account has expired: the competitions it was made for have ended. Ask the organiser to renew it.' }];
        // Straight to the login page, where the notice shows (any other page would use it up).
        if (req.path !== '/login') return res.redirect('/login');
        user = null;
      }
      if (user) {
        const now = Date.now();
        const { session: login } = req;
        // Logins made before this was kept track of start counting now.
        if (!login.loginAt) Object.assign(login, { loginAt: now, seenAt: now });
        const { left, fixed } = sessionLeft(login, user.role, now);
        if (left === 0) {
          endOtherLogins(db, login, req.sessionID);
          ['userId', 'loginAt', 'seenAt', 'device', 'totpSetup'].forEach((key) => delete login[key]);
          login.ended = fixed ? 'day' : 'idle';
          user = null;
          if (NEEDS_LOGIN.test(req.path)) {
            if (req.method === 'GET' && !isBackground(req)) login.returnTo = req.originalUrl;
            return res.redirect('/login');
          }
          // A public page goes on as a visitor, whose forms need a visitor's token.
          req.csrfToken = req.csrfFor(null);
          res.locals.csrf = req.csrfToken;
        } else if (!isBackground(req) && now - login.seenAt >= SEEN_MS) login.seenAt = now;
      }
      if (user) {
        // What this account may do on competition day, and where (officials only: admins
        // have every permission and competition, coaches none of it matters to).
        const access = officialAccess(user);
        // An organiser works, and manages, only the competitions they were given.
        if (user.role === 'organiser') access.competitions = organisedIds(db, user.id);
        user.permissions = access.permissions;
        user.competitionIds = access.competitions;
        user.can = (permission) => ['admin', 'organiser'].includes(user.role) || (user.role === 'official' && access.permissions.has(permission));
        user.works = (competitionId) => !access.competitions || access.competitions.has(Number(competitionId));
        // Runs the competition (an admin, or its organiser); staffAt adds its officials.
        user.manages = (competitionId) => ['admin', 'organiser'].includes(user.role) && user.works(competitionId);
        user.staffAt = (competitionId) => user.role !== 'coach' && user.works(competitionId);
      }
      req.user = user || null;
      res.locals.user = req.user;
    }
    req.site = res.locals.site;
    // The page language: the visitor's choice (cookie or account), else the browser's.
    const lang = pickLanguage({ cookie: readCookie(req.headers.cookie, LANGUAGE_COOKIE), account: req.user && req.user.language, acceptLanguage: req.headers['accept-language'] });
    const locale = localeOf(lang);
    // Emails and notices follow the account's language: until one is picked, the one shown now.
    if (req.user && !req.user.language) {
      db.prepare('UPDATE users SET language = ? WHERE id = ?').run(lang, req.user.id);
      req.user.language = lang;
    }
    req.lang = lang;
    req.t = translator(lang);
    Object.assign(res.locals, {
      lang,
      locale,
      t: req.t,
      languages: LANGUAGES,
      currentUrl: req.originalUrl,
      statusLabel: (status) => req.t(`${String(status).charAt(0).toUpperCase()}${String(status).slice(1)}`),
      formatDate: (value) => formatDate(value, locale),
      postDate: (value) => new Date(`${String(value).replace(' ', 'T')}Z`).toLocaleDateString(locale, { day: 'numeric', month: 'short', year: 'numeric' }),
      eventDatesText: (c) => formatEventDates(getEventDates(db, c.competition_id ?? c.id), locale),
      deadlineText: (c) => `${formatDate(c.registration_deadline, locale)}, ${c.registration_deadline_time}`,
      timeLeft: (c) => timeLeft(c, req.t),
      // Labels built in services ("Court 2", "Bout 14", "No court") in the page language.
      tLabel: labelTranslator(req.t, locale),
    });
    res.locals.otherLogins = otherLogins(db, req.session, req.sessionID).map((o) => o.user);
    res.locals.flash = req.session.flash || [];
    delete req.session.flash;
    req.flash = (type, text) => {
      req.session.flash = [...(req.session.flash || []), { type, text }];
    };
    // Every change to a competition is logged with it, so this is also where open
    // court screens hear about results, bracket changes and schedule updates.
    req.logActivity = (action, summary, competitionId = null) => {
      logActivity(db, { user: req.user, action, summary, competitionId });
      live.notify(competitionId);
    };
    // Club icon links for templates, read from the database once per page when first needed.
    let iconVersions = null;
    res.locals.clubIconUrl = (clubId) => {
      if ((!req.user && !req.site.publicClubIcons) || !clubId) return null;
      iconVersions = iconVersions || clubIconVersions(db);
      const version = iconVersions.get(Number(clubId));
      return version ? `/club-icons/${clubId}?v=${encodeURIComponent(version)}` : null;
    };
    res.locals.siteLogoUrl = () => {
      const logo = cached(db, 'site_logo', () => db.prepare('SELECT uploaded_at FROM site_logo WHERE id = 1').get() || null);
      return logo ? `/site-logo?v=${encodeURIComponent(logo.uploaded_at)}` : null;
    };
    let logoVersions = null;
    res.locals.competitionLogoUrl = (competitionId) => {
      logoVersions = logoVersions || competitionLogoVersions(db);
      const version = logoVersions.get(Number(competitionId));
      return version ? `/competitions/${competitionId}/logo?v=${encodeURIComponent(version)}` : null;
    };
    next();
  });

  // How long this login has left, for the warning before it ends (public/app.js asks in the
  // background, so asking doesn't extend it), and Stay logged in, which does.
  const loginLeft = (req) => (req.user ? sessionLeft(req.session, req.user.role) : { left: 0, fixed: false });
  app.use((req, res, next) => {
    res.locals.loginLeft = loginLeft(req).left;
    next();
  });
  app.get('/session', (req, res) => res.json(loginLeft(req)));
  app.post('/session', (req, res) => {
    if (req.user) req.session.seenAt = Date.now();
    res.json(loginLeft(req));
  });

  // Club icons are only shown to logged-in users, unless the Settings page makes
  // them public. The link changes whenever the icon does, so the browser may keep its copy.
  app.get('/club-icons/:id(\\d+)', (req, res) => {
    const icon = req.user || req.site.publicClubIcons ? getClubIcon(db, Number(req.params.id)) : null;
    if (!icon) return res.status(404).render('error', { title: 'Page not found', message: 'That page does not exist.' });
    res.setHeader('Content-Type', icon.content_type);
    res.setHeader('Cache-Control', `${req.user ? 'private' : 'public'}, max-age=31536000, immutable`);
    return res.send(icon.data);
  });

  // The organiser's logo in the top bar, from the Settings page.
  app.get('/site-logo', (req, res) => {
    const logo = db.prepare('SELECT content_type, data FROM site_logo WHERE id = 1').get();
    if (!logo) return res.status(404).render('error', { title: 'Page not found', message: 'That page does not exist.' });
    res.setHeader('Content-Type', logo.content_type);
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    return res.send(logo.data);
  });

  // A sub-admin who logged in with their emailed one-time password must choose
  // their own before anything else.
  app.use((req, res, next) => {
    if (!req.user || !req.user.must_change_password) return next();
    if (req.path === '/account' || req.path === '/account/password' || req.path === '/logout' || req.path === '/login/switch') return next();
    // The account page explains why.
    return res.redirect('/account#password');
  });

  // When the Settings page requires it, an admin without two-step login can only
  // reach their account page (to set it up) until they have.
  app.use((req, res, next) => {
    if (!req.user || req.user.role !== 'admin' || req.user.two_step || !req.site.require2faAdmins) return next();
    if (req.path.startsWith('/account') || req.path === '/logout' || req.path.startsWith('/login') || req.method === 'GET' && !req.path.startsWith('/admin')) return next();
    req.flash('error', 'Set up two-step login to use the admin pages. The Settings page requires it for admins.');
    return res.redirect('/account#two-step');
  });

  app.use((req, res, next) => {
    closeExpiredCompetitions(db);
    next();
  });

  // PDFs and spreadsheets take real work to build, so one connection gets 60 a
  // minute: plenty for a hall of phones on one Wi-Fi, not for a flood. Staff, who
  // print a lot on competition day, aren't counted.
  const downloadLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: 60,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    skip: (req) => Boolean(req.user && req.user.role !== 'coach'),
    handler: (req, res) => res.status(429).render('error', {
      title: 'Too many downloads',
      message: 'Too many downloads from this connection. Please wait a minute and try again.',
    }),
  });
  app.use((req, res, next) => (/\.(pdf|xlsx|csv)$/.test(req.path) ? downloadLimiter(req, res, next) : next()));

  app.use(publicRoutes);
  app.use(authRoutes);
  // The footer's language switch: remembered in a cookie, and on the account when logged in.
  app.post('/language', (req, res) => {
    const code = String(req.body.language || '');
    if (isLanguage(code)) {
      res.cookie(LANGUAGE_COOKIE, code, { maxAge: 365 * 24 * 3600 * 1000, sameSite: 'lax', httpOnly: true, secure: production });
      if (req.user) db.prepare('UPDATE users SET language = ? WHERE id = ?').run(code, req.user.id);
    }
    const back = String(req.body.back || '/');
    // Only a path on this site, never "//elsewhere" or "/\elsewhere".
    return res.redirect(/^\/(?![/\\])/.test(back) ? back : '/');
  });

  app.use('/home', coachHomeRoutes);
  app.use('/club', clubRoutes);
  app.use('/coach', coachRoutes);
  app.use('/account', accountRoutes);
  app.use('/notifications', notificationRoutes);
  app.use('/admin', organiserGate);
  app.use('/admin/clubs', adminClubRoutes);
  app.use('/admin/news', adminNewsRoutes);
  app.use('/admin/backups', adminBackupRoutes);
  app.use('/admin/system', adminSystemRoutes);
  app.use('/admin/email', adminEmailRoutes);
  app.use('/admin/settings', adminSettingsRoutes);
  // Weigh-in and results first: officials may use them, the rest of /admin they may not.
  app.use('/admin', competitionDayRoutes.router);
  app.use('/admin', adminRoutes);
  app.use('/official', officialRoutes);
  app.use('/screens', screenRoutes);

  app.use((req, res) => {
    res.status(404).render('error', { title: 'Page not found', message: 'That page does not exist.' });
  });

  // eslint-disable-next-line no-unused-vars
  app.use((error, req, res, next) => {
    console.error(error);
    res.status(500).render('error', { title: 'Something went wrong', message: 'Please try again.' });
  });

  return app;
}

module.exports = { createApp };
