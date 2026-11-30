import { Chess } from './chess.esm.js';

// ── Stockfish worker ──────────────────────────────────────────────────────────
let sf = null;
let sfReady = false;
let sfCallback = null;

function initSF() {
  return new Promise((resolve) => {
    sf = new Worker(chrome.runtime.getURL('stockfish.js'));
    sf.onmessage = (e) => {
      const line = e.data;
      if (line === 'uciok') {
        sf.postMessage('setoption name Hash value 64');
        sf.postMessage('setoption name Threads value 1');
        sf.postMessage('setoption name MultiPV value 3');
        sf.postMessage('isready');
        return;
      }
      if (line === 'readyok') { sfReady = true; resolve(); return; }
      if (sfCallback) sfCallback(line);
    };
    sf.onerror = () => {};
    sf.postMessage('uci');
  });
}

// Returns { best, scoreInfo, pvInfos: {1,2,3} }
function sfAnalyze(fen, depth) {
  return new Promise((resolve) => {
    const pvInfos = {};
    sfCallback = (line) => {
      if (line.startsWith('info') && line.includes(' score ')) {
        const pvM = line.match(/\bmultipv (\d+)\b/);
        const key = pvM ? pvM[1] : '1';
        pvInfos[key] = line;
      }
      if (line.startsWith('bestmove')) {
        sfCallback = null;
        const best = line.split(' ')[1] || '0000';
        resolve({ best, scoreInfo: pvInfos['1'] || '', pvInfos });
      }
    };
    sf.postMessage('position fen ' + fen);
    sf.postMessage('go depth ' + depth);
  });
}

// ── Score helpers ─────────────────────────────────────────────────────────────
function parseScore(infoLine) {
  const cp   = infoLine.match(/\bscore cp (-?\d+)\b/);
  const mate = infoLine.match(/\bscore mate (-?\d+)\b/);
  if (mate) {
    const m = parseInt(mate[1]);
    return m > 0 ? 29000 - m * 10 : -29000 - m * 10;
  }
  if (cp) return parseInt(cp[1]);
  return null;
}

function extractPV(infoLine) {
  const m = infoLine.match(/\bpv ([a-h][1-8][a-h][1-8][qrnb]?)/);
  return m ? m[1] : null;
}

function toWhiteScore(raw, fen) {
  return / w /.test(fen) ? raw : -raw;
}

// Chess.com accuracy formula
function cpToWinPct(cp) {
  if (cp >= 2900)  return 99.5;
  if (cp <= -2900) return 0.5;
  return 1 / (1 + Math.exp(-0.00368208 * cp)) * 100;
}

function accuracyFromWinPctLoss(avgWinPctLoss) {
  return Math.min(100, Math.max(0,
    Math.round(103.1668 * Math.exp(-0.04354 * avgWinPctLoss) - 3.1668)
  ));
}

function uciToSan(fen, uci) {
  if (!uci || uci === '(none)' || uci === '0000') return null;
  try {
    const ch = new Chess(fen);
    const m = ch.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] || undefined });
    return m ? m.san : uci;
  } catch (_) { return uci; }
}

// ── Move classification ───────────────────────────────────────────────────────
function classifyByWPL(wpl, isEngineBest, legalCount) {
  if (legalCount === 1) return 'forced';
  if (isEngineBest && wpl < 1)  return 'best';
  if (wpl < 1)   return 'excellent';
  if (wpl < 3)   return 'excellent';
  if (wpl < 6)   return 'good';
  if (wpl < 10)  return 'inaccuracy';
  if (wpl < 20)  return 'mistake';
  return 'blunder';
}

function isBrilliant(wpl, isEngineBest, moveObj, wsBefore, wsAfter) {
  if (!isEngineBest || wpl > 1) return false;
  // Sacrifice (losing material but best move): piece captured or value gap
  if (moveObj.captured) return true;
  // Positional brilliancy: significantly improves a losing/equal position
  if (wsAfter - wsBefore > 150 && wsBefore < 100) return true;
  return false;
}

// ── Phase detection ───────────────────────────────────────────────────────────
function detectPhase(fen) {
  const board = fen.split(' ')[0];
  const queens  = (board.match(/[qQ]/g) || []).length;
  const majors  = (board.match(/[rnbqRNBQ]/g) || []).length;
  if (majors >= 14) return 'opening';
  if (queens === 0 || majors <= 6) return 'endgame';
  return 'middlegame';
}

// ── PGN helpers ───────────────────────────────────────────────────────────────
function parsePGN(raw) {
  const text = raw.replace(/\r\n/g, '\n').trim();
  const headers = {};
  for (const m of text.matchAll(/\[(\w+)\s+"([^"]*)"\]/g)) headers[m[1]] = m[2];
  const moveStart = text.indexOf('\n\n');
  if (moveStart === -1) throw new Error('PGN formatı geçersiz: hamle bölümü bulunamadı.');
  let movesRaw = text.slice(moveStart + 2).trim();
  movesRaw = movesRaw
    .replace(/\{[^}]*\}/g, '')
    .replace(/\([^)]*\)/g, '')
    .replace(/\$\d+/g, '')
    .trim();
  const chess = new Chess();
  try { chess.loadPgn(movesRaw); } catch (e) { throw new Error('PGN parse hatası: ' + e.message); }
  const history = chess.history({ verbose: true });
  if (!history.length) throw new Error('Oyunda hiç hamle bulunamadı.');
  return { headers, history };
}

function detectOpening(history, preFens) {
  if (!history.length) return 'Bilinmeyen Açılış';
  // Try known ECO patterns using first moves
  const sans = history.slice(0, 8).map(h => h.san);
  const s = (i) => sans[i] || '';

  if (s(0) === 'e4') {
    if (s(1) === 'e5') {
      if (s(2) === 'Nf3') {
        if (s(3) === 'Nc6') {
          if (s(4) === 'Bb5') return 'Ruy Lopez (İspanyol Oyunu)';
          if (s(4) === 'Bc4') return 'İtalya Oyunu';
          if (s(4) === 'f4')  return 'King\'s Gambit Kabul';
          if (s(4) === 'd4')  return 'Scotch Oyunu';
          return 'Açık Oyun (1.e4 e5 Nf3 Nc6)';
        }
        return 'Açık Oyun (1.e4 e5 Nf3)';
      }
      if (s(2) === 'f4') return 'King\'s Gambit';
      if (s(2) === 'Nc3') return 'Vienna Oyunu';
      return 'Açık Oyun (1.e4 e5)';
    }
    if (s(1) === 'c5') {
      if (s(2) === 'Nf3') {
        if (s(3) === 'd6' && s(4) === 'd4') return 'Sicilya — Najdorf Varyantı (olası)';
        if (s(3) === 'Nc6') return 'Sicilya — Klasik Varyant';
        if (s(3) === 'e6') return 'Sicilya — Scheveningen';
        return 'Sicilya Savunması (Açık Sicilya)';
      }
      if (s(2) === 'c3') return 'Sicilya — Alapin Varyantı';
      if (s(2) === 'Nc3') return 'Sicilya — Grand Prix Atağı';
      return 'Sicilya Savunması';
    }
    if (s(1) === 'e6') {
      if (s(2) === 'd4' && s(3) === 'd5') return 'Fransız Savunması';
      return 'Fransız Savunması';
    }
    if (s(1) === 'c6') return 'Caro-Kann Savunması';
    if (s(1) === 'd5') return 'Skandinav Savunması';
    if (s(1) === 'Nf6') return 'Alekhine Savunması';
    if (s(1) === 'g6') return 'Modern Savunma';
    return '1.e4 Açılışı';
  }
  if (s(0) === 'd4') {
    if (s(1) === 'd5') {
      if (s(2) === 'c4') {
        if (s(3) === 'e6') return 'Vezir Gambiti Reddedildi (QGD)';
        if (s(3) === 'dxc4') return 'Vezir Gambiti Kabul (QGA)';
        return 'Vezir Gambiti';
      }
      if (s(2) === 'Nf3' && s(3) === 'Nf6') return 'Londra Sistemi (olası)';
      return 'Kapalı Oyun (1.d4 d5)';
    }
    if (s(1) === 'Nf6') {
      if (s(2) === 'c4') {
        if (s(3) === 'e6') return 'Nimzo-Hindistan / QID';
        if (s(3) === 'g6') return 'Kral\'s Hindistan Savunması';
        return 'Hindistan Savunmaları (1.d4 Nf6 c4)';
      }
      if (s(2) === 'Nf3' && s(3) === 'e6') return 'Londra Sistemi';
      return 'Hindistan Savunmaları';
    }
    if (s(1) === 'f5') return 'Hollanda Savunması';
    return '1.d4 Açılışı';
  }
  if (s(0) === 'Nf3') {
    if (s(1) === 'd5') return 'Reti Açılışı';
    if (s(1) === 'Nf6') return 'Reti / İngiliz';
    return 'Reti Açılışı';
  }
  if (s(0) === 'c4') {
    if (s(1) === 'e5') return 'İngiliz Açılışı — Klasik';
    if (s(1) === 'c5') return 'İngiliz Açılışı — Simetrik';
    return 'İngiliz Açılışı';
  }
  if (s(0) === 'b3') return 'Nimzowitsch-Larsen Atağı';
  if (s(0) === 'g3') return 'King\'s Fianchetto';
  return 'Bilinmeyen Açılış';
}

// ── UI helpers ────────────────────────────────────────────────────────────────
const BADGE = {
  brilliant:  ['b-brilliant', '!! Brilliant'],
  best:       ['b-best',      '! Best'],
  excellent:  ['b-excellent', 'Excellent'],
  good:       ['b-good',      'Good'],
  inaccuracy: ['b-inaccuracy','?! Inaccuracy'],
  mistake:    ['b-mistake',   '? Mistake'],
  blunder:    ['b-blunder',   '?? Blunder'],
  forced:     ['b-forced',    'Forced'],
};
function badge(cat) {
  const [cls, label] = BADGE[cat] || ['b-forced', '?'];
  return `<span class="badge ${cls}">${label}</span>`;
}
function esc(s) {
  return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
}
function stars(n) {
  return Array.from({length:5}, (_, i) =>
    `<div class="star${i < n ? ' on' : ''}"></div>`
  ).join('');
}
function setProgress(pct, msg) {
  document.getElementById('progress-fill').style.width = Math.round(pct) + '%';
  document.getElementById('progress-text').textContent = msg;
}
function fmtEval(ws) {
  if (ws >= 2900)  return 'M' + Math.round((29000 - ws) / 10);
  if (ws <= -2900) return '-M' + Math.round((29000 + ws) / 10);
  const v = (ws / 100).toFixed(1);
  return ws > 0 ? '+' + v : v;
}

// ── Eval graph ────────────────────────────────────────────────────────────────
function buildEvalGraph(analysed, posData, phases) {
  const W = 580, H = 120;
  const PAD_L = 36, PAD_R = 8, PAD_T = 8, PAD_B = 22;
  const plotW = W - PAD_L - PAD_R;
  const plotH = H - PAD_T - PAD_B;
  const N = posData.length;
  if (N < 2) return '';

  const CAP = 1500; // cap at ±15 pawns
  const toY = (ws) => {
    const clamped = Math.max(-CAP, Math.min(CAP, ws));
    return PAD_T + (1 - (clamped + CAP) / (2 * CAP)) * plotH;
  };
  const toX = (i) => PAD_L + (i / (N - 1)) * plotW;

  const midY = toY(0);

  // Build path points (one per position, before each half-move)
  const pts = posData.map((p, i) => ({ x: toX(i), y: toY(p.whiteScore), ws: p.whiteScore }));

  // Area fill: white advantage area above midY, black below
  const areaWhite = pts.map((p, i) => {
    const y = Math.min(p.y, midY);
    return i === 0 ? `M ${p.x.toFixed(1)} ${midY.toFixed(1)} L ${p.x.toFixed(1)} ${y.toFixed(1)}`
                   : `L ${p.x.toFixed(1)} ${y.toFixed(1)}`;
  }).join(' ') + ` L ${pts[N-1].x.toFixed(1)} ${midY.toFixed(1)} Z`;

  const areaBlack = pts.map((p, i) => {
    const y = Math.max(p.y, midY);
    return i === 0 ? `M ${p.x.toFixed(1)} ${midY.toFixed(1)} L ${p.x.toFixed(1)} ${y.toFixed(1)}`
                   : `L ${p.x.toFixed(1)} ${y.toFixed(1)}`;
  }).join(' ') + ` L ${pts[N-1].x.toFixed(1)} ${midY.toFixed(1)} Z`;

  const linePath = pts.map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' ');

  // Phase dividers
  let phaseDivs = '';
  for (let i = 1; i < phases.length; i++) {
    if (phases[i] !== phases[i - 1]) {
      const x = toX(i).toFixed(1);
      phaseDivs += `<line x1="${x}" y1="${PAD_T}" x2="${x}" y2="${H - PAD_B}" stroke="rgba(148,163,184,0.25)" stroke-width="1" stroke-dasharray="3,3"/>`;
    }
  }

  // Move markers for blunders / mistakes / brilliant
  let markers = '';
  for (let i = 0; i < analysed.length; i++) {
    const a = analysed[i];
    let col = null;
    if (a.cat === 'blunder')   col = '#f87171';
    if (a.cat === 'mistake')   col = '#fb923c';
    if (a.cat === 'brilliant') col = '#22d3ee';
    if (!col) continue;
    const p = pts[i + 1]; // position AFTER move i
    if (!p) continue;
    markers += `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="4" fill="${col}" stroke="rgba(0,0,0,0.5)" stroke-width="1"/>`;
  }

  // Y-axis labels
  const yLabels = [
    { ws: 1000, label: '+10' },
    { ws: 500,  label: '+5' },
    { ws: 0,    label: '0' },
    { ws: -500, label: '-5' },
    { ws: -1000,label: '-10' },
  ];
  let yAxis = '';
  for (const { ws, label } of yLabels) {
    const y = toY(ws).toFixed(1);
    yAxis += `<line x1="${PAD_L - 3}" y1="${y}" x2="${plotW + PAD_L}" y2="${y}" stroke="rgba(255,255,255,0.06)" stroke-width="1"/>`;
    yAxis += `<text x="${PAD_L - 5}" y="${y}" text-anchor="end" dominant-baseline="central" font-size="9" fill="#64748b">${label}</text>`;
  }

  // X-axis move numbers (every 10 half-moves)
  let xLabels = '';
  for (let i = 0; i < N; i += 10) {
    const moveNum = Math.ceil((i + 1) / 2);
    const x = toX(i).toFixed(1);
    xLabels += `<text x="${x}" y="${H - 4}" text-anchor="middle" font-size="9" fill="#64748b">${moveNum}</text>`;
  }

  return `
<div class="section-card">
  <div class="card-title">📉 Değerlendirme Grafiği</div>
  <svg viewBox="0 0 ${W} ${H}" width="100%" style="display:block;overflow:visible" xmlns="http://www.w3.org/2000/svg">
    <defs>
      <linearGradient id="gw" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="#4ade80" stop-opacity="0.4"/>
        <stop offset="100%" stop-color="#4ade80" stop-opacity="0.0"/>
      </linearGradient>
      <linearGradient id="gb" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="#f87171" stop-opacity="0.0"/>
        <stop offset="100%" stop-color="#f87171" stop-opacity="0.35"/>
      </linearGradient>
    </defs>
    <!-- Background -->
    <rect x="${PAD_L}" y="${PAD_T}" width="${plotW}" height="${plotH}" fill="rgba(15,23,42,0.6)" rx="2"/>
    <!-- Phase dividers -->
    ${phaseDivs}
    <!-- Y grid + labels -->
    ${yAxis}
    <!-- X labels -->
    ${xLabels}
    <!-- White advantage fill -->
    <path d="${areaWhite}" fill="url(#gw)"/>
    <!-- Black advantage fill -->
    <path d="${areaBlack}" fill="url(#gb)"/>
    <!-- Center line -->
    <line x1="${PAD_L}" y1="${midY.toFixed(1)}" x2="${plotW + PAD_L}" y2="${midY.toFixed(1)}" stroke="rgba(255,255,255,0.3)" stroke-width="1"/>
    <!-- Eval line -->
    <path d="${linePath}" fill="none" stroke="#818cf8" stroke-width="2" stroke-linejoin="round"/>
    <!-- Critical move markers -->
    ${markers}
  </svg>
  <div style="display:flex;gap:16px;margin-top:8px;flex-wrap:wrap;font-size:11px;color:var(--dim)">
    <span><span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:#22d3ee;margin-right:4px"></span>Brilliant</span>
    <span><span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:#fb923c;margin-right:4px"></span>Mistake</span>
    <span><span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:#f87171;margin-right:4px"></span>Blunder</span>
    <span style="color:#4ade80">■ Beyaz avantajı</span>
    <span style="color:#f87171">■ Siyah avantajı</span>
  </div>
</div>`;
}

// ── Main analysis ─────────────────────────────────────────────────────────────
async function runAnalysis(pgn, depth) {
  const { headers, history } = parsePGN(pgn);
  const total = history.length;

  if (!sfReady) {
    setProgress(0, 'Stockfish motor başlatılıyor…');
    await initSF();
  }
  sf.postMessage('ucinewgame');

  // Build all pre-move FENs + legal move counts + phases
  const replay = new Chess();
  const preFens   = [];
  const preLegal  = [];
  const phases    = [];
  for (let i = 0; i < total; i++) {
    preFens.push(replay.fen());
    preLegal.push(replay.moves().length);
    phases.push(detectPhase(replay.fen()));
    replay.move(history[i].san);
  }
  const finalFen = replay.fen();
  phases.push(detectPhase(finalFen));

  // Analyze n+1 positions
  const posData = [];
  setProgress(0, `Analiz ediliyor (0 / ${total + 1})…`);
  for (let i = 0; i <= total; i++) {
    const fen = i < total ? preFens[i] : finalFen;
    const res = await sfAnalyze(fen, depth);
    const raw = parseScore(res.scoreInfo) ?? 0;
    const ws  = toWhiteScore(raw, fen);

    // Extract top 3 PV moves (SAN notation)
    const alts = [];
    for (let pv = 1; pv <= 3; pv++) {
      const info = res.pvInfos[String(pv)];
      if (!info) continue;
      const uci = extractPV(info);
      const sc  = parseScore(info) ?? 0;
      const pvWs = toWhiteScore(sc, fen);
      if (uci) alts.push({ uci, san: uciToSan(fen, uci), ws: pvWs });
    }

    posData.push({
      whiteScore: ws,
      winPct:     cpToWinPct(ws),
      best:       res.best,
      bestSAN:    uciToSan(fen, res.best),
      alts,
    });
    setProgress((i + 1) / (total + 1) * 100,
      `Analiz ediliyor (${i + 1} / ${total + 1})…`);
  }

  // Build per-move analysis
  const analysed = history.map((move, i) => {
    const isWhite   = move.color === 'w';
    const wpBefore  = isWhite ? posData[i].winPct : (100 - posData[i].winPct);
    const wpAfter   = isWhite ? posData[i+1].winPct : (100 - posData[i+1].winPct);
    const wpl       = Math.max(0, wpBefore - wpAfter);
    const cpLoss    = Math.max(0,
      isWhite
        ? posData[i].whiteScore   - posData[i+1].whiteScore
        : posData[i+1].whiteScore - posData[i].whiteScore
    );
    const uci          = move.from + move.to + (move.promotion || '');
    const isEngineBest = uci === posData[i].best;
    let cat = classifyByWPL(wpl, isEngineBest, preLegal[i]);
    if (isBrilliant(wpl, isEngineBest, move, posData[i].whiteScore, posData[i+1].whiteScore)) cat = 'brilliant';
    return {
      move, wpl, cpLoss, isEngineBest, cat,
      wsBefore: posData[i].whiteScore,
      wsAfter:  posData[i+1].whiteScore,
      bestUCI:  posData[i].best,
      bestSAN:  posData[i].bestSAN,
      alts:     posData[i].alts,
      phase:    phases[i],
    };
  });

  buildReport(headers, history, analysed, posData, depth, preFens, phases);
}

// ── Report builder ────────────────────────────────────────────────────────────
function buildReport(headers, history, analysed, posData, depth, preFens, phases) {
  const white   = headers.White  || 'Beyaz';
  const black   = headers.Black  || 'Siyah';
  const result  = headers.Result || '*';
  const event   = headers.Event  || '';
  const date    = headers.Date   || '';
  const opening = detectOpening(history, preFens);
  const totalHalves = history.length;

  const wMoves = analysed.filter(a => a.move.color === 'w');
  const bMoves = analysed.filter(a => a.move.color === 'b');

  function counts(list) {
    const c = {};
    for (const a of list) c[a.cat] = (c[a.cat] || 0) + 1;
    return c;
  }
  const wC = counts(wMoves);
  const bC = counts(bMoves);

  function avgWPL(list) {
    const real = list.filter(a => a.cat !== 'forced');
    return real.length ? real.reduce((s, a) => s + a.wpl, 0) / real.length : 0;
  }
  function avgCPL(list) {
    const real = list.filter(a => a.cat !== 'forced');
    return real.length ? Math.round(real.reduce((s, a) => s + a.cpLoss, 0) / real.length) : 0;
  }
  function phaseAccuracy(list, ph) {
    const sub = list.filter(a => a.phase === ph);
    return sub.length ? accuracyFromWinPctLoss(avgWPL(sub)) : null;
  }

  const wAvgWPL = avgWPL(wMoves);
  const bAvgWPL = avgWPL(bMoves);
  const wCPL    = avgCPL(wMoves);
  const bCPL    = avgCPL(bMoves);
  const wAcc    = accuracyFromWinPctLoss(wAvgWPL);
  const bAcc    = accuracyFromWinPctLoss(bAvgWPL);

  // ── 1. Künye ────────────────────────────────────────────────────────────────
  const kunyeHtml = `
<div class="section-card">
  <div class="card-title">♟ Oyun Künyesi</div>
  <div class="game-info">
    <div class="gi-row"><span class="gi-key">Beyaz:</span><span class="gi-val">${esc(white)}</span></div>
    <div class="gi-row"><span class="gi-key">Siyah:</span><span class="gi-val">${esc(black)}</span></div>
    <div class="gi-row"><span class="gi-key">Sonuç:</span><span class="gi-val">${esc(result)}</span></div>
    <div class="gi-row"><span class="gi-key">Açılış:</span><span class="gi-val">${esc(opening)}</span></div>
    <div class="gi-row"><span class="gi-key">Toplam Hamle:</span><span class="gi-val">${Math.ceil(totalHalves/2)}</span></div>
    <div class="gi-row"><span class="gi-key">Turnuva:</span><span class="gi-val">${esc(event||'—')}</span></div>
    <div class="gi-row"><span class="gi-key">Tarih:</span><span class="gi-val">${esc(date||'—')}</span></div>
    <div class="gi-row"><span class="gi-key">Derinlik:</span><span class="gi-val">${depth}</span></div>
  </div>
</div>`;

  // ── 2. Genel performans ──────────────────────────────────────────────────────
  const accColor = (a) => a >= 90 ? '#4ade80' : a >= 75 ? '#86efac' : a >= 60 ? '#fbbf24' : '#f87171';
  const wAccBar = `<div style="display:flex;align-items:center;gap:8px;margin-top:4px">
    <div style="flex:1;height:6px;background:#1e293b;border-radius:3px;overflow:hidden">
      <div style="height:100%;width:${wAcc}%;background:${accColor(wAcc)};transition:width 0.5s"></div>
    </div>
    <span style="color:${accColor(wAcc)};font-size:18px;font-weight:800;min-width:44px;text-align:right">${wAcc}%</span>
  </div>`;
  const bAccBar = `<div style="display:flex;align-items:center;gap:8px;margin-top:4px">
    <div style="flex:1;height:6px;background:#1e293b;border-radius:3px;overflow:hidden">
      <div style="height:100%;width:${bAcc}%;background:${accColor(bAcc)};transition:width 0.5s"></div>
    </div>
    <span style="color:${accColor(bAcc)};font-size:18px;font-weight:800;min-width:44px;text-align:right">${bAcc}%</span>
  </div>`;

  function phaseRow(label, ph) {
    const wa = phaseAccuracy(wMoves, ph);
    const ba = phaseAccuracy(bMoves, ph);
    const fmt = (a) => a !== null ? `<span style="color:${accColor(a)};font-weight:700">${a}%</span>` : '<span style="color:var(--dim)">—</span>';
    return `<tr><td>${label}</td><td>${fmt(wa)}</td><td>${fmt(ba)}</td></tr>`;
  }

  const statsHtml = `
<div class="section-card">
  <div class="card-title">📊 Genel Performans</div>
  <div style="display:grid;grid-template-columns:1fr 1fr;gap:16px;margin-bottom:16px">
    <div>
      <div style="font-size:11px;color:var(--dim);text-transform:uppercase;letter-spacing:0.5px;margin-bottom:4px">${esc(white)} (Beyaz)</div>
      ${wAccBar}
    </div>
    <div>
      <div style="font-size:11px;color:var(--dim);text-transform:uppercase;letter-spacing:0.5px;margin-bottom:4px">${esc(black)} (Siyah)</div>
      ${bAccBar}
    </div>
  </div>
  <table class="stats-table">
    <thead><tr><th>İstatistik</th><th>${esc(white)}</th><th>${esc(black)}</th></tr></thead>
    <tbody>
      <tr><td>Ortalama CPL</td><td>${wCPL}</td><td>${bCPL}</td></tr>
      ${phaseRow('Açılış Doğruluğu', 'opening')}
      ${phaseRow('Orta Oyun Doğruluğu', 'middlegame')}
      ${phaseRow('Son Oyun Doğruluğu', 'endgame')}
      <tr><td>Brilliant (!!) </td><td>${wC.brilliant||0}</td><td>${bC.brilliant||0}</td></tr>
      <tr><td>Best (!)</td><td>${wC.best||0}</td><td>${bC.best||0}</td></tr>
      <tr><td>Excellent</td><td>${wC.excellent||0}</td><td>${bC.excellent||0}</td></tr>
      <tr><td>Good</td><td>${wC.good||0}</td><td>${bC.good||0}</td></tr>
      <tr><td>Inaccuracy (?!)</td><td>${wC.inaccuracy||0}</td><td>${bC.inaccuracy||0}</td></tr>
      <tr><td>Mistake (?)</td><td>${wC.mistake||0}</td><td>${bC.mistake||0}</td></tr>
      <tr><td>Blunder (??)</td><td>${wC.blunder||0}</td><td>${bC.blunder||0}</td></tr>
    </tbody>
  </table>
</div>`;

  // ── 3. Eval grafiği ──────────────────────────────────────────────────────────
  const evalGraphHtml = buildEvalGraph(analysed, posData, phases);

  // ── 4. Hamle hamle ──────────────────────────────────────────────────────────
  let rows = '';
  let moveNum = 0;
  for (const a of analysed) {
    if (a.move.color === 'w') moveNum++;
    const numStr  = a.move.color === 'w' ? `${moveNum}.` : `${moveNum}…`;
    const wplStr  = a.cat === 'forced' ? '—' : a.wpl.toFixed(1) + '%';
    const wplCls  = a.wpl >= 20 ? ' cpl-high' : a.wpl >= 10 ? ' cpl-mid' : '';
    const evalDiff = a.cat !== 'forced'
      ? `<span style="font-size:11px;color:var(--dim)">${fmtEval(a.wsBefore)} → ${fmtEval(a.wsAfter)}</span>`
      : '';

    let altLine = '';
    if (!a.isEngineBest && a.cat !== 'forced' && a.bestSAN) {
      const bestWs = posData[analysed.indexOf(a)];
      altLine = `<div class="best-alt">🔵 Motor: <b>${esc(a.bestSAN)}</b></div>`;
      // Show top 2 alternatives if significantly better
      const goodAlts = (a.alts || []).filter(alt => alt.san && alt.san !== a.bestSAN).slice(0, 1);
      for (const alt of goodAlts) {
        altLine += `<div class="best-alt" style="color:#475569">▸ ${esc(alt.san)} (${fmtEval(alt.ws)})</div>`;
      }
    }
    const phaseIcon = a.phase === 'opening' ? '' : a.phase === 'endgame' ? '' : '';

    rows += `<tr>
      <td class="move-num">${numStr}</td>
      <td><span class="move-san">${esc(a.move.san)}</span>${altLine}</td>
      <td>${badge(a.cat)}</td>
      <td class="cpl-cell${wplCls}">${wplStr}</td>
      <td>${evalDiff}<br><span class="move-desc">${getMoveDesc(a)}</span></td>
    </tr>`;
  }

  const moveTableHtml = `
<div class="section-card">
  <div class="card-title">🎯 Hamle Hamle Analiz</div>
  <div style="overflow-x:auto">
    <table class="move-table">
      <thead><tr><th>#</th><th>Hamle</th><th>Değerlendirme</th><th>W% Kayıp</th><th>Değer / Not</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
  </div>
</div>`;

  // ── 5. Kritik anlar ──────────────────────────────────────────────────────────
  const criticals = findCriticals(analysed, white, black);
  let critHtml = `<div class="section-card"><div class="card-title">🔥 Kritik Anlar</div>`;
  if (!criticals.length) {
    critHtml += `<p style="color:var(--muted);font-size:13px">Kritik an tespit edilmedi.</p>`;
  } else {
    for (const c of criticals) {
      critHtml += `<div class="critical-item ct-${c.type}">
        <div class="critical-type">${c.typeLabel}</div>
        <div class="critical-move">${c.moveStr}</div>
        <div class="critical-desc">${c.desc}</div>
      </div>`;
    }
  }
  critHtml += '</div>';

  // ── 6. Oyuncu profili ────────────────────────────────────────────────────────
  const profileHtml = `
<div class="section-card">
  <div class="card-title">🧠 Oyuncu Profili</div>
  <div style="display:grid;grid-template-columns:1fr 1fr;gap:16px">
    <div>
      <div style="font-weight:700;margin-bottom:10px;color:var(--muted)">${esc(white)}</div>
      ${renderProfile(wMoves, wC, wAvgWPL)}
    </div>
    <div>
      <div style="font-weight:700;margin-bottom:10px;color:var(--muted)">${esc(black)}</div>
      ${renderProfile(bMoves, bC, bAvgWPL)}
    </div>
  </div>
</div>`;

  // ── 7. Gelişim raporu ────────────────────────────────────────────────────────
  const imps = buildImprovements(analysed, wMoves, bMoves, wAvgWPL, bAvgWPL, white, black);
  let impHtml = `<div class="section-card"><div class="card-title">📈 Gelişim Raporu</div>`;
  imps.forEach((imp, i) => {
    impHtml += `<div class="improvement-item">
      <div class="imp-title"><span class="imp-num">${i+1}</span>${imp.title}</div>
      <div class="imp-body">${imp.body}</div>
      <div class="imp-tip">💡 ${imp.tip}</div>
    </div>`;
  });
  impHtml += '</div>';

  // ── 8. Özet ─────────────────────────────────────────────────────────────────
  const bestMove  = analysed.find(a => a.cat === 'brilliant')
    || analysed.filter(a => a.cat === 'best').sort((a, b) => b.cpLoss - a.cpLoss)[0]
    || analysed[0];
  const worstMove = analysed.filter(a => a.cat === 'blunder').sort((a, b) => b.wpl - a.wpl)[0]
    || analysed.filter(a => a.cat === 'mistake').sort((a, b) => b.wpl - a.wpl)[0];
  const overallScore = Math.round((wAcc + bAcc) / 2);
  const scoreColor = overallScore >= 85 ? 'var(--best)' : overallScore >= 65 ? 'var(--inaccuracy)' : 'var(--blunder)';

  // Missed win: position where player had >70% winPct but blundered to <40%
  const missedWins = analysed.filter(a =>
    a.cat === 'blunder' && a.wpl > 25 &&
    (a.move.color === 'w' ? posData[analysed.indexOf(a)].winPct > 70 : (100 - posData[analysed.indexOf(a)].winPct) > 70)
  );

  const sumHtml = `
<div class="section-card">
  <div class="card-title">📋 Özet</div>
  <div class="summary-grid">
    <div class="sum-item">
      <div class="sum-label">Genel Kalite / 100</div>
      <div class="sum-val score" style="color:${scoreColor}">${overallScore}</div>
      <div class="score-bar"><div class="score-fill" style="width:${overallScore}%"></div></div>
    </div>
    <div class="sum-item">
      <div class="sum-label">En İyi Hamle</div>
      <div class="sum-val">${bestMove
        ? esc(bestMove.move.san) + (bestMove.cat === 'brilliant' ? ' !!' : ' !') + ' — ' + esc(bestMove.move.color === 'w' ? white : black)
        : '—'}</div>
    </div>
    <div class="sum-item">
      <div class="sum-label">En Kritik Hata</div>
      <div class="sum-val" style="color:var(--blunder)">${worstMove
        ? esc(worstMove.move.san) + ' — ' + esc(worstMove.move.color === 'w' ? white : black)
          + ' (−' + worstMove.wpl.toFixed(1) + '% kazanış)'
        : 'Yok'}</div>
    </div>
    <div class="sum-item">
      <div class="sum-label">Kaçırılan Fırsatlar</div>
      <div class="sum-val" style="color:var(--inaccuracy)">${missedWins.length > 0
        ? `${missedWins.length} kritik anı kaçırdınız`
        : 'Yok'}</div>
    </div>
    <div class="sum-item" style="grid-column:1/-1">
      <div class="sum-label">En Önemli Ders</div>
      <div class="sum-val" style="font-size:13px">${getLesson(analysed)}</div>
    </div>
    <div class="sum-item" style="grid-column:1/-1">
      <div class="sum-label">Gelişim Hedefi</div>
      <div class="sum-val" style="font-size:13px">${imps[0]?.tip || 'Tutarlılığı artır.'}</div>
    </div>
  </div>
</div>`;

  document.getElementById('report').innerHTML =
    kunyeHtml + statsHtml + evalGraphHtml + moveTableHtml + critHtml + profileHtml + impHtml + sumHtml;
  document.getElementById('report').style.display = 'block';
}

// ── Helpers ───────────────────────────────────────────────────────────────────
function getMoveDesc(a) {
  const { cat, wpl, bestSAN } = a;
  if (cat === 'forced')    return 'Neredeyse zorunlu hamle.';
  if (cat === 'brilliant') return `Olağanüstü hamle — büyük taktiksel derinlik. (+${wpl < 0.5 ? '<1' : wpl.toFixed(1)}% kazanış korundu)`;
  if (cat === 'best')      return 'Motor en iyi hamlesi — mükemmel.';
  if (cat === 'excellent') return `Çok güçlü hamle (−${wpl.toFixed(1)}% kayıp).`;
  if (cat === 'good')      return `İyi hamle (−${wpl.toFixed(1)}% kayıp).`;
  if (cat === 'inaccuracy')return `Küçük hata — ${wpl.toFixed(1)}% kazanış kaybı.${bestSAN ? ` Motor: ${esc(bestSAN)}` : ''}`;
  if (cat === 'mistake')   return `Belirgin hata — ${wpl.toFixed(1)}% kazanış kaybı.${bestSAN ? ` Motor: ${esc(bestSAN)}` : ''}`;
  if (cat === 'blunder')   return `Büyük hata — ${wpl.toFixed(1)}% kazanış kaybı!${bestSAN ? ` Motor en iyisi: ${esc(bestSAN)}` : ''}`;
  return '';
}

function findCriticals(analysed, white, black) {
  const result = [];
  let moveNum = 0;
  for (const a of analysed) {
    if (a.move.color === 'w') moveNum++;
    const player = a.move.color === 'w' ? white : black;
    const numStr = a.move.color === 'w' ? `${moveNum}.` : `${moveNum}…`;

    if (a.cat === 'blunder') {
      result.push({ type: 'blunder', typeLabel: 'Büyük Hata (Blunder)',
        moveStr: `${numStr} ${esc(a.move.san)} (${esc(player)})`,
        desc: `${a.wpl.toFixed(1)}% kazanış kaybı. ${a.bestSAN ? `Motor en iyisi: <b>${esc(a.bestSAN)}</b> (${fmtEval(a.wsBefore)} → ${fmtEval(a.wsAfter)})` : ''}` });
    }
    if (a.cat === 'brilliant') {
      result.push({ type: 'best', typeLabel: '✨ Brilliant Hamle',
        moveStr: `${numStr} ${esc(a.move.san)} (${esc(player)})`,
        desc: `Olağanüstü ve zor bulunan hamle. Değerlendirme: ${fmtEval(a.wsBefore)} → ${fmtEval(a.wsAfter)}` });
    }
    // Missed tactic: had winning position, then blundered
    if (a.cat === 'blunder' && a.wpl > 20 && a.bestSAN) {
      const wasWinning = a.move.color === 'w' ? a.wsBefore > 200 : a.wsBefore < -200;
      if (wasWinning) {
        result.push({ type: 'missed', typeLabel: 'Kaçırılan Hamle',
          moveStr: `${numStr} ${esc(a.move.san)} (${esc(player)})`,
          desc: `Kazanan pozisyondan hata ile geri döndü. Doğrusu: <b>${esc(a.bestSAN)}</b>` });
      }
    }
  }

  // Dönüm noktası: en büyük skor değişimi
  let maxSwing = 0, turningIdx = -1;
  for (let i = 0; i < analysed.length; i++) {
    const swing = Math.abs(analysed[i].wsAfter - analysed[i].wsBefore);
    if (swing > maxSwing && analysed[i].cat !== 'forced') { maxSwing = swing; turningIdx = i; }
  }
  if (turningIdx >= 0 && maxSwing >= 200) {
    const a = analysed[turningIdx];
    const player = a.move.color === 'w' ? white : black;
    let moveNum2 = 0;
    for (let i = 0; i <= turningIdx; i++) if (analysed[i].move.color === 'w') moveNum2++;
    const numStr2 = a.move.color === 'w' ? `${moveNum2}.` : `${moveNum2}…`;
    result.push({ type: 'turning', typeLabel: 'Dönüm Noktası',
      moveStr: `${numStr2} ${esc(a.move.san)} (${esc(player)})`,
      desc: `Bu hamleden sonra pozisyon ${(maxSwing/100).toFixed(1)} piyon değişti. ${fmtEval(a.wsBefore)} → ${fmtEval(a.wsAfter)}` });
  }

  // Deduplicate by moveStr and keep best
  const seen = new Set();
  return result.filter(c => {
    if (seen.has(c.moveStr + c.type)) return false;
    seen.add(c.moveStr + c.type);
    return true;
  }).slice(0, 7);
}

function renderProfile(moves, c, avgWPL) {
  const total   = moves.length || 1;
  const badRate  = ((c.mistake||0) + (c.blunder||0)) / total;
  const goodRate = ((c.brilliant||0) + (c.best||0) + (c.excellent||0)) / total;
  const tactic   = Math.max(1, Math.min(5, Math.round(5 - badRate * 10 + goodRate * 3)));
  const strategy = Math.max(1, Math.min(5, goodRate > 0.4 ? 4 : goodRate > 0.2 ? 3 : 2));
  const quality  = avgWPL < 2 ? 5 : avgWPL < 4 ? 4 : avgWPL < 7 ? 3 : avgWPL < 12 ? 2 : 1;
  const consistencyRate = 1 - badRate;
  const consistency = Math.max(1, Math.min(5, Math.round(consistencyRate * 5)));
  const items = [
    ['Taktik Görüş',       tactic,      `${c.brilliant||0} brilliant, ${c.best||0} best`],
    ['Stratejik Anlayış',  strategy,    'Plan & pozisyon yönetimi'],
    ['Hamle Kalitesi',     quality,     `Ort. kazanış kaybı: ${avgWPL.toFixed(1)}%`],
    ['Tutarlılık',         consistency, `${Math.round(consistencyRate*100)}% hatasız hamle`],
  ];
  return `<div class="profile-grid">${items.map(([label, score, note]) => `
    <div class="profile-item">
      <div class="profile-cat">${label}</div>
      <div class="profile-stars">${stars(score)}</div>
      <div class="profile-note">${note}</div>
    </div>`).join('')}</div>`;
}

function buildImprovements(analysed, wMoves, bMoves, wWPL, bWPL, white, black) {
  const imps = [];
  const blunders = analysed.filter(a => a.cat === 'blunder');
  const mistakes = analysed.filter(a => a.cat === 'inaccuracy' || a.cat === 'mistake');

  if (blunders.length > 0) {
    const names = [...new Set(blunders.slice(0, 3).map(b => b.move.san))].join(', ');
    const avgLoss = (blunders.reduce((s,b)=>s+b.wpl,0)/blunders.length).toFixed(1);
    imps.push({
      title: `Büyük hataları azalt (${blunders.length} blunder)`,
      body: `Tespit edilen büyük hatalar: ${esc(names)}. Bu hatalar kazanış şansını ortalama ${avgLoss}% düşürdü.`,
      tip: 'Her hamlede "rakibim buna nasıl yanıt verir?" diye sor. Özellikle taş değiş tokuşlarında sonucu iki kez hesapla.'
    });
  }

  if (mistakes.length > 3) {
    const inaccuracies = analysed.filter(a => a.cat === 'inaccuracy').length;
    const realMistakes = analysed.filter(a => a.cat === 'mistake').length;
    imps.push({
      title: `Pozisyon değerlendirmesini geliştir (${inaccuracies} inaccuracy, ${realMistakes} mistake)`,
      body: 'Bu hatalar genellikle pozisyonun gerektirdiği planı tam olarak görmemekten kaynaklanır. Orta oyun planlaması kritik.',
      tip: 'Her hamleden önce tahtadaki en zayıf taşını ve en güçlü rakip tehdidini belirle. "2 adım önce düşün" pratiği yap.'
    });
  }

  // Phase-specific advice
  const openingBlunders = analysed.filter(a => a.phase === 'opening' && (a.cat === 'blunder' || a.cat === 'mistake')).length;
  if (openingBlunders > 1) {
    imps.push({
      title: `Açılış bilgini güçlendir (${openingBlunders} opening hatası)`,
      body: 'Açılış fazında hatalar genellikle taş koordinasyonu ve merkez kontrolü sorunlarından kaynaklanır.',
      tip: '5-7 temel açılış varyantını ezberle. e4/d4 yanıtlarını ve neden yapıldıklarını anla.'
    });
  }

  const weakWPL  = Math.max(wWPL, bWPL);
  const weakSide = wWPL > bWPL ? white : black;
  if (weakWPL > 5 && imps.length < 3) {
    imps.push({
      title: `${esc(weakSide)}: Hamle kalitesini artır (Ort. ${weakWPL.toFixed(1)}% kayıp)`,
      body: 'Her hamledeki ortalama kazanış kaybını 3–4% altına çekebilirsen doğruluk %85+ olur.',
      tip: 'Günde 15 dakika taktik çöz — Chess.com veya Lichess puzzle. Taktik otomasyonu doğrudan pozisyon hesabını hızlandırır.'
    });
  }

  if (!imps.length) {
    imps.push({
      title: 'Mevcut seviyeyi koru ve geliştir',
      body: 'Oyun genel olarak yüksek kalitede oynandı. Zayıf anlar minimize edilmiş.',
      tip: 'Zor piyon yapısı ve kale bitiş oyunlarını çalış. Kompleks son oyun tekniklerini öğren.'
    });
  }
  return imps.slice(0, 3);
}

function getLesson(analysed) {
  const blunders = analysed.filter(a => a.cat === 'blunder');
  const endgameBlunders = blunders.filter(a => a.phase === 'endgame');
  const midgameBlunders = blunders.filter(a => a.phase === 'middlegame');
  if (endgameBlunders.length > 1) return 'Son oyun tekniklerini güçlendir — kazanan pozisyonları bitirme pratiği yap.';
  if (blunders.length > 2) return 'Hızlı karar vermeden önce rakibin taktik tehditlerini kontrol et.';
  if (blunders.length > 0) return 'Büyük materyal değiş tokuşlarında sonucu iki kez hesapla.';
  const mistakes = analysed.filter(a => a.cat === 'mistake');
  if (mistakes.length > 3) return 'Pozisyonun uzun vadeli planını belirle ve her hamleyle bu plana yaklaş.';
  if (midgameBlunders.length > 0) return 'Orta oyun kombinasyonlarına dikkat et — her taktik tehdidi incele.';
  return 'Kritik anlarda sakin kal ve sezgine güven — seviye oldukça iyi.';
}

// ── Event wiring ──────────────────────────────────────────────────────────────
document.getElementById('depth-slider').addEventListener('input', (e) => {
  document.getElementById('depth-label').textContent = e.target.value;
});

document.getElementById('analyze-btn').addEventListener('click', async () => {
  const pgn          = document.getElementById('pgn-input').value.trim();
  const depth        = parseInt(document.getElementById('depth-slider').value);
  const errorBox     = document.getElementById('error-box');
  const progressWrap = document.getElementById('progress-wrap');
  const btn          = document.getElementById('analyze-btn');
  const report       = document.getElementById('report');

  errorBox.style.display = 'none';
  report.style.display   = 'none';
  if (!pgn) {
    errorBox.textContent   = 'Lütfen bir PGN yapıştırın.';
    errorBox.style.display = 'block';
    return;
  }

  btn.disabled    = true;
  btn.textContent = 'Analiz ediliyor…';
  progressWrap.style.display = 'block';
  setProgress(0, 'Başlatılıyor…');

  try {
    await runAnalysis(pgn, depth);
    progressWrap.style.display = 'none';
    report.scrollIntoView({ behavior: 'smooth' });
  } catch (err) {
    progressWrap.style.display = 'none';
    errorBox.textContent   = 'Hata: ' + err.message;
    errorBox.style.display = 'block';
  } finally {
    btn.disabled    = false;
    btn.textContent = 'Analiz Et';
  }
});

// Auto-load PGN from storage if opened from popup
chrome.storage.local.get('analyzerPgn', ({ analyzerPgn }) => {
  if (analyzerPgn) {
    document.getElementById('pgn-input').value = analyzerPgn;
    chrome.storage.local.remove('analyzerPgn');
  }
});
