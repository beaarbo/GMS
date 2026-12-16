// An official's start page: competitions past registration, with their
// weigh-in, results and court screens.
const fs = require('fs');
const path = require('path');
const express = require('express');
const { today, weighInCounts, hasBoutList, courtList, getEventDates } = require('../services');
const { requireRole, homeFor } = require('./helpers');

const router = express.Router();

router.get('/', requireRole(['admin', 'organiser', 'official']), (req, res) => {
  if (req.user.role !== 'official') return res.redirect(homeFor(req.user));
  const { db } = req.app.locals;
  // Closed competitions that haven't finished more than a week ago, soonest first.
  const weekAgo = new Date(`${today()}T00:00:00Z`);
  weekAgo.setUTCDate(weekAgo.getUTCDate() - 7);
  const competitions = db
    .prepare(
      `SELECT c.* FROM competitions c
       WHERE c.status = 'closed'
         AND (SELECT MAX(d.event_date) FROM competition_dates d WHERE d.competition_id = c.id) >= ?
       ORDER BY c.event_date, c.id`
    )
    .all(weekAgo.toISOString().slice(0, 10))
    .filter((c) => req.user.works(c.id))
    .map((c) => {
      const bouts = db.prepare('SELECT COUNT(*) AS total, SUM(winner_registration_id IS NOT NULL OR no_contest = 1) AS done FROM bouts WHERE competition_id = ? AND is_bye = 0').get(c.id);
      // Every court of every day, so an official taps straight to their mat; today's marked.
      const dates = getEventDates(db, c.id);
      const days = courtList(db, c).map((d) => ({ ...d, isToday: dates[d.day - 1] === today() }));
      return { ...c, weighIn: weighInCounts(db, c.id), hasBouts: hasBoutList(db, c.id), bouts: { total: bouts.total, done: bouts.done || 0 }, days };
    });
  res.render('official/home', { title: 'Competition day', competitions });
});

// The GMS Android app: an APK that opens this site full screen (android/README.md says how
// it's built). Staff only, as it's made for officials and the tablets at the mats and screens.
const APK = path.join(__dirname, '..', '..', 'android', 'gms.apk');

router.get('/app', requireRole(['admin', 'organiser', 'official']), (req, res) => {
  const stat = fs.statSync(APK, { throwIfNoEntry: false });
  res.render('official/app', {
    title: 'GMS Android app',
    apk: stat ? { megabytes: (stat.size / 1048576).toFixed(1), updated: stat.mtime.toISOString().slice(0, 10) } : null,
  });
});

router.get('/app/gms.apk', requireRole(['admin', 'organiser', 'official']), (req, res, next) => {
  if (!fs.existsSync(APK)) return next();
  res.type('application/vnd.android.package-archive');
  return res.download(APK, 'GMS.apk');
});

// The print helper for the weigh-in desk PC (tools/print-helper): prints TA sheets as they
// become ready, with no dialog. A PowerShell script, so nothing else to install but SumatraPDF.
const PRINT_HELPER = path.join(__dirname, '..', '..', 'tools', 'print-helper', 'gms-print-helper.ps1');
router.get('/app/gms-print-helper.ps1', requireRole(['admin', 'organiser', 'official']), (req, res) => {
  res.type('text/plain');
  return res.download(PRINT_HELPER, 'gms-print-helper.ps1');
});

module.exports = router;
