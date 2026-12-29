// Tables as CSV or an Excel workbook, for exports. A table is
// { name, headers, rows }; a cell is text, a number, null, { date: 'YYYY-MM-DD' }
// or { money: number }.
const zlib = require('zlib');

// Excel runs CSV text starting with one of these as a formula, and some of what
// is exported was typed by people outside the company.
const csvText = v => (/^[=+\-@\t\r]/.test(v) ? `'${v}` : v);
function csvCell(v) {
  if (v === null || v === undefined) return '';
  if (typeof v === 'object') return v.date ?? Number(v.money).toFixed(2);
  if (typeof v === 'number') return String(v);
  return `"${csvText(String(v)).replace(/"/g, '""')}"`;
}
// The BOM is what makes Excel read it as UTF-8.
const toCsv = ({ headers, rows }) => `\ufeff${[headers, ...rows].map(r => r.map(csvCell).join(',')).join('\r\n')}\r\n`;

const xml = v => String(v).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const colName = n => (n >= 26 ? colName(Math.floor(n / 26) - 1) : '') + String.fromCharCode(65 + (n % 26));

// Styles (cellXfs below): 1 bold, 2 date, 3 money.
function xlsxCell(v, ref, header) {
  if (v === null || v === undefined || v === '') return '';
  if (v.date) return `<c r="${ref}" s="2"><v>${Math.round(Date.parse(v.date) / 86400000) + 25569}</v></c>`;
  if (typeof v === 'object') return v.money === undefined ? '' : `<c r="${ref}" s="3"><v>${Number(v.money)}</v></c>`;
  if (typeof v === 'number') return `<c r="${ref}"><v>${v}</v></c>`;
  return `<c r="${ref}"${header ? ' s="1"' : ''} t="inlineStr"><is><t xml:space="preserve">${xml(v)}</t></is></c>`;
}

const shown = v => (v === null || v === undefined ? '' : typeof v === 'object' ? String(v.date ?? Number(v.money).toFixed(2)) : String(v));
function sheetXml({ headers, rows }) {
  const width = i => Math.min(50, Math.max(headers[i].length, ...rows.slice(0, 500).map(r => shown(r[i]).length)) + 3);
  const all = [headers, ...rows];
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols>${headers.map((h, i) => `<col min="${i + 1}" max="${i + 1}" width="${width(i)}" customWidth="1"/>`).join('')}</cols><sheetData>${all.map((r, y) => `<row r="${y + 1}">${r.map((v, x) => xlsxCell(v, `${colName(x)}${y + 1}`, y === 0)).join('')}</row>`).join('')}</sheetData><autoFilter ref="A1:${colName(headers.length - 1)}${all.length}"/></worksheet>`;
}

const CRC = Array.from({ length: 256 }, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1; return n >>> 0; });
const crc32 = buf => { let c = 0xffffffff; for (const b of buf) c = CRC[(c ^ b) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };

function zip(files) {
  const parts = [], central = [];
  let at = 0;
  for (const [name, text] of files) {
    const data = Buffer.from(text, 'utf8'), packed = zlib.deflateRawSync(data), n = Buffer.from(name);
    // Shared by both headers: version, UTF-8 names, deflate, 1 Jan 2020, sizes.
    const info = Buffer.alloc(26);
    info.writeUInt16LE(20, 0); info.writeUInt16LE(0x800, 2); info.writeUInt16LE(8, 4); info.writeUInt16LE(0x5021, 8);
    info.writeUInt32LE(crc32(data), 10); info.writeUInt32LE(packed.length, 14); info.writeUInt32LE(data.length, 18); info.writeUInt16LE(n.length, 22);
    parts.push(Buffer.from('PK\x03\x04'), info, n, packed);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(at, 10);
    central.push(Buffer.from('PK\x01\x02'), Buffer.from([20, 0]), info, tail, n);
    at += 30 + n.length + packed.length;
  }
  const dir = Buffer.concat(central), end = Buffer.alloc(18);
  end.writeUInt16LE(files.length, 4); end.writeUInt16LE(files.length, 6); end.writeUInt32LE(dir.length, 8); end.writeUInt32LE(at, 12);
  return Buffer.concat([...parts, dir, Buffer.from('PK\x05\x06'), end]);
}

function toXlsx(tables) {
  const head = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n', main = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships', pkg = 'http://schemas.openxmlformats.org/package/2006';
  const type = 'application/vnd.openxmlformats-officedocument.spreadsheetml';
  return zip([
    ['[Content_Types].xml', `${head}<Types xmlns="${pkg}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="${type}.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="${type}.styles+xml"/>${tables.map((t, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="${type}.worksheet+xml"/>`).join('')}</Types>`],
    ['_rels/.rels', `${head}<Relationships xmlns="${pkg}/relationships"><Relationship Id="rId1" Type="${rel}/officeDocument" Target="xl/workbook.xml"/></Relationships>`],
    ['xl/workbook.xml', `${head}<workbook xmlns="${main}" xmlns:r="${rel}"><sheets>${tables.map((t, i) => `<sheet name="${xml(t.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>`],
    ['xl/_rels/workbook.xml.rels', `${head}<Relationships xmlns="${pkg}/relationships">${tables.map((t, i) => `<Relationship Id="rId${i + 1}" Type="${rel}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}<Relationship Id="rId${tables.length + 1}" Type="${rel}/styles" Target="styles.xml"/></Relationships>`],
    ['xl/styles.xml', `${head}<styleSheet xmlns="${main}"><numFmts count="1"><numFmt numFmtId="164" formatCode="yyyy\\-mm\\-dd"/></numFmts><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="4"><xf/><xf fontId="1" applyFont="1"/><xf numFmtId="164" applyNumberFormat="1"/><xf numFmtId="4" applyNumberFormat="1"/></cellXfs></styleSheet>`],
    ...tables.map((t, i) => [`xl/worksheets/sheet${i + 1}.xml`, sheetXml(t)]),
  ]);
}

module.exports = { toCsv, toXlsx };
