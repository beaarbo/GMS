// Admins write, edit and delete news posts, and keep drafts that only admins see until published.
const express = require('express');
const { listNews, getNews, createNews, updateNews, deleteNews, listNewsFiles, getNewsFile, addNewsFile, deleteNewsFile } = require('../services');
const { detectAttachmentType, safeFilename, MAX_NEWS_FILES } = require('../documents');
const { readPost } = require('../news');
const { notifyNewsPosted } = require('../notifications');
const { requireRole, notFound } = require('./helpers');

const router = express.Router();
router.use(requireRole('admin'));

const EMPTY = { title: '', body: '', audience: 'public', pinned: 0 };
const findPost = (req) => getNews(req.app.locals.db, req.params.id, { drafts: true });

function form(res, { post = EMPTY, action, errors = [], status = 200, editing = false }) {
  return res.status(status).render('admin/news_form', {
    title: !editing ? 'New news post' : post.draft ? 'Edit draft' : 'Edit news post',
    post,
    action,
    errors,
    editing,
    files: post.id ? listNewsFiles(res.app.locals.db, post.id) : [],
    maxFiles: MAX_NEWS_FILES,
  });
}

// The documents chosen on the form, checked before anything is saved. have: how many
// the post already has, as a post keeps at most MAX_NEWS_FILES.
function readFiles(req, have = 0) {
  if (req.uploadError) return { errors: [req.uploadError] };
  const chosen = (req.files || []).filter((f) => f.size > 0);
  if (have + chosen.length > MAX_NEWS_FILES) return { errors: [`A post can have at most ${MAX_NEWS_FILES} documents; it has ${have}. Remove one first.`] };
  const errors = [];
  const files = chosen.map((f) => {
    const type = detectAttachmentType(f.buffer, f.originalname);
    if (!type) errors.push(`${f.originalname} isn't accepted. Attach a PDF, Word (.docx), Excel (.xlsx), JPG, PNG or WebP file.`);
    return type && { filename: safeFilename(f.originalname, type.extension), contentType: type.contentType, data: f.buffer };
  });
  return { files, errors };
}

function saveFiles(req, newsId, files) {
  files.forEach((file) => addNewsFile(req.app.locals.db, newsId, { ...file, userId: req.user.id }));
  return files.length ? ` with ${files.length} document${files.length === 1 ? '' : 's'}` : '';
}

router.get('/', (req, res) => {
  res.render('admin/news', { title: 'News', posts: listNews(req.app.locals.db, { signedIn: true, drafts: true, limit: 500 }) });
});

router.get('/new', (req, res) => form(res, { action: '/admin/news' }));

// Emails the post to every coach when the admin ticked the box. Sending runs in
// the background, so the page doesn't wait on the mail service; send() never throws.
function emailCoaches(req, post) {
  if (req.body.email_coaches !== '1') return 0;
  const { db, notify } = req.app.locals;
  const coaches = db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'coach'").get().n;
  if (coaches > 0) notifyNewsPosted(notify, post);
  return coaches;
}

const emailedText = (n) => (n > 0 ? ` It's being emailed to ${n} coach${n === 1 ? '' : 'es'}.` : '');

// The form's Save draft button sends draft=1. Coaches are never emailed about a draft.
function draftSaved(req, res, id, title, attached) {
  req.logActivity('news.draft_saved', `Saved news draft: ${title}${attached}`);
  req.flash('success', 'Draft saved. Only admins can see it until you publish it.');
  return res.redirect(`/admin/news/${id}/edit`);
}

router.post('/', (req, res) => {
  const draft = req.body.draft === '1';
  const { values, errors } = readPost(req.body, { draft });
  const upload = readFiles(req);
  errors.push(...upload.errors);
  if (errors.length > 0) return form(res, { post: { ...values, email_coaches: req.body.email_coaches === '1' }, action: '/admin/news', errors, status: 400 });
  const { db } = req.app.locals;
  let attached = '';
  const id = db.transaction(() => {
    const newId = createNews(db, { ...values, draft: draft ? 1 : 0 }, req.user.id);
    attached = saveFiles(req, newId, upload.files);
    return newId;
  })();
  if (draft) return draftSaved(req, res, id, values.title, attached);
  const emailed = emailCoaches(req, { ...values, id });
  req.logActivity('news.posted', `Posted news: ${values.title}${attached}${emailed ? `, emailed to ${emailed} coaches` : ''}`);
  req.flash('success', req.t('News post published.{value}', { value: (emailedText(emailed)) }));
  return res.redirect(`/news/${id}`);
});

router.get('/:id(\\d+)/edit', (req, res) => {
  const post = findPost(req);
  if (!post) return notFound(res);
  return form(res, { post, action: `/admin/news/${post.id}`, editing: true });
});

router.post('/:id(\\d+)', (req, res) => {
  const { db } = req.app.locals;
  const post = findPost(req);
  if (!post) return notFound(res);
  const draft = req.body.draft === '1';
  const { values, errors } = readPost(req.body, { draft });
  // Another admin may have published it while this form was open.
  if (draft && !post.draft) errors.push('This post has already been published, so it can\'t be saved as a draft. Save changes updates it for everyone who can see it.');
  const upload = readFiles(req, listNewsFiles(db, post.id).length);
  errors.push(...upload.errors);
  if (errors.length > 0) {
    return form(res, { post: { ...values, id: post.id, draft: post.draft }, action: `/admin/news/${post.id}`, errors, status: 400, editing: true });
  }
  let attached = '';
  db.transaction(() => {
    updateNews(db, post.id, { ...values, draft: draft ? 1 : 0 });
    attached = saveFiles(req, post.id, upload.files);
  })();
  if (draft) return draftSaved(req, res, post.id, values.title, attached);
  const emailed = emailCoaches(req, { ...values, id: post.id });
  req.logActivity(post.draft ? 'news.posted' : 'news.updated', `${post.draft ? 'Posted' : 'Updated'} news: ${values.title}${attached}${emailed ? `, emailed to ${emailed} coaches` : ''}`);
  req.flash('success', req.t(post.draft ? 'News post published.{value}' : 'News post updated.{value}', { value: (emailedText(emailed)) }));
  return res.redirect(`/news/${post.id}`);
});

router.post('/:id(\\d+)/files/:fileId(\\d+)/delete', (req, res) => {
  const { db } = req.app.locals;
  const post = findPost(req);
  const file = post && getNewsFile(db, post.id, req.params.fileId);
  if (!file) return notFound(res);
  deleteNewsFile(db, post.id, file.id);
  req.logActivity('news.file_removed', `Removed ${file.filename} from news: ${post.title}`);
  req.flash('success', req.t('{filename} removed.', { filename: (file.filename) }));
  return res.redirect(`/admin/news/${post.id}/edit`);
});

router.post('/:id(\\d+)/delete', (req, res) => {
  const { db } = req.app.locals;
  const post = findPost(req);
  if (post && deleteNews(db, post.id)) {
    req.logActivity('news.deleted', `Deleted news${post.draft ? ' draft' : ''}: ${post.title}`);
    req.flash('success', post.draft ? 'Draft deleted.' : 'News post deleted.');
  }
  return res.redirect('/admin/news');
});

module.exports = router;
