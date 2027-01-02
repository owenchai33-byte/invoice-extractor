import React, { useState, useRef, useEffect } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import pdfWorker from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorker;

const LS_BANK = 'dr_bank_v3';
const LS_SYS = 'dr_sys_v3';
const LS_STATE = 'dr_state_v3';
const LS_MONTHLY = 'dr_monthly_v1';
const LS_MANUAL = 'dr_manual_v1';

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

      const dateMatch = date && date.match(/^(\d{2}\/\d{2})(\/(\d{2,4}))?$/);
      if (dateMatch) currentDate = dateMatch[3] ? dateMatch[1] + '/' + dateMatch[3] : dateMatch[1];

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

async function parseSystemReport(arrayBuffer) {
  const pdf = await pdfjsLib.getDocument({ data: new Uint8Array(arrayBuffer) }).promise;
  const entries = [];
  let inDuitNow = false;
  let isMixedReport = false;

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
      const rowText = sorted.map(i => i.str.trim()).join(' ');

      const sectionMatch = rowText.match(/Credit Card Type[:\s]*(\S+)/i);
      if (sectionMatch) {
        isMixedReport = true;
        inDuitNow = /DUITNOW/i.test(sectionMatch[1]);
        continue;
      }
      if (/^(CARDPAY|DUITNOW|MYKASIH|SARAWAKPAY)[\s_]/i.test(rowText)) {
        isMixedReport = true;
        inDuitNow = /^DUITNOW/i.test(rowText);
        continue;
      }

      if (isMixedReport && !inDuitNow) continue;

      const left = sorted.filter(i => i.transform[4] < 290);
      const right = sorted.filter(i => i.transform[4] >= 290);

      for (const half of [left, right]) {
        if (half.length < 2) continue;
        const texts = half.map(i => i.str.trim());
        const joined = texts.join(' ');
        if (/Payment Date|Document Number|Final Total|Credit Card|Count|Total:|End of Report|DuitNow Reconciliation|Page \d/i.test(joined)) continue;

        const dateMatch = texts.find(t => /^\d{1,2}\/\d{1,2}\/\d{4}/.test(t));
        const dateStr = dateMatch ? dateMatch.match(/^(\d{1,2}\/\d{1,2}\/\d{4})/)[1] : null;
        const docNo = texts.find(t => /^T\d{2}-\d{6}$/.test(t));
        const amtStr = texts.find(t => /^[\d,]+\.\d{2}$/.test(t));

        if (dateStr && docNo && amtStr) {
          const amount = parseFloat(amtStr.replace(/,/g, ''));
          if (!isNaN(amount) && amount > 0) {
            entries.push({ date: dateStr, docNo, amount });
          }
        }
      }
    }
  }

  return entries;
}

function reconcile(bankCredits, sysEntries) {
  const usedSys = new Set();
  const matched = [];
  const bankOnly = [];

  for (let bi = 0; bi < bankCredits.length; bi++) {
    const bank = bankCredits[bi];
    let found = false;
    for (let si = 0; si < sysEntries.length; si++) {
      if (usedSys.has(si)) continue;
      if (Math.abs(bank.credit - sysEntries[si].amount) < 0.005) {
        matched.push({ bankIdx: bi, sysIdx: si });
        usedSys.add(si);
        found = true;
        break;
      }
    }
    if (!found) bankOnly.push(bi);
  }

  const sysOnly = sysEntries.map((_, i) => i).filter(i => !usedSys.has(i));
  const usedBank = new Set();
  for (const si of [...sysOnly]) {
    const sysAmt = sysEntries[si].amount;
    let found = false;
    for (let a = 0; a < bankOnly.length && !found; a++) {
      if (usedBank.has(bankOnly[a])) continue;
      for (let b = a + 1; b < bankOnly.length && !found; b++) {
        if (usedBank.has(bankOnly[b])) continue;
        if (Math.abs(bankCredits[bankOnly[a]].credit + bankCredits[bankOnly[b]].credit - sysAmt) < 0.05) {
          matched.push({ bankIdx: bankOnly[a], sysIdx: si });
          matched.push({ bankIdx: bankOnly[b], sysIdx: null, splitDocNo: sysEntries[si].docNo });
          usedBank.add(bankOnly[a]); usedBank.add(bankOnly[b]); usedSys.add(si); found = true;
        }
      }
      if (found) break;
      for (let b = a + 1; b < bankOnly.length && !found; b++) {
        if (usedBank.has(bankOnly[b])) continue;
        for (let c = b + 1; c < bankOnly.length && !found; c++) {
          if (usedBank.has(bankOnly[c])) continue;
          if (Math.abs(bankCredits[bankOnly[a]].credit + bankCredits[bankOnly[b]].credit + bankCredits[bankOnly[c]].credit - sysAmt) < 0.05) {
            matched.push({ bankIdx: bankOnly[a], sysIdx: si });
            matched.push({ bankIdx: bankOnly[b], sysIdx: null, splitDocNo: sysEntries[si].docNo });
            matched.push({ bankIdx: bankOnly[c], sysIdx: null, splitDocNo: sysEntries[si].docNo });
            usedBank.add(bankOnly[a]); usedBank.add(bankOnly[b]); usedBank.add(bankOnly[c]); usedSys.add(si); found = true;
          }
        }
      }
    }
  }

  return { matched, bankOnly: bankOnly.filter(bi => !usedBank.has(bi)), sysOnly: sysOnly.filter(si => !usedSys.has(si)) };
}

function effectiveRecon(credits, sysEntries, autoOn, manuals) {
  if (!credits || !sysEntries) return null;
  const raw = autoOn ? reconcile(credits, sysEntries) : { matched: [], bankOnly: credits.map((_, i) => i), sysOnly: sysEntries.map((_, i) => i) };
  manuals.forEach((mm, mi) => {
    const sysIdxs = mm.sysIdxs || [mm.sysIdx];
    const bankValid = mm.bankIdxs.every(bi => raw.bankOnly.includes(bi));
    const sysValid = sysIdxs.every(si => raw.sysOnly.includes(si));
    if (!bankValid || !sysValid) return;
    const bankTotal = mm.bankIdxs.reduce((s, bi) => s + credits[bi].credit, 0);
    const sysTotal = sysIdxs.reduce((s, si) => s + sysEntries[si].amount, 0);
    const diff = Math.round((bankTotal - sysTotal) * 100) / 100;
    const maxLen = Math.max(mm.bankIdxs.length, sysIdxs.length);
    for (let i = 0; i < maxLen; i++) {
      raw.matched.push({
        bankIdx: i < mm.bankIdxs.length ? mm.bankIdxs[i] : null,
        sysIdx: i < sysIdxs.length ? sysIdxs[i] : null,
        manual: true, diff: i === 0 ? diff : undefined, mmIdx: mi
      });
    }
    raw.bankOnly = raw.bankOnly.filter(bi => !mm.bankIdxs.includes(bi));
    raw.sysOnly = raw.sysOnly.filter(si => !sysIdxs.includes(si));
  });
  return raw;
}

function safeGet(key) {
  try { const v = localStorage.getItem(key); return v ? JSON.parse(v) : null; } catch { return null; }
}

function loadSaved() {
  const credits = safeGet(LS_BANK);
  const sysEntries = safeGet(LS_SYS);
  const st = safeGet(LS_STATE);
  if (!credits && !sysEntries) return null;
  return { credits, sysEntries, checked: st?.checked, filter: st?.filter };
}

const fmtAmt = (n) => n ? n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '-';

function cleanDebtorName(desc) {
  const full = desc.replace(/\n/g, ' ');
  let name = '';
  const afterNo = full.match(/NO:\d+\s*(.*)/i);
  if (afterNo) {
    const chunk = afterNo[1];
    const afterCjk = chunk.match(/CHAI\s*JEE\s*KIONG(?:\s+TRADING)?(?:\s+S(?:DN\s*)?B(?:HD)?)?[\s,]+(.*)/i);
    if (afterCjk && afterCjk[1].replace(/[\d\s]/g, '').length >= 3) {
      name = afterCjk[1].trim();
    } else {
      name = chunk
        .replace(/CHAI\s*JEE\s*KIONG.*/i, '')
        .replace(/(TRADING\s+(SDN(\s*BHD)?|S\s*B)).*/i, '$1')
        .replace(/(\bSDN(\s*BHD)?).+/i, '$1')
        .trim();
    }
  }
  if (!name || name.length < 3) name = full;
  name = name
    .replace(/^DUITNOW.+?(CR|DR)[-\s]*/i, '')
    .replace(/^TSFR FUND.+?(CR|DR)[-\s]*/i, '')
    .replace(/^SBQR\s+REF\s*/i, '')
    .replace(/^DEP-\S+[-\s]*/i, '')
    .replace(/^IMEPS\d+\s*/i, '')
    .replace(/^X{3,}\d+\s*/i, '')
    .replace(/^\d{4,}\s*/i, '')
    .replace(/NO:\S+\s*/g, '')
    .replace(/CHAI\s*JEE\s*KIONG.*/i, '')
    .replace(/\s+HSB\/\S+.*/i, '')
    .replace(/\s+(AMBGIRO|MBBOTC|MBBPLS|HSB)\b.*/i, '')
    .replace(/\s+\d{6,}[A-Z]\d+.*$/i, '')
    .replace(/\s+[A-Z]\d{3,}[A-Z]+\d+.*$/i, '')
    .replace(/\s*AND?PV\d+.*/i, '')
    .replace(/\s*AND?\s*PV\d+.*/i, '')
    .replace(/\s*PV\d+.*/i, '')
    .replace(/I-\s*\d{7}(?!\d).*/i, '')
    .replace(/\s*I-\d+.*/i, '')
    .replace(/\s*INV:?.*/i, '')
    .replace(/\s*Sent\s+from\s+\S+.*/i, '')
    .replace(/\s*DuitNow\s*(\(.*?\))?.*/i, '')
    .replace(/\s*\(Transfer\).*/i, '')
    .replace(/\s*\d{0,2}\s*(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\w*(\s+and\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\w*)?\s*\d*\s*(Bills?)?\s*$/gi, '')
    .replace(/\s*\d+\s*(Bills?)\b.*/i, '')
    .replace(/\s*\d{4,}\s*$/i, '')
    .replace(/\s*\b(Fund\s*Transfer|FundTransfer|CJK\s*pay(?:ment)?|CJKpay(?:ment)?)\s*$/i, '')
    .replace(/\s*(air\s*tin\s*payment|bayar(?:an)?|pembayaran|pindahan)\b.*/i, '')
    .replace(/\s+[A-Z]{2,4}\d{6,}\b.*/i, '')
    .replace(/(?<=[A-Za-z]{2})[A-Z]\d+\s*$/g, '')
    .replace(/\s*(Supplier|Pay|Payer|Payee|Payment|Customer|Client|Account|Acc)\s*$/i, '')
    .replace(/CJK$/i, '')
    .replace(/[/\s]*\(?[A-Z]*PV[-\d()]+\)?.*$/i, '')
    .replace(/[-\s]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (name.length > 3) {
    const words = name.split(/\s+/);
    if (words.length >= 2) {
      let cut = words.length;
      let parenDepth = 0;
      for (let i = 0; i < words.length; i++) {
        const w = words[i];
        if (w.includes('(')) parenDepth++;
        if (parenDepth > 0) { if (w.includes(')')) parenDepth--; continue; }
        if (/^[A-Z][A-Z.'/()\w-]*$/.test(w) && !/\d{4,}/.test(w)) continue;
        if (/^[&()+]$/.test(w) || /^\d{1,3}$/.test(w)) continue;
        cut = i;
        break;
      }
      if (cut >= 2 && cut < words.length) {
        name = words.slice(0, cut).join(' ');
      }
    }
  }
  return name || shortName(desc);
}

function extractRef(desc) {
  const full = desc.replace(/\n/g, ' ');
  const noMatch = full.match(/NO:(\d+)/i);
  return noMatch ? noMatch[1] : '';
}

function extractInvoice(desc) {
  const full = desc.replace(/\n/g, ' ');
  const m7 = full.match(/I-\s*(\d{7})(?!\d)/i);
  if (m7) return 'I-' + m7[1];
  const m = full.match(/\b(I-\d+)\b/i);
  return m ? m[1] : '';
}

export default function DailyReconcile() {
  const saved = useRef(loadSaved());
  const [credits, setCredits] = useState(saved.current?.credits || null);
  const [sysEntries, setSysEntries] = useState(saved.current?.sysEntries || null);
  const [checked, setChecked] = useState(() => new Set(saved.current?.checked || []));
  const [selectedDate, setSelectedDate] = useState(() => {
    if (saved.current?.credits?.length) {
      const dates = [...new Set(saved.current.credits.map(t => t.date))];
      return dates[0] || null;
    }
    return null;
  });
  const [filter, setFilter] = useState(saved.current?.filter || 'all');
  const [loading, setLoading] = useState('');
  const [error, setError] = useState('');
  const [draggingBank, setDraggingBank] = useState(false);
  const [draggingSys, setDraggingSys] = useState(false);
  const [debtorChecked, setDebtorChecked] = useState(() => new Set());
  const [debtorSplits, setDebtorSplits] = useState(() => { try { return JSON.parse(localStorage.getItem('dr_debtor_splits_v1')) || {}; } catch { return {}; } });
  const [debtorMerges, setDebtorMerges] = useState(() => { try { return JSON.parse(localStorage.getItem('dr_debtor_merges_v1')) || {}; } catch { return {}; } });
  const [mergingFrom, setMergingFrom] = useState(null);
  const [debtorOnly, setDebtorOnly] = useState(false);
  const [debtorPrintMode, setDebtorPrintMode] = useState(false);
  const [voucherStartPos, setVoucherStartPos] = useState(1);
  const [voucherExtraRows, setVoucherExtraRows] = useState(0);
  const [monthlyData, setMonthlyData] = useState(() => { try { return JSON.parse(localStorage.getItem(LS_MONTHLY)) || {}; } catch { return {}; } });
  const [monthlyMonth, setMonthlyMonth] = useState(() => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; });
  const [manualMatches, setManualMatches] = useState(() => safeGet(LS_MANUAL) || []);
  const [autoMatchOn, setAutoMatchOn] = useState(() => { try { const v = localStorage.getItem('dr_auto_match'); return v === null ? true : v === 'true'; } catch { return true; } });
  const [selBank, setSelBank] = useState(() => new Set());
  const [selSys, setSelSys] = useState(() => new Set());
  const bankRef = useRef(null);
  const sysRef = useRef(null);

  const creditsRef = useRef(credits);
  const sysRef2 = useRef(sysEntries);
  const checkedRef = useRef(checked);
  const filterRef = useRef(filter);
  creditsRef.current = credits;
  sysRef2.current = sysEntries;
  checkedRef.current = checked;
  filterRef.current = filter;

  useEffect(() => {
    if (credits) { try { localStorage.setItem(LS_BANK, JSON.stringify(credits)); } catch {} }
  }, [credits]);

  useEffect(() => {
    if (sysEntries) { try { localStorage.setItem(LS_SYS, JSON.stringify(sysEntries)); } catch {} }
  }, [sysEntries]);

  useEffect(() => {
    try { localStorage.setItem(LS_STATE, JSON.stringify({ checked: [...checked], filter: filter === 'monthly' ? 'all' : filter })); } catch {}
  }, [checked, filter]);

  useEffect(() => {
    try { localStorage.setItem(LS_MANUAL, JSON.stringify(manualMatches)); } catch {}
  }, [manualMatches]);

  useEffect(() => {
    try { localStorage.setItem('dr_debtor_splits_v1', JSON.stringify(debtorSplits)); } catch {}
  }, [debtorSplits]);
  useEffect(() => {
    try { localStorage.setItem('dr_debtor_merges_v1', JSON.stringify(debtorMerges)); } catch {}
  }, [debtorMerges]);

  useEffect(() => {
    try { localStorage.setItem('dr_auto_match', String(autoMatchOn)); } catch {}
  }, [autoMatchOn]);

  useEffect(() => {
    if (!credits || !sysEntries) return;
    const recon2 = effectiveRecon(credits, sysEntries, autoMatchOn, manualMatches);
    if (!recon2) return;
    const allRows = [];
    recon2.matched.forEach(m => allRows.push({ bankIdx: m.bankIdx, sysIdx: m.sysIdx, splitDocNo: m.splitDocNo, key: m.bankIdx != null ? 'm' + m.bankIdx : 'ms' + m.sysIdx }));
    recon2.bankOnly.forEach(bi => allRows.push({ bankIdx: bi, key: 'b' + bi }));
    recon2.sysOnly.forEach(si => allRows.push({ sysIdx: si, key: 's' + si }));
    const tickedRows = allRows.filter(r => checked.has(r.key));
    if (tickedRows.length === 0) return;
    const bankT = tickedRows.filter(r => r.bankIdx != null).reduce((s, r) => s + credits[r.bankIdx].credit, 0);
    const sysT = tickedRows.filter(r => r.sysIdx != null).reduce((s, r) => s + sysEntries[r.sysIdx].amount, 0);
    const bankDates = [...new Set(credits.map(t => t.date))];
    bankDates.forEach(dateStr => {
      const [dd, mm, yyyy] = dateStr.split('/');
      if (!dd || !mm || !yyyy) return;
      const isoDate = `${yyyy}-${mm}-${dd}`;
      const dayTickedBank = tickedRows.filter(r => r.bankIdx != null && credits[r.bankIdx].date === dateStr).reduce((s, r) => s + credits[r.bankIdx].credit, 0);
      const dayTickedSys = tickedRows.filter(r => r.sysIdx != null).reduce((s, r) => {
        const sysEntry = sysEntries[r.sysIdx];
        const [sd, sm, sy] = (sysEntry.date || '').split('/');
        if (sd === dd && sm === mm && sy === yyyy) return s + sysEntry.amount;
        return s;
      }, 0);
      if (dayTickedBank > 0 || dayTickedSys > 0) {
        setMonthlyData(prev => {
          const next = { ...prev, [isoDate]: { bank: Math.round(dayTickedBank * 100) / 100, sys: Math.round(dayTickedSys * 100) / 100, count: tickedRows.filter(r => r.bankIdx != null && credits[r.bankIdx].date === dateStr).length } };
          try { localStorage.setItem(LS_MONTHLY, JSON.stringify(next)); } catch {}
          return next;
        });
      }
    });
  }, [credits, sysEntries, checked, manualMatches, autoMatchOn]);

  const handleBankFiles = async (files) => {
    if (!files || files.length === 0) return;
    setError('');
    setLoading('bank');
    try {
      let all = [];
      for (const file of files) {
        const buf = await file.arrayBuffer();
        const parsed = await parseBankCredits(buf);
        all = all.concat(parsed);
      }
      all = all.filter(t => !/^DEP-CASH|^DEP-(LOC|HSE)\s*CHEQ|^INW\s*CLG\s*CHEQ/i.test(t.description.replace(/\n/g, ' ')));
      all.sort((a, b) => {
        const [da, ma] = (a.date || '').split('/').map(Number);
        const [db, mb] = (b.date || '').split('/').map(Number);
        return (ma - mb) || (da - db);
      });
      if (!all.length) {
        setError('No credit transactions found in this PDF.');
      } else {
        setCredits(all);
        setFilter(f => f === 'monthly' ? 'all' : f);
        setManualMatches([]); setSelBank(new Set()); setSelSys(new Set());
        try { localStorage.setItem(LS_BANK, JSON.stringify(all)); } catch {}
        const newChecked = new Set(all.map((_, i) => 'b' + i));
        setChecked(newChecked);
        try { localStorage.setItem(LS_STATE, JSON.stringify({ checked: [...newChecked], filter })); } catch {}
        const dates = [...new Set(all.map(t => t.date))];
        setSelectedDate(dates[0] || null);
      }
    } catch (err) {
      setError('Could not read bank PDF: ' + (err.message || 'unknown error'));
    }
    setLoading('');
  };

  const handleSysFiles = async (files) => {
    if (!files || files.length === 0) return;
    setError('');
    setLoading('sys');
    try {
      let all = [];
      for (const file of files) {
        const buf = await file.arrayBuffer();
        const parsed = await parseSystemReport(buf);
        all = all.concat(parsed);
      }
      if (!all.length) {
        setError('No DuitNow entries found in this PDF.');
      } else {
        setSysEntries(all);
        setManualMatches([]); setSelBank(new Set()); setSelSys(new Set());
        try { localStorage.setItem(LS_SYS, JSON.stringify(all)); } catch {}
        setFilter('all');
        const r = reconcile(credits, all);
        const keys = new Set();
        r.matched.forEach(m => keys.add('m' + m.bankIdx));
        r.sysOnly.forEach(si => keys.add('s' + si));
        setChecked(keys);
        try { localStorage.setItem(LS_STATE, JSON.stringify({ checked: [...keys], filter: 'all' })); } catch {}
      }
    } catch (err) {
      setError('Could not read system report: ' + (err.message || 'unknown error'));
    }
    setLoading('');
  };

  const handleDrop = (type) => (e) => {
    e.preventDefault();
    if (type === 'bank') setDraggingBank(false); else setDraggingSys(false);
    const files = [...e.dataTransfer.files].filter(f => /\.pdf$/i.test(f.name));
    if (files.length) { if (type === 'bank') handleBankFiles(files); else handleSysFiles(files); }
  };

  const clearAll = () => {
    localStorage.removeItem(LS_BANK);
    localStorage.removeItem(LS_SYS);
    localStorage.removeItem(LS_STATE);
    setCredits(null);
    setSysEntries(null);
    setChecked(new Set());
    setDebtorOnly(false);
    setFilter(Object.keys(monthlyData).length > 0 ? 'monthly' : 'all');
  };

  const toggleCheck = (key) => setChecked(prev => { const next = new Set(prev); if (next.has(key)) next.delete(key); else next.add(key); return next; });

  const doManualMatch = () => {
    const bankIdxs = [...selBank];
    const sysIdxs = [...selSys];
    setManualMatches(prev => [...prev, { bankIdxs, sysIdxs }]);
    setChecked(prev => {
      const next = new Set(prev);
      bankIdxs.forEach(bi => { next.delete('b' + bi); next.add('m' + bi); });
      sysIdxs.forEach(si => next.delete('s' + si));
      for (let i = bankIdxs.length; i < sysIdxs.length; i++) next.add('ms' + sysIdxs[i]);
      return next;
    });
    setSelBank(new Set());
    setSelSys(new Set());
  };

  const doUnmatch = (mmIdx) => {
    const mm = manualMatches[mmIdx];
    if (!mm) return;
    const sysIdxs = mm.sysIdxs || [mm.sysIdx];
    setManualMatches(prev => prev.filter((_, i) => i !== mmIdx));
    setChecked(prev => {
      const next = new Set(prev);
      mm.bankIdxs.forEach(bi => { next.delete('m' + bi); next.add('b' + bi); });
      sysIdxs.forEach(si => { next.delete('ms' + si); next.add('s' + si); });
      return next;
    });
  };

  const hasRecon = credits && sysEntries;
  const recon = hasRecon ? effectiveRecon(credits, sysEntries, autoMatchOn, manualMatches) : null;

  const dates = credits ? [...new Set(credits.map(t => t.date))] : [];
  const sysDates = sysEntries ? [...new Set(sysEntries.map(e => e.date))] : [];
  const activeDate = selectedDate || (dates.length > 0 ? dates[0] : null);

  // Manual mode: bank only, no system report
  const filtered = credits && !sysEntries ? credits.filter(t => t.date === activeDate) : [];
  const filteredWithIdx = filtered.map(t => ({ txn: t, idx: credits ? credits.indexOf(t) : 0 }));
  const manualChecked = filteredWithIdx.filter(({ idx }) => checked.has('b' + idx)).length;
  const dailyTotal = filtered.reduce((s, t) => s + t.credit, 0);

  // Reconciliation mode rows
  let reconRows = [];
  if (recon) {
    const { matched, bankOnly, sysOnly } = recon;
    if (filter === 'all' || filter === 'matched') {
      matched.forEach(m => reconRows.push({ type: 'matched', bankIdx: m.bankIdx, sysIdx: m.sysIdx, splitDocNo: m.splitDocNo, manual: m.manual, diff: m.diff, mmIdx: m.mmIdx, key: m.bankIdx != null ? 'm' + m.bankIdx : 'ms' + m.sysIdx }));
    }
    if (filter === 'all' || filter === 'bankOnly') {
      bankOnly.forEach(bi => reconRows.push({ type: 'bankOnly', bankIdx: bi, key: 'b' + bi }));
    }
    if (filter === 'all' || filter === 'sysOnly') {
      sysOnly.forEach(si => reconRows.push({ type: 'sysOnly', sysIdx: si, key: 's' + si }));
    }
  }

  const reconChecked = reconRows.filter(r => checked.has(r.key)).length;

  const uploadBox = (type, isDragging, setDrag, ref, icon, label, hint, done) => (
    <div
      className={`dr-upload${isDragging ? ' drag' : ''}${done ? ' done' : ''}`}
      onClick={() => ref.current?.click()}
      onDragOver={(e) => { e.preventDefault(); setDrag(true); }}
      onDragLeave={() => setDrag(false)}
      onDrop={handleDrop(type)}
    >
      <div className="dr-icon">{done ? '✅' : icon}</div>
      <div className="dr-label">{done ? `${label} uploaded` : label}</div>
      <div className="dr-hint">{done ? 'Click to re-upload' : hint}</div>
    </div>
  );

  return (
    <div className={`dr-root${debtorPrintMode ? ' dr-voucher-print-mode' : ''}`}>
      <style>{CSS}</style>
      <div className="dr-bar">
        <h1>POS DUITNOW RECONCILE</h1>
        <span style={{ fontSize: 11, color: '#a1a1aa', fontWeight: 400 }}>
          {hasRecon ? 'Bank vs System · Auto-matched by amount' : 'Upload daily bank statement · Verify credits'}
        </span>
        <div style={{ marginLeft: 'auto', display: 'flex', gap: 8, alignItems: 'center' }}>
          <button onClick={() => setFilter(f => f === 'monthly' ? (debtorOnly ? 'debtor' : 'all') : 'monthly')} style={{ fontSize: 11, padding: '4px 10px', borderRadius: 4, border: '1.5px solid #d97706', background: filter === 'monthly' ? '#d97706' : '#fff', color: filter === 'monthly' ? '#fff' : '#d97706', cursor: 'pointer', fontWeight: 700 }}>{filter === 'monthly' ? '← Back' : 'POS Monthly Summary'}</button>
          {hasRecon && !debtorOnly && <button style={{ fontSize: 11, padding: '4px 10px', borderRadius: 6, border: '1px solid #d97706', background: '#fffbeb', color: '#92400e', cursor: 'pointer', fontWeight: 700 }} onClick={() => {
            const recon2 = effectiveRecon(credits, sysEntries, autoMatchOn, manualMatches);
            if (!recon2) return;
            const allRows = [];
            recon2.matched.forEach(m => allRows.push({ bankIdx: m.bankIdx, sysIdx: m.sysIdx, splitDocNo: m.splitDocNo, key: m.bankIdx != null ? 'm' + m.bankIdx : 'ms' + m.sysIdx }));
            recon2.sysOnly.forEach(si => allRows.push({ sysIdx: si, key: 's' + si }));
            const tickedRows = allRows.filter(r => checked.has(r.key));
            if (tickedRows.length === 0) { alert('No ticked entries to save'); return; }
            const bankDates = [...new Set(credits.map(t => t.date))];
            const updated = { ...monthlyData };
            bankDates.forEach(dateStr => {
              const [dd, mm, yyyy] = dateStr.split('/');
              if (!dd || !mm || !yyyy) return;
              const isoDate = `${yyyy}-${mm}-${dd}`;
              const dayTickedBank = tickedRows.filter(r => r.bankIdx != null && credits[r.bankIdx].date === dateStr).reduce((s, r) => s + credits[r.bankIdx].credit, 0);
              const dayTickedSys = tickedRows.filter(r => r.sysIdx != null).reduce((s, r) => { const se = sysEntries[r.sysIdx]; const [sd, sm, sy] = (se.date || '').split('/'); return sd === dd && sm === mm && sy === yyyy ? s + se.amount : s; }, 0);
              if (dayTickedBank > 0 || dayTickedSys > 0) updated[isoDate] = { bank: Math.round(dayTickedBank * 100) / 100, sys: Math.round(dayTickedSys * 100) / 100, count: tickedRows.filter(r => r.bankIdx != null && credits[r.bankIdx].date === dateStr).length };
              else delete updated[isoDate];
            });
            setMonthlyData(updated);
            try { localStorage.setItem(LS_MONTHLY, JSON.stringify(updated)); } catch {}
            alert('Saved to Monthly ✓');
          }}>Save to Monthly</button>}
          {credits && <button onClick={() => { setDebtorOnly(p => { if (!p) { setFilter('debtor'); setSysEntries(null); localStorage.removeItem(LS_SYS); const bankDates = [...new Set(credits.map(t => t.date))]; const updated = { ...monthlyData }; let changed = false; bankDates.forEach(dateStr => { const [dd, mm, yyyy] = dateStr.split('/'); if (dd && mm && yyyy) { const isoDate = `${yyyy}-${mm}-${dd}`; if (updated[isoDate]) { delete updated[isoDate]; changed = true; } } }); if (changed) { setMonthlyData(updated); try { localStorage.setItem(LS_MONTHLY, JSON.stringify(updated)); } catch {} } } else { setFilter('all'); } return !p; }); }} style={{ fontSize: 11, padding: '4px 10px', borderRadius: 4, border: '1.5px solid #7c3aed', background: debtorOnly ? '#7c3aed' : '#fff', color: debtorOnly ? '#fff' : '#7c3aed', cursor: 'pointer', fontWeight: 700 }}>{debtorOnly ? '✓ Debtor Only' : 'Debtor Only'}</button>}
          {credits && filter === 'debtor' && <label className="dr-start-pos" style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 12, color: '#71717a' }}>Start at #<select value={voucherStartPos} onChange={e => { setVoucherStartPos(Number(e.target.value)); setVoucherExtraRows(0); }} style={{ fontSize: 12, padding: '2px 4px', borderRadius: 4, border: '1px solid #d4d4d8' }}>{[1,2,3,4,5].map(n => <option key={n} value={n}>{n}</option>)}</select></label>}
          {credits && filter === 'debtor' && voucherStartPos > 1 && <span style={{ display: 'flex', alignItems: 'center', gap: 2, fontSize: 11, color: '#71717a' }}><button onClick={() => setVoucherExtraRows(v => Math.max(v - 1, -8))} style={{ fontSize: 13, width: 20, height: 20, border: '1px solid #d4d4d8', borderRadius: 4, background: '#fff', cursor: 'pointer', padding: 0, lineHeight: '18px' }}>−</button><span style={{ minWidth: 16, textAlign: 'center' }}>{voucherExtraRows >= 0 ? '+' : ''}{voucherExtraRows}</span><button onClick={() => setVoucherExtraRows(v => Math.min(v + 1, 8))} style={{ fontSize: 13, width: 20, height: 20, border: '1px solid #d4d4d8', borderRadius: 4, background: '#fff', cursor: 'pointer', padding: 0, lineHeight: '18px' }}>+</button><span>rows</span></span>}
          {(credits || filter === 'monthly') && <button className="dr-print" onClick={() => { if (filter === 'debtor') { setDebtorPrintMode(true); setTimeout(() => { window.print(); setDebtorPrintMode(false); }, 100); } else { window.print(); } }}>{filter === 'debtor' ? 'Print Vouchers' : filter === 'monthly' ? 'Print Summary' : 'Print Report'}</button>}
          {credits && <button className="dr-clear" onClick={() => { if (window.confirm('Clear all daily reconcile data?')) clearAll(); }}>Clear All</button>}
        </div>
      </div>
      <div className="dr-print-header">
        {filter === 'monthly' ? (
          <>
            <h2>POS DUITNOW MONTHLY SUMMARY REPORT</h2>
            <div>{new Date(monthlyMonth + '-01').toLocaleDateString('en-MY', { year: 'numeric', month: 'long' })}</div>
          </>
        ) : (
          <>
            <h2>POS DAILY DUITNOW RECONCILIATION REPORT</h2>
            {hasRecon && <div>Date: {dates.join(', ')}</div>}
            {credits && !sysEntries && <div>Date: {activeDate}</div>}
            {hasRecon && (() => { const tickedRows = reconRows.filter(r => checked.has(r.key)); const tBank = tickedRows.filter(r => r.bankIdx != null).reduce((s, r) => s + credits[r.bankIdx].credit, 0); const tSys = tickedRows.filter(r => r.sysIdx != null).reduce((s, r) => s + sysEntries[r.sysIdx].amount, 0); return <div>{tickedRows.length} matched — Bank: {fmtAmt(tBank)} · System: {fmtAmt(tSys)}</div>; })()}
            {credits && !sysEntries && <div>{manualChecked}/{filtered.length} verified</div>}
          </>
        )}
        <div style={{ fontSize: 8, color: '#71717a' }}>Printed: {new Date().toLocaleDateString('en-MY', { day: '2-digit', month: '2-digit', year: 'numeric' })}</div>
      </div>
      <div className="dr-body">
        {/* Upload areas */}
        {(!credits || !sysEntries) && (
          <div className="dr-dual-upload">
            <div className="dr-upload-col">
              {uploadBox('bank', draggingBank, setDraggingBank, bankRef, '🏦', 'Bank Statement', 'PBB daily statement PDF', !!credits)}
            </div>
            <div className="dr-upload-col">
              {uploadBox('sys', draggingSys, setDraggingSys, sysRef, '📊', 'System Report', 'DuitNow Reconciliation Report PDF', !!sysEntries)}
            </div>
          </div>
        )}

        {!credits && <div className="dr-privacy">🔒 100% browser-side — your bank data never leaves this device</div>}

        <input ref={bankRef} type="file" accept=".pdf" style={{ display: 'none' }} multiple
          onChange={(e) => { const f = e.target.files; if (f?.length) handleBankFiles([...f]); e.target.value = ''; }} />
        <input ref={sysRef} type="file" accept=".pdf" style={{ display: 'none' }} multiple
          onChange={(e) => { const f = e.target.files; if (f?.length) handleSysFiles([...f]); e.target.value = ''; }} />

        {loading && <div className="dr-loading">{loading === 'bank' ? 'Reading bank statement...' : 'Reading system report...'}</div>}
        {error && <div className="dr-error">{error}</div>}

        {/* Bank uploaded, no system: summary bar always visible */}
        {credits && !sysEntries && (
          <div className="dr-summary">
            <div style={{ fontSize: 12, color: '#15803d' }}>
              <strong style={{ color: '#166534' }}>🏦 Bank: {activeDate || '—'}</strong> — {filtered.length} credits
              <span style={{ marginLeft: 12, fontWeight: 700, color: manualChecked === filtered.length ? '#166534' : '#d97706' }}>
                {manualChecked}/{filtered.length} verified
              </span>
            </div>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            </div>
          </div>
        )}

        {/* Bank uploaded, no system: data view (hidden when viewing monthly) */}
        {credits && !sysEntries && filter !== 'monthly' && (
          <>
            {dates.length > 1 && (
              <div className="dr-tabs">
                {dates.map(d => (
                  <button key={d} className={`dr-tab${d === activeDate ? ' active' : ''}`} onClick={() => setSelectedDate(d)}>{d}</button>
                ))}
              </div>
            )}

            {!debtorOnly ? (
            <div className="dr-section">
              <table className="dr-table">
                <thead><tr>
                  <th style={{ width: 32 }}><button className="dr-tick-all" onClick={() => { const allKeys = filteredWithIdx.map(({ idx }) => 'b' + idx); const allTicked = allKeys.every(k => checked.has(k)); setChecked(prev => { const next = new Set(prev); if (allTicked) allKeys.forEach(k => next.delete(k)); else allKeys.forEach(k => next.add(k)); return next; }); }}>✓</button></th><th>#</th><th>From</th><th>Pg</th><th className="dr-amt">Amount (RM)</th>
                </tr></thead>
                <tbody>
                  {filteredWithIdx.map(({ txn: t, idx: i }, j) => (
                    <tr key={i} className={checked.has('b' + i) ? 'dr-checked' : 'dr-unticked'}>
                      <td><input type="checkbox" className="dr-check" checked={checked.has('b' + i)} onChange={() => toggleCheck('b' + i)} /><span className="dr-tick">✓</span></td>
                      <td style={{ color: '#71717a', fontSize: 11 }}>{j + 1}</td>
                      <td className="dr-name" title={t.description}>{cleanDebtorName(t.description)}<div className="dr-tip">{t.description}</div></td>
                      <td className="dr-page">p{t.page}</td>
                      <td className="dr-amt">{fmtAmt(t.credit)}</td>
                    </tr>
                  ))}
                  {manualChecked > 0 && (
                    <tr className="dr-ticked-total">
                      <td colSpan={3}>Ticked ({manualChecked})</td>
                      <td></td>
                      <td className="dr-amt">{fmtAmt(filteredWithIdx.filter(({ idx }) => checked.has('b' + idx)).reduce((s, { txn }) => s + txn.credit, 0))}</td>
                    </tr>
                  )}
                  <tr className="dr-total">
                    <td colSpan={3}>Daily Total ({filtered.length} credits · {manualChecked} verified)</td>
                    <td></td>
                    <td className="dr-amt">{fmtAmt(dailyTotal)}</td>
                  </tr>
                </tbody>
              </table>
            </div>
            ) : (() => {
              const debtorRowsRaw = filtered.map((t, i) => ({ idx: credits.indexOf(t), bank: t, key: 'dbo' + i }));
              const getMergeRoot = (key) => { let k = key; const seen = new Set(); while (debtorMerges[k] && debtorMerges[k] !== k && !seen.has(k)) { seen.add(k); k = debtorMerges[k]; } return k; };
              const mergeTargets = new Set(Object.values(debtorMerges));
              const groupFirstIdx = new Map();
              debtorRowsRaw.forEach((d, i) => {
                const inMerge = debtorMerges[d.key] || mergeTargets.has(d.key);
                const gk = inMerge ? getMergeRoot(d.key) : cleanDebtorName(d.bank.description);
                if (!groupFirstIdx.has(gk)) groupFirstIdx.set(gk, i);
              });
              const debtorRows = [...debtorRowsRaw].sort((a, b) => {
                const inMergeA = debtorMerges[a.key] || mergeTargets.has(a.key);
                const inMergeB = debtorMerges[b.key] || mergeTargets.has(b.key);
                const gA = inMergeA ? getMergeRoot(a.key) : cleanDebtorName(a.bank.description);
                const gB = inMergeB ? getMergeRoot(b.key) : cleanDebtorName(b.bank.description);
                if (gA !== gB) return groupFirstIdx.get(gA) - groupFirstIdx.get(gB);
                return debtorRowsRaw.indexOf(a) - debtorRowsRaw.indexOf(b);
              });
              const debtorTickedCount = debtorRows.filter(d => debtorChecked.has(d.key)).length;
              const toggleDebtor = (key) => setDebtorChecked(prev => { const next = new Set(prev); if (next.has(key)) next.delete(key); else next.add(key); return next; });
              const tickedDebtors = debtorRows.filter(d => debtorChecked.has(d.key));
              const grouped = new Map();
              tickedDebtors.forEach(d => {
                const root = getMergeRoot(d.key);
                const inMerge = debtorMerges[d.key] || mergeTargets.has(d.key);
                const groupKey = inMerge ? root : cleanDebtorName(d.bank.description);
                if (!grouped.has(groupKey)) grouped.set(groupKey, []);
                grouped.get(groupKey).push(d);
              });
              const mergeWith = (targetKey) => {
                if (!mergingFrom || mergingFrom === targetKey) { setMergingFrom(null); return; }
                const fromRoot = getMergeRoot(mergingFrom);
                const toRoot = getMergeRoot(targetKey);
                const finalRoot = toRoot !== targetKey ? toRoot : targetKey;
                setDebtorMerges(prev => ({ ...prev, [mergingFrom]: finalRoot, [fromRoot]: finalRoot }));
                setMergingFrom(null);
              };
              const unmerge = (key) => {
                setDebtorMerges(prev => {
                  const next = { ...prev };
                  delete next[key];
                  const orphans = Object.keys(next).filter(k => next[k] === key);
                  if (orphans.length === 1) delete next[orphans[0]];
                  return next;
                });
              };
              return (<>
                <div className="dr-section">
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                    <div style={{ fontSize: 12, color: '#7c3aed', fontWeight: 600 }}>Debtor Payments — {debtorTickedCount}/{debtorRows.length} selected for voucher{mergingFrom && <span style={{ marginLeft: 8, color: '#ea580c', fontWeight: 600 }}>— Click a row to merge with</span>}</div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    </div>
                  </div>
                  <table className="dr-table">
                    <thead><tr>
                      <th style={{ width: 32 }}><button className="dr-tick-all" onClick={() => { const allKeys = debtorRows.map(d => d.key); const allTicked = allKeys.every(k => debtorChecked.has(k)); setDebtorChecked(allTicked ? new Set() : new Set(allKeys)); }}>✓</button></th>
                      <th>#</th><th>Debtor</th><th>Date</th><th>Ref</th><th className="dr-amt">Amount (RM)</th>
                    </tr></thead>
                    <tbody>
                      {debtorRows.map((d, j) => {
                        const isTicked = debtorChecked.has(d.key);
                        const splits = debtorSplits[d.key];
                        const hasSplit = splits && splits.length > 0;
                        const toggleSplit = () => {
                          setDebtorSplits(prev => {
                            const next = { ...prev };
                            if (next[d.key]) { delete next[d.key]; } else { next[d.key] = [{ invoiceNo: '', amount: '' }, { invoiceNo: '', amount: '' }]; }
                            return next;
                          });
                        };
                        const updateSplit = (si, field, val) => {
                          setDebtorSplits(prev => {
                            const next = { ...prev };
                            const arr = [...(next[d.key] || [])];
                            arr[si] = { ...arr[si], [field]: val };
                            next[d.key] = arr;
                            return next;
                          });
                        };
                        const addSplitRow = () => {
                          setDebtorSplits(prev => {
                            const next = { ...prev };
                            next[d.key] = [...(next[d.key] || []), { invoiceNo: '', amount: '' }];
                            return next;
                          });
                        };
                        const removeSplitRow = (si) => {
                          setDebtorSplits(prev => {
                            const next = { ...prev };
                            const arr = (next[d.key] || []).filter((_, k) => k !== si);
                            if (arr.length === 0) delete next[d.key]; else next[d.key] = arr;
                            return next;
                          });
                        };
                        const isMerged = !!debtorMerges[d.key];
                        const mergeRoot = getMergeRoot(d.key);
                        const isMergeTarget = mergingFrom && mergingFrom !== d.key;
                        return (
                          <React.Fragment key={d.key}>
                          <tr className={isTicked ? 'dr-checked' : ''} style={{ background: mergingFrom === d.key ? '#fff7ed' : isMergeTarget ? '#fffbeb' : isTicked ? '#f5f3ff' : undefined, cursor: isMergeTarget ? 'pointer' : undefined }} onClick={isMergeTarget ? () => mergeWith(d.key) : undefined}>
                            <td><input type="checkbox" className="dr-check" checked={isTicked} onChange={() => toggleDebtor(d.key)} /></td>
                            <td className="dr-count-col">{j + 1}</td>
                            <td className="dr-name" title={d.bank.description}>
                              {cleanDebtorName(d.bank.description)}
                              {isMerged && <span style={{ marginLeft: 4, fontSize: 9, color: '#ea580c', fontWeight: 600 }}>⤴ merged</span>}
                              {isMergeTarget && <span style={{ marginLeft: 4, fontSize: 9, color: '#ea580c', fontWeight: 600 }}>← click to merge here</span>}
                              <div className="dr-tip">{d.bank.description}</div>
                            </td>
                            <td style={{ whiteSpace: 'nowrap', fontSize: 12 }}>{d.bank.date}</td>
                            <td style={{ fontSize: 11, color: '#71717a', whiteSpace: 'nowrap' }}>{extractRef(d.bank.description)}</td>
                            <td className="dr-amt">
                              {fmtAmt(d.bank.credit)}
                              <button className="noP" onClick={toggleSplit} style={{ marginLeft: 6, fontSize: 10, padding: '1px 6px', borderRadius: 4, border: '1px solid #7c3aed', background: hasSplit ? '#7c3aed' : '#fff', color: hasSplit ? '#fff' : '#7c3aed', cursor: 'pointer', fontWeight: 600 }}>{hasSplit ? 'Unsplit' : 'Split'}</button>
                              {isMerged ? (
                                <button className="noP" onClick={(e) => { e.stopPropagation(); unmerge(d.key); }} style={{ marginLeft: 4, fontSize: 10, padding: '1px 6px', borderRadius: 4, border: '1px solid #ea580c', background: '#ea580c', color: '#fff', cursor: 'pointer', fontWeight: 600 }}>Unmerge</button>
                              ) : (
                                <button className="noP" onClick={(e) => { e.stopPropagation(); setMergingFrom(mergingFrom === d.key ? null : d.key); }} style={{ marginLeft: 4, fontSize: 10, padding: '1px 6px', borderRadius: 4, border: '1px solid #ea580c', background: mergingFrom === d.key ? '#ea580c' : '#fff', color: mergingFrom === d.key ? '#fff' : '#ea580c', cursor: 'pointer', fontWeight: 600 }}>{mergingFrom === d.key ? 'Cancel' : 'Merge'}</button>
                              )}
                            </td>
                          </tr>
                          {hasSplit && splits.map((sp, si) => (
                            <tr key={d.key + '_s' + si} className="noP" style={{ background: '#faf5ff' }}>
                              <td colSpan={3}></td>
                              <td colSpan={2} style={{ fontSize: 12 }}>
                                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                                  <span style={{ color: '#7c3aed', fontWeight: 600, fontSize: 11 }}>Invoice {si + 1}:</span>
                                  <span style={{ color: '#7c3aed', fontWeight: 600, fontSize: 11 }}>A/C:</span>
                                  <input type="text" value={sp.account || ''} placeholder="Account" onChange={e => updateSplit(si, 'account', e.target.value)}
                                    style={{ width: 70, border: '1px solid #c4b5fd', borderRadius: 3, padding: '2px 6px', fontSize: 12, fontFamily: 'inherit' }} />
                                  <input type="text" value={sp.invoiceNo} placeholder="Invoice No." onChange={e => updateSplit(si, 'invoiceNo', e.target.value)}
                                    style={{ width: 140, border: '1px solid #c4b5fd', borderRadius: 3, padding: '2px 6px', fontSize: 12, fontFamily: 'inherit' }} />
                                </div>
                              </td>
                              <td className="dr-amt" style={{ fontSize: 12 }}>
                                <div style={{ display: 'flex', alignItems: 'center', gap: 4, justifyContent: 'flex-end' }}>
                                  <input type="number" step="0.01" value={sp.amount} placeholder="0.00" onChange={e => updateSplit(si, 'amount', e.target.value)}
                                    style={{ width: 100, border: '1px solid #c4b5fd', borderRadius: 3, padding: '2px 6px', fontSize: 12, fontFamily: 'inherit', textAlign: 'right' }} />
                                  <button onClick={() => removeSplitRow(si)} style={{ border: 'none', background: 'none', color: '#dc2626', cursor: 'pointer', fontSize: 12, padding: 0 }}>✕</button>
                                </div>
                              </td>
                            </tr>
                          ))}
                          {hasSplit && (
                            <tr className="noP" style={{ background: '#faf5ff' }}>
                              <td colSpan={6} style={{ padding: '2px 10px', borderBottom: '1px solid #c4b5fd' }}>
                                <button onClick={addSplitRow} style={{ fontSize: 11, color: '#7c3aed', background: 'none', border: 'none', cursor: 'pointer', fontWeight: 600, padding: 0 }}>+ Add Invoice Row</button>
                              </td>
                            </tr>
                          )}
                          </React.Fragment>
                        );
                      })}
                      {debtorRows.length === 0 && (
                        <tr><td colSpan={6} style={{ textAlign: 'center', color: '#a1a1aa', padding: 20, fontStyle: 'italic' }}>No credits for this date</td></tr>
                      )}
                    </tbody>
                  </table>
                </div>

                <div className="dr-vouchers-print">
                  {voucherStartPos > 1 ? (
                    <table className="dr-v-table">
                      <tbody>
                        <tr style={{ visibility: 'hidden' }}><td>
                          <div className="dr-v-title">CHAI JEE KIONG TRADING SDN BHD</div>
                          <div className="dr-v-subtitle">HQ BANK TRANSFER RECEIPT VOUCHER</div>
                        </td></tr>
                        {Array.from({ length: voucherStartPos - 1 }, (_, i) => (
                          <tr key={'skip' + i} style={{ visibility: 'hidden' }}><td>
                            <div className="dr-voucher">
                              <div className="dr-v-box">
                                <div className="dr-v-row">
                                  <span className="dr-v-lbl">DATE:</span>
                                  <span className="dr-v-fill" style={{ fontWeight: 700 }}>.</span>
                                  <span className="dr-v-lbl" style={{ marginLeft: 'auto' }}>VOUCHER NO.:</span>
                                  <span className="dr-v-or-prefix">OR-</span><span className="dr-v-or-fill"></span>
                                </div>
                                <div className="dr-v-row">
                                  <span className="dr-v-lbl">REF NO.:</span>
                                  <span className="dr-v-fill">.</span>
                                  <span className="dr-v-lbl dr-v-amt-lbl" style={{ marginLeft: 'auto' }}>AMOUNT: RM</span>
                                  <span className="dr-v-fill dr-v-amt-val">.</span>
                                </div>
                                <div className="dr-v-row">
                                  <span className="dr-v-lbl">RECEIVED FROM:</span>
                                  <span className="dr-v-fill" style={{ flex: 1, fontWeight: 700 }}>.</span>
                                </div>
                                <div className="dr-v-row">
                                  <span className="dr-v-lbl">INVOICE NO.:</span>
                                  <span className="dr-v-fill" style={{ flex: 1 }}>.</span>
                                </div>
                              </div>
                            </div>
                          </td></tr>
                        ))}
                        {voucherExtraRows !== 0 && <tr style={{ visibility: 'hidden' }}><td style={{ height: voucherExtraRows * 34 }}></td></tr>}
                        {[...grouped.entries()].map(([name, entries], vi) => {
                          const hasSplits = entries.some(d => debtorSplits[d.key]);
                          const splitRows = hasSplits ? (entries.flatMap(d => debtorSplits[d.key] || [])) : [];
                          return (
                          <tr key={vi}><td>
                            <div className="dr-voucher">
                              <div className="dr-v-box">
                                <div className="dr-v-row">
                                  <span className="dr-v-lbl">DATE:</span>
                                  <span className="dr-v-fill" style={{ fontWeight: 700 }}>{entries[0].bank.date}</span>
                                  <span className="dr-v-lbl" style={{ marginLeft: 'auto' }}>VOUCHER NO.:</span>
                                  <span className="dr-v-or-prefix">OR-{(() => { const p = entries[0].bank.date.match(/(\d{2})\/(\d{2})\/\d{2}(\d{2})/); return p ? p[3] + p[2] + '/' : ''; })()}</span><span className="dr-v-or-fill"></span>
                                  {hasSplits && splitRows.length > 1 && splitRows.slice(1).map((_, oi) => (
                                    <React.Fragment key={'orf' + oi}><span className="dr-v-or-prefix" style={{ marginLeft: 8 }}>/</span><span className="dr-v-or-fill"></span></React.Fragment>
                                  ))}
                                </div>
                                {entries.map((d, ei) => (
                                  <div key={ei} className="dr-v-row">
                                    <span className="dr-v-lbl">REF NO.:</span>
                                    <span className="dr-v-fill">{extractRef(d.bank.description)}</span>
                                    {hasSplits && <span style={{ marginLeft: 'auto', fontSize: 11, fontWeight: 700, border: '1.5px solid #000', borderRadius: 4, padding: '0 6px', lineHeight: '18px' }}>SPLIT</span>}
                                    <span className="dr-v-lbl dr-v-amt-lbl" style={{ marginLeft: hasSplits ? 8 : 'auto' }}>AMOUNT: RM</span>
                                    <span className="dr-v-fill dr-v-amt-val">{fmtAmt(d.bank.credit)}</span>
                                  </div>
                                ))}
                                <div className="dr-v-row">
                                  <span className="dr-v-lbl">RECEIVED FROM:</span>
                                  <span className="dr-v-fill" style={{ flex: 1, fontWeight: 700 }}>{cleanDebtorName(entries[0].bank.description)}</span>
                                </div>
                                {hasSplits ? splitRows.map((sp, si) => (
                                  <div key={'sp' + si} className="dr-v-row">
                                    <span className="dr-v-lbl">A/C:</span><span className="dr-v-fill" style={{ borderBottom: '1px solid #000', minWidth: 60 }}>{sp.account || ''}</span>
                                    <span className="dr-v-lbl">INVOICE NO.:</span>
                                    <span className="dr-v-fill" style={{ flex: 1, borderBottom: '1px solid #000' }}>{sp.invoiceNo || ''}</span>
                                    <span className="dr-v-lbl dr-v-amt-lbl" style={{ marginLeft: 'auto' }}>RM</span>
                                    <span className="dr-v-fill dr-v-amt-val" style={{ borderBottom: '1px solid #000' }}>{sp.amount ? fmtAmt(parseFloat(sp.amount)) : ''}</span>
                                  </div>
                                )) : (
                                <div className="dr-v-row">
                                  <span className="dr-v-lbl">INVOICE NO.:</span>
                                  <span className="dr-v-fill" style={{ flex: 1, borderBottom: '1px solid #000' }}>{entries.map(d => extractInvoice(d.bank.description)).filter(Boolean).join(', ')}</span>
                                </div>
                                )}
                              </div>
                            </div>
                          </td></tr>
                          );
                        })}
                      </tbody>
                    </table>
                  ) : (
                  <table className="dr-v-table">
                    <thead><tr><td>
                      <div className="dr-v-title">CHAI JEE KIONG TRADING SDN BHD</div>
                      <div className="dr-v-subtitle">HQ BANK TRANSFER RECEIPT VOUCHER</div>
                    </td></tr></thead>
                    <tbody>
                      {[...grouped.entries()].map(([name, entries], vi) => {
                          const hasSplits = entries.some(d => debtorSplits[d.key]);
                          const splitRows = hasSplits ? (entries.flatMap(d => debtorSplits[d.key] || [])) : [];
                          return (
                        <tr key={vi}><td>
                          <div className="dr-voucher">
                            <div className="dr-v-box">
                              <div className="dr-v-row">
                                <span className="dr-v-lbl">DATE:</span>
                                <span className="dr-v-fill" style={{ fontWeight: 700 }}>{entries[0].bank.date}</span>
                                <span className="dr-v-lbl" style={{ marginLeft: 'auto' }}>VOUCHER NO.:</span>
                                <span className="dr-v-or-prefix">OR-{(() => { const p = entries[0].bank.date.match(/(\d{2})\/(\d{2})\/\d{2}(\d{2})/); return p ? p[3] + p[2] + '/' : ''; })()}</span><span className="dr-v-or-fill"></span>
                                {hasSplits && splitRows.length > 1 && splitRows.slice(1).map((_, oi) => (
                                  <React.Fragment key={'orf' + oi}><span className="dr-v-or-prefix" style={{ marginLeft: 8 }}>/</span><span className="dr-v-or-fill"></span></React.Fragment>
                                ))}
                              </div>
                              {entries.map((d, ei) => (
                                <div key={ei} className="dr-v-row">
                                  <span className="dr-v-lbl">REF NO.:</span>
                                  <span className="dr-v-fill">{extractRef(d.bank.description)}</span>
                                  {hasSplits && <span style={{ marginLeft: 'auto', fontSize: 11, fontWeight: 700, border: '1.5px solid #000', borderRadius: 4, padding: '0 6px', lineHeight: '18px' }}>SPLIT</span>}
                                  <span className="dr-v-lbl dr-v-amt-lbl" style={{ marginLeft: hasSplits ? 8 : 'auto' }}>AMOUNT: RM</span>
                                  <span className="dr-v-fill dr-v-amt-val">{fmtAmt(d.bank.credit)}</span>
                                </div>
                              ))}
                              <div className="dr-v-row">
                                <span className="dr-v-lbl">RECEIVED FROM:</span>
                                <span className="dr-v-fill" style={{ flex: 1, fontWeight: 700 }}>{cleanDebtorName(entries[0].bank.description)}</span>
                              </div>
                              {hasSplits ? splitRows.map((sp, si) => (
                                <div key={'or' + si} className="dr-v-row">
                                  <span className="dr-v-lbl">A/C:</span><span className="dr-v-fill" style={{ borderBottom: '1px solid #000', minWidth: 60 }}>{sp.account || ''}</span>
                                  <span className="dr-v-lbl">INVOICE NO.:</span>
                                  <span className="dr-v-fill" style={{ flex: 1, borderBottom: '1px solid #000' }}>{sp.invoiceNo || ''}</span>
                                  <span className="dr-v-lbl dr-v-amt-lbl" style={{ marginLeft: 'auto' }}>RM</span>
                                  <span className="dr-v-fill dr-v-amt-val" style={{ borderBottom: '1px solid #000' }}>{sp.amount ? fmtAmt(parseFloat(sp.amount)) : ''}</span>
                                </div>
                              )) : (
                              <div className="dr-v-row">
                                <span className="dr-v-lbl">INVOICE NO.:</span>
                                <span className="dr-v-fill" style={{ flex: 1, borderBottom: '1px solid #000' }}>{entries.map(d => extractInvoice(d.bank.description)).filter(Boolean).join(', ')}</span>
                              </div>
                              )}
                            </div>
                          </div>
                        </td></tr>
                          );
                      })}
                    </tbody>
                  </table>
                  )}
                </div>
              </>);
            })()}
          </>
        )}

        {/* Both uploaded: reconciliation view */}
        {hasRecon && (
          <>
            <div className="dr-recon-summary" style={filter === 'monthly' ? { display: 'none' } : undefined}>
              <div className="dr-recon-stat matched">✅ {recon.matched.length} matched</div>
              <div className="dr-recon-stat bank-only">🏦 {recon.bankOnly.length} bank only</div>
              <div className={`dr-recon-stat sys-only${recon.sysOnly.length > 0 ? ' alert' : ''}`}>📊 {recon.sysOnly.length} system only</div>
              <div style={{ flex: 1 }}></div>
              {(() => {
                const matchedBankTotal = recon.matched.filter(m => m.bankIdx != null).reduce((s, m) => s + credits[m.bankIdx].credit, 0);
                const sysTotal = sysEntries.reduce((s, e) => s + e.amount, 0);
                const tallied = Math.abs(matchedBankTotal - sysTotal) < 0.01;
                return (
                  <div style={{ fontSize: 11, color: '#71717a' }}>
                    🏦 {dates.join(', ')} · Matched: <span style={{ fontWeight: 700, color: tallied ? '#166534' : '#dc2626' }}>{fmtAmt(matchedBankTotal)}</span>
                    {' | '}📊 {sysDates.join(', ')} · System: <span style={{ fontWeight: 700, color: tallied ? '#166534' : '#dc2626' }}>{fmtAmt(sysTotal)}</span>
                    {tallied && <span style={{ marginLeft: 8, color: '#166534' }}>✅ Tallied</span>}
                  </div>
                );
              })()}
              <button className="dr-upload-new" onClick={() => bankRef.current?.click()}>New Bank</button>
              <button className="dr-sys-btn" onClick={() => sysRef.current?.click()}>New System</button>
            </div>

            {filter !== 'monthly' && <div className="dr-tabs">
              {!debtorOnly && <button className={`dr-tab${filter !== 'debtor' && filter !== 'monthly' ? ' active' : ''} done`} onClick={() => setFilter('all')}>POS DuitNow {recon.matched.length + recon.bankOnly.length + recon.sysOnly.length}</button>}
              <button className={`dr-tab${filter === 'debtor' ? ' active' : ''}`} style={filter === 'debtor' ? { background: '#7c3aed', borderColor: '#7c3aed' } : { borderColor: '#7c3aed', color: '#7c3aed' }} onClick={() => setFilter('debtor')}>{debtorOnly ? 'Debtor Payment' : 'Debtor Payment'} {debtorOnly ? credits.filter(t => t.date === (dates[0] || '')).length : recon.bankOnly.length}</button>
              {(() => {
                const savedDates = dates.filter(d => { const [dd, mm, yyyy] = d.split('/'); return monthlyData[`${yyyy}-${mm}-${dd}`]; });
                return savedDates.length > 0 ? <span style={{ fontSize: 11, color: '#16a34a', marginLeft: 8, alignSelf: 'center' }}>✓ Saved {savedDates.join(', ')}</span> : null;
              })()}
            </div>}
            {filter !== 'debtor' && filter !== 'monthly' && (
              <div className="dr-sub-tabs">
                <button className={`dr-sub-tab${filter === 'matched' ? ' active' : ''}`} onClick={() => setFilter('matched')}>Matched {recon.matched.length}</button>
                <button className={`dr-sub-tab${filter === 'bankOnly' ? ' active' : ''}`} onClick={() => setFilter('bankOnly')}>Bank Only {recon.bankOnly.length}</button>
                <button className={`dr-sub-tab${filter === 'sysOnly' ? ' active' : ''}${recon.sysOnly.length > 0 ? ' warn' : ''}`} onClick={() => setFilter('sysOnly')}>System Only {recon.sysOnly.length}</button>
                <label style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: '#71717a', cursor: 'pointer', userSelect: 'none' }}>
                  <input type="checkbox" checked={autoMatchOn} onChange={e => setAutoMatchOn(e.target.checked)} style={{ accentColor: '#059669' }} />
                  Auto-match
                </label>
                {manualMatches.length > 0 && <span style={{ fontSize: 11, color: '#7c3aed' }}>{manualMatches.length} manual</span>}
              </div>
            )}

            {filter !== 'debtor' && filter !== 'monthly' && (
            <div className="dr-section">
              <table className="dr-table">
                <thead><tr>
                  <th style={{ width: 32 }}><button className="dr-tick-all" onClick={() => { const allKeys = reconRows.map(r => r.key); const allTicked = allKeys.every(k => checked.has(k)); setChecked(prev => { const next = new Set(prev); if (allTicked) allKeys.forEach(k => next.delete(k)); else allKeys.forEach(k => next.add(k)); return next; }); }}>✓</button></th>
                  <th className="dr-count-col">#</th>
                  <th>Payer</th>
                  <th className="dr-amt dr-eq-col">Bank (RM)<div className="dr-col-total">{fmtAmt(reconRows.filter(r => checked.has(r.key) && r.bankIdx != null).reduce((s, r) => s + credits[r.bankIdx].credit, 0))}</div></th>
                  <th className="dr-center dr-eq-col">Doc No</th>
                  <th className="dr-amt dr-eq-col">System (RM)<div className="dr-col-total">{fmtAmt(reconRows.filter(r => checked.has(r.key) && r.sysIdx != null).reduce((s, r) => s + sysEntries[r.sysIdx].amount, 0))}</div></th>
                </tr></thead>
                <tbody>
                  {(() => {
                    const splitSpans = new Map();
                    const splitSkip = new Set();
                    const manualGroupSkip = new Set();
                    const manualGroupInfo = new Map();
                    for (let i = 0; i < reconRows.length; i++) {
                      if (splitSkip.has(i) || manualGroupSkip.has(i)) continue;
                      const r = reconRows[i];
                      if (r.sysIdx != null && r.type === 'matched' && !r.manual) {
                        let span = 1;
                        for (let k = i + 1; k < reconRows.length; k++) {
                          const nx = reconRows[k];
                          if (nx.type === 'matched' && nx.splitDocNo && nx.splitDocNo === sysEntries[r.sysIdx]?.docNo) { span++; splitSkip.add(k); } else break;
                        }
                        if (span > 1) splitSpans.set(i, span);
                      }
                      if (r.manual && r.mmIdx != null) {
                        let span = 1;
                        const allSysIdxs = r.sysIdx != null ? [r.sysIdx] : [];
                        const allBankIdxs = r.bankIdx != null ? [r.bankIdx] : [];
                        for (let k = i + 1; k < reconRows.length; k++) {
                          const nx = reconRows[k];
                          if (nx.manual && nx.mmIdx === r.mmIdx) {
                            span++; manualGroupSkip.add(k);
                            if (nx.sysIdx != null) allSysIdxs.push(nx.sysIdx);
                            if (nx.bankIdx != null) allBankIdxs.push(nx.bankIdx);
                          } else break;
                        }
                        if (span > 1) {
                          splitSpans.set(i, span);
                          manualGroupInfo.set(i, { sysIdxs: allSysIdxs, bankCount: allBankIdxs.length });
                        }
                      }
                    }
                    let tickNum = 0;
                    const manualGroupEnd = new Map();
                    for (const [startIdx, info] of manualGroupInfo) {
                      const span = splitSpans.get(startIdx) || 1;
                      manualGroupEnd.set(startIdx + span - 1, { startIdx, ...info });
                    }
                    return reconRows.map((r, j) => {
                    const isTicked = checked.has(r.key);
                    if (isTicked) tickNum++;
                    const bank = r.bankIdx != null ? credits[r.bankIdx] : null;
                    const sys = r.sysIdx != null ? sysEntries[r.sysIdx] : null;
                    const isBankSel = r.type === 'bankOnly' && selBank.has(r.bankIdx);
                    const isSysSel = r.type === 'sysOnly' && selSys.has(r.sysIdx);
                    const isFirstSplit = splitSpans.has(j);
                    const isSplitPart = splitSkip.has(j);
                    const isManualPart = manualGroupSkip.has(j);
                    const isLastManual = manualGroupEnd.has(j);
                    const mainRow = (
                      <tr key={r.key}
                        className={`dr-row-${r.type}${isTicked ? ' dr-checked' : ' dr-unticked'}${isBankSel ? ' dr-sel-bank' : ''}${isSysSel ? ' dr-sel-sys' : ''}${r.manual ? ' dr-row-manual' : ''}${isFirstSplit || isSplitPart || isManualPart ? ' dr-row-split' : ''}${isFirstSplit && r.manual ? ' dr-manual-first' : ''}${isManualPart && !isLastManual ? ' dr-manual-mid' : ''}${isLastManual ? ' dr-manual-last' : ''}`}
                        onClick={() => {
                          if (r.type === 'bankOnly') setSelBank(prev => { const next = new Set(prev); if (next.has(r.bankIdx)) next.delete(r.bankIdx); else next.add(r.bankIdx); return next; });
                          else if (r.type === 'sysOnly') setSelSys(prev => { const next = new Set(prev); if (next.has(r.sysIdx)) next.delete(r.sysIdx); else next.add(r.sysIdx); return next; });
                        }}
                        style={{ cursor: (r.type === 'bankOnly' || r.type === 'sysOnly') ? 'pointer' : undefined }}
                      >
                        <td onClick={e => e.stopPropagation()}><input type="checkbox" className="dr-check" checked={isTicked} onChange={() => toggleCheck(r.key)} /><span className="dr-tick">✓</span></td>
                        <td className="dr-count-col">{isTicked ? tickNum : j + 1}</td>
                        <td className="dr-name" title={bank ? bank.description : ''}>{bank ? cleanDebtorName(bank.description) : '—'}{bank && <div className="dr-tip">{bank.description}</div>}</td>
                        <td className="dr-amt dr-eq-col">{bank ? fmtAmt(bank.credit) : '—'}</td>
                        {!isSplitPart && !isManualPart && (
                          <td className={`dr-center dr-eq-col${isFirstSplit && r.manual ? ' dr-manual-span' : ''}`} rowSpan={isFirstSplit ? splitSpans.get(j) : undefined} style={{ fontSize: 11, color: '#71717a', whiteSpace: 'nowrap', verticalAlign: isFirstSplit ? 'middle' : undefined }}>
                            {isFirstSplit && r.manual && manualGroupInfo.has(j) ? (
                              <>
                                {manualGroupInfo.get(j).sysIdxs.map((si, k) => (
                                  <div key={k} style={{ marginBottom: k < manualGroupInfo.get(j).sysIdxs.length - 1 ? 6 : 0 }}>{sysEntries[si].docNo}</div>
                                ))}
                                <div style={{ fontSize: 10, color: '#7c3aed', fontWeight: 600 }}>{manualGroupInfo.get(j).bankCount} pymt × {manualGroupInfo.get(j).sysIdxs.length} bills</div>
                                {r.diff != null && Math.abs(r.diff) >= 0.005 && <div style={{ fontSize: 10, color: '#b45309' }}>Diff: {r.diff > 0 ? '+' : ''}{r.diff.toFixed(2)}</div>}
                              </>
                            ) : (
                              <>
                                {sys ? sys.docNo : (r.splitDocNo || '—')}
                                {isFirstSplit && !r.manual && <div style={{ fontSize: 10, color: '#7c3aed', fontWeight: 600 }}>Split ×{splitSpans.get(j)}</div>}
                                {r.manual && r.diff != null && Math.abs(r.diff) >= 0.005 && <span style={{ fontSize: 10, color: '#b45309', marginLeft: 4 }}>({r.diff > 0 ? '+' : ''}{r.diff.toFixed(2)})</span>}
                              </>
                            )}
                          </td>
                        )}
                        {!isSplitPart && !isManualPart && (
                          <td className={`dr-amt dr-eq-col${isFirstSplit && r.manual ? ' dr-manual-span' : ''}`} rowSpan={isFirstSplit ? splitSpans.get(j) : undefined} style={isFirstSplit ? { verticalAlign: 'middle' } : undefined}>
                            {isFirstSplit && r.manual && manualGroupInfo.has(j) ? (
                              <div>
                                {manualGroupInfo.get(j).sysIdxs.map((si, k) => (
                                  <div key={k} className="dr-manual-sysamt" style={{ fontVariantNumeric: 'tabular-nums', marginBottom: k < manualGroupInfo.get(j).sysIdxs.length - 1 ? 6 : 0 }}>{fmtAmt(sysEntries[si].amount)}</div>
                                ))}
                              </div>
                            ) : (sys ? fmtAmt(sys.amount) : '—')}
                          </td>
                        )}
                      </tr>
                    );
                    return mainRow;
                  }); })()}
                  {reconRows.length === 0 && (
                    <tr><td colSpan={6} style={{ textAlign: 'center', color: '#a1a1aa', padding: 24 }}>No entries in this category</td></tr>
                  )}
                  {(() => {
                    const tickedRows = reconRows.filter(r => checked.has(r.key));
                    const tickedBankT = tickedRows.filter(r => r.bankIdx != null).reduce((s, r) => s + credits[r.bankIdx].credit, 0);
                    const tickedSysT = tickedRows.filter(r => r.sysIdx != null).reduce((s, r) => s + sysEntries[r.sysIdx].amount, 0);
                    const diff = tickedBankT - tickedSysT;
                    const isMatch = Math.abs(diff) < 0.005;
                    const label = isMatch ? '✅ Exact Match' : diff > 0 ? `⬆️ Over Received` : `⬇️ Short Received`;
                    const bg = isMatch ? '#f0fdf4' : '#fef2f2';
                    const color = isMatch ? '#166534' : '#dc2626';
                    return (<>
                      <tr className="dr-total">
                        <td colSpan={3}>Showing {tickedRows.length} entries · {tickedRows.length} verified</td>
                        <td className="dr-amt">{fmtAmt(tickedBankT)}</td>
                        <td></td>
                        <td className="dr-amt">{fmtAmt(tickedSysT)}</td>
                      </tr>
                      <tr className="dr-variance" style={{ background: bg }}>
                        <td colSpan={3} style={{ fontWeight: 700, color, fontSize: 14 }}>{label}</td>
                        <td className="dr-amt" colSpan={3} style={{ fontWeight: 700, color, fontSize: 14 }}>{isMatch ? '—' : `RM ${fmtAmt(Math.abs(diff))}`}</td>
                      </tr>
                    </>);
                  })()}
                </tbody>
              </table>
            </div>
            )}

            {(selBank.size > 0 || selSys.size > 0) && (
              <div className="dr-match-bar">
                <div style={{ display: 'flex', alignItems: 'center', gap: 12, fontSize: 12, flexWrap: 'wrap' }}>
                  {selBank.size > 0 && <span>🏦 {selBank.size} bank ({fmtAmt([...selBank].reduce((s, bi) => s + credits[bi].credit, 0))})</span>}
                  {selSys.size > 0 && <span>📊 {selSys.size} system ({fmtAmt([...selSys].reduce((s, si) => s + sysEntries[si].amount, 0))})</span>}
                  {selBank.size > 0 && selSys.size > 0 && (() => {
                    const bankTotal = [...selBank].reduce((s, bi) => s + credits[bi].credit, 0);
                    const sysTotal = [...selSys].reduce((s, si) => s + sysEntries[si].amount, 0);
                    const d = Math.round((bankTotal - sysTotal) * 100) / 100;
                    return <span style={{ fontWeight: 700, color: Math.abs(d) < 0.005 ? '#166534' : '#b45309' }}>
                      Diff: {Math.abs(d) < 0.005 ? 'Exact' : (d > 0 ? '+' : '') + d.toFixed(2)}
                    </span>;
                  })()}
                </div>
                <div style={{ display: 'flex', gap: 8, marginLeft: 'auto' }}>
                  {selBank.size > 0 && selSys.size > 0 && <button className="dr-match-btn" onClick={doManualMatch}>✓ Match</button>}
                  <button className="dr-match-cancel" onClick={() => { setSelBank(new Set()); setSelSys(new Set()); }}>✕ Clear</button>
                </div>
              </div>
            )}

            {filter === 'monthly' && (() => {
              const entries = Object.entries(monthlyData)
                .filter(([date]) => date.startsWith(monthlyMonth))
                .sort(([a], [b]) => a.localeCompare(b));
              const totalBank = entries.reduce((s, [, d]) => s + d.bank, 0);
              const totalSys = entries.reduce((s, [, d]) => s + d.sys, 0);
              const diff = totalBank - totalSys;
              const isMatch = Math.abs(diff) < 0.005;
              const months = [...new Set(Object.keys(monthlyData).map(d => d.slice(0, 7)))].sort().reverse();
              if (!months.includes(monthlyMonth)) months.unshift(monthlyMonth);
              return (
                <div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 12 }}>
                    <button onClick={() => { const [y, m] = monthlyMonth.split('-').map(Number); const nm = m === 1 ? 12 : m - 1; const ny = m === 1 ? y - 1 : y; setMonthlyMonth(`${ny}-${String(nm).padStart(2, '0')}`); }} style={{ background: 'none', border: '1px solid #d1d5db', borderRadius: 4, cursor: 'pointer', padding: '2px 8px', fontSize: 14 }}>◀</button>
                    <span style={{ fontSize: 13, fontWeight: 600 }}>{new Date(monthlyMonth + '-01').toLocaleDateString('en-MY', { year: 'numeric', month: 'long' })}</span>
                    <button onClick={() => { const [y, m] = monthlyMonth.split('-').map(Number); const nm = m === 12 ? 1 : m + 1; const ny = m === 12 ? y + 1 : y; setMonthlyMonth(`${ny}-${String(nm).padStart(2, '0')}`); }} style={{ background: 'none', border: '1px solid #d1d5db', borderRadius: 4, cursor: 'pointer', padding: '2px 8px', fontSize: 14 }}>▶</button>
                    <span style={{ fontSize: 12, color: '#71717a' }}>{entries.length} day(s) recorded</span>
                  </div>
                  <div className="dr-section">
                    <table className="dr-table dr-monthly-table">
                      <thead><tr>
                        <th style={{ width: 32 }}>#</th>
                        <th>Date</th>
                        <th style={{ textAlign: 'center' }}>Entries</th>
                        <th className="dr-amt">Bank (RM)</th>
                        <th className="dr-amt">System (RM)</th>
                        <th className="dr-amt">Difference</th>
                        <th style={{ width: 32 }}></th>
                      </tr></thead>
                      <tbody>
                        {entries.map(([date, d], i) => {
                          const dayDiff = d.bank - d.sys;
                          return (
                            <tr key={date}>
                              <td style={{ textAlign: 'center', color: '#71717a', fontSize: 11 }}>{i + 1}</td>
                              <td>{date.split('-').reverse().join('/')}</td>
                              <td style={{ textAlign: 'center' }}>{d.count}</td>
                              <td className="dr-amt">{fmtAmt(d.bank)}</td>
                              <td className="dr-amt">{fmtAmt(d.sys)}</td>
                              <td className="dr-amt" style={{ color: Math.abs(dayDiff) < 0.005 ? '#166534' : dayDiff > 0 ? '#dc2626' : '#dc2626' }}>{Math.abs(dayDiff) < 0.005 ? '—' : (dayDiff > 0 ? '+' : '') + fmtAmt(dayDiff)}</td>
                              <td style={{ textAlign: 'center' }}><button onClick={() => { const updated = { ...monthlyData }; delete updated[date]; setMonthlyData(updated); try { localStorage.setItem(LS_MONTHLY, JSON.stringify(updated)); } catch {} }} style={{ background: 'none', border: 'none', color: '#dc2626', cursor: 'pointer', fontSize: 13, padding: '0 4px' }} title="Delete this day">×</button></td>
                            </tr>
                          );
                        })}
                        {entries.length === 0 && (
                          <tr><td colSpan={7} style={{ textAlign: 'center', color: '#a1a1aa', padding: 24 }}>No data for this month yet. Daily totals save automatically when you reconcile.</td></tr>
                        )}
                        {entries.length > 0 && (<>
                          <tr className="dr-total">
                            <td colSpan={2}>Monthly Total</td>
                            <td style={{ textAlign: 'center', fontWeight: 700 }}>{entries.reduce((s, [, d]) => s + d.count, 0)}</td>
                            <td className="dr-amt">{fmtAmt(totalBank)}</td>
                            <td className="dr-amt">{fmtAmt(totalSys)}</td>
                            <td className="dr-amt" style={{ fontWeight: 700 }}>{isMatch ? '—' : (diff > 0 ? '+' : '') + fmtAmt(diff)}</td>
                            <td></td>
                          </tr>
                          <tr className="dr-variance" style={{ background: isMatch ? '#f0fdf4' : '#fef2f2' }}>
                            <td colSpan={7} style={{ fontWeight: 700, color: isMatch ? '#166534' : '#dc2626', fontSize: 14, textAlign: 'center' }}>{isMatch ? 'Exact Match' : diff > 0 ? `Over Received — RM ${fmtAmt(Math.abs(diff))}` : `Short Received — RM ${fmtAmt(Math.abs(diff))}`}</td>
                          </tr>
                        </>)}
                      </tbody>
                    </table>
                  </div>
                </div>
              );
            })()}

            {filter === 'debtor' && (() => {
              const debtorRowsRaw2 = debtorOnly
                ? credits.map((t, i) => ({ idx: i, bank: t, key: 'dbo' + i }))
                : recon.bankOnly.map(bi => ({ idx: bi, bank: credits[bi], key: 'db' + bi }));
              const getMergeRoot2 = (key) => { let k = key; const seen = new Set(); while (debtorMerges[k] && debtorMerges[k] !== k && !seen.has(k)) { seen.add(k); k = debtorMerges[k]; } return k; };
              const mergeTargets2 = new Set(Object.values(debtorMerges));
              const groupFirstIdx2 = new Map();
              debtorRowsRaw2.forEach((d, i) => {
                const inMerge = debtorMerges[d.key] || mergeTargets2.has(d.key);
                const gk = inMerge ? getMergeRoot2(d.key) : cleanDebtorName(d.bank.description);
                if (!groupFirstIdx2.has(gk)) groupFirstIdx2.set(gk, i);
              });
              const debtorRows = [...debtorRowsRaw2].sort((a, b) => {
                const inMergeA = debtorMerges[a.key] || mergeTargets2.has(a.key);
                const inMergeB = debtorMerges[b.key] || mergeTargets2.has(b.key);
                const gA = inMergeA ? getMergeRoot2(a.key) : cleanDebtorName(a.bank.description);
                const gB = inMergeB ? getMergeRoot2(b.key) : cleanDebtorName(b.bank.description);
                if (gA !== gB) return groupFirstIdx2.get(gA) - groupFirstIdx2.get(gB);
                return debtorRowsRaw2.indexOf(a) - debtorRowsRaw2.indexOf(b);
              });
              const debtorTickedCount = debtorRows.filter(d => debtorChecked.has(d.key)).length;
              const toggleDebtor = (key) => setDebtorChecked(prev => { const next = new Set(prev); if (next.has(key)) next.delete(key); else next.add(key); return next; });
              const tickedDebtors = debtorRows.filter(d => debtorChecked.has(d.key));
              const grouped = new Map();
              tickedDebtors.forEach(d => {
                const root = getMergeRoot2(d.key);
                const inMerge = debtorMerges[d.key] || mergeTargets2.has(d.key);
                const groupKey = inMerge ? root : cleanDebtorName(d.bank.description);
                if (!grouped.has(groupKey)) grouped.set(groupKey, []);
                grouped.get(groupKey).push(d);
              });
              return (
                <>
                  <div className="dr-debtor-hint" style={{ marginBottom: 12 }}>
                    <span style={{ fontSize: 13, color: '#71717a' }}>Select debtor payments to generate receipt vouchers</span>
                  </div>
                  <div className="dr-section">
                    <table className="dr-table">
                      <thead><tr>
                        <th style={{ width: 32 }}><button className="dr-tick-all" onClick={() => { const allKeys = debtorRows.map(d => d.key); const allTicked = allKeys.every(k => debtorChecked.has(k)); setDebtorChecked(allTicked ? new Set() : new Set(allKeys)); }}>✓</button></th>
                        <th className="dr-count-col">#</th>
                        <th>Payer</th>
                        <th>Date</th>
                        <th>Ref No</th>
                        <th className="dr-amt">Amount (RM)</th>
                      </tr></thead>
                      <tbody>
                        {debtorRows.map((d, j) => {
                          const isTicked = debtorChecked.has(d.key);
                          const splits = debtorSplits[d.key];
                          const hasSplit = splits && splits.length > 0;
                          const toggleSplit = () => {
                            setDebtorSplits(prev => {
                              const next = { ...prev };
                              if (next[d.key]) { delete next[d.key]; } else { next[d.key] = [{ invoiceNo: '', amount: '' }, { invoiceNo: '', amount: '' }]; }
                              return next;
                            });
                          };
                          const updateSplit = (si, field, val) => {
                            setDebtorSplits(prev => {
                              const next = { ...prev };
                              const arr = [...(next[d.key] || [])];
                              arr[si] = { ...arr[si], [field]: val };
                              next[d.key] = arr;
                              return next;
                            });
                          };
                          const addSplitRow = () => {
                            setDebtorSplits(prev => {
                              const next = { ...prev };
                              next[d.key] = [...(next[d.key] || []), { invoiceNo: '', amount: '' }];
                              return next;
                            });
                          };
                          const removeSplitRow = (si) => {
                            setDebtorSplits(prev => {
                              const next = { ...prev };
                              const arr = (next[d.key] || []).filter((_, k) => k !== si);
                              if (arr.length === 0) delete next[d.key]; else next[d.key] = arr;
                              return next;
                            });
                          };
                          return (
                            <React.Fragment key={d.key}>
                            {(() => { const isMerged2 = !!debtorMerges[d.key]; const isMergeTarget2 = mergingFrom && mergingFrom !== d.key; return (
                            <tr className={isTicked ? 'dr-checked' : ''} style={{ background: mergingFrom === d.key ? '#fff7ed' : isMergeTarget2 ? '#fffbeb' : isTicked ? '#f5f3ff' : undefined, cursor: isMergeTarget2 ? 'pointer' : undefined }} onClick={isMergeTarget2 ? () => { const fromRoot = getMergeRoot2(mergingFrom); const toRoot = getMergeRoot2(d.key); const finalRoot = toRoot !== d.key ? toRoot : d.key; setDebtorMerges(prev => ({ ...prev, [mergingFrom]: finalRoot, [fromRoot]: finalRoot })); setMergingFrom(null); } : undefined}>
                              <td><input type="checkbox" className="dr-check" checked={isTicked} onChange={() => toggleDebtor(d.key)} /></td>
                              <td className="dr-count-col">{j + 1}</td>
                              <td className="dr-name" title={d.bank.description}>
                                {cleanDebtorName(d.bank.description)}
                                {isMerged2 && <span style={{ marginLeft: 4, fontSize: 9, color: '#ea580c', fontWeight: 600 }}>⤴ merged</span>}
                                {isMergeTarget2 && <span style={{ marginLeft: 4, fontSize: 9, color: '#ea580c', fontWeight: 600 }}>← click to merge here</span>}
                                <div className="dr-tip">{d.bank.description}</div>
                              </td>
                              <td style={{ whiteSpace: 'nowrap', fontSize: 12 }}>{d.bank.date}</td>
                              <td style={{ fontSize: 11, color: '#71717a', whiteSpace: 'nowrap' }}>{extractRef(d.bank.description)}</td>
                              <td className="dr-amt">
                                {fmtAmt(d.bank.credit)}
                                <button className="noP" onClick={toggleSplit} style={{ marginLeft: 6, fontSize: 10, padding: '1px 6px', borderRadius: 4, border: '1px solid #7c3aed', background: hasSplit ? '#7c3aed' : '#fff', color: hasSplit ? '#fff' : '#7c3aed', cursor: 'pointer', fontWeight: 600 }}>{hasSplit ? 'Unsplit' : 'Split'}</button>
                                {isMerged2 ? (
                                  <button className="noP" onClick={(e) => { e.stopPropagation(); const next = { ...debtorMerges }; delete next[d.key]; const orphans = Object.keys(next).filter(k => next[k] === d.key); if (orphans.length === 1) delete next[orphans[0]]; setDebtorMerges(next); }} style={{ marginLeft: 4, fontSize: 10, padding: '1px 6px', borderRadius: 4, border: '1px solid #ea580c', background: '#ea580c', color: '#fff', cursor: 'pointer', fontWeight: 600 }}>Unmerge</button>
                                ) : (
                                  <button className="noP" onClick={(e) => { e.stopPropagation(); setMergingFrom(mergingFrom === d.key ? null : d.key); }} style={{ marginLeft: 4, fontSize: 10, padding: '1px 6px', borderRadius: 4, border: '1px solid #ea580c', background: mergingFrom === d.key ? '#ea580c' : '#fff', color: mergingFrom === d.key ? '#fff' : '#ea580c', cursor: 'pointer', fontWeight: 600 }}>{mergingFrom === d.key ? 'Cancel' : 'Merge'}</button>
                                )}
                              </td>
                            </tr>); })()}
                            {hasSplit && splits.map((sp, si) => (
                              <tr key={d.key + '_s' + si} className="noP" style={{ background: '#faf5ff' }}>
                                <td colSpan={3}></td>
                                <td colSpan={2} style={{ fontSize: 12 }}>
                                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                                    <span style={{ color: '#7c3aed', fontWeight: 600, fontSize: 11 }}>Invoice {si + 1}:</span>
                                    <span style={{ color: '#7c3aed', fontWeight: 600, fontSize: 11 }}>A/C:</span>
                                    <input type="text" value={sp.account || ''} placeholder="Account" onChange={e => updateSplit(si, 'account', e.target.value)}
                                      style={{ width: 70, border: '1px solid #c4b5fd', borderRadius: 3, padding: '2px 6px', fontSize: 12, fontFamily: 'inherit' }} />
                                    <input type="text" value={sp.invoiceNo} placeholder="Invoice No." onChange={e => updateSplit(si, 'invoiceNo', e.target.value)}
                                      style={{ width: 140, border: '1px solid #c4b5fd', borderRadius: 3, padding: '2px 6px', fontSize: 12, fontFamily: 'inherit' }} />
                                  </div>
                                </td>
                                <td className="dr-amt" style={{ fontSize: 12 }}>
                                  <div style={{ display: 'flex', alignItems: 'center', gap: 4, justifyContent: 'flex-end' }}>
                                    <input type="number" step="0.01" value={sp.amount} placeholder="0.00" onChange={e => updateSplit(si, 'amount', e.target.value)}
                                      style={{ width: 100, border: '1px solid #c4b5fd', borderRadius: 3, padding: '2px 6px', fontSize: 12, fontFamily: 'inherit', textAlign: 'right' }} />
                                    <button onClick={() => removeSplitRow(si)} style={{ border: 'none', background: 'none', color: '#dc2626', cursor: 'pointer', fontSize: 12, padding: 0 }}>✕</button>
                                  </div>
                                </td>
                              </tr>
                            ))}
                            {hasSplit && (
                              <tr className="noP" style={{ background: '#faf5ff' }}>
                                <td colSpan={6} style={{ padding: '2px 10px', borderBottom: '1px solid #c4b5fd' }}>
                                  <button onClick={addSplitRow} style={{ fontSize: 11, color: '#7c3aed', background: 'none', border: 'none', cursor: 'pointer', fontWeight: 600, padding: 0 }}>+ Add Invoice Row</button>
                                </td>
                              </tr>
                            )}
                            </React.Fragment>
                          );
                        })}
                        {debtorRows.length === 0 && (
                          <tr><td colSpan={6} style={{ textAlign: 'center', color: '#a1a1aa', padding: 24 }}>No bank-only entries found</td></tr>
                        )}
                        {debtorTickedCount > 0 && (
                          <tr className="dr-total">
                            <td colSpan={5}>Total ({debtorTickedCount} selected)</td>
                            <td className="dr-amt">{fmtAmt(tickedDebtors.reduce((s, d) => s + d.bank.credit, 0))}</td>
                          </tr>
                        )}
                      </tbody>
                    </table>
                  </div>

                  {/* Debtor vouchers print area */}
                  <div className="dr-vouchers-print">
                    {voucherStartPos > 1 ? (
                      <table className="dr-v-table">
                        <tbody>
                          <tr style={{ visibility: 'hidden' }}><td>
                            <div className="dr-v-title">CHAI JEE KIONG TRADING SDN BHD</div>
                            <div className="dr-v-subtitle">HQ BANK TRANSFER RECEIPT VOUCHER</div>
                          </td></tr>
                          {Array.from({ length: voucherStartPos - 1 }, (_, i) => (
                            <tr key={'skip' + i} style={{ visibility: 'hidden' }}><td>
                              <div className="dr-voucher">
                                <div className="dr-v-box">
                                  <div className="dr-v-row">
                                    <span className="dr-v-lbl">DATE:</span>
                                    <span className="dr-v-fill" style={{ fontWeight: 700 }}>.</span>
                                    <span className="dr-v-lbl" style={{ marginLeft: 'auto' }}>VOUCHER NO.:</span>
                                    <span className="dr-v-or-prefix">OR-</span><span className="dr-v-or-fill"></span>
                                  </div>
                                  <div className="dr-v-row">
                                    <span className="dr-v-lbl">REF NO.:</span>
                                    <span className="dr-v-fill">.</span>
                                    <span className="dr-v-lbl dr-v-amt-lbl" style={{ marginLeft: 'auto' }}>AMOUNT: RM</span>
                                    <span className="dr-v-fill dr-v-amt-val">.</span>
                                  </div>
                                  <div className="dr-v-row">
                                    <span className="dr-v-lbl">RECEIVED FROM:</span>
                                    <span className="dr-v-fill" style={{ flex: 1, fontWeight: 700 }}>.</span>
                                  </div>
                                  <div className="dr-v-row">
                                    <span className="dr-v-lbl">INVOICE NO.:</span>
                                    <span className="dr-v-fill" style={{ flex: 1 }}>.</span>
                                  </div>
                                </div>
                              </div>
                            </td></tr>
                          ))}
                          {voucherExtraRows !== 0 && <tr style={{ visibility: 'hidden' }}><td style={{ height: voucherExtraRows * 34 }}></td></tr>}
                          {[...grouped.entries()].map(([name, entries], vi) => {
                            const hasSplits = entries.some(d => debtorSplits[d.key]);
                            const splitRows = hasSplits ? (entries.flatMap(d => debtorSplits[d.key] || [])) : [];
                            return (
                            <tr key={vi}><td>
                              <div className="dr-voucher">
                                <div className="dr-v-box">
                                  <div className="dr-v-row">
                                    <span className="dr-v-lbl">DATE:</span>
                                    <span className="dr-v-fill" style={{ fontWeight: 700 }}>{entries[0].bank.date}</span>
                                    <span className="dr-v-lbl" style={{ marginLeft: 'auto' }}>VOUCHER NO.:</span>
                                    <span className="dr-v-or-prefix">OR-{(() => { const p = entries[0].bank.date.match(/(\d{2})\/(\d{2})\/\d{2}(\d{2})/); return p ? p[3] + p[2] + '/' : ''; })()}</span><span className="dr-v-or-fill"></span>
                                    {hasSplits && splitRows.length > 1 && splitRows.slice(1).map((_, oi) => (
                                      <React.Fragment key={'orf' + oi}><span className="dr-v-or-prefix" style={{ marginLeft: 8 }}>/</span><span className="dr-v-or-fill"></span></React.Fragment>
                                    ))}
                                  </div>
                                  {entries.map((d, ei) => (
                                    <div key={ei} className="dr-v-row">
                                      <span className="dr-v-lbl">REF NO.:</span>
                                      <span className="dr-v-fill">{extractRef(d.bank.description)}</span>
                                      {hasSplits && <span style={{ marginLeft: 'auto', fontSize: 11, fontWeight: 700, border: '1.5px solid #000', borderRadius: 4, padding: '0 6px', lineHeight: '18px' }}>SPLIT</span>}
                                      <span className="dr-v-lbl dr-v-amt-lbl" style={{ marginLeft: hasSplits ? 8 : 'auto' }}>AMOUNT: RM</span>
                                      <span className="dr-v-fill dr-v-amt-val">{fmtAmt(d.bank.credit)}</span>
                                    </div>
                                  ))}
                                  <div className="dr-v-row">
                                    <span className="dr-v-lbl">RECEIVED FROM:</span>
                                    <span className="dr-v-fill" style={{ flex: 1, fontWeight: 700 }}>{cleanDebtorName(entries[0].bank.description)}</span>
                                  </div>
                                  {hasSplits ? splitRows.map((sp, si) => (
                                    <div key={'sp' + si} className="dr-v-row">
                                      <span className="dr-v-lbl">A/C:</span><span className="dr-v-fill" style={{ borderBottom: '1px solid #000', minWidth: 60 }}>{sp.account || ''}</span>
                                      <span className="dr-v-lbl">INVOICE NO.:</span>
                                      <span className="dr-v-fill" style={{ flex: 1, borderBottom: '1px solid #000' }}>{sp.invoiceNo || ''}</span>
                                      <span className="dr-v-lbl dr-v-amt-lbl" style={{ marginLeft: 'auto' }}>RM</span>
                                      <span className="dr-v-fill dr-v-amt-val" style={{ borderBottom: '1px solid #000' }}>{sp.amount ? fmtAmt(parseFloat(sp.amount)) : ''}</span>
                                    </div>
                                  )) : (
                                  <div className="dr-v-row">
                                    <span className="dr-v-lbl">INVOICE NO.:</span>
                                    <span className="dr-v-fill" style={{ flex: 1, borderBottom: '1px solid #000' }}>{entries.map(d => extractInvoice(d.bank.description)).filter(Boolean).join(', ')}</span>
                                  </div>
                                  )}
                                </div>
                              </div>
                            </td></tr>
                            );
                          })}
                        </tbody>
                      </table>
                    ) : (
                    <table className="dr-v-table">
                      <thead><tr><td>
                        <div className="dr-v-title">CHAI JEE KIONG TRADING SDN BHD</div>
                        <div className="dr-v-subtitle">HQ BANK TRANSFER RECEIPT VOUCHER</div>
                      </td></tr></thead>
                      <tbody>
                        {[...grouped.entries()].map(([name, entries], vi) => {
                            const hasSplits = entries.some(d => debtorSplits[d.key]);
                            const splitRows = hasSplits ? (entries.flatMap(d => debtorSplits[d.key] || [])) : [];
                            return (
                          <tr key={vi}><td>
                            <div className="dr-voucher">
                              <div className="dr-v-box">
                                <div className="dr-v-row">
                                  <span className="dr-v-lbl">DATE:</span>
                                  <span className="dr-v-fill" style={{ fontWeight: 700 }}>{entries[0].bank.date}</span>
                                  <span className="dr-v-lbl" style={{ marginLeft: 'auto' }}>VOUCHER NO.:</span>
                                  <span className="dr-v-or-prefix">OR-{(() => { const p = entries[0].bank.date.match(/(\d{2})\/(\d{2})\/\d{2}(\d{2})/); return p ? p[3] + p[2] + '/' : ''; })()}</span><span className="dr-v-or-fill"></span>
                                  {hasSplits && splitRows.length > 1 && splitRows.slice(1).map((_, oi) => (
                                    <React.Fragment key={'orf' + oi}><span className="dr-v-or-prefix" style={{ marginLeft: 8 }}>/</span><span className="dr-v-or-fill"></span></React.Fragment>
                                  ))}
                                </div>
                                {entries.map((d, ei) => (
                                  <div key={ei} className="dr-v-row">
                                    <span className="dr-v-lbl">REF NO.:</span>
                                    <span className="dr-v-fill">{extractRef(d.bank.description)}</span>
                                    {hasSplits && <span style={{ marginLeft: 'auto', fontSize: 11, fontWeight: 700, border: '1.5px solid #000', borderRadius: 4, padding: '0 6px', lineHeight: '18px' }}>SPLIT</span>}
                                    <span className="dr-v-lbl dr-v-amt-lbl" style={{ marginLeft: hasSplits ? 8 : 'auto' }}>AMOUNT: RM</span>
                                    <span className="dr-v-fill dr-v-amt-val">{fmtAmt(d.bank.credit)}</span>
                                  </div>
                                ))}
                                <div className="dr-v-row">
                                  <span className="dr-v-lbl">RECEIVED FROM:</span>
                                  <span className="dr-v-fill" style={{ flex: 1, fontWeight: 700 }}>{cleanDebtorName(entries[0].bank.description)}</span>
                                </div>
                                {hasSplits ? splitRows.map((sp, si) => (
                                  <div key={'or' + si} className="dr-v-row">
                                    <span className="dr-v-lbl">A/C:</span><span className="dr-v-fill" style={{ borderBottom: '1px solid #000', minWidth: 60 }}>{sp.account || ''}</span>
                                    <span className="dr-v-lbl">INVOICE NO.:</span>
                                    <span className="dr-v-fill" style={{ flex: 1, borderBottom: '1px solid #000' }}>{sp.invoiceNo || ''}</span>
                                    <span className="dr-v-lbl dr-v-amt-lbl" style={{ marginLeft: 'auto' }}>RM</span>
                                    <span className="dr-v-fill dr-v-amt-val" style={{ borderBottom: '1px solid #000' }}>{sp.amount ? fmtAmt(parseFloat(sp.amount)) : ''}</span>
                                  </div>
                                )) : (
                                <div className="dr-v-row">
                                  <span className="dr-v-lbl">INVOICE NO.:</span>
                                  <span className="dr-v-fill" style={{ flex: 1, borderBottom: '1px solid #000' }}>{entries.map(d => extractInvoice(d.bank.description)).filter(Boolean).join(', ')}</span>
                                </div>
                                )}
                              </div>
                            </div>
                          </td></tr>
                            );
                        })}
                      </tbody>
                    </table>
                    )}
                  </div>
                </>
              );
            })()}
          </>
        )}

        {/* POS Monthly Summary — accessible from top bar in any mode */}
        {filter === 'monthly' && !hasRecon && (() => {
          const entries = Object.entries(monthlyData)
            .filter(([date]) => date.startsWith(monthlyMonth))
            .sort(([a], [b]) => a.localeCompare(b));
          const totalBank = entries.reduce((s, [, d]) => s + d.bank, 0);
          const totalSys = entries.reduce((s, [, d]) => s + d.sys, 0);
          const diff = totalBank - totalSys;
          const isMatch = Math.abs(diff) < 0.005;
          const months = [...new Set(Object.keys(monthlyData).map(d => d.slice(0, 7)))].sort().reverse();
          if (!months.includes(monthlyMonth)) months.unshift(monthlyMonth);
          return (
            <div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 12 }}>
                    <button onClick={() => { const [y, m] = monthlyMonth.split('-').map(Number); const nm = m === 1 ? 12 : m - 1; const ny = m === 1 ? y - 1 : y; setMonthlyMonth(`${ny}-${String(nm).padStart(2, '0')}`); }} style={{ background: 'none', border: '1px solid #d1d5db', borderRadius: 4, cursor: 'pointer', padding: '2px 8px', fontSize: 14 }}>◀</button>
                    <span style={{ fontSize: 13, fontWeight: 600 }}>{new Date(monthlyMonth + '-01').toLocaleDateString('en-MY', { year: 'numeric', month: 'long' })}</span>
                    <button onClick={() => { const [y, m] = monthlyMonth.split('-').map(Number); const nm = m === 12 ? 1 : m + 1; const ny = m === 12 ? y + 1 : y; setMonthlyMonth(`${ny}-${String(nm).padStart(2, '0')}`); }} style={{ background: 'none', border: '1px solid #d1d5db', borderRadius: 4, cursor: 'pointer', padding: '2px 8px', fontSize: 14 }}>▶</button>
                <span style={{ fontSize: 12, color: '#71717a' }}>{entries.length} day(s) recorded</span>
              </div>
              <div className="dr-section">
                <table className="dr-table dr-monthly-table">
                  <thead><tr>
                    <th style={{ width: 32 }}>#</th>
                    <th>Date</th>
                    <th style={{ textAlign: 'center' }}>Entries</th>
                    <th className="dr-amt">Bank (RM)</th>
                    <th className="dr-amt">System (RM)</th>
                    <th className="dr-amt">Difference</th>
                    <th style={{ width: 32 }}></th>
                  </tr></thead>
                  <tbody>
                    {entries.map(([date, d], i) => {
                      const dayDiff = d.bank - d.sys;
                      return (
                        <tr key={date}>
                          <td style={{ textAlign: 'center', color: '#71717a', fontSize: 11 }}>{i + 1}</td>
                          <td>{date.split('-').reverse().join('/')}</td>
                          <td style={{ textAlign: 'center' }}>{d.count}</td>
                          <td className="dr-amt">{fmtAmt(d.bank)}</td>
                          <td className="dr-amt">{fmtAmt(d.sys)}</td>
                          <td className="dr-amt" style={{ color: Math.abs(dayDiff) < 0.005 ? '#166534' : '#dc2626' }}>{Math.abs(dayDiff) < 0.005 ? '—' : (dayDiff > 0 ? '+' : '') + fmtAmt(dayDiff)}</td>
                          <td style={{ textAlign: 'center' }}><button onClick={() => { const updated = { ...monthlyData }; delete updated[date]; setMonthlyData(updated); try { localStorage.setItem(LS_MONTHLY, JSON.stringify(updated)); } catch {} }} style={{ background: 'none', border: 'none', color: '#dc2626', cursor: 'pointer', fontSize: 13, padding: '0 4px' }} title="Delete this day">×</button></td>
                        </tr>
                      );
                    })}
                    {entries.length === 0 && (
                      <tr><td colSpan={7} style={{ textAlign: 'center', color: '#a1a1aa', padding: 24 }}>No data for this month yet. Daily totals save automatically when you reconcile.</td></tr>
                    )}
                    {entries.length > 0 && (<>
                      <tr className="dr-total">
                        <td colSpan={2}>Monthly Total</td>
                        <td style={{ textAlign: 'center', fontWeight: 700 }}>{entries.reduce((s, [, d]) => s + d.count, 0)}</td>
                        <td className="dr-amt">{fmtAmt(totalBank)}</td>
                        <td className="dr-amt">{fmtAmt(totalSys)}</td>
                        <td className="dr-amt" style={{ fontWeight: 700 }}>{isMatch ? '—' : (diff > 0 ? '+' : '') + fmtAmt(diff)}</td>
                        <td></td>
                      </tr>
                      <tr className="dr-variance" style={{ background: isMatch ? '#f0fdf4' : '#fef2f2' }}>
                        <td colSpan={7} style={{ fontWeight: 700, color: isMatch ? '#166534' : '#dc2626', fontSize: 14, textAlign: 'center' }}>{isMatch ? 'Exact Match' : diff > 0 ? `Over Received — RM ${fmtAmt(Math.abs(diff))}` : `Short Received — RM ${fmtAmt(Math.abs(diff))}`}</td>
                      </tr>
                    </>)}
                  </tbody>
                </table>
              </div>
            </div>
          );
        })()}
      </div>
    </div>
  );
}

const CSS = `
.dr-root{background:#fafafa;height:100vh;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;display:flex;flex-direction:column;overflow:hidden}
.dr-bar{background:#fff;border-bottom:1px solid #e4e4e7;padding:0 24px;display:flex;align-items:center;gap:16px;height:56px;position:sticky;top:0;z-index:50}
.dr-bar h1{font-size:15px;font-weight:800;letter-spacing:.04em;margin:0;color:#18181b}
.dr-body{margin:0;padding:24px 48px;flex:1;overflow-y:auto}
.dr-dual-upload{display:flex;gap:24px;max-width:720px;margin:0 auto 16px}
.dr-upload-col{flex:1}
.dr-upload{border:2px dashed #d4d4d8;border-radius:8px;padding:32px;text-align:center;cursor:pointer;transition:all .15s}
.dr-upload:hover{border-color:#2563eb;background:#eff6ff}
.dr-upload.drag{border-color:#2563eb;background:#eff6ff}
.dr-upload.done{border-color:#059669;background:#f0fdf4;border-style:solid}
.dr-icon{font-size:32px;margin-bottom:8px}
.dr-label{font-size:13px;font-weight:600;color:#18181b}
.dr-hint{font-size:11px;color:#a1a1aa;margin-top:4px}
.dr-privacy{font-size:10px;color:#a1a1aa;text-align:center;margin-bottom:16px}
.dr-summary{background:#f0fdf4;border:1px solid #bbf7d0;border-radius:8px;padding:10px 16px;margin-bottom:16px;display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
.dr-recon-summary{background:#fff;border:1px solid #e4e4e7;border-radius:8px;padding:12px 16px;margin-bottom:16px;display:flex;align-items:center;gap:16px;flex-wrap:wrap}
.dr-recon-stat{font-size:13px;font-weight:700;padding:4px 12px;border-radius:6px}
.dr-recon-stat.matched{background:#f0fdf4;color:#166534}
.dr-recon-stat.bank-only{background:#eff6ff;color:#1e40af}
.dr-recon-stat.sys-only{background:#f4f4f5;color:#3f3f46}
.dr-recon-stat.sys-only.alert{background:#fef2f2;color:#dc2626}
.dr-upload-new{padding:8px 14px;border-radius:7px;font-size:13px;font-weight:600;cursor:pointer;border:1px solid #059669;background:#059669;color:#fff}
.dr-upload-new:hover{background:#047857}
.dr-sys-btn{padding:8px 14px;border-radius:7px;font-size:13px;font-weight:600;cursor:pointer;border:1px solid #2563eb;background:#2563eb;color:#fff}
.dr-sys-btn:hover{background:#1d4ed8}
.dr-tabs{display:flex;gap:6px;margin-bottom:12px;flex-wrap:wrap}
.dr-tab{padding:8px 16px;border-radius:8px;font-size:13px;font-weight:600;cursor:pointer;border:1px solid #d4d4d8;background:#fff;color:#3f3f46;transition:all .15s}
.dr-tab:hover{border-color:#2563eb;color:#2563eb}
.dr-tab.active{background:#2563eb;color:#fff;border-color:#2563eb}
.dr-tab.done{border-color:#059669}.dr-tab.done.active{background:#059669;border-color:#059669}
.dr-tab.warn{border-color:#dc2626;color:#dc2626}.dr-tab.warn.active{background:#dc2626;border-color:#dc2626;color:#fff}
.dr-sub-tabs{display:flex;gap:4px;margin-bottom:10px;flex-wrap:wrap}
.dr-sub-tab{padding:5px 12px;border-radius:6px;font-size:12px;font-weight:500;cursor:pointer;border:1px solid #e4e4e7;background:#fff;color:#71717a;transition:all .15s}
.dr-sub-tab:hover{border-color:#059669;color:#059669}
.dr-sub-tab.active{background:#ecfdf5;color:#166534;border-color:#059669;font-weight:600}
.dr-sub-tab.warn{border-color:#dc2626;color:#dc2626}.dr-sub-tab.warn.active{background:#fef2f2;color:#dc2626;border-color:#dc2626}
.dr-tab-count{font-size:11px;font-weight:400;opacity:.7;margin-left:4px}
.dr-section{border:1px solid #e4e4e7;border-radius:8px;overflow:hidden}
.dr-table{width:100%;border-collapse:separate;border-spacing:0;font-size:13px}
.dr-table th{text-align:left;padding:8px 10px;border-bottom:2px solid #d4d4d8;font-weight:700;white-space:nowrap;font-size:12px}
.dr-table td{padding:8px 10px;border-bottom:1px solid #d4d4d8;vertical-align:top}
.dr-amt{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
.dr-center{text-align:center}
.dr-count-col{text-align:center;color:#71717a;font-size:11px;width:28px}
.dr-eq-col{width:15%}
.dr-col-total{font-size:11px;font-weight:600;color:#166534;margin-top:2px}
.dr-ticked-total{font-weight:600;background:#eff6ff;font-size:13px;color:#1e40af}
.dr-ticked-total td{padding:8px 10px;border-top:1px solid #bfdbfe}
.dr-total{font-weight:700;background:#f0fdf4;font-size:14px}
.dr-total td{padding:10px;border-top:2px solid #15803d}
.dr-variance td{padding:8px 10px;font-size:13px;border-top:1px dashed #d4d4d8}
.dr-check{width:16px;height:16px;cursor:pointer;accent-color:#059669}
.dr-tick-all{background:none;border:1px solid #d4d4d8;border-radius:4px;width:24px;height:24px;cursor:pointer;font-size:12px;font-weight:700;color:#059669;padding:0;line-height:1}
.dr-tick-all:hover{background:#f0fdf4;border-color:#059669}
.dr-checked{}
.dr-row-matched{}
.dr-row-bankOnly td{background:#fefce8}
.dr-row-sysOnly td{background:#fef2f2}
.dr-sel-bank td{background:#dbeafe!important;border-left:3px solid #2563eb}
.dr-sel-sys td{background:#ede9fe!important;border-left:3px solid #7c3aed}
.dr-row-split td{border-bottom:1px dashed #c4b5fd}
.dr-row-manual td{background:#faf5ff}
.dr-manual-first td,.dr-manual-mid td{border-bottom:none}
.dr-manual-first td{border-top:3px solid #7c3aed}
.dr-manual-last td{border-bottom:3px solid #7c3aed}
.dr-manual-first td:first-child,.dr-manual-mid td:first-child,.dr-manual-last td:first-child{border-left:3px solid #7c3aed}
td.dr-manual-span{border-bottom:3px solid #7c3aed}
td.dr-manual-span:last-child{border-right:3px solid #7c3aed}
.dr-manual-sysamt{text-align:right}
.dr-match-bar{background:#fff;border:1px solid #d4d4d8;border-radius:8px;padding:10px 16px;margin:12px 0;display:flex;align-items:center;gap:12px;box-shadow:0 2px 8px rgba(0,0,0,.08)}
.dr-match-btn{padding:6px 16px;border-radius:6px;font-size:12px;font-weight:700;cursor:pointer;border:1px solid #059669;background:#059669;color:#fff}
.dr-match-btn:hover{background:#047857}
.dr-match-cancel{padding:6px 12px;border-radius:6px;font-size:12px;font-weight:600;cursor:pointer;border:1px solid #d4d4d8;background:#fff;color:#71717a}
.dr-match-cancel:hover{background:#f4f4f5}
.dr-unmatch{border:none;background:transparent;color:#dc2626;cursor:pointer;font-size:14px;padding:0 4px;margin-left:4px;line-height:1;vertical-align:middle}
.dr-unmatch:hover{color:#991b1b}
.dr-name{position:relative;max-width:280px;cursor:default;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dr-name:hover .dr-tip{display:block}
.dr-tip{display:none;position:absolute;right:0;top:100%;z-index:100;background:#18181b;color:#fff;padding:8px 12px;border-radius:6px;font-size:11px;white-space:pre-line;max-width:400px;box-shadow:0 4px 12px rgba(0,0,0,.15);pointer-events:none;line-height:1.5}
.dr-page{color:#71717a;font-size:11px}
.dr-clear{padding:8px 20px;border-radius:6px;font-size:13px;font-weight:700;cursor:pointer;border:2px solid #dc2626;background:#fef2f2;color:#dc2626;margin-left:auto}
.dr-clear:hover{background:#dc2626;color:#fff}
.dr-error{background:#fef2f2;border:1px solid #fecaca;border-radius:8px;padding:12px;margin-bottom:16px;font-size:12px;color:#dc2626}
.dr-loading{font-size:12px;color:#71717a;margin:12px 0}
@media(max-width:900px){.dr-body{padding:16px 12px}.dr-dual-upload{flex-direction:column}}
.dr-print{padding:8px 20px;border-radius:6px;font-size:13px;font-weight:700;cursor:pointer;border:2px solid #2563eb;background:#eff6ff;color:#2563eb;margin-left:auto}
.dr-print:hover{background:#2563eb;color:#fff}
.dr-print-header{display:none}
.dr-tick{display:none}
.dr-vouchers-print{display:none}
@media print{
.dr-root{background:#fff!important;height:auto!important;overflow:visible!important}
.dr-bar{display:none!important}
.dr-print-header{display:block!important;text-align:center;padding:4px 0;border-bottom:2px solid #999;margin-bottom:4px}
.dr-print-header h2{font-size:15px;margin:0 0 2px;letter-spacing:.05em}
.dr-print-header div{font-size:13.4px;color:#3f3f46;margin:1px 0}
.dr-body{padding:0!important;overflow:visible!important}
.dr-summary,.dr-recon-summary{display:none!important}
.dr-summary button,.dr-recon-summary button,.dr-sys-btn,.dr-upload-new,.dr-clear,.dr-print,.dr-tabs,.dr-sub-tabs,.dr-dual-upload,.dr-privacy,.dr-check,.dr-match-bar,.dr-unmatch{display:none!important}
.dr-sel-bank td,.dr-sel-sys td{background:none!important;border-left:none!important}
.dr-row-manual td{background:none!important;border-top:none!important;border-bottom:none!important;border-left:none!important;border-right:none!important}
.dr-table .dr-manual-first td{border-top:3px solid #7c3aed!important}
.dr-table .dr-manual-last td{border-bottom:3px solid #7c3aed!important}
.dr-table .dr-manual-first td:first-child,.dr-table .dr-manual-mid td:first-child,.dr-table .dr-manual-last td:first-child{border-left:3px solid #7c3aed!important}
.dr-table td.dr-manual-span{border-bottom:3px solid #7c3aed!important}
.dr-table td.dr-manual-span:last-child{border-right:3px solid #7c3aed!important}
.dr-manual-sysamt{text-align:center!important}
.dr-tick{display:inline!important;font-weight:900;color:#166534;font-size:14px;line-height:1}
.dr-unticked{display:none!important}
.dr-ticked-total{display:none!important}
.dr-col-total{display:none!important}
.dr-section{border:none!important;border-radius:0!important;overflow:visible!important}
.dr-table{font-size:12.2px!important;width:100%!important;border-collapse:separate!important;border-spacing:0!important}
.dr-table th{padding:2px 6px!important;border:1px solid #999!important;font-size:13.4px!important;font-weight:800!important}
.dr-table td{padding:2px 6px!important;border:1px solid #999!important;line-height:1.3!important}
.dr-amt,.dr-center{text-align:center!important}
.dr-table th:first-child,.dr-table td:first-child{width:16px!important;text-align:center!important}
.dr-name{max-width:240px!important;white-space:nowrap!important;overflow:hidden!important;text-overflow:ellipsis!important}
.dr-tip{display:none!important}
.dr-table td:last-child button{display:none!important}
.dr-monthly-table th:last-child,.dr-monthly-table td:last-child{display:none!important}
.dr-total{background:#f0fdf4!important;font-size:12.2px!important}
.dr-total td{border-top:2px solid #999!important;border:1px solid #999!important;padding:3px 6px!important}
.dr-variance td{border:1px solid #999!important;padding:3px 6px!important;font-size:12.2px!important}
.dr-checked{background:none!important}
.dr-checked td{color:inherit!important}
.dr-row-bankOnly td{background:#fefce8!important}
.dr-row-sysOnly td{background:#fef2f2!important}
.dr-voucher-print-mode .dr-bar,.dr-voucher-print-mode .dr-print-header,.dr-voucher-print-mode .dr-recon-summary,.dr-voucher-print-mode .dr-tabs,.dr-voucher-print-mode .dr-sub-tabs,.dr-voucher-print-mode .dr-section,.dr-voucher-print-mode .dr-debtor-hint{display:none!important}
.dr-voucher-print-mode .dr-vouchers-print{display:block!important}
.dr-voucher{margin-bottom:20px;page-break-inside:avoid;font-family:Calibri,'Segoe UI',sans-serif}
.dr-v-title{text-align:center;font-size:18.4px;font-weight:700;margin-bottom:1px}
.dr-v-subtitle{text-align:center;font-size:18.4px;font-weight:700;text-decoration:underline;margin-bottom:8px}
.dr-v-box{border:2px solid #000;padding:13px 16px 13px}
.dr-v-row{display:flex;align-items:baseline;gap:8px;min-height:34px;padding:2px 0}
.dr-v-lbl{font-size:16.1px;white-space:nowrap}
.dr-v-fill{font-size:16.1px;min-width:100px;padding:0 4px}
.dr-v-or-prefix{font-size:20.9px;font-weight:700;white-space:nowrap}
.dr-v-or-fill{border-bottom:1px solid #000;min-width:80px}
.dr-v-amt-lbl{font-size:16.1px;font-weight:400}
.dr-v-amt-val{font-size:20.9px;font-weight:700;text-align:right}
.dr-v-table{width:100%;border-collapse:collapse}
.dr-v-table td{padding:0;border:none}
.dr-v-table thead{display:table-header-group}
.dr-v-table tr{page-break-inside:avoid}
}
`;
