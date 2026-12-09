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
    let pendingTxn = null;
    let pastHeader = false;

    const flush = () => { if (pendingTxn && pendingTxn.credit > 0) credits.push(pendingTxn); pendingTxn = null; };
    const isJunk = (s) => /computer generated statement|terima kasih|thank you for banking|privacy notice|notis privasi|excellence is our commitment|perhatian|attention/i.test(s);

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

      if (/^(TARIKH|DATE)$/i.test(text) || /^(URUS NIAGA|TRANSACTION)$/i.test(text)) { pastHeader = true; continue; }
      if (/DEBIT|KREDIT|CREDIT|BAKI|BALANCE/i.test(text) && !date && !debit && !credit) { pastHeader = true; continue; }
      if (!pastHeader) continue;

      if (/bal(ance)?\s*(from last|b\/f|brought\s*forward)/i.test(text) || /baki\s*(dari|b\/f)/i.test(text)) {
        currentDate = date || currentDate;
        continue;
      }
      if (/bal(ance)?\s*c\/f/i.test(text) || /baki\s*(c\/f|ke\s*hadapan)/i.test(text)) { flush(); continue; }

      if (date && /^\d{2}\/\d{2}$/.test(date)) currentDate = date;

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
  const lines = desc.split('\n');
  const first = lines[0];
  const cleaned = first
    .replace(/^DUITNOW (QR |TRSF )?CR\s*/i, '')
    .replace(/^TSFR FUND CR[-\s]*(ATM\/EFT\s*)?/i, '')
    .replace(/^TRSF FUND CR[-\s]*(ATM\/EFT\s*)?/i, '')
    .replace(/^IBG CR\s*/i, '')
    .replace(/^IBFT CR\s*/i, '')
    .replace(/^DEP-CASH\s*/i, 'CASH DEP ')
    .replace(/\b\d{6,}\b/g, '')
    .trim();
  const contNames = lines.slice(1).map(l => l.trim()).filter(Boolean)
    .map(l => l.replace(/\b[A-Za-z0-9]{15,}\b/g, '').trim())
    .filter(l => /[A-Za-z]{2,}/.test(l) && !/CHAI JEE KIONG/i.test(l));
  if (contNames.length > 0) {
    const best = contNames.find(c => c.split(/\s+/).filter(w => /[A-Za-z]{2,}/.test(w)).length >= 2) || contNames[0];
    return best;
  }
  return cleaned || first;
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

function groupByDate(items) {
  const groups = [];
  let current = null;
  items.forEach((t, i) => {
    if (!current || current.date !== t.date) {
      current = { date: t.date, items: [] };
      groups.push(current);
    }
    current.items.push({ txn: t, idx: i });
  });
  return groups;
}

const fmtAmt = (n) => n ? n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '-';

export default function DailyReconcile() {
  const saved = useRef(loadSaved());
  const [credits, setCredits] = useState(saved.current?.credits || null);
  const [checked, setChecked] = useState(() => new Set(saved.current?.checked || []));
  const [collapsed, setCollapsed] = useState(() => new Set(saved.current?.collapsed || []));
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [dragging, setDragging] = useState(false);
  const fileRef = useRef(null);

  useEffect(() => {
    if (credits) {
      try {
        localStorage.setItem(LS_KEY, JSON.stringify({ v: DR_VER, credits, checked: [...checked], collapsed: [...collapsed] }));
      } catch {}
    }
  }, [credits, checked, collapsed]);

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
        setCollapsed(new Set());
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
    setCollapsed(new Set());
  };

  const toggleCheck = (idx) => setChecked(prev => { const next = new Set(prev); if (next.has(idx)) next.delete(idx); else next.add(idx); return next; });
  const toggleCollapse = (key) => setCollapsed(prev => { const next = new Set(prev); if (next.has(key)) next.delete(key); else next.add(key); return next; });

  const groups = credits ? groupByDate(credits) : [];
  const checkedCount = credits ? credits.filter((_, i) => checked.has(i)).length : 0;
  const grandTotal = credits ? credits.reduce((s, t) => s + t.credit, 0) : 0;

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
                <strong style={{ color: '#166534' }}>Statement parsed</strong> — {credits.length} credit transactions
                <span style={{ marginLeft: 12, fontWeight: 700, color: checkedCount === credits.length ? '#166534' : '#d97706' }}>
                  {checkedCount}/{credits.length} verified
                </span>
              </div>
              <button className="dr-upload-new" onClick={() => fileRef.current?.click()}>Upload new</button>
            </div>

            <div className="dr-section">
              <table className="dr-table">
                <thead>
                  <tr>
                    <th style={{ width: 32 }}>✓</th>
                    <th>Date</th>
                    <th>From</th>
                    <th>Pg</th>
                    <th className="dr-amt">Amount (RM)</th>
                    <th className="dr-amt">Daily Total</th>
                  </tr>
                </thead>
                <tbody>
                  {groups.map(g => {
                    const ck = 'dr_' + g.date;
                    const isCollapsed = collapsed.has(ck);
                    const dailyTotal = g.items.reduce((s, {txn}) => s + txn.credit, 0);
                    const dayChecked = g.items.filter(({idx}) => checked.has(idx)).length;
                    const allDayChecked = dayChecked === g.items.length;

                    return isCollapsed ? (
                      <tr key={ck} className="dr-dh" onClick={() => toggleCollapse(ck)}>
                        <td><span className={`dr-status ${allDayChecked ? 'done' : ''}`}>{dayChecked}/{g.items.length}</span></td>
                        <td><span className="dr-arrow">▶</span>{g.date}</td>
                        <td colSpan={2}><span className="dr-dh-count">{g.items.length} credits</span></td>
                        <td className="dr-amt">{fmtAmt(dailyTotal)}</td>
                        <td className="dr-amt dr-daily">{fmtAmt(dailyTotal)}</td>
                      </tr>
                    ) : (
                      g.items.map(({txn: t, idx: i}, j) => (
                        <tr key={i} className={`${j === 0 ? 'dr-dfirst' : ''} ${checked.has(i) ? 'dr-checked' : ''}`}>
                          <td><input type="checkbox" className="dr-check" checked={checked.has(i)} onChange={() => toggleCheck(i)} /></td>
                          <td style={{ whiteSpace: 'nowrap', cursor: 'pointer' }} onClick={() => toggleCollapse(ck)}>{j === 0 && <span className="dr-arrow open">▶</span>}{t.date}</td>
                          <td className="dr-name">{shortName(t.description)}<div className="dr-tip">{t.description}</div></td>
                          <td className="dr-page">p{t.page}</td>
                          <td className="dr-amt">{fmtAmt(t.credit)}</td>
                          <td className="dr-amt dr-daily">{j === 0 && fmtAmt(dailyTotal)}</td>
                        </tr>
                      ))
                    );
                  })}
                  <tr className="dr-total">
                    <td colSpan={4}>Total ({credits.length} credits · {checkedCount} verified)</td>
                    <td className="dr-amt">{fmtAmt(grandTotal)}</td>
                    <td></td>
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
.dr-section{border:1px solid #e4e4e7;border-radius:8px;overflow:hidden}
.dr-table{width:100%;border-collapse:collapse;font-size:13px}
.dr-table th{text-align:left;padding:8px 10px;border-bottom:2px solid #d4d4d8;font-weight:700;white-space:nowrap;font-size:12px}
.dr-table td{padding:8px 10px;border-bottom:1px solid #e4e4e7;vertical-align:top}
.dr-table tr:last-child td{border-bottom:none}
.dr-dfirst td{border-top:2px solid #18181b}
.dr-amt{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
.dr-daily{background:#eff6ff;font-weight:700;font-size:14px;border-left:2px solid #2563eb;color:#1e40af}
.dr-total{font-weight:700;background:#f0fdf4;font-size:14px}
.dr-total td{padding:10px;border-top:2px solid #15803d}
.dr-check{width:16px;height:16px;cursor:pointer;accent-color:#059669}
.dr-checked{background:#f0fdf4}
.dr-checked td{color:#166534}
.dr-name{position:relative;max-width:340px;cursor:default;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dr-name:hover .dr-tip{display:block}
.dr-tip{display:none;position:absolute;right:0;top:100%;z-index:100;background:#18181b;color:#fff;padding:8px 12px;border-radius:6px;font-size:11px;white-space:pre-line;max-width:400px;box-shadow:0 4px 12px rgba(0,0,0,.15);pointer-events:none;line-height:1.5}
.dr-page{color:#71717a;font-size:11px}
.dr-dh{cursor:pointer;user-select:none;border-top:2px solid #18181b}
.dr-dh:first-child{border-top:none}
.dr-dh:hover{background:#f4f4f5}
.dr-dh td{padding:10px;font-weight:700;font-size:13px;vertical-align:middle}
.dr-arrow{display:inline-block;width:14px;font-size:10px;color:#71717a;margin-right:4px;transition:transform .15s}
.dr-arrow.open{transform:rotate(90deg)}
.dr-dh-count{font-size:11px;color:#71717a;font-weight:400;margin-left:8px}
.dr-status{font-size:11px;font-weight:600;color:#d97706}
.dr-status.done{color:#166534}
.dr-clear{padding:8px 20px;border-radius:6px;font-size:13px;font-weight:700;cursor:pointer;border:2px solid #dc2626;background:#fef2f2;color:#dc2626;margin-left:auto}
.dr-clear:hover{background:#dc2626;color:#fff}
.dr-error{background:#fef2f2;border:1px solid #fecaca;border-radius:8px;padding:12px;margin-bottom:16px;font-size:12px;color:#dc2626}
.dr-loading{font-size:12px;color:#71717a;margin:12px 0}
@media(max-width:900px){.dr-body{padding:16px 12px}}
@media print{.dr-root{display:none}}
`;
