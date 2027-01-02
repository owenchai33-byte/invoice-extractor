import { useState, useRef } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import pdfWorker from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import * as XLSX from 'xlsx-js-style';
pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorker;

const fmt = n => n == null ? '' : n.toLocaleString('en-MY', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

async function extractPageText(page) {
  const content = await page.getTextContent();
  const items = content.items.filter(i => i.str.trim()).map(i => ({
    str: i.str.trim(), x: i.transform[4], y: i.transform[5],
  }));
  items.sort((a, b) => {
    const dy = b.y - a.y;
    return Math.abs(dy) > 3 ? dy : a.x - b.x;
  });
  const lines = [];
  let cur = [];
  let lastY = null;
  for (const it of items) {
    if (lastY !== null && Math.abs(it.y - lastY) > 3) {
      if (cur.length) lines.push(cur);
      cur = [];
    }
    cur.push(it);
    lastY = it.y;
  }
  if (cur.length) lines.push(cur);
  return lines;
}

function parsePage(lines) {
  let debtorName = null, acNo = null, stmtDate = null, pageInfo = null;
  const entries = [];
  let balance = null;
  let inTable = false;
  let colDR = null, colCR = null, colBAL = null;

  for (const line of lines) {
    const text = line.map(i => i.str).join(' ');

    if (!debtorName) {
      const dm = text.match(/^Debtor:\s*(.+)/i);
      if (dm) { debtorName = dm[1].trim(); continue; }
    }
    if (!acNo) {
      const am = text.match(/A\/C\s*No\.?:\s*(\S+)/i);
      if (am) { acNo = am[1]; continue; }
    }
    if (!stmtDate) {
      const sm = text.match(/Statement\s*Date:\s*(\d{2}\/\d{2}\/\d{4})/i);
      if (sm) { stmtDate = sm[1]; continue; }
    }
    const pm = text.match(/Page\s*:\s*(\d+)\s*of\s*(\d+)/i);
    if (pm) { pageInfo = { current: +pm[1], total: +pm[2] }; continue; }

    if (/^\s*DATE\b.*\bREF\b/i.test(text) || /^\s*DATE\b.*\bBALANCE\b/i.test(text)) {
      inTable = true;
      for (const it of line) {
        if (it.str === 'DR') colDR = it.x;
        else if (it.str === 'CR') colCR = it.x;
        else if (it.str === 'BALANCE') colBAL = it.x;
      }
      continue;
    }

    const rmMatch = text.match(/RM\s*:\s*(-?[\d,]+\.\d{2})/);
    if (rmMatch) {
      balance = parseFloat(rmMatch[1].replace(/,/g, ''));
      inTable = false;
      continue;
    }
    if (/^RINGGIT\s+MALAYSIA/i.test(text)) continue;
    if (/^CURRENT\b/i.test(text)) { inTable = false; continue; }
    if (/^We shall be grateful/i.test(text)) continue;

    if (inTable) {
      const dateMatch = text.match(/^(\d{2}\/\d{2}\/\d{4})/);
      if (dateMatch) {
        const dateStr = dateMatch[1];
        const typeMatch = text.match(/\b(IN|CN|OR)\b/);
        if (!typeMatch) continue;
        const type = typeMatch[0];

        let ref = '';
        if (type === 'IN') {
          const rm = text.match(/\b(I-\d[\d-]*)/);
          if (rm) ref = rm[1];
        } else if (type === 'CN') {
          const rm = text.match(/\b(CN-[\d/]+)/);
          if (rm) ref = rm[1];
        } else {
          const rm = text.match(/\b(OR-[\d/]+)/);
          if (rm) ref = rm[1];
        }

        let dr = 0, cr = 0;
        for (const it of line) {
          const cleaned = it.str.replace(/,/g, '');
          if (!/^-?\d+\.\d{2}$/.test(cleaned)) continue;
          const val = Math.abs(parseFloat(cleaned));
          const dDR = colDR != null ? Math.abs(it.x - colDR) : Infinity;
          const dCR = colCR != null ? Math.abs(it.x - colCR) : Infinity;
          const dBAL = colBAL != null ? Math.abs(it.x - colBAL) : Infinity;
          const minDist = Math.min(dDR, dCR, dBAL);
          if (minDist === dDR) dr = val;
          else if (minDist === dCR) cr = val;
        }

        entries.push({ date: dateStr, type, ref, dr, cr });
      }
    }
  }

  return { debtorName, acNo, stmtDate, pageInfo, entries, balance };
}

async function parseDebtorPDF(file, onProgress) {
  const arrayBuffer = await file.arrayBuffer();
  const pdf = await pdfjsLib.getDocument({ data: new Uint8Array(arrayBuffer) }).promise;
  const debtors = [];
  let current = null;

  for (let i = 1; i <= pdf.numPages; i++) {
    if (onProgress) onProgress(i, pdf.numPages);
    const page = await pdf.getPage(i);
    const lines = await extractPageText(page);
    const data = parsePage(lines);

    if (!data.debtorName) continue;

    const isNewDebtor = !current || data.debtorName !== current.name ||
      (data.pageInfo && data.pageInfo.current === 1);

    if (isNewDebtor) {
      if (current) debtors.push(current);
      current = {
        name: data.debtorName,
        acNo: data.acNo,
        stmtDate: data.stmtDate,
        entries: [...data.entries],
        balance: data.balance,
      };
    } else {
      current.entries.push(...data.entries);
      if (data.balance != null) current.balance = data.balance;
    }
  }
  if (current) debtors.push(current);

  for (const d of debtors) {
    d.outstandingEntries = [];
    const totalDR = d.entries.filter(e => e.type === 'IN').reduce((s, e) => s + e.dr, 0);
    const totalCR = d.entries.filter(e => e.type !== 'IN').reduce((s, e) => s + e.cr, 0);
    const computedBalance = totalDR - totalCR;

    const hasOR = d.entries.some(e => e.type === 'OR');
    if (!hasOR) {
      for (const e of d.entries) {
        if (e.type === 'IN') d.outstandingEntries.push({ date: e.date, ref: e.ref, amount: e.dr });
        else d.outstandingEntries.push({ date: e.date, ref: e.ref, amount: -e.cr });
      }
    } else {
      const invoices = d.entries.filter(e => e.type === 'IN').map(e => ({ ...e, remaining: e.dr }));
      const credits = d.entries.filter(e => e.type === 'CN');
      const payments = d.entries.filter(e => e.type === 'OR');

      let totalPayments = payments.reduce((s, e) => s + e.cr, 0);
      for (const inv of invoices) {
        if (totalPayments <= 0) break;
        const apply = Math.min(totalPayments, inv.remaining);
        inv.remaining -= apply;
        totalPayments -= apply;
      }

      for (const inv of invoices) {
        if (Math.abs(inv.remaining) > 0.005) {
          d.outstandingEntries.push({ date: inv.date, ref: inv.ref, amount: inv.remaining });
        }
      }
      for (const cn of credits) {
        d.outstandingEntries.push({ date: cn.date, ref: cn.ref, amount: -cn.cr });
      }
      if (totalPayments > 0.005) {
        d.outstandingEntries.push({ date: payments[0].date, ref: 'OVERPAYMENT', amount: -totalPayments });
      }
    }

    d.total = d.outstandingEntries.reduce((s, e) => s + e.amount, 0);
  }

  debtors.sort((a, b) => a.name.localeCompare(b.name));
  return debtors;
}

function generateExcel(debtors, stmtDate) {
  const wb = XLSX.utils.book_new();
  const title = `SUMMARY OF UNPAID SALES INVOICES AS OF ${stmtDate || 'N/A'}`;

  const half = Math.ceil(debtors.length / 2);
  const left = debtors.slice(0, half);
  const right = debtors.slice(half);

  const rows = [];
  rows.push([{ v: title, s: { font: { bold: true, sz: 16 }, alignment: { horizontal: 'center' } } }]);
  rows.push([
    hdr('DATE'), hdr('INVOICE NO.'), hdr('AMOUNT'), null,
    hdr('DATE'), hdr('INVOICE NO.'), hdr('AMOUNT'),
  ]);

  const { rows: lRows, nameIndices: lNames, sumRanges: lSums } = buildDebtorRows(left);
  const { rows: rRows, nameIndices: rNames, sumRanges: rSums } = buildDebtorRows(right);
  const maxLen = Math.max(lRows.length, rRows.length);

  for (let i = 0; i < maxLen; i++) {
    const lr = lRows[i] || [null, null, null];
    const rr = rRows[i] || [null, null, null];
    rows.push([lr[0] || null, lr[1] || null, lr[2] || null, null, rr[0] || null, rr[1] || null, rr[2] || null]);
  }

  const ws = XLSX.utils.aoa_to_sheet(rows);

  const ROW_OFF = 2;
  for (const sr of lSums) {
    const col = 'C';
    const r = sr.subIdx + ROW_OFF;
    const cell = ws[col + (r + 1)];
    if (cell) { cell.f = `SUM(${col}${sr.firstEntry + ROW_OFF + 1}:${col}${sr.lastEntry + ROW_OFF + 1})`; delete cell.v; }
  }
  for (const sr of rSums) {
    const col = 'G';
    const r = sr.subIdx + ROW_OFF;
    const cell = ws[col + (r + 1)];
    if (cell) { cell.f = `SUM(${col}${sr.firstEntry + ROW_OFF + 1}:${col}${sr.lastEntry + ROW_OFF + 1})`; delete cell.v; }
  }

  ws['!merges'] = [{ s: { r: 0, c: 0 }, e: { r: 0, c: 6 } }];

  for (const r of lNames) {
    ws['!merges'].push({ s: { r: r + 2, c: 0 }, e: { r: r + 2, c: 2 } });
  }
  for (const r of rNames) {
    ws['!merges'].push({ s: { r: r + 2, c: 4 }, e: { r: r + 2, c: 6 } });
  }

  ws['!cols'] = [
    { wch: 12 }, { wch: 16 }, { wch: 14 }, { wch: 2 },
    { wch: 12 }, { wch: 16 }, { wch: 14 },
  ];

  XLSX.utils.book_append_sheet(wb, ws, stmtDate ? formatSheetName(stmtDate) : 'Summary');
  return wb;
}

function hdr(text) {
  return { v: text, s: { font: { bold: true, sz: 11 }, border: borderAll(), alignment: { horizontal: 'center' } } };
}

function borderAll() {
  const s = { style: 'thin', color: { rgb: '000000' } };
  return { top: s, bottom: s, left: s, right: s };
}

function buildDebtorRows(debtorList) {
  const rows = [];
  const nameIndices = [];
  const sumRanges = [];
  for (let i = 0; i < debtorList.length; i++) {
    const d = debtorList[i];
    nameIndices.push(rows.length);
    rows.push([
      { v: d.name, s: { font: { bold: true, sz: 11 } } }, null, null,
    ]);
    const firstEntry = rows.length;
    for (const e of d.outstandingEntries) {
      const dateParts = e.date.match(/(\d{2})\/(\d{2})\/(\d{4})/);
      let dateVal = e.date;
      if (dateParts) {
        dateVal = new Date(+dateParts[3], +dateParts[2] - 1, +dateParts[1]);
      }
      rows.push([
        { v: dateVal, t: dateVal instanceof Date ? 'd' : 's', z: 'DD/MM/YYYY', s: { numFmt: 'DD/MM/YYYY', font: { bold: true, sz: 12 } } },
        { v: e.ref, s: { font: { bold: true, sz: 12 } } },
        { v: e.amount, t: 'n', z: '#,##0.00', s: { numFmt: '#,##0.00', font: { bold: true, sz: 12 }, alignment: { horizontal: 'right' } } },
      ]);
    }
    if (d.outstandingEntries.length > 1) {
      const subIdx = rows.length;
      rows.push([
        null, null,
        { v: d.total, t: 'n', z: '#,##0.00', s: { numFmt: '#,##0.00', font: { bold: true, sz: 11 }, alignment: { horizontal: 'right' }, border: { top: { style: 'thin', color: { rgb: '000000' } } } } },
      ]);
      sumRanges.push({ subIdx, firstEntry, lastEntry: subIdx - 1 });
    }
  }
  return { rows, nameIndices, sumRanges };
}

function formatSheetName(dateStr) {
  const m = dateStr.match(/(\d{2})\/(\d{2})\/(\d{4})/);
  if (!m) return 'Summary';
  const months = ['JAN','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC'];
  return months[+m[2] - 1] + m[3].slice(2);
}

const LS_DEBTORS = 'cjk_debtor_summary';
function loadDebtors() { try { const v = JSON.parse(localStorage.getItem(LS_DEBTORS)); return Array.isArray(v) && v.length ? v : null; } catch { return null; } }
function saveDebtors(d) { try { localStorage.setItem(LS_DEBTORS, JSON.stringify(d)); } catch {} }

export default function DebtorSummary() {
  const [file, setFile] = useState(null);
  const [debtors, setDebtors] = useState(loadDebtors);
  const [selected, setSelected] = useState(() => { const d = loadDebtors(); return d ? new Set(d.map((_, i) => i)) : new Set(); });
  const [parsing, setParsing] = useState(false);
  const [progress, setProgress] = useState('');
  const [error, setError] = useState('');
  const [expanded, setExpanded] = useState(new Set());
  const fileRef = useRef(null);

  const handleFile = async (e) => {
    const f = e.target.files?.[0];
    if (!f) return;
    setFile(f);
    setError('');
    setDebtors(null);
    setSelected(new Set());
    setExpanded(new Set());
    setParsing(true);
    setProgress('Reading PDF...');
    try {
      const result = await parseDebtorPDF(f, (page, total) => {
        setProgress(`Parsing page ${page} of ${total}...`);
      });
      setDebtors(result);
      setSelected(new Set(result.map((_, i) => i)));
      saveDebtors(result);
      setProgress('');
    } catch (err) {
      setError(`Failed to parse PDF: ${err.message}`);
    } finally {
      setParsing(false);
    }
  };

  const toggleDebtor = (i) => {
    setSelected(prev => {
      const next = new Set(prev);
      next.has(i) ? next.delete(i) : next.add(i);
      return next;
    });
  };

  const toggleAll = () => {
    if (!debtors) return;
    setSelected(prev => prev.size === debtors.length ? new Set() : new Set(debtors.map((_, i) => i)));
  };

  const handleExport = () => {
    if (!debtors || selected.size === 0) return;
    const included = debtors.filter((_, i) => selected.has(i));
    const stmtDate = debtors[0]?.stmtDate || '';
    const wb = generateExcel(included, stmtDate);
    const buf = XLSX.write(wb, { bookType: 'xlsx', type: 'array' });
    const blob = new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `Debtor_Summary_${stmtDate ? stmtDate.replace(/\//g, '-') : 'export'}.xlsx`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleClear = () => {
    setFile(null);
    setDebtors(null);
    setSelected(new Set());
    setExpanded(new Set());
    setError('');
    setProgress('');
    try { localStorage.removeItem(LS_DEBTORS); } catch {}
    if (fileRef.current) fileRef.current.value = '';
  };

  const toggleExpand = (i) => {
    setExpanded(prev => {
      const next = new Set(prev);
      next.has(i) ? next.delete(i) : next.add(i);
      return next;
    });
  };

  const selectedTotal = debtors ? debtors.filter((_, i) => selected.has(i)).reduce((s, d) => s + d.total, 0) : 0;
  const includedDebtors = debtors ? debtors.filter((_, i) => selected.has(i)) : [];

  const handlePrint = () => window.print();

  return (
    <div className="ds-root">
      <h2 style={{ fontSize: 18, fontWeight: 700, marginBottom: 16 }}>Debtor Outstanding Summary</h2>
      <p style={{ fontSize: 13, color: '#71717a', marginBottom: 16 }}>
        Upload a Debtor Statement PDF to generate an Excel summary of unpaid invoices.
      </p>

      <div style={{ display: 'flex', gap: 10, marginBottom: 20, flexWrap: 'wrap' }}>
        <label style={{
          padding: '8px 16px', background: '#3b82f6', color: '#fff', borderRadius: 6,
          cursor: 'pointer', fontSize: 13, fontWeight: 600,
        }}>
          📄 Upload PDF
          <input ref={fileRef} type="file" accept=".pdf" onChange={handleFile}
            style={{ display: 'none' }} />
        </label>
        {debtors && debtors.length > 0 && (<>
          <button onClick={handleExport} disabled={selected.size === 0} style={{
            padding: '8px 16px', background: selected.size === 0 ? '#9ca3af' : '#16a34a', color: '#fff', borderRadius: 6,
            border: 'none', cursor: selected.size === 0 ? 'not-allowed' : 'pointer', fontSize: 13, fontWeight: 600,
          }}>📥 Download Excel ({selected.size})</button>
          <button onClick={handlePrint} disabled={selected.size === 0} style={{
            padding: '8px 16px', background: selected.size === 0 ? '#9ca3af' : '#2563eb', color: '#fff', borderRadius: 6,
            border: 'none', cursor: selected.size === 0 ? 'not-allowed' : 'pointer', fontSize: 13, fontWeight: 600,
          }}>🖨️ Print ({selected.size})</button>
        </>)}
        {(file || debtors) && (
          <button onClick={handleClear} style={{
            padding: '8px 16px', background: '#ef4444', color: '#fff', borderRadius: 6,
            border: 'none', cursor: 'pointer', fontSize: 13, fontWeight: 600,
          }}>🗑️ Clear</button>
        )}
      </div>

      {parsing && <div style={{ padding: 16, background: '#eff6ff', borderRadius: 8, marginBottom: 16, fontSize: 13 }}>{progress}</div>}
      {error && <div style={{ padding: 16, background: '#fef2f2', borderRadius: 8, marginBottom: 16, fontSize: 13, color: '#dc2626' }}>{error}</div>}

      {debtors && debtors.length > 0 && (
        <div>
          <div style={{
            display: 'flex', justifyContent: 'space-between', alignItems: 'center',
            padding: '12px 16px', background: '#f0fdf4', borderRadius: 8, marginBottom: 16,
          }}>
            <span style={{ fontSize: 14, fontWeight: 600 }}>
              {selected.size} of {debtors.length} debtor{debtors.length !== 1 ? 's' : ''} selected
            </span>
            <span style={{ fontSize: 14, fontWeight: 700 }}>
              Total: RM {fmt(selectedTotal)}
            </span>
          </div>

          <div style={{ maxHeight: 500, overflow: 'auto', border: '1px solid #e5e7eb', borderRadius: 8 }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
              <thead>
                <tr style={{ background: '#f9fafb', position: 'sticky', top: 0 }}>
                  <th style={{ ...th, textAlign: 'center', width: 36 }}>
                    <input type="checkbox" checked={selected.size === debtors.length} onChange={toggleAll}
                      style={{ cursor: 'pointer' }} />
                  </th>
                  <th style={th}>No.</th>
                  <th style={th}>Debtor Name</th>
                  <th style={th}>A/C No.</th>
                  <th style={{ ...th, textAlign: 'center' }}>Items</th>
                  <th style={{ ...th, textAlign: 'right' }}>Outstanding</th>
                  <th style={{ ...th, textAlign: 'right' }}>Statement Bal.</th>
                </tr>
              </thead>
              <tbody>
                {debtors.map((d, i) => (<>
                  <tr key={i} style={{ borderBottom: '1px solid #f3f4f6', opacity: selected.has(i) ? 1 : 0.4, cursor: 'pointer' }} onClick={() => toggleExpand(i)}>
                    <td style={{ ...td, textAlign: 'center' }} onClick={e => e.stopPropagation()}>
                      <input type="checkbox" checked={selected.has(i)} onChange={() => toggleDebtor(i)}
                        style={{ cursor: 'pointer' }} />
                    </td>
                    <td style={td}>{i + 1}</td>
                    <td style={td}><span style={{ marginRight: 6, fontSize: 10, color: '#9ca3af' }}>{expanded.has(i) ? '▼' : '▶'}</span>{d.name}</td>
                    <td style={td}>{d.acNo}</td>
                    <td style={{ ...td, textAlign: 'center' }}>{d.outstandingEntries.length}</td>
                    <td style={{ ...td, textAlign: 'right', fontWeight: 600 }}>{fmt(d.total)}</td>
                    <td style={{ ...td, textAlign: 'right', color: Math.abs(d.total - (d.balance || 0)) > 0.01 ? '#dc2626' : '#16a34a' }}>
                      {d.balance != null ? fmt(d.balance) : '-'}
                    </td>
                  </tr>
                  {expanded.has(i) && d.outstandingEntries.map((e, ei) => (
                    <tr key={`${i}-${ei}`} style={{ background: '#f9fafb', borderBottom: '1px solid #f3f4f6' }}>
                      <td style={td}></td>
                      <td style={td}></td>
                      <td style={{ ...td, paddingLeft: 28, color: '#6b7280', fontSize: 11 }}>{e.date}</td>
                      <td style={{ ...td, color: '#6b7280', fontSize: 11 }}>{e.ref}</td>
                      <td style={td}></td>
                      <td style={{ ...td, textAlign: 'right', fontSize: 11, color: e.amount < 0 ? '#dc2626' : '#374151' }}>{fmt(e.amount)}</td>
                      <td style={td}></td>
                    </tr>
                  ))}
                </>))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {includedDebtors.length > 0 && (
        <div className="ds-print-view">
          <div className="ds-p-header">
            SUMMARY OF UNPAID SALES INVOICES AS OF {debtors[0]?.stmtDate || 'N/A'}
          </div>
          <div className="ds-p-cols">
            {includedDebtors.map((d, i) => <PrintDebtorBlock key={i} d={d} />)}
          </div>
        </div>
      )}
      <style>{DS_CSS}</style>
    </div>
  );
}

const th = { padding: '8px 10px', textAlign: 'left', fontSize: 11, fontWeight: 600, color: '#374151', borderBottom: '2px solid #e5e7eb' };
const td = { padding: '6px 10px', fontSize: 12, color: '#374151' };

function PrintDebtorBlock({ d }) {
  return (
    <div className="ds-p-debtor">
      <div className="ds-p-name">{d.name}</div>
      {d.outstandingEntries.map((e, i) => (
        <div key={i} className="ds-p-entry">
          <span className="ds-p-date">{e.date}</span>
          <span className="ds-p-ref">{e.ref}</span>
          <span className="ds-p-amt">{fmt(e.amount)}</span>
        </div>
      ))}
      {d.outstandingEntries.length > 1 && (
        <div className="ds-p-entry ds-p-total">
          <span className="ds-p-date"></span>
          <span className="ds-p-ref"></span>
          <span className="ds-p-amt">{fmt(d.total)}</span>
        </div>
      )}
    </div>
  );
}

const DS_CSS = `
.ds-root{padding:24px;max-width:1000px;margin:0 auto}
.ds-print-view{display:none}
@media print{
  .ds-root>*:not(.ds-print-view){display:none!important}
  .ds-print-view{display:block!important}
  .ds-p-header{text-align:center;font-size:16px;font-weight:700;margin-bottom:8px}
  .ds-p-cols{column-count:2;column-gap:24px}
  .ds-p-debtor{break-inside:avoid;page-break-inside:avoid;margin-bottom:4px}
  .ds-p-name{font-weight:700;font-size:12px;padding:1px 0;border-bottom:1px solid #ccc}
  .ds-p-entry{display:flex;font-size:10px;padding:1px 0}
  .ds-p-date{width:76px;flex-shrink:0}
  .ds-p-ref{flex:1}
  .ds-p-amt{width:74px;text-align:right;flex-shrink:0}
  .ds-p-total .ds-p-amt{font-weight:700;border-top:1px solid #000}
  @page{size:A4 portrait;margin:8mm 10mm}
}
`;
