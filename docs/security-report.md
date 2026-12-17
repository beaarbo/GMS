# GMS security and speed check

Checked on 17 December 2026 against the code on `main` and the live site https://gmstkd.org. Every item has an automated check in `test/securityChecks.test.js` (8 tests, all passing), and the full suite passes (300 tests).

| # | Check | Result | What was found or done |
|---|---|---|---|
| 1 | API keys stay on the server | ✅ Pass | Email, backup storage and push keys are read only from the server's `.env`. The only key a browser gets is the push notification *public* key, which is meant to be public. Test: the session secret never appears in a page. |
| 2 | A signed-in user sees only their own data | ✅ Pass | Club pages look everything up by the coach's own club. Test: a Tigers coach gets "not found" for a Dragons athlete's edit page, card and photo, can't change or remove them, and can't open admin pages. Organisers and officials are limited to their competitions (existing tests). |
| 3 | Every form is checked on the server | ✅ Pass | Each form goes through a server-side reader (names, years, belts, emails, numbers) and a CSRF token check. Test: a nonsense athlete form is refused with nothing saved, and a form without its token gets 403. |
| 4 | `.env` and secret files are hidden | ✅ Pass | Only the `public` folder is served; dotfiles are ignored. Live site: `/.env`, `/.git/config`, `/server.js`, `/package.json`, `/src/app.js`, `/data/gms.sqlite`, `/backups/`, `/android/twa-manifest.json` all return 404. |
| 5 | Passwords are hashed | ✅ Pass | bcrypt for every password; reset, email-confirm and QR login tokens are stored only as SHA-256 hashes. Test checks the stored hash. |
| 6 | Whole app over HTTPS | 🔧 Fixed | HTTPS, HSTS (1 year) and secure cookies were already on. But **http://gmstkd.org answered over plain HTTP** instead of moving to HTTPS. The site now redirects any plain-HTTP visit to `https://gmstkd.org` (308). Also turn on **Always Use HTTPS** in Cloudflare (SSL/TLS → Edge Certificates) so it happens before the request reaches the mini PC. |
| 7 | Rate limits on sign-in and password reset | ✅ Pass | Login: 100 failed tries per connection per 15 minutes, plus a growing wait per account after 5 wrong passwords. Forgot and reset password: 10 per connection per 15 minutes. Test: the 11th reset request gets 429. |
| 8 | Tokens and passwords never logged | ✅ Pass | No request logging; the activity log never stores passwords, tokens or dates of birth, and failed logins are logged without what was typed. Test checks the log after a wrong password, a login and a reset. |
| 9 | Skeleton while content loads | ➖ Not needed | Pages are built on the server, so content arrives with the page; there's nothing to wait for. Live updates swap in already-built parts. Added: pictures show a soft grey block until they load. |
| 10 | Images in a modern format | ➖ Kept as is | Athlete photos, logos and club badges must stay JPG or PNG because the PDFs (bout lists, athlete cards) can't use WebP or AVIF. Big phone photos are already made smaller in the browser before upload (photos up to 1 MB). |
| 10b | Slow work off the request | ✅ Pass | Emails and phone notifications are sent without making the page wait. Backups and off-site copies run on a timer. Busy public pages and PDFs are built once and shared for visitors. The only waits are invites that include a one-time password, so the admin sees it if the email fails. |
| 11 | Lazy-load images below the fold | 🔧 Fixed | Athlete photos, club badges and competition logos now load only when they scroll into view (`loading="lazy"`). The site logo in the header loads straight away. |
| 12 | No stack traces on error pages | ✅ Pass | Errors show "Something went wrong" and are written only to the server log. Live site checked too. |
| 13 | No directory listings | ✅ Pass | Folders like `/icons/` and `/vendor/` return 404 locally and on the live site. |

## To do yourself
1. In Cloudflare, turn on **Always Use HTTPS**.
2. Update the mini PC so the HTTPS redirect and lazy images go live.
