# Game Management System

Registration management for taekwondo competitions, starting with kyorugi (sparring).

- **The admin (host)** creates clubs, approves coaches, posts competitions, sets the divisions and registration deadlines, approves or rejects each registration, and generates the bout list as a page and a PDF.
- **Each club's own account** ("Acme Admin 1") is made with the club. It logs in with the club's affiliate email, approves the coaches who apply to join, and works like a coach of the club.
- **Coaches** create an account and apply to join a club. Once the club or an admin approves them, they add the club's athletes and register them for posted competitions.
- **The system** places each fighter in a division by gender, age, belt and weight, and closes registration at the deadline.

Fighters belong to the club, not the coach, so a club keeps its athletes if a coach is removed. A club can have several coaches, and a coach belongs to one club.

## Run it locally

Requires Node.js 20 or newer.

```bash
npm install
```

```bash
npm run seed
```

```bash
npm start
```

Open http://localhost:3000. The seed step creates a demo competition, clubs and fighters. The demo logins are listed at the top of `scripts/seed.js`.

To run the tests:

```bash
npm test
```

## The admin side

- **Dashboard** is an overview: a **Needs attention** list (coach applications and registrations to review, competitions ready to draw or publish, drafts missing a logo or description, email or backup problems), totals for competitions, clubs, athletes, officials and news, what's coming up, recent activity and the latest news.
- **Competitions** is where competitions are created and run: **New competition** (its **Start from** picker fills the form from a past competition and copies its age and weight classes, poomsae age groups, schedule settings and logo; only the name and dates are new), and a card per competition with its registrations, divisions, weigh-in, bout list, results, settings, files and delete. The public list of competitions is still at the site's home page.
- **Map location** on the competition form (optional) puts the venue on a small Google map on the competition page, with an **Open in Google Maps** link. Type the address or place name, or paste a full Google Maps link from a computer's address bar; short share links (maps.app.goo.gl) don't work, so type the address instead. No Google API key is needed.

## How divisions work

Each competition has its own division setup, under **Setup › Age and weight classes**. It shows what's in force first: **Looks right** ticks it off, **Change** opens the boxes. New competitions start from a default template:

| Setting | Default | Check before use |
| --- | --- | --- |
| Cadet, Junior, Senior weight classes | World Taekwondo classes | Confirm against your event's rules |
| Kids weight classes | Placeholder values | Replace with your local rules |
| Belt groups | White, Yellow, Green, Blue, Red, Poom and Black, one group each | The Singapore Taekwondo Federation's belts, and the only ones clubs can select |
| Senior age range | 18 and over | World Taekwondo allows 17, but groups here can't overlap |
| Age calculation | Competition year minus birth year | Can be changed to exact age on the event date |

Each age group row has a **Category** dropdown with World Taekwondo's kyorugi categories: Cadet (12–14), Junior (15–17), Senior (18+), and Senior with the four Olympic weights. Picking one fills in its name, ages and weight classes; choose **Custom** to type your own, as for Kids. The same dropdown is on **Settings** for the defaults new competitions start from.

Weight limits are inclusive: `-45` means up to and including 45 kg, and `+78` is the open class above 78 kg.

Division setup locks once any fighter is registered, as do the event date and age rule. This keeps existing placements correct.

## Event dates

A competition can run on any list of dates, up to 14, so two separate weekends works. Pages show them together, such as "6-7 & 13-14 Feb 2027". Ages are calculated from the first day, and the registration deadline must be on or before it. Once athletes are registered, the first day is locked, but later days can still be added or removed.

## Which belts can enter

**Setup › Age and weight classes** has a **Which belts can enter** table: untick kyorugi or poomsae for a belt that can't enter it in this competition. Coaches then can't enter those athletes in that event and see why, and the public competition page shows the table. In a poomsae pair or team, every athlete's own belt must be allowed. New competitions start with kyorugi from Blue and poomsae from Yellow, as in the federation's Pesta Sukan rules; tick or untick to change that. The table locks once clubs have entered, and **Start from** copies it.

## Registering athletes

**Add athlete** takes the details, belt card and photo on one form (the card and photo can come later), and **Save and add another** goes straight to the next one. An athlete with the same name and year of birth as one already in the club is questioned first. Big photos of cards are made smaller in the browser before they're sent.

On a competition's entry page, coaches tick each athlete for kyorugi, poomsae or both and send them together; pairs and teams are in their own section below. For kyorugi they choose a weight class from a list that only shows classes for that athlete's age group and gender, starting from the class they had last time, and the system works out their age and belt division. Athletes are grouped into those ready to enter, those who need a card first, and those who can't enter, with the reason. If an entry is refused, its tick and weight class stay on the page. While an entry is pending, its coach can change the weight class without withdrawing it. No weight is recorded.

Unless **Settings** says documents aren't required, an athlete can't be entered until their belt document is uploaded: a **grading card** for Blue and Red belts, or a **black belt certificate** for Black belts. Coaches upload a JPG, PNG, WebP or PDF of up to 5 MB from the athlete's page. Files are checked by their contents, not their name, and only the athlete's club and admins can view them. Admins open them from the registration review page.

Documents lock once a registration is approved. Changing a belt between Blue or Red and Black removes the old document, because the new belt needs a different one. Files are stored inside the database, so backing it up covers them too, but it will grow as documents are added. Check how long you should keep these files, especially for minors.

## Activity log

**Activity log** in the admin menu shows who did what and when, and can be filtered by type and competition or exported as CSV. It covers registrations and their rejection reasons, competitions, division setup, draws, schedules, publishing, results, clubs, coach approvals, athletes, document uploads, new accounts and password resets, plus competitions closing at their deadline. Logins and failed tries on real accounts are recorded too, with the kind of browser and device (type **Logins**); views aren't. Entries can't be edited or deleted from the site. Anyone with direct access to the database could still change them.

## Email and password reset

Set `PUBLIC_URL` to the site's address, then set up email in one of two ways:

- **An email service over HTTPS (recommended on Railway).** Some hosts, Railway included on some plans, block outgoing SMTP, so emails fail with "Connection timeout". Set `BREVO_API_KEY` (from [Brevo](https://www.brevo.com), free for a few hundred emails a day) or `RESEND_API_KEY` (from [Resend](https://resend.com)), plus `MAIL_FROM`. Brevo can send from a single verified address, such as your Gmail; Resend needs a domain you own and have verified.
- **SMTP**, on hosts that allow it: `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS` and `MAIL_FROM`. For Gmail, use an App Password with `smtp.gmail.com` and port 587.

An API key wins if both are set. Without either, no email is sent, so password reset won't work. In development, messages are printed to the console instead.

The site emails people about:

- **Password reset:** a link that works once and expires in 1 hour.
- **Confirm your email:** a coach who signs up gets a link that works for 3 days, and can't apply to a club until they've used it. The same goes for a coach who changes their email. Without email set up, nobody is asked.
- **New device:** an admin hears when their account is logged in to from a browser it hasn't used before.
- **Coach applications:** admins hear about new ones, and coaches hear the decision or if they're removed.
- **Registration decisions:** each club gets one summary per review action, with rejection reasons.
- **Deadline reminders:** every approved coach gets one when a deadline is within 3 days. Moving the deadline allows another. With documents required, each coach's reminder also names their own club's athletes who have no card yet (they can't be entered until it's uploaded) and any whose entry there was rejected over their card.
- **Bout lists:** coaches with athletes in the draw hear when it's published.
- **News:** every coach, when the admin ticks **Email this post to every coach** while publishing or editing a post. Saving a draft never emails anyone.
- **Division moves:** an athlete's coaches, when the admin moves them into another division.

If a message fails to send, the error is logged and the page carries on. To find out why emails aren't arriving, open **Email** in the admin menu: it shows the current settings (never the password) and sends a test email, showing the mail server's answer and what to change. For Gmail, use an App Password rather than your normal password, with `SMTP_HOST=smtp.gmail.com` and `SMTP_PORT=587`.

Wherever an account gets an email (sign-up, My account, admins, organisers, coaches, clubs and the club import), the address is checked first: a misspelt provider is refused with a suggestion ("Did you mean ana@gmail.com?"), and so is a domain that doesn't exist or takes no email. Only the part after the @ is looked up, and if the look-up fails the address is let through. This can't spot a wrong name at a real domain: coaches who sign up prove theirs with the link, and **Accounts** shows **Hasn't logged in yet** for invited admins, organisers and club accounts. If an invite can't be sent, the page says so.

## Registration deadlines

Each competition has a deadline date and closing time, set by the admin and shown to coaches with the time left. Registration closes by itself when the time passes, using the server's time zone (`TZ`). To reopen it, edit the competition to set a later deadline, then click **Reopen registration**.

## Club limit per division

**Most athletes from one club per division**, on the competition form, caps how many entries one club can have in a single division (gender, age, belt and weight). Blank means no limit. Coaches see the rule on the competition page and their entry page, and an entry over the limit is refused with the reason. Rejected entries don't count, so rejecting one frees a place. Lowering the limit keeps entries already made, and the admin's own moves (weigh-in, merging divisions) aren't limited.

## A competition's pages

**Manage** on a competition's card opens its **Overview**: entries, how far each job has got, each court's count and next bout, what clubs and visitors can see, and recent activity, updating live. The tabs above it follow the work: **Setup** (Details, Age and weight classes, Logo and files), **Entries** (Registrations, Divisions, Stats), **Bout list**, **Competition day** (Weigh-in, Bout calling, Results, Screens) and **Downloads**. A red dot marks the next thing to do. Officials see only the competition-day pages their account allows.

## Merging small divisions

**Divisions** (under **Entries**) lists every division with entries, kyorugi first and then poomsae, with tabs for **Both events**, **Kyorugi** and **Poomsae** when a competition has both. It flags any kyorugi division with no opponent. Each one offers **Move to**, a list of other divisions of the same gender that have entries, with the closest fit first: the same age and belt groups in the next heavier weight class, then the next lighter, then the nearest age or belt group. Moving updates the athletes' entries, emails their coaches, and shows "moved here from…" with **Undo move**. Like approvals, moves are blocked once a bout list exists. A moved athlete's weigh-in can't be undone until the move is.

## Bout lists

After closing registration, open the competition's **Bout list** tab. It has the same tabs as Divisions and Results, and lays out kyorugi and poomsae the same way: a heading with that event's publish buttons and PDF, a **Draw and schedule** card, then one card per division. For kyorugi, enter the courts and generate it. Bout lists show the running order (bout numbers and courts) without times: the start time, minutes per bout and rest are no longer asked for. Bouts are spread across the competition's event dates, keeping divisions in age order.

- Each division becomes a single-elimination bracket of its approved fighters. Pending fighters are left out.
- Fighters from the same club are drawn into opposite halves, so two club-mates can only meet in the final. Clubs with more fighters are shared as evenly as possible.
- Fighters are placed at random into standard seed positions, so seed numbers show bracket position, not ranking. When a division isn't a full bracket (2, 4, 8, 16 and so on), the top seed positions get first-round byes.
- A fighter alone in a division is listed with no opponent. They get no bout number or court.
- Each division is assigned to one court. Bout numbers restart for each court on each day. On multi-day events, divisions can be pinned to a day, and with more than one court to a chosen court, under **Division days and courts** (Auto shares the rest out around them).
- **Download PDF** exports one A4 page per division. **Update schedule** changes the courts but keeps the draw. **Redraw** replaces the draw with a new random one.

**Publish kyorugi bout list** makes the list public: anyone, without an account, can see every division's bracket at `/competitions/:id/bouts` (linked from the competition page) and download the PDF. Coaches with athletes in it are emailed, and see a summary of each athlete's next bout, the brackets for their divisions, and a PDF of those divisions. Public pages show names, clubs, draws, times and results only, never ages, birth dates or documents. Redrawing hides the list until it's published again.

**Record results** shows each division's bouts in a card with its medallists, kyorugi and then poomsae laid out the same way, with event tabs and a day and court filter. Click the winner and they move into their next bout. Results then appear on the brackets, the PDF and the coaches' pages, and build the medal standings: gold and silver from the final, and bronze for each losing semifinalist. A fighter alone in a division gets no medal and isn't counted. A result can only be undone or changed while the next bout has none. Clear all results before redrawing or deleting a list.

**Bout calling** (on the Results page, and **Competition day** for officials) calls the next bouts to the warm-up area. The **Call next** card has a box for the next five bout numbers after the last call (ticked by default) and, when the day has poomsae, a box for each poomsae category (a performance list or a bracket) under **To call**; tick the bouts, any number of categories or both, then press **Call next** to call them all together. A category that has been called moves to the **Called** tab, where it can be ticked to call it again. **Call other bouts** (folded) calls a chosen court (or every court) and range of bout numbers. Bout numbers restart on each court every day, so "6-10" on every court calls bouts 6 to 10 of each court. The **call screen** (`/screens/:id/calls/:day`, listed with the court screens) shows the latest call in large type, with each called bout's court and athletes and each called category's performers or bracket entrants, and the call before it; it updates live like the court screens. Poomsae bracket bouts share their court's numbering, so a range calls them too. Coaches and visitors see poomsae names only once that poomsae stage is published.

**Anyone can open the screens**, without an account, from **Court screens** on the competition page or the bout list: visitors see only what's published, like coaches, never athletes' photos, and short names if you chose them in Settings.

**The main screen** (`/screens/:id/main/:day`, the first card on the court screens list) is for a big screen in the hall: every court of the day side by side, kyorugi then poomsae, each showing the bout or performer on now with both athletes and clubs, and what's next, with the latest bout call along the bottom. It updates live too.

While a bout list exists, approvals can't change and registration can't reopen. Delete the list first, because any change to the fighters would make the draw wrong.

**Change this division**, under each bracket, edits one division without redrawing the rest, as long as it has no results yet:

- **Swap** two athletes' places in the first round.
- **Withdraw** an athlete, for example after an injury, with an optional reason that their coach sees. Their first opponent gets a bye. If the athlete had the bye themselves, the division is laid out again in seed order. Withdrawn athletes stay out of later redraws.
- **Reinstate** a withdrawn athlete from the list above the brackets. Their division is redrawn to include them.
- **Redraw this division** makes a new random draw for that division only.

## Phones

Visitors without an account see one page: the upcoming competitions, the latest five public news posts below them (**All news** opens the rest), then **Past competitions**, one line each, newest first, with a **Results** button once results are published. A competition moves to Past the day after its last day. Their top bar has just a **Log in** button, and the login page has **Log in** and **Sign up** tabs (Sign up only while coach sign-up is on in Settings).

Logged in, on small screens the menu folds behind a **Menu** button, so the pinned top bar stays short. Without JavaScript the full menu shows instead.

## Call alerts for coaches

When staff call bouts on **Bout calling** (a range of bouts, or a poomsae division), every coach of each club with an athlete in the call gets a notice on **Notifications**, such as "Called to the warm-up area: Lee Ana, bout 12, court 2", in their own language. Only what coaches can already see counts: kyorugi bouts once the bout list is published, poomsae once that stage is. No email is sent, as calls come minutes apart.

Coaches can also turn on **Phone notifications** on the Notifications page for each phone or browser they use, and the call then pops up on that device. It works in Chrome, Edge, Firefox and Samsung Internet, on Android and on computers; on an iPhone (iOS 16.4 or later) the site must first be added to the Home Screen. It needs a key pair for the site: run `node scripts/vapid-keys.js` once and set the two lines it prints, `VAPID_PUBLIC_KEY` and `VAPID_PRIVATE_KEY`, as environment variables (optionally `VAPID_SUBJECT`, a `mailto:` address; `PUBLIC_URL` is used otherwise). Keep the private key secret, and keep the pair: a new one turns everyone's phone notifications off until they turn them on again. Without the keys the card doesn't show and only the in-site notices are sent.

## Android app

The site is also the **GMS** app, made for officials and the tablets at the mats and screens. It's the same site, logins and data, so updates reach it at once.

- **Install the site itself:** in Chrome, **⋮** › **Add to Home screen** › **Install**. It opens on the officials' start page, full screen, with the red and blue disc icon (`public/manifest.webmanifest`, `public/icons/`).
- **Android app file:** admins and officials find **Android app** in the footer (`/official/app`), with the APK to download and install. How it's built and signed is in [android/README.md](android/README.md). The signing key never goes in git.
- **Offline:** the app needs the internet like the site; without a connection it shows a "No connection" page (`public/sw.js` caches only that).
- **Accounts that expire:** an official account set to particular competitions stops working the day after the last of them ends: its sessions end, logging in is refused, and Accounts marks it **Expired**. Adding a competition still to come renews it; accounts for all competitions never expire.
- **Scan login card:** on the login page, a station account logs in by scanning its login QR card with the device's camera (the button shows only where there's a camera). It works in any browser too.
- **Screens stay on:** court screens, mats, judges' sheets and the weigh-in keep the device awake while open. To keep a tablet on one screen, use Android's app pinning (the app page says how).

## Languages

The footer of every page has a language switch: English, 中文, Bahasa Melayu, 한국어 and 日本語. Visitors first see the language their browser asks for. Logged-in users keep their choice on their account, and coaches get their emails and notifications in it. Every page is translated, admin and official pages included; PDFs, spreadsheets and admin emails stay in English, and so do names and what organisers type themselves (division and group names, news). The translations are in `locales/` (one file per language, English phrase to translation) and were drafted by machine, so have a native speaker check them.

## Dark theme

The site follows the device's light or dark setting. Logged-in people can choose **Auto** (follow the device), **Light** or **Dark** on **My account → Theme**; it applies at once and is kept with the account, so every device follows, and the browser keeps using it after logging out. Court screens always stay dark, and printed pages are always light.

## Settings

**Settings** in the admin menu changes the site without a redeploy:

- **Organisation:** the site name (top bar, browser tab, emails), a contact email and footer text, an organiser logo for the top bar, the time zone deadlines close in, and the name emails are sent as (the address stays `MAIL_FROM`'s).
- **Registration:** whether coaches can sign up themselves (when off, add them on **Accounts → Add a coach**, optionally straight into a club), whether athletes need a belt document, which file types it can be, and how many days before a deadline coaches are reminded.
- **Privacy:** athlete names for visitors without an account (full, or one name and initials, as in "Rossi A."), whether club icons show to visitors, deleting athlete documents after a number of days (checked hourly; an athlete still entered in a coming or recent competition keeps theirs), and requiring two-step login for admins.
- **Backups:** how many daily and manual backups to keep, and an address each daily backup is emailed to (up to 7 MB), so a copy survives losing the server's disk. **Check now** sends the newest one straight away.
- **Competition defaults:** the age groups and weight classes, poomsae age groups, schedule, poomsae format, judges, club limit and age rule each new competition starts with. Existing competitions keep their own.

Email keys, passwords and the session secret stay environment variables.

## My account

Everyone can change their name, email, password and theme, and choose which emails they get (decisions, reminders, published lists, division changes, news; admins: coach applications). Security emails always come.

**Keeping accounts safe:**

- **Passwords** are 10 to 72 characters and not easy to guess: common passwords, and ones made mostly of the person's name, email or the site's name, are refused. A few unrelated words work well. Passwords already in use keep working.
- **Logged out when idle:** admins after 1 hour, coaches after 4, officials after 12, with a warning 2 minutes before. Pages that update themselves don't count as use. Everyone logs in again after 24 hours.
- **Wrong passwords:** after five in a row an account waits 1 minute, then longer each time, up to 15. A device that has logged in to the account before isn't held up.
- **One-time passwords** sent to new admins and clubs stop working after 7 days; **Forgot your password?** still works after that.
- **Where you're logged in,** on My account, lists the account's devices and logs out one or all the others.

**Two-step login** asks for a six-digit code from an authenticator app (Google Authenticator, Microsoft Authenticator, 1Password and others) after the password. Setting it up asks for the password, then shows a key to type into the app, then ten one-time recovery codes, shown once. Someone who lost their phone and codes can ask an admin, who can turn it off for them on **Accounts** (for another admin, only the main admin can).

## Downloads and athlete cards

Every file is on the competition's **Downloads** tab, grouped by when it's needed: the bout list (PDF, both events together), entries, athlete cards, the weigh-in list, the paper pack, results and placings. Officials download the weigh-in list and results from those pages.

- **All entries (Excel)**: every kyorugi registration and poomsae entry with club, date of birth, age, belt, division, status and weigh-in result, for insurers and federations. Admin-only, and each download is logged, since it holds minors' details. **Approved kyorugi entries (CSV)** has the approved kyorugi athletes by division.
- **Weigh-in list (Excel)** and **Results (Excel)** (medallists and the club medal table), for admins and officials.
- **Athlete cards (PDF)** (choose **All clubs** or one club first), and **Athlete cards** on the competition's card: portrait cards 9 cm wide and 13 cm tall, four to an A4 page with dashed lines to cut along (print at 100% or "actual size", not "fit to page", so they come out at exactly that size), one per approved athlete, with their photo (or a plain placeholder), name, club with its country code, divisions and a QR code. Admin-only: coaches can't print them. Scanning a code opens the athlete's page for logged-in admins and officials (after logging in if needed): their weigh-in result with a button that opens them in the weigh-in, their bouts with court, time, opponent and result, and their poomsae entries. The code holds only a link, no personal data, and visitors who scan it get the login page.

## Athlete photos

Coaches can add a photo of each athlete from the club dashboard (**Add photo**, or click the athlete's name): JPG or PNG, up to 1 MB. WebP isn't accepted because the card PDF can't print it. Photos are optional; athletes without one show a plain person icon. The photo shows on the club's athlete list, the weigh-in list, the officials' athlete page and the printed athlete card. Only the club, admins and officials can see it, and officials only for athletes entered in that competition. It never appears on public pages.

## Admins and sub-admins

The first admin (the one made from `ADMIN_EMAIL` when the site first starts) is the **main admin**. Only they can add or remove other admins, on **Accounts → Add an admin**: enter a name and email, and the site emails that person a one-time password. When they first log in, they must choose their own password before they can use anything else.

Sub-admins can do everything else an admin can, except: add or remove admins, remove the main admin, turn off any admin's two-step login, download backups, or change the security settings (requiring two-step login for admins, and the off-site backup address). The main admin can remove a sub-admin at any time; they're logged out at once. Sending the invite needs email set up on the live site.

## Several accounts at once

**My account → Other accounts → Add another account** logs in to a second account without leaving the first, which is handy for testing the site as a coach or an official. **Switch account** in the menu then moves between them without a password. Every open tab changes with it; to see two accounts side by side, use a second browser profile or a private window. Each account still ends at its own idle limit, and **Log out of all**, or the account in use timing out, ends them all.

## Who can enter a competition

**Setup → Details → Who can enter** has four choices:

- **International:** every club. This is the default.
- **Local:** Singapore clubs only, going by the country set on **Clubs and coaches**. A club with no country can't enter until an admin sets it.
- **Schools only:** tick the levels that can enter: primary, secondary, tertiary (JC, poly, ITE) or university. An admin marks which clubs are schools, and their levels, on **Clubs and coaches**. A club can have more than one level, and one match is enough.
- **By invite only:** tick the clubs that can enter. Their coaches get an email and a notice once registration is open, and clubs you add later are told when you save. Each club is told once.

Everyone still sees the competition, its bout lists and results. A club that can't enter is told why on its entry page and gets no deadline reminder. The choice can change at any time and keeps entries already made, so check **Registrations** if you narrow it after clubs have entered.

## Organisers

When each competition is run by a different organisation, give it its own organiser: on the competition's **Setup → Details → Organisers**, any admin enters a name and email. A new organiser is emailed a one-time password and chooses their own at first login; someone who already organises another competition just gets this one added. A competition can have several organisers.

An organiser does everything an admin can inside their own competitions (registration, entries and cards, bout lists, the weigh-in, results, downloads) except delete them, and makes **Station logins** for their own officials. They can't create competitions or see anything else: other competitions, the full club and athlete lists, accounts, settings, backups or the activity log. Clubs and coaches are still approved by admins and club accounts.

Access ends 30 days after a competition's last day. **Extend** gives them longer, and **Remove** ends it straight away. A card an organiser checks counts as checked at later competitions too, as it does for admins.

## Competition photos

Each competition can show up to 10 photos on its page, such as the venue or last year's event. Add them on the new-competition form or later on **Logo and files** (several at once; JPG, PNG or WebP, up to 5 MB each), and remove them there. Each opens full size when clicked. Photos follow the competition's visibility: a draft's are seen only by admins, and once published anyone can see them.

## Link previews

A competition's link pasted into WhatsApp, Facebook, Telegram and similar apps shows a preview with its logo, name, dates, venue and, while entries are open, the deadline. Other pages show the site's name, footer text and organiser logo. The links in previews use `PUBLIC_URL`. Apps keep a preview for a while, so a changed logo can take time to show.

## Club countries

### Clubs and their accounts

An admin creates a club on **Clubs and coaches** with its name, **affiliate email** and **WhatsApp number** (with its country code), plus an optional logo and country. That also makes the club's own account, named like **Acme Admin 1**: it logs in with the affiliate email, gets a one-time password there, and must choose its own password straight away. If email isn't set up on the site, the admin is shown the one-time password once instead. **Send a new password** on the club's card emails a fresh one-time password (the old password stops working). A club account still on its one-time password 3 days after it was sent gets one reminder email, pointing to **Forgot password** if the first email is lost. To add many clubs at once, **Import them from a spreadsheet** (under **Add a club**) takes an .xlsx or .csv file with the columns **Club name**, **Country** (optional, code or name), **Affiliate email**, **WhatsApp** and **School levels** (only for schools; leave it blank for a club). It shows a preview first and skips clubs already on the site. Tick **Email each club its login now** to send their logins straight away; otherwise they wait under **Clubs waiting for their login** until you press **Send logins**. A club with more than one manager can have more accounts: **Add another club account** on its card makes Acme Admin 2 (and so on) with its own email and one-time password.

The club account is a coach of its club, so it can add athletes and enter them, and it also has a **Coaches** page: coaches who apply to join the club are listed there (it gets an email and a notice for each), to approve or reject with a reason, and the club's coaches can be removed (their athletes stay with the club). Admins can still approve and remove any club's coaches. The club account can't leave its club or be removed from it. Its **Club details** card (on Coaches) changes the club's WhatsApp number, and its affiliate email with the account's password: the club's main account logs in with that email, so its login moves too, and the old address is told. The WhatsApp number is shown to the club's accounts and admins only (to admins as a tap-to-chat link).

Clubs made before this have no affiliate email: they keep working as before, with admins approving their coaches, until an admin adds the email and WhatsApp number under **Edit club**, which makes the club's account then.

Each club can have a country, set on **Clubs and coaches** (chosen from a list). Its athletes then show the country's three-letter code before the club, as in **SGP · Tigers Taekwondo Club** or **MAS · Dragons Martial Arts**, on the bout lists and their PDF, brackets, court screens, results, the medal table and athlete cards. A club without a country shows its name alone.

## Deleting things

- **Competitions:** an empty draft has a **Delete** button on the admin **Competitions** page. A competition with entries can be deleted once registration is closed: **Delete** opens a page listing what will go (registrations, bouts, results, files), and you type its name to confirm. A backup is made first, so it can be restored. Athletes stay with their clubs.
- **News posts and drafts:** **Delete** on Admin → News.
- **Accounts:** on **Accounts**, coaches can be deleted (their club keeps its athletes and entries) and officials removed. Admin accounts can't be deleted.
- **Clubs** with no coaches or athletes, and **athletes** never entered in a competition, can also be deleted.

## Competition day

**Weigh-in**, on a closed competition, checks each approved athlete against the weight class their coach chose. Athletes over their class are moved up or disqualified, athletes under it can stay or move down, and no-shows are marked. Only the result is kept, not the weight. No-shows and disqualified athletes are left out of the draw.

**TA sheets.** Once both athletes of a bout have made weight and passed inspection, the Weigh-in page prints its TA sheet: the officials' scoring form, filled with the event, date, day, court, bout number, weight class, names and clubs, and each weight class's **hit level** and **PSS size**. Set those on **Setup › Age and weight classes** (the TA sheet card, editable at any time): beside each class is World Taekwondo's published reference where one exists (its 2012 Olympic chart, senior classes only), and **Fill blanks from WT reference** copies it into empty boxes. Hit levels depend on your scoring system, so check them against its own table. Blank values print blank, and starting a new competition from a past one copies them.

**Printing TA sheets by themselves.** The Weigh-in page's **Auto-print on this computer** prints each sheet as it becomes ready, but a browser always shows its print dialog unless Chrome or Edge is started with `--kiosk-printing`. The dependable way is the **print helper** for the weigh-in desk PC ([tools/print-helper](tools/print-helper/gms-print-helper.ps1), copied onto that PC from this repository; the site doesn't offer it for download): a PowerShell script that logs in as the weigh-in station, checks every 10 seconds, and prints waiting sheets with SumatraPDF, a free PDF reader that prints without a dialog. Install SumatraPDF, then run `powershell -ExecutionPolicy Bypass -File gms-print-helper.ps1 -Setup`: it asks for the station's account and password (kept encrypted for that Windows user) and the printer, and then starts at every Windows login. Each sheet prints once, as the site marks it printed, and a copy stays in the helper's folder for two weeks. `-Remove` stops it.

The bout list can also be drawn before the weigh-in. Then the weigh-in still runs, but athletes stay in their weight class: one over their class, or under it and not kept in it, is disqualified (**Disqualify: walkover**). A no-show or disqualified athlete's opponent wins their bout by walkover and moves on. If the athlete had a bye, their next opponent gets the walkover as soon as they are known. Walkovers show as "W.O." on the brackets, PDF and results, can only be taken back by undoing that athlete's weigh-in, and the loser gets no medal.

**Officials** are accounts an admin adds on the **Accounts** page, with a starting password the official can change. They see **Competition day**, where they can run the weigh-in, record results and open court screens for closed competitions. They can't approve entries, draw bout lists, change settings or manage accounts.

**Poomsae.** When creating a competition, choose its **Events**: kyorugi, poomsae, or both (fixed once clubs have entered). Poomsae has individual, pair (2) and team (3) events, divided by age group and then belt group (boys and girls apart), with no weight. Poomsae has its own age groups in **Age and weight classes**, separate from kyorugi's. They start as the World Taekwondo poomsae brackets: Kids (U12), Cadet (U15), Junior (U18), Senior (U30), U40, U50, U60, U65 and Over 65, and you can edit them until clubs enter. Pairs and teams of boys and girls together are mixed, and are placed by their oldest athlete and highest belt. Coaches enter individuals on the same form as kyorugi, and pairs and teams under it, and each athlete can be in one entry per event. Admins approve entries on **Review registrations**, below the kyorugi ones; once registration closes, admins and officials enter each entry's final score (0–10, such as 7.85) on **Results** (the **Poomsae** tab), and places follow, with equal scores sharing a place. A scored entry can't be re-reviewed, and the competition can't reopen while scores exist. Coaches see their own entries' places and scores.

**Poomsae formats.** Each competition picks a **Poomsae format**: **Ranked by score** (highest scores take the medals), **Single elimination** (entries face each other in a bracket, drawn at random with clubs kept apart), or **Score round, then single elimination**. In the last, a division with more entries than **Top entries into the bracket** (16 by default) is scored first, and the top ones go into a bracket seeded by rank, so 1st meets the lowest seed; smaller divisions go straight to the bracket. The admin draws each bracket on the **Bout list** (or all ready ones at once) after every entry is scored and nobody ties on the cut line. Admins and officials then click each bout's winner, who moves on, as in kyorugi. A drawn bracket locks that division's scores and approvals, and can be deleted and redrawn until it has a result. Brackets give gold and silver from the final and bronze to both losing semifinalists; ranked divisions give 1st, 2nd and 3rd. The format is fixed once poomsae has scores or brackets.

The competition's format is the default. On **Divisions**, under **Change this division**, each poomsae division can choose its own **Format**, **Top into the bracket** and **Day**, so for example individuals can run a score round while teams are ranked by score. A division's format is fixed once it has scores or a bracket, but its day can change any time. The poomsae **Draw and schedule** card on the Bout list sets how many of the courts poomsae uses, how divisions get a court and the number of judges; no times are asked for or shown. Each bracket takes its place in the running order when it's drawn: it goes after the brackets already on the court that's free soonest, on its chosen day or the day with the least poomsae, so later draws never move brackets already placed. Saving the schedule, or changing a division's day, puts every bracket in order again. With more than one day or court, **Division days and courts** on the Bout list sets the day and court each poomsae division competes on, like kyorugi's; a poomsae division can go on any of the shared courts.

**Shared courts.** Kyorugi and poomsae share Court 1 and up. On the Bout list's **Both events** tab, one **Draw and schedule** card sets which event runs first on each court, how bouts get a court, and each event's courts (and poomsae's judges), and **Draw both events** draws whatever isn't drawn yet (the kyorugi bout list and every ready poomsae performance list and bracket); the Kyorugi and Poomsae tabs keep their own cards, with Redraw. The order is **Kyorugi first, then poomsae** (the default) or **Poomsae first, then kyorugi**. On each court and day, the event that goes second follows the first, and its bout numbers carry on from the first's, so a court never has two bout 1s. Coaches see their division's day and court; no times are shown anywhere.

**Poomsae performance order.** Ranked divisions and score rounds get a random order for who performs first. After registration closes, click **Make N performance lists** (or **Make performance list** on one division). Each list takes its place in the running order on the poomsae courts with the brackets. A list can be redrawn or cleared until the division has a score, and its entries can't be rejected while they're in it. Poomsae publishes in two stages, each with its own button on the Bout list: **Publish poomsae bout list** (the performance lists, as soon as they're made) and, once brackets are drawn after the score rounds, **Publish poomsae brackets**. Each stage becomes public on the bout list (see below) and emails coaches with entries; brackets drawn after their stage is published show straight away. **Hide poomsae bout list** and **Hide poomsae brackets** take each stage down. Coaches also see their own divisions on their poomsae page. **Download PDF** beside them gives every list and bracket, published or not.

**Designated poomsae and the draw.** Each poomsae age group has a list of designated poomsae, starting from World Taekwondo's recognised poomsae for that age (Cadet: Taegeuk 4 to 8, Koryo, Keumgang, Taebaek, and so on; Kids: Taegeuk 1 to 8). Edit a competition's lists under **Designated poomsae** on **Divisions**, separated by commas. On the **Bout list**, each poomsae division's card has **Spin the wheel**: the site picks two different poomsae from the age group's list at random, and a wheel spins to each one. A division draws once for its performance list (or score round) and once more for its bracket if it has one. The drawn poomsae show on the Bout list, Results, the poomsae court screens and, once that stage is published, the public bout list and PDF. **Spin again** and **Clear** work until that stage has a score or a bracket result. Without JavaScript the button draws straight away, with no wheel.

**Poomsae judges.** Set **Judges** on the poomsae **Draw and schedule** card: 1 (the official enters the final score), 3, 5 or 7. With more than one, each performance gets a box per judge. All must be filled, and the site works out the score: with 5 or more judges the highest and lowest marks are dropped, then the rest are averaged. The marks are kept and shown with the result. The number of judges is fixed once poomsae has scores.

**Poomsae on competition day.** The court screens list (**Court screens**) includes a poomsae screen for each court poomsae uses ("Court 1 · Poomsae"); the main screen shows each court once, with both events in the order they run. Its screen shows who is performing now (or the bout on now), what's next and recent scores, live. **Record results** opens the poomsae mat page for a tablet: score boxes for the performer on now, or **Blue wins** and **Red wins** for a bracket bout, then the next one comes up. Coaches can open poomsae screens once the stage is published.

**Results and medals** (`/competitions/:id/results`, on the competition page) lists every division's gold, silver and bronze, with one club medal table for kyorugi and poomsae together. Visitors and coaches see the events you've published; admins and officials see everything, from **Overall results** on the admin Results page.

**The bout list** (`/competitions/:id/bouts`, **Bout list** on the competition page) is one page for everyone, with or without an account, showing kyorugi and poomsae together. It starts with the running order (each day, court by court: kyorugi courts, then poomsae courts, in running order), linking down to each division's bracket, performance order or poomsae bracket. Only what you've published appears. The same bar on the bout list and on **Results and medals** switches between **Both events**, **Kyorugi** and **Poomsae**, and for a logged-in coach between **All clubs** and **My club**. **Download PDF** gives the same pages with the same filters. Old links to the separate poomsae page still work and open the bout list filtered to poomsae.

**Judges on their phones.** Each judge logs in on their phone with an official account (add them on **Accounts**), opens the poomsae court from **Court screens** (**Judge**) or the mat page, and taps **Score as judge 1**, **2** and so on. They see the performer on now with one big score box, and can change their mark until every judge has scored; then the score is worked out and saved, and the next performer comes up by itself. The mat page shows how many have scored and their marks so far, and an official can still type them in. Nobody can score without logging in, and the activity log shows which official gave each mark.

**How a bout was won.** On the results and mat pages, choosing **How** (World Taekwondo's codes: PTF points, PTG point gap, GDP golden point, SUP superiority, RSC referee stops contest, WDR withdrawal, PUN punitive declaration, DSQ disqualification) and the **Score** (such as 2-1) before tapping the winner is optional. They show with the result and on the court screen.

**No contest.** If both athletes in a bout are out at the weigh-in, the bout becomes a no contest with nobody going through, and the athlete waiting in the next bout gets a walkover. Undoing one of their weigh-ins takes it back.

**Results by mat** is a tablet page for one court on one day, opened with **Record results** on the court screens list or **Open mat view** on a filtered results page. It shows the bout on now with a large **Blue wins** and **Red wins** button, the next bouts, and the last result with **Undo**. It updates live when results come in from elsewhere, and uses the same rules as the results page. Admins and officials can use it.

**Court screens** show one court on one day, for a TV or tablet at the mat: the bout on now with the blue and red athletes, the next three bouts and the latest results. They update live: the moment a result is recorded or a bracket or schedule changes, open screens swap in the new content, and a "Live" marker shows the connection is up. Without JavaScript they reload every 15 seconds instead. Admins and officials can open them once a bout list exists, and coaches once it's published. They need a login, because they show athletes' names.

## Demo competition

To show the site off, the main admin can click **Create demo competition** at the bottom of the admin **Competitions** page. It makes **Demo Open** (a month away, kyorugi and poomsae on six shared courts) with twenty made-up clubs from as many countries, a coach for each, and 300 athletes. Everyone is entered and approved, registration is closed, the kyorugi bout list and the poomsae lists and bracket are drawn, the poomsae are drawn, and everything is published, with no results yet, so you can record results, call bouts and show the screens live. The coaches log in with their club's email, such as `lioncity.coach@demo.invalid` or `harimau.coach@demo.invalid` (all listed under **Accounts**), and one password shown once when you create it. **Remove demo data**, or deleting the demo competition itself, deletes exactly what it made, nothing else. A demo club you have since entered in another competition is kept.

## Deploy it

The app needs a host that runs a long-lived Node process **and** provides a persistent disk, because the database is a single SQLite file. Railway, Fly.io and Render (with a disk) all fit. Serverless hosts such as Vercel and Netlify do not, because their file systems are not persistent.

1. Put this folder in a Git repository and push it to GitHub.
2. Create a service from the repository. The included `Dockerfile` works on hosts that support Docker. Otherwise use the build command `npm ci --omit=dev` and the start command `node server.js`.
3. Attach a persistent volume, for example mounted at `/data`.
4. Set these environment variables:

| Variable | Value |
| --- | --- |
| `NODE_ENV` | `production` |
| `SESSION_SECRET` | A random string of at least 32 characters (see `.env.example`) |
| `ADMIN_EMAIL` | Your admin login email |
| `ADMIN_PASSWORD` | A strong password of at least 10 characters; a common or easily guessed one is refused |
| `PUBLIC_URL` | The site's address, for example `https://example.com`. Links in emails use it. |
| `BREVO_API_KEY` or `RESEND_API_KEY`, and `MAIL_FROM` | An email service's API key and the sender address (see "Email and password reset"). Or `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS` where SMTP isn't blocked. |
| `DATABASE_PATH` | A file on the volume, for example `/data/gms.sqlite` |
| `TZ` | Your time zone, for example `Asia/Manila`. Registration deadlines use it. |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` | Optional: turn on phone notifications for call alerts (see "Call alerts for coaches"). |

The host must serve the site over HTTPS, because login cookies are HTTPS-only in production. The server logs "Starting in production mode, behind a proxy" when `NODE_ENV` is right. On Railway it trusts the proxy's visitor address automatically, so rate limits apply per visitor; elsewhere in production it trusts only a proxy on the same machine (a Cloudflare Tunnel), so a visitor reaching the port directly can't fake their address. Set `TRUST_PROXY=1` only if the proxy runs on another machine. The admin account is created on first start. The server refuses to start in production if a required setting is missing.

On your own Windows PC (for example behind a Cloudflare Tunnel, with the site started by a scheduled task), pushing to GitHub doesn't update the site. Update it in PowerShell opened as administrator:

```powershell
powershell -ExecutionPolicy Bypass -File C:\gms\tools\update-site.ps1
```

It stops the site, pulls, installs, starts it again and waits until `/healthz` answers; if the install fails it goes back to the version it had. `-Dir`, `-Task` and `-Port` change the folder (`C:\gms`), the scheduled task (`GMS site`) and the port (3000). The admin **System** page (under More) then shows the version running, disk space, backups and email.

The database holds personal data, including children's names and dates of birth, so check which data protection rules apply to you.

### Uptime alert

`.github/workflows/uptime.yml` checks every 10 minutes that the live site's `/healthz` address answers `ok` (it does once the database answers), trying three times a minute apart so a redeploy doesn't count. When the site is down the run fails, and GitHub emails the person who last changed that schedule; the run shows under the repository's **Actions** tab, where **Run workflow** checks at once. Set the repository variable `UPTIME_URL` to check another address. GitHub may start scheduled runs a few minutes late, and pauses them in a public repository after 60 days without a commit, so a quiet spell needs a commit or a manual run to restart it.

### Tests before each deploy

`.github/workflows/test.yml` runs `npm test` on GitHub (Node 22, like the `Dockerfile`) for every push to `main` and every pull request; the result shows as a tick or cross beside the commit. It also runs `npm audit`, which fails when a package the site runs on has a known high or critical security hole, and Dependabot (`.github/dependabot.yml`) opens a pull request each week when packages or the workflow's actions have updates: merge one once its tests pass. To stop a failing push from reaching the live site, turn on **Wait for CI** in the Railway service's **Settings**: Railway then deploys a push only after the tests pass.

## Load test

`scripts/load-check.js` shows how many phones a server can take. It imitates people following a competition: each phone keeps the bout screen open, fetches it again together with all the others every 10 seconds (as after a result) and looks at or searches the bout list now and then. Everyone arrives within the first 20 seconds. It only reads public pages, so it changes nothing, but it does load the site: run it when nobody is using it, with a competition whose bout list is published (the demo competition does).

```
node scripts/load-check.js http://localhost:3000 --phones 200 --seconds 60
```

`--competition 5` picks the competition, instead of the first published one on the home page. It prints response times for each kind of page, and says whether the server kept up: no errors, and 95 of 100 pages within a second. On the development PC, 400 phones are fine and 800 are slow but get no errors. To test another computer without Cloudflare or your internet connection in the way, open an SSH tunnel to it (`ssh -N -L 3001:localhost:3000 you@server`) and test `http://localhost:3001`.

## Backups

The server saves a snapshot of the database on a schedule, in a `backups` folder next to the database file (on Railway, `/data/backups`): daily unless **Settings → Backups → How often to back up** says weekly or monthly. It keeps the newest 7 scheduled snapshots, plus the newest 10 made with **Back up now**, unless that page says otherwise, and copies each scheduled snapshot off-site (below). Weekly or monthly means less to store but more to lose if the database is damaged between backups, so press **Back up now** before each competition. Each snapshot is checked before it's kept. Two optional settings change this:

| Variable | Value |
| --- | --- |
| `BACKUP_DIR` | Another folder for backups. Default: `backups` next to the database. |
| `BACKUP_KEEP_DAYS` | How many daily backups to keep until the Settings page sets it. Default: `7`. |

### Off-site storage

To keep a copy away from the Railway volume, set these variables and each scheduled backup is also uploaded to S3-compatible storage, of any size: Cloudflare R2 and Backblaze B2 both have free tiers. Create a bucket and an access key that can write to it, then add:

| Variable | Value |
| --- | --- |
| `OFFSITE_S3_ENDPOINT` | The service's address, for R2 `https://<account id>.r2.cloudflarestorage.com`, for B2 `https://s3.<region>.backblazeb2.com`. |
| `OFFSITE_S3_BUCKET` | The bucket's name. |
| `OFFSITE_S3_ACCESS_KEY_ID`, `OFFSITE_S3_SECRET_ACCESS_KEY` | The access key. |
| `OFFSITE_S3_REGION` | Optional. `auto` for R2 (the default); for B2 the region in its endpoint, such as `us-west-004`. |
| `OFFSITE_S3_PREFIX` | Optional folder in the bucket. Default: `gms-backups/`. |

Storage wins over the off-site email on the Settings page, which only carries backups up to 7 MB. **Backups** shows where the last copy went and has **Send the newest backup off-site now**; when a copy fails, the main admin gets a notice. After each upload the site deletes all but the newest backups in that folder: 3 unless **Settings → Backups → Backups to keep in off-site storage** says otherwise (so monthly backups keep about three months). It only counts and deletes files named like its own backups, so the access key needs permission to list and delete as well as write (R2's **Object Read & Write** has all three). Don't also set a delete-after-days rule on the bucket: with weekly or monthly backups it would delete copies the site means to keep. A backup holds everyone's personal data and password hashes, so keep the bucket private.

**Encrypt the copies.** Set `BACKUP_ENCRYPTION_KEY` to a long passphrase (16 characters or more; a few random words works well) and every off-site copy, in storage or by email, is encrypted with AES-256-GCM and named `….sqlite.enc`. Then someone who gets into the bucket or the mailbox can't read it. Keep the passphrase somewhere safe apart from the site, such as a password manager: without it an encrypted copy can't be restored. **Backups** says whether copies are encrypted. Snapshots on the server itself stay unencrypted, so restoring one of those works as below.

Admins can make a backup and download any of them from **Backups** in the admin menu. Snapshots on the same disk don't survive losing that disk, so **download one regularly**, for example weekly and before each competition, and store it safely. A backup contains everyone's personal data and password hashes.

### Restore a backup

Restoring replaces the live database, so anything after the backup is lost.

**From the site** (the main admin): on the Backups page, open **Restore a backup**. To restore a file from elsewhere (a download, another copy of the site, a decrypted off-site copy), upload it there first; it's checked (a SQLite file that passes the integrity check, with this site's tables, not from a newer version) and kept as an "uploaded" backup. Then choose a backup, type your password and press **Restore**. The server saves the current database as a backup, restarts (it exits with code 1, so Railway and the home start script start it again), and swaps the backup in as it starts. Everyone logs in again.

**With a setting**, if the site won't start:

1. On the Backups page, note the file name of the backup to restore, for example `gms-20270108-063000-daily.sqlite`.
2. Set the variable `RESTORE_BACKUP` to that name and redeploy (on Railway, adding a variable redeploys).
3. On start, the server saves the current database as a new backup first, then swaps in the one you named. Its log says what it did.
4. Remove `RESTORE_BACKUP`. It only restores once, so leaving it set does no harm, but it will log a reminder on each start.

This restores backups still in the backups folder. To restore an encrypted off-site copy (`.sqlite.enc`), first turn it back into a database file on your computer, with the passphrase:

```
BACKUP_ENCRYPTION_KEY="your passphrase" node scripts/decrypt-backup.js gms-20270108-063000-daily.sqlite.enc
```

To restore a copy you downloaded or decrypted without the site, put it in that folder first, or replace the database file by hand while the service is stopped. To look inside a backup, copy it to `data/gms.sqlite` on your computer and run `npm start`.

## Not included yet

- Non-Latin names in the PDF. It uses a standard font, so names in scripts such as Korean or Chinese won't print correctly.
- Poomsae.
