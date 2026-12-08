// バーコード価格チェッカー
// - スマホのカメラでバーコードを読み取り、登録済みの価格を表示する
// - 商品データ（バーコード・商品名・価格）はこの端末のブラウザ内 (localStorage) に保存する

// BarcodeDetector 非対応ブラウザ（iPhone の Safari など）向けの読み取りライブラリ
const POLYFILL_URL = 'https://fastly.jsdelivr.net/npm/barcode-detector@3.2.5/dist/es/ponyfill.js';
const STORAGE_KEY = 'barcode-price-app/products/v1';
const FORMATS = ['ean_13', 'ean_8', 'upc_a', 'upc_e', 'code_128', 'code_39', 'itf', 'codabar'];
const SAME_CODE_COOLDOWN_MS = 2500; // 同じバーコードを連続で読んだときに無視する時間
const SCAN_INTERVAL_MS = 120;

const $ = (sel) => document.querySelector(sel);
const yen = new Intl.NumberFormat('ja-JP');

// ---------------------------------------------------------------- データ保存

/** @type {Map<string, {name: string, price: number, updatedAt: number}>} */
let products = loadProducts();

function loadProducts() {
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
    return new Map(Object.entries(raw));
  } catch {
    return new Map();
  }
}

function saveProducts() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(products)));
  renderList();
}

// ---------------------------------------------------------------- バーコード番号の扱い

/** 前後の空白などを取り除き、UPC-A(12桁) は先頭に0を付けて EAN-13 にそろえる */
export function normalizeCode(code) {
  const c = String(code).trim().replace(/[\s-]/g, '');
  if (/^\d{12}$/.test(c) && isValidGtin(c)) return '0' + c;
  return c;
}

/** JAN/EAN/UPC のチェックデジット検証（読み間違い防止） */
export function isValidGtin(code) {
  if (!/^(\d{8}|\d{12}|\d{13}|\d{14})$/.test(code)) return false;
  const digits = code.split('').map(Number);
  const check = digits.pop();
  let sum = 0;
  digits.reverse().forEach((d, i) => { sum += d * (i % 2 === 0 ? 3 : 1); });
  return (10 - (sum % 10)) % 10 === check;
}

function isGtinFormat(format) {
  return ['ean_13', 'ean_8', 'upc_a', 'upc_e'].includes(format);
}

// ---------------------------------------------------------------- 画面切り替え

document.querySelectorAll('.tab').forEach((tab) => {
  tab.addEventListener('click', () => showView(tab.dataset.view));
});

function showView(name) {
  document.querySelectorAll('.tab').forEach((t) => {
    const on = t.dataset.view === name;
    t.classList.toggle('active', on);
    t.setAttribute('aria-selected', String(on));
  });
  document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${name}`));
  if (name !== 'scan') stopCamera();
}

// ---------------------------------------------------------------- カメラ・読み取り

const video = $('#video');
const cameraBox = document.querySelector('.camera-box');
const btnCamera = $('#btn-camera');
const btnTorch = $('#btn-torch');
const statusEl = $('#scan-status');

let stream = null;
let detector = null;
let scanTimer = null;
let busy = false;
let lastHit = { code: '', at: 0 };
let torchOn = false;

btnCamera.addEventListener('click', () => (stream ? stopCamera() : startCamera()));
btnTorch.addEventListener('click', toggleTorch);
document.addEventListener('visibilitychange', () => { if (document.hidden) stopCamera(); });

function setStatus(text, isError = false) {
  statusEl.textContent = text;
  statusEl.classList.toggle('error', isError);
}

async function getDetector() {
  if (detector) return detector;
  if ('BarcodeDetector' in window) {
    try {
      const supported = await window.BarcodeDetector.getSupportedFormats();
      const formats = FORMATS.filter((f) => supported.includes(f));
      if (formats.includes('ean_13')) {
        detector = new window.BarcodeDetector({ formats });
        return detector;
      }
    } catch { /* 下の代替ライブラリを使う */ }
  }
  setStatus('読み取り機能を準備しています…');
  const mod = await import(POLYFILL_URL);
  detector = new mod.BarcodeDetector({ formats: FORMATS });
  return detector;
}

async function startCamera() {
  if (!navigator.mediaDevices?.getUserMedia) {
    setStatus('このブラウザではカメラを使えません。https で開いているか確認してください。下の欄から番号を手入力することもできます。', true);
    return;
  }
  btnCamera.disabled = true;
  try {
    setStatus('カメラを起動しています…');
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        facingMode: { ideal: 'environment' },
        width: { ideal: 1280 },
        height: { ideal: 720 },
      },
    });
    video.srcObject = stream;
    await video.play();
    await getDetector();
    cameraBox.classList.add('on');
    btnCamera.textContent = 'カメラを停止';
    setupTorch();
    setStatus('バーコードを枠の中に写してください');
    scanLoop();
  } catch (err) {
    console.error(err);
    stopCamera();
    if (err?.name === 'NotAllowedError') {
      setStatus('カメラの使用が許可されていません。ブラウザの設定でカメラを許可してください。', true);
    } else if (err?.name === 'NotFoundError') {
      setStatus('カメラが見つかりませんでした。', true);
    } else {
      setStatus(`カメラまたは読み取り機能を起動できませんでした（${err?.message || err}）`, true);
    }
  } finally {
    btnCamera.disabled = false;
  }
}

function stopCamera() {
  clearTimeout(scanTimer);
  scanTimer = null;
  if (stream) stream.getTracks().forEach((t) => t.stop());
  stream = null;
  video.srcObject = null;
  cameraBox.classList.remove('on', 'hit');
  btnCamera.textContent = 'カメラを起動';
  btnTorch.hidden = true;
  torchOn = false;
  if (statusEl.textContent && !statusEl.classList.contains('error')) setStatus('');
}

function scanLoop() {
  if (!stream) return;
  scanTimer = setTimeout(async () => {
    if (!busy && video.readyState >= 2) {
      busy = true;
      try {
        const results = await detector.detect(video);
        handleDetections(results);
      } catch (err) {
        console.warn('detect failed', err);
      } finally {
        busy = false;
      }
    }
    scanLoop();
  }, SCAN_INTERVAL_MS);
}

function handleDetections(results) {
  for (const r of results) {
    const code = normalizeCode(r.rawValue);
    if (!code) continue;
    if (isGtinFormat(r.format) && !isValidGtin(code)) continue; // 読み間違いは捨てる
    const now = Date.now();
    if (code === lastHit.code && now - lastHit.at < SAME_CODE_COOLDOWN_MS) {
      lastHit.at = now;
      return;
    }
    lastHit = { code, at: now };
    feedback();
    showResult(code);
    return;
  }
}

function feedback() {
  cameraBox.classList.add('hit');
  setTimeout(() => cameraBox.classList.remove('hit'), 400);
  navigator.vibrate?.(60);
  try {
    const ctx = feedback.ctx || (feedback.ctx = new (window.AudioContext || window.webkitAudioContext)());
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.frequency.value = 1800;
    gain.gain.value = 0.08;
    osc.connect(gain).connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.08);
  } catch { /* 音が出せなくても問題なし */ }
}

function setupTorch() {
  const track = stream?.getVideoTracks()[0];
  const caps = track?.getCapabilities?.() || {};
  btnTorch.hidden = !caps.torch;
}

async function toggleTorch() {
  const track = stream?.getVideoTracks()[0];
  if (!track) return;
  try {
    torchOn = !torchOn;
    await track.applyConstraints({ advanced: [{ torch: torchOn }] });
    btnTorch.textContent = torchOn ? 'ライトを消す' : 'ライト';
  } catch {
    btnTorch.hidden = true;
  }
}

// ---------------------------------------------------------------- 結果表示

const resultEl = $('#result');

function showResult(code) {
  const p = products.get(code);
  resultEl.hidden = false;
  resultEl.className = 'result' + (p ? '' : ' unknown');
  resultEl.replaceChildren();

  const name = el('p', 'name', p ? p.name : '未登録の商品です');
  resultEl.append(name);
  if (p) {
    const price = el('p', 'price', yen.format(p.price));
    price.append(el('small', '', '円'));
    resultEl.append(price);
  }
  resultEl.append(el('p', 'code', code));

  const actions = el('div', 'actions');
  const btn = el('button', 'btn small' + (p ? '' : ' primary'), p ? '編集' : 'この商品を登録');
  btn.type = 'button';
  btn.addEventListener('click', () => openEditor(code));
  actions.append(btn);
  resultEl.append(actions);
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

$('#manual-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const input = $('#manual-code');
  const code = normalizeCode(input.value);
  if (!code) return;
  showResult(code);
  input.blur();
});

// ---------------------------------------------------------------- 登録・編集

const dialog = $('#edit-dialog');
const form = $('#edit-form');
const editError = $('#edit-error');
let editingCode = null;

function openEditor(code = '') {
  editingCode = products.has(code) ? code : null;
  const p = products.get(code);
  $('#edit-title').textContent = editingCode ? '商品を編集' : '商品を登録';
  form.code.value = code;
  form.name.value = p?.name ?? '';
  form.price.value = p?.price ?? '';
  editError.hidden = true;
  dialog.showModal();
  (code ? (p ? form.price : form.name) : form.code).focus();
}

$('#edit-cancel').addEventListener('click', () => dialog.close());

form.addEventListener('submit', (e) => {
  const code = normalizeCode(form.code.value);
  const name = form.name.value.trim();
  const price = Number(form.price.value);
  let error = '';
  if (!code) error = 'バーコードを入力してください';
  else if (!name) error = '商品名を入力してください';
  else if (!Number.isFinite(price) || price < 0 || !Number.isInteger(price)) error = '価格は0以上の整数で入力してください';
  else if (code !== editingCode && products.has(code)) error = 'このバーコードはすでに登録されています';
  if (error) {
    e.preventDefault();
    editError.textContent = error;
    editError.hidden = false;
    return;
  }
  if (editingCode && editingCode !== code) products.delete(editingCode);
  products.set(code, { name, price, updatedAt: Date.now() });
  saveProducts();
  toast('保存しました');
  if (!resultEl.hidden) showResult(code);
});

// ---------------------------------------------------------------- 商品一覧

const listEl = $('#product-list');
const searchEl = $('#search');

searchEl.addEventListener('input', renderList);
$('#btn-add').addEventListener('click', () => openEditor(''));

function renderList() {
  $('#product-count').textContent = String(products.size);
  const q = searchEl.value.trim().toLowerCase();
  const items = [...products.entries()]
    .filter(([code, p]) => !q || code.includes(q) || p.name.toLowerCase().includes(q))
    .sort((a, b) => a[1].name.localeCompare(b[1].name, 'ja'));

  listEl.replaceChildren(...items.map(([code, p]) => {
    const li = el('li');
    const info = el('div', 'info');
    info.append(el('div', 'pname', p.name), el('div', 'pcode', code));
    const price = el('div', 'pprice', `${yen.format(p.price)}円`);
    const edit = el('button', 'btn small', '編集');
    edit.addEventListener('click', () => openEditor(code));
    const del = el('button', 'btn small danger', '削除');
    del.addEventListener('click', () => {
      if (!confirm(`「${p.name}」を削除しますか？`)) return;
      products.delete(code);
      saveProducts();
    });
    li.append(info, price, edit, del);
    return li;
  }));
  $('#empty-list').hidden = products.size > 0;
}

// ---------------------------------------------------------------- CSV 読み込み・書き出し

export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  text = text.replace(/^﻿/, '');
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += ch;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((f) => f.trim() !== ''));
}

function csvField(value) {
  const s = String(value);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

$('#csv-input').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  const buf = await file.arrayBuffer();
  // Excel で保存した CSV（Shift_JIS）にも対応
  let text = new TextDecoder('utf-8').decode(buf);
  if (text.includes('�')) text = new TextDecoder('shift_jis').decode(buf);

  let added = 0;
  let skipped = 0;
  parseCsv(text).forEach((cols, i) => {
    const code = normalizeCode(cols[0] ?? '');
    const name = (cols[1] ?? '').trim();
    const price = Number(String(cols[2] ?? '').replace(/[,円¥\s]/g, ''));
    if (!code || !name || !Number.isFinite(price) || price < 0) {
      if (i > 0) skipped++; // 1行目は見出しとみなして数えない
      return;
    }
    products.set(code, { name, price: Math.round(price), updatedAt: Date.now() });
    added++;
  });
  saveProducts();
  toast(`${added}件を読み込みました` + (skipped ? `（${skipped}行は形式が合わず読み飛ばし）` : ''));
});

$('#btn-export').addEventListener('click', () => {
  const lines = ['バーコード,商品名,価格'];
  for (const [code, p] of products) lines.push([code, p.name, p.price].map(csvField).join(','));
  // BOM 付き UTF-8 にすると Excel でも文字化けしない
  const blob = new Blob(['﻿' + lines.join('\r\n') + '\r\n'], { type: 'text/csv' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `商品価格_${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});

$('#btn-clear').addEventListener('click', () => {
  if (!products.size) return;
  if (!confirm(`登録されている ${products.size} 件の商品をすべて削除しますか？\n（元に戻せません）`)) return;
  products.clear();
  saveProducts();
});

// ---------------------------------------------------------------- その他

function toast(message) {
  const t = el('div', 'toast', message);
  document.body.append(t);
  setTimeout(() => t.remove(), 2200);
}

renderList();
