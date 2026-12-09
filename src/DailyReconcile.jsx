import { useState, useRef, useEffect } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import pdfWorker from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorker;

const LS_KEY = 'dr_saved';
const DR_VER = 1;

async function parseBankCredits(arrayBuffer) {
  const pdf = await pdfjsLib.getDocument({ data: new Uint8Array(arrayBuffer) }).promise;
  const credits = [];
  let currentDate = '';

  let pendingTxn = null;
  let pastHeader = false;
  const flush = () => { if (pendingTxn && pendingTxn.credit > 0) credits.push(pendingTxn); pendingTxn = null; };
  const isJunk = (s) => /computer generated (statement|receipt)|terima kasih|thank you for banking|privacy notice|notis privasi|excellence is our commitment|perhatian|attention|no signature is required|bank for the people|public bank berhad|public islamic bank|printed date/i.test(s);

  for (let p = 1; p <= pdf.numPages; p++) {
    const page = await pdf.getPage(p);
    const content = await page.getTextContent();
    const items = content.items.filter(i => i.str.trim());

    const rowMap = new Map();
    for (const item of items) {
      const y = Math.round(item.transform[5] * 10) / 10;
      let matched = false;
      for (const [ky] of rowMap) {
        if (Math.abs(ky - y) < 3) { rowMap.get(ky).push(item); matched = true; break; }
      }
      if (!matched) rowMap.set(y, [item]);
    }

    const rows = [...rowMap.entries()].sort((a, b) => b[0] - a[0]);

    for (const [, rowItems] of rows) {
      const sorted = rowItems.sort((a, b) => a.transform[4] - b.transform[4]);
      let date = '', text = '', debit = '', credit = '', balance = '';

      for (const item of sorted) {
        const x = item.transform[4];
        const v = item.str.trim();
        if (x < 80) date = v;
        else if (x < 300) text = text ? text + ' ' + v : v;
        else if (x < 375) debit = v;
        else if (x < 460) credit = v;
        else balance = v;
      }

      const rowAll = [date, text, debit, credit, balance].join(' ');
      if (/TRANSACTION|TARIKH/i.test(rowAll) && /DEBIT|KREDIT|CREDIT|BAKI|BALANCE/i.test(rowAll)) { pastHeader = true; continue; }
      if (/^(TARIKH|DATE)$/i.test(text) || /^(URUS NIAGA|TRANSACTION)$/i.test(text)) { pastHeader = true; continue; }
      if (/DEBIT|KREDIT|CREDIT|BAKI|BALANCE/i.test(text) && !date && !debit && !credit) { pastHeader = true; continue; }
      if (!pastHeader) continue;

      if (/bal(ance)?\s*(from last|b\/f|brought\s*forward)/i.test(text) || /baki\s*(dari|b\/f)/i.test(text)) {
        currentDate = date || currentDate;
        continue;
      }
      if (/bal(ance)?\s*c\/f/i.test(text) || /baki\s*(c\/f|ke\s*hadapan)/i.test(text)) { flush(); continue; }

      const dateMatch = date && date.match(/^(\d{2}\/\d{2})(\/\d{2,4})?$/);
      if (dateMatch) currentDate = dateMatch[1];

      const parseAmt = (s) => { if (!s) return 0; return parseFloat(s.replace(/,/g, '')) || 0; };
      const cVal = parseAmt(credit);
      const dVal = parseAmt(debit);

      if (dVal > 0 || cVal > 0) {
        flush();
        pendingTxn = { date: currentDate, description: text, debit: dVal, credit: cVal, page: p };
      } else if (text && !isJunk(text)) {
        if (pendingTxn) pendingTxn.description += '\n' + text;
        else if (credits.length > 0) credits[credits.length - 1].description += '\n' + text;
      }
    }
    flush();
  }
  return credits;
}

function shortName(desc) {
  const full = desc.replace(/\n/g, ' ');

  if (/^DEP-CASH/i.test(full)) return 'CASH DEPOSIT';
  if (/^DEP-(LOC|HSE) CHEQ/i.test(full)) return 'CHEQUE DEPOSIT';
  if (/^INW CLG CHEQ/i.test(full)) return 'INWARD CHEQUE';

  const afterSB = full.match(/TRADING\s+SB\s+(.+)/i);
  if (afterSB) {
    const name = afterSB[1].replace(/QR\s*REF\s*NO:\S*/gi, '').replace(/\b\d{8,}\b/g, '').trim();
    if (name && /[A-Za-z]{2,}/.test(name)) return name;
  }

  const beforeCJK = full.match(/NO:\d+([A-Z][A-Za-z\s.'&()\-]+?)\s+CHAI\s+JEE\s+KIONG/i);
  if (beforeCJK && beforeCJK[1].trim().length >= 3 && /\s/.test(beforeCJK[1].trim())) return beforeCJK[1].trim();

  if (/TRSF|TSFR/i.test(full)) {
    const m = full.match(/NO:\d+(?:X+\d*)?\s*([A-Z].+)/i);
    if (m) {
      const name = m[1].replace(/\s+(Drinks|CjkCjk)\s*$/i, '').replace(/PAYMENT$/i, '').replace(/\s+INV:.*$/i, '').replace(/CHAI JEE KIONG.*/i, '').trim();
      if (name.length >= 3) return name;
    }
  }

  if (/^DEP-ECP/i.test(full)) {
    const lines = desc.split('\n').map(l => l.trim()).filter(Boolean);
    for (const l of lines.slice(1)) {
      if (/^NO:/i.test(l) || /IMEPS/i.test(l)) continue;
      const clean = l.replace(/^\d+/, '').replace(/\b(MBBOTC|AMBGIRO|HSB)\b.*/gi, '').trim();
      if (clean.length >= 3 && /[A-Za-z]{3,}/.test(clean)) return clean;
    }
  }

  let name = full.replace(/^DUITNOW.+?(CR|DR)[-\s]*/i, '').replace(/^TSFR FUND.+?(CR|DR)[-\s]*/i, '').replace(/^DEP-\S+[-\s]*/i, '').replace(/NO:\S+/g, '').replace(/QR\s*REF/gi, '').replace(/CHAI JEE KIONG/gi, '').replace(/TRADING\s*SB/gi, '').replace(/\b\d{6,}\b/g, '').replace(/\s+/g, ' ').trim();
  return name && /[A-Za-z]{2,}/.test(name) ? name : desc.split('\n')[0].substring(0, 40);
}

function loadSaved() {
  try {
    const s = localStorage.getItem(LS_KEY);
    if (s) {
      const d = JSON.parse(s);
      if (d && d.v === DR_VER && d.credits) return d;
    }
  } catch {}
  return null;
}

const fmtAmt = (n) => n ? n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '-';

export default function DailyReconcile() {
  const saved = useRef(loadSaved());
  const [credits, setCredits] = useState(saved.current?.credits || null);
  const [checked, setChecked] = useState(() => new Set(saved.current?.checked || []));
  const [selectedDate, setSelectedDate] = useState(() => {
    if (saved.current?.credits?.length) {
      const dates = [...new Set(saved.current.credits.map(t => t.date))];
      return dates[0] || null;
    }
    return null;
  });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [dragging, setDragging] = useState(false);
  const fileRef = useRef(null);

  useEffect(() => {
    if (credits) {
      try {
        localStorage.setItem(LS_KEY, JSON.stringify({ v: DR_VER, credits, checked: [...checked] }));
      } catch {}
    }
  }, [credits, checked]);

  const handleFiles = async (files) => {
    if (!files || files.length === 0) return;
    setError('');
    setLoading(true);
    try {
      let all = [];
      for (const file of files) {
        const buf = await file.arrayBuffer();
        const parsed = await parseBankCredits(buf);
        all = all.concat(parsed);
      }
      all.sort((a, b) => {
        const [da, ma] = (a.date || '').split('/').map(Number);
        const [db, mb] = (b.date || '').split('/').map(Number);
        return (ma - mb) || (da - db);
      });
      if (!all.length) {
        setError('No credit transactions found in this PDF.');
      } else {
        setCredits(all);
        setChecked(new Set());
        const dates = [...new Set(all.map(t => t.date))];
        setSelectedDate(dates[0] || null);
      }
    } catch (err) {
      setError('Could not read PDF: ' + (err.message || 'unknown error'));
    }
    setLoading(false);
  };

  const handleDrop = (e) => {
    e.preventDefault();
    setDragging(false);
    const files = e.dataTransfer.files;
    if (files?.length) handleFiles([...files].filter(f => /\.pdf$/i.test(f.name)));
  };

  const clearAll = () => {
    localStorage.removeItem(LS_KEY);
    setCredits(null);
    setChecked(new Set());
  };

  const toggleCheck = (idx) => setChecked(prev => { const next = new Set(prev); if (next.has(idx)) next.delete(idx); else next.add(idx); return next; });

  const dates = credits ? [...new Set(credits.map(t => t.date))] : [];
  const activeDate = selectedDate || (dates.length > 0 ? dates[0] : null);
  const filtered = credits ? credits.filter(t => t.date === activeDate) : [];
  const filteredWithIdx = filtered.map(t => ({ txn: t, idx: credits.indexOf(t) }));
  const checkedCount = filteredWithIdx.filter(({idx}) => checked.has(idx)).length;
  const dailyTotal = filtered.reduce((s, t) => s + t.credit, 0);

  return (
    <div className="dr-root">
      <style>{CSS}</style>
      <div className="dr-bar">
        <h1>DAILY RECONCILE</h1>
        <span style={{ fontSize: 11, color: '#a1a1aa', fontWeight: 400 }}>Upload daily bank statement · Verify each credit against cashier's record</span>
        {credits && <button className="dr-clear" onClick={() => { if (window.confirm('Clear all daily reconcile data?')) clearAll(); }}>Clear All</button>}
      </div>
      <div className="dr-body">
        {!credits && (
          <div className="dr-upload-area">
            <div
              className={`dr-upload${dragging ? ' drag' : ''}`}
              onClick={() => fileRef.current?.click()}
              onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
              onDragLeave={() => setDragging(false)}
              onDrop={handleDrop}
            >
              <div className="dr-icon">📋</div>
              <div className="dr-label">Click to upload or drag & drop</div>
              <div className="dr-hint">Public Bank daily statement PDF</div>
            </div>
            <div className="dr-privacy">🔒 100% browser-side — your bank data never leaves this device</div>
          </div>
        )}
        <input
          ref={fileRef}
          type="file"
          accept=".pdf"
          style={{ display: 'none' }}
          multiple
          onChange={(e) => { const f = e.target.files; if (f?.length) handleFiles([...f]); e.target.value = ''; }}
        />

        {loading && <div className="dr-loading">Reading bank statement...</div>}
        {error && <div className="dr-error">{error}</div>}

        {credits && (
          <>
            <div className="dr-summary">
              <div style={{ fontSize: 12, color: '#15803d' }}>
                <strong style={{ color: '#166534' }}>Statement parsed</strong> — {filtered.length} credits for {activeDate || '—'}
                <span style={{ marginLeft: 12, fontWeight: 700, color: checkedCount === filtered.length ? '#166534' : '#d97706' }}>
                  {checkedCount}/{filtered.length} verified
                </span>
              </div>
              <button className="dr-upload-new" onClick={() => fileRef.current?.click()}>Upload new</button>
            </div>

            {dates.length > 1 && (
              <div className="dr-tabs">
                {dates.map(d => {
                  const dIdxs = credits.map((t, i) => t.date === d ? i : -1).filter(i => i >= 0);
                  const dChecked = dIdxs.filter(i => checked.has(i)).length;
                  const allDone = dChecked === dIdxs.length;
                  return (
                    <button key={d} className={`dr-tab${d === activeDate ? ' active' : ''}${allDone ? ' done' : ''}`} onClick={() => setSelectedDate(d)}>
                      {d} <span className="dr-tab-count">{dChecked}/{dIdxs.length}</span>
                    </button>
                  );
                })}
              </div>
            )}

            <div className="dr-section">
              <table className="dr-table">
                <thead>
                  <tr>
                    <th style={{ width: 32 }}>✓</th>
                    <th>#</th>
                    <th>From</th>
                    <th>Pg</th>
                    <th className="dr-amt">Amount (RM)</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredWithIdx.map(({txn: t, idx: i}, j) => (
                    <tr key={i} className={checked.has(i) ? 'dr-checked' : ''}>
                      <td><input type="checkbox" className="dr-check" checked={checked.has(i)} onChange={() => toggleCheck(i)} /></td>
                      <td style={{ color: '#71717a', fontSize: 11 }}>{j + 1}</td>
                      <td className="dr-name">{shortName(t.description)}<div className="dr-tip">{t.description}</div></td>
                      <td className="dr-page">p{t.page}</td>
                      <td className="dr-amt">{fmtAmt(t.credit)}</td>
                    </tr>
                  ))}
                  <tr className="dr-total">
                    <td colSpan={3}>Daily Total ({filtered.length} credits · {checkedCount} verified)</td>
                    <td></td>
                    <td className="dr-amt">{fmtAmt(dailyTotal)}</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

const CSS = `
.dr-root{background:#fafafa;height:100vh;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;display:flex;flex-direction:column;overflow:hidden}
.dr-bar{background:#fff;border-bottom:1px solid #e4e4e7;padding:0 24px;display:flex;align-items:center;gap:16px;height:56px;position:sticky;top:0;z-index:50}
.dr-bar h1{font-size:15px;font-weight:800;letter-spacing:.04em;margin:0;color:#18181b}
.dr-body{margin:0;padding:24px 48px;flex:1;overflow-y:auto}
.dr-upload-area{max-width:480px;margin:0 auto 24px}
.dr-upload{border:2px dashed #d4d4d8;border-radius:8px;padding:32px;text-align:center;cursor:pointer;transition:all .15s}
.dr-upload:hover{border-color:#2563eb;background:#eff6ff}
.dr-upload.drag{border-color:#2563eb;background:#eff6ff}
.dr-icon{font-size:32px;margin-bottom:8px}
.dr-label{font-size:13px;font-weight:600;color:#18181b}
.dr-hint{font-size:11px;color:#a1a1aa;margin-top:4px}
.dr-privacy{font-size:10px;color:#a1a1aa;margin-top:8px;text-align:center}
.dr-summary{background:#f0fdf4;border:1px solid #bbf7d0;border-radius:8px;padding:10px 16px;margin-bottom:16px;display:flex;align-items:center;justify-content:space-between}
.dr-upload-new{padding:8px 14px;border-radius:7px;font-size:13px;font-weight:600;cursor:pointer;border:1px solid #059669;background:#059669;color:#fff}
.dr-upload-new:hover{background:#047857}
.dr-tabs{display:flex;gap:6px;margin-bottom:12px;flex-wrap:wrap}
.dr-tab{padding:8px 16px;border-radius:8px;font-size:13px;font-weight:600;cursor:pointer;border:1px solid #d4d4d8;background:#fff;color:#3f3f46;transition:all .15s}
.dr-tab:hover{border-color:#2563eb;color:#2563eb}
.dr-tab.active{background:#2563eb;color:#fff;border-color:#2563eb}
.dr-tab.done{border-color:#059669}.dr-tab.done.active{background:#059669;border-color:#059669}
.dr-tab-count{font-size:11px;font-weight:400;opacity:.7;margin-left:4px}
.dr-section{border:1px solid #e4e4e7;border-radius:8px;overflow:hidden}
.dr-table{width:100%;border-collapse:collapse;font-size:13px}
.dr-table th{text-align:left;padding:8px 10px;border-bottom:2px solid #d4d4d8;font-weight:700;white-space:nowrap;font-size:12px}
.dr-table td{padding:8px 10px;border-bottom:1px solid #e4e4e7;vertical-align:top}
.dr-table tr:last-child td{border-bottom:none}
.dr-amt{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
.dr-total{font-weight:700;background:#f0fdf4;font-size:14px}
.dr-total td{padding:10px;border-top:2px solid #15803d}
.dr-check{width:16px;height:16px;cursor:pointer;accent-color:#059669}
.dr-checked{background:#f0fdf4}
.dr-checked td{color:#166534}
.dr-name{position:relative;max-width:340px;cursor:default;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dr-name:hover .dr-tip{display:block}
.dr-tip{display:none;position:absolute;right:0;top:100%;z-index:100;background:#18181b;color:#fff;padding:8px 12px;border-radius:6px;font-size:11px;white-space:pre-line;max-width:400px;box-shadow:0 4px 12px rgba(0,0,0,.15);pointer-events:none;line-height:1.5}
.dr-page{color:#71717a;font-size:11px}
.dr-clear{padding:8px 20px;border-radius:6px;font-size:13px;font-weight:700;cursor:pointer;border:2px solid #dc2626;background:#fef2f2;color:#dc2626;margin-left:auto}
.dr-clear:hover{background:#dc2626;color:#fff}
.dr-error{background:#fef2f2;border:1px solid #fecaca;border-radius:8px;padding:12px;margin-bottom:16px;font-size:12px;color:#dc2626}
.dr-loading{font-size:12px;color:#71717a;margin:12px 0}
@media(max-width:900px){.dr-body{padding:16px 12px}}
@media print{.dr-root{display:none}}
`;
