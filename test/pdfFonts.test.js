const test = require('node:test');
const assert = require('node:assert');
const { PDFDocument, needsWideFont } = require('../src/pdfFonts');
const PDFLib = require('pdf-lib');
const { writeTaSheets } = require('../src/taSheet');

const pdfOf = (draw) => new Promise((resolve) => {
  const doc = new PDFDocument({ size: 'A6' });
  const chunks = [];
  doc.on('data', (chunk) => chunks.push(chunk));
  doc.on('end', () => resolve(Buffer.concat(chunks).toString('latin1')));
  draw(doc);
  doc.end();
});

test('only text Helvetica can\'t draw needs the wide font', () => {
  assert.equal(needsWideFont('Rossi Anna'), false);
  assert.equal(needsWideFont('Müller Zoë · “Tigers” – 5 €'), false);
  assert.equal(needsWideFont('王小明'), true);
  assert.equal(needsWideFont('Kim 민준'), true);
  assert.equal(needsWideFont('田中さくら'), true);
});

test('PDFs embed Noto Sans CJK only when a name needs it, and go back to their own font after', async () => {
  const latin = await pdfOf((doc) => doc.font('Helvetica-Bold').text('Rossi Anna'));
  assert.doesNotMatch(latin, /NotoSansCJK/);
  const mixed = await pdfOf((doc) => {
    doc.font('Helvetica-Bold').fontSize(14).text('王小明');
    assert.ok(doc.widthOfString('김민준') > 0);
    doc.text('Rossi Anna');
  });
  assert.match(mixed, /NotoSansCJK/);
  assert.match(mixed, /Helvetica-Bold/, 'the Latin name is still in the chosen font');
});

test('TA sheets draw Chinese and Korean names instead of question marks', async () => {
  const bout = {
    id: 1, date: '2027-01-01', day: 1, court: 1, bout_number: 3, weight_class: '-48 kg', division: 'Cadet · Female', hit_level: '', pss_size: '',
    blue: 'WANG 小明', red: '김 민준', blueNoc: '虎队 (SGP)', redNoc: 'Tigers (KOR)',
  };
  const pdf = await PDFLib.PDFDocument.load(await writeTaSheets({ id: 1, name: 'Open 2027' }, [bout]));
  // The fonts the file holds, by name: the form's own, Helvetica, and Noto for the names.
  const fonts = pdf.context.enumerateIndirectObjects()
    .map(([, object]) => object instanceof PDFLib.PDFDict && object.get(PDFLib.PDFName.of('BaseFont')))
    .filter(Boolean).map(String);
  assert.ok(fonts.some((name) => name.includes('NotoSansCJK')), fonts.join(', '));
  assert.equal(pdf.getPageCount(), 1);
});
