// Athlete belt documents. No database or web imports.

const MAX_DOCUMENT_BYTES = 5 * 1024 * 1024;

const DOCUMENT_LABELS = {
  grading_card: 'grading card',
  black_belt_certificate: 'black belt certificate',
};

// Poom and Black hold a certificate; the belts below them a grading card.
const POOM_RANK = 6;

function documentTypeFor(beltRank) {
  return Number(beltRank) >= POOM_RANK ? 'black_belt_certificate' : 'grading_card';
}

function documentLabel(type) {
  return DOCUMENT_LABELS[type] || 'document';
}

// Works from the file's actual bytes, because a name or browser-supplied type can
// claim anything. Returns null for anything that isn't an allowed format.
function detectFileType(buffer) {
  if (!buffer || buffer.length < 12) return null;
  const startsWith = (bytes) => bytes.every((byte, i) => buffer[i] === byte);
  if (startsWith([0xff, 0xd8, 0xff])) return { contentType: 'image/jpeg', extension: 'jpg' };
  if (startsWith([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return { contentType: 'image/png', extension: 'png' };
  if (buffer.toString('latin1', 0, 4) === 'RIFF' && buffer.toString('latin1', 8, 12) === 'WEBP') {
    return { contentType: 'image/webp', extension: 'webp' };
  }
  if (buffer.toString('latin1', 0, 5) === '%PDF-') return { contentType: 'application/pdf', extension: 'pdf' };
  return null;
}

// Sends a stored file, marked private so browsers and proxies don't keep copies.
function sendDocument(res, document) {
  const { extension } = detectFileType(document.data);
  res.setHeader('Content-Type', document.content_type);
  res.setHeader('Content-Disposition', `inline; filename="athlete-${document.fighter_id}-${document.doc_type}.${extension}"`);
  res.setHeader('Cache-Control', 'private, no-store');
  // Only the site's own pages may show a card in a frame (the Check cards page); nothing in it runs.
  res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'self'");
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.send(document.data);
}

const MAX_ICON_BYTES = 1024 * 1024;
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
// Files attached in one go on the new-competition form. More can follow later.
const MAX_NEW_COMPETITION_FILES = 10;
// Documents on one news post.
const MAX_NEWS_FILES = 5;
// Pictures on a competition's page: how many, and how big each may be.
const MAX_COMPETITION_PHOTOS = 10;
const MAX_COMPETITION_PHOTO_BYTES = 5 * 1024 * 1024;

const OFFICE_TYPES = {
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

// Competition attachments: PDF and pictures by their bytes, plus Word and Excel
// files, which are zip archives, so their name's extension decides which.
function detectAttachmentType(buffer, filename) {
  const known = detectFileType(buffer);
  if (known) return known;
  const extension = String(filename || '').toLowerCase().split('.').pop();
  if (buffer && buffer[0] === 0x50 && buffer[1] === 0x4b && OFFICE_TYPES[extension]) {
    return { contentType: OFFICE_TYPES[extension], extension };
  }
  return null;
}

// Keeps a downloaded file's name readable without letting it break the header.
function safeFilename(filename, extension) {
  const base = String(filename || 'file').replace(/\.[^.]*$/, '').replace(/[^\p{L}\p{N} _().-]+/gu, '').trim().slice(0, 80) || 'file';
  return `${base}.${extension}`;
}

// Sends an attachment as a download, so a browser never runs it as a page.
function sendAttachment(res, file) {
  const ascii = file.filename.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '');
  res.setHeader('Content-Type', file.content_type);
  res.setHeader('Content-Disposition', `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(file.filename)}`);
  res.setHeader('Cache-Control', 'no-cache');
  res.send(file.data);
}

// Club icons are pictures only: no PDF, and no SVG, which can carry scripts.
function detectIconType(buffer) {
  const type = detectFileType(buffer);
  return type && type.contentType.startsWith('image/') ? type : null;
}

// Sends an athlete's photo. Its links carry the upload time, so a browser may
// keep its copy, but never a shared cache: the photo is of a child, often.
function sendPhoto(res, photo) {
  res.setHeader('Content-Type', photo.content_type);
  res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
  return res.send(photo.data);
}

// Athlete photos go on the printed card, and the PDF library reads only JPG and PNG.
function detectPhotoType(buffer) {
  const type = detectFileType(buffer);
  return type && ['image/jpeg', 'image/png'].includes(type.contentType) ? type : null;
}

// Short letters shown when a club has no icon, for example "TT" for Tigers Taekwondo.
function clubInitials(name) {
  const words = String(name || '').split(/\s+/).filter((w) => /^[\p{L}\p{N}]/u.test(w));
  return words.slice(0, 2).map((w) => [...w][0].toUpperCase()).join('') || '?';
}

// Whether an athlete document is one the site accepts: its contents say what it
// is, and the Settings page's document types (any, images or pdf) allow it.
// Returns the type, or null; acceptedDocumentText says what to upload instead.
const DOCUMENT_TYPE_RULES = { any: () => true, images: (t) => t.extension !== 'pdf', pdf: (t) => t.extension === 'pdf' };
const ACCEPTED_DOCUMENT_TEXT = { any: 'a JPG, PNG, WebP or PDF', images: 'a JPG, PNG or WebP picture', pdf: 'a PDF' };

function acceptedDocument(buffer, documentTypes) {
  const type = detectFileType(buffer);
  return type && (DOCUMENT_TYPE_RULES[documentTypes] || DOCUMENT_TYPE_RULES.any)(type) ? type : null;
}

const acceptedDocumentText = (documentTypes) => ACCEPTED_DOCUMENT_TEXT[documentTypes] || ACCEPTED_DOCUMENT_TEXT.any;

// A picture's width and height from its own header (PNG, JPEG, WebP), or null.
function imageSize(buffer) {
  const type = detectFileType(buffer);
  if (!type) return null;
  if (type.extension === 'png' && buffer.length >= 24) return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
  if (type.extension === 'jpg') {
    // Walk the markers to the frame header (SOF0-SOF15, not DHT/JPG/DAC), which holds the size.
    let i = 2;
    while (i + 9 < buffer.length) {
      if (buffer[i] !== 0xff) { i += 1; continue; }
      const marker = buffer[i + 1];
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { width: buffer.readUInt16BE(i + 7), height: buffer.readUInt16BE(i + 5) };
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0xff) { i += marker === 0xff ? 1 : 2; continue; }
      i += 2 + buffer.readUInt16BE(i + 2);
    }
    return null;
  }
  if (type.extension === 'webp' && buffer.length >= 30) {
    const chunk = buffer.toString('latin1', 12, 16);
    if (chunk === 'VP8X') return { width: 1 + buffer.readUIntLE(24, 3), height: 1 + buffer.readUIntLE(27, 3) };
    if (chunk === 'VP8 ') return { width: buffer.readUInt16LE(26) & 0x3fff, height: buffer.readUInt16LE(28) & 0x3fff };
    if (chunk === 'VP8L') {
      const bits = buffer.readUInt32LE(21);
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
  }
  return null;
}

// Card pictures smaller than this on their shorter side are too small to read. PDFs aren't checked.
const MIN_CARD_SIDE = 600;
function cardPictureProblem(buffer) {
  const size = imageSize(buffer);
  if (!size || Math.min(size.width, size.height) >= MIN_CARD_SIDE) return null;
  return `This picture is too small to read (${size.width}×${size.height}). Upload a clearer photo or scan, at least ${MIN_CARD_SIDE} pixels on its shorter side.`;
}

// The Athletes page's batch upload: files per save, and the whole request's size,
// which keeps a big batch from filling the server's memory.
const BATCH_UPLOAD_FILES = 20;
const BATCH_UPLOAD_BYTES = 60 * 1024 * 1024;

module.exports = {
  BATCH_UPLOAD_FILES,
  BATCH_UPLOAD_BYTES,
  acceptedDocument,
  imageSize,
  cardPictureProblem,
  MIN_CARD_SIDE,
  acceptedDocumentText,
  detectPhotoType,
  sendPhoto,
  MAX_DOCUMENT_BYTES,
  MAX_ICON_BYTES,
  MAX_ATTACHMENT_BYTES,
  MAX_NEWS_FILES,
  MAX_NEW_COMPETITION_FILES,
  MAX_COMPETITION_PHOTOS,
  MAX_COMPETITION_PHOTO_BYTES,
  detectIconType,
  detectAttachmentType,
  safeFilename,
  sendAttachment,
  clubInitials,
  documentTypeFor,
  documentLabel,
  detectFileType,
  sendDocument,
};
