import { Chess, type Square } from 'chess.js';
import { winFor } from './analysis';
import type { Color, MoveAnalysis, ParsedGame, PlyMove, PositionEval, Score } from './types';

/* =====================================================================
 * Desempeño estimado (Elo) de UNA partida
 * =====================================================================
 *
 * Una precisión alta en una sola partida no significa un Elo alto: en una
 * partida tranquila y equilibrada (o contra un rival que no aprieta) es
 * habitual ver un 85–90 % sin haber jugado a nivel de maestro. Por eso esta
 * estimación es conservadora y, si el PGN trae un rating creíble, lo usa
 * como ancla.
 *
 * 1) Estimación "en bruto" (si no hay rating en el PGN)
 *    a) Precisión → Elo, interpolación lineal por tramos. La escalera no
 *       invierte las *medianas* de muchas partidas (eso manda un 88 % a
 *       2600+, porque la mediana de un 2600 es ~86 %). En una sola partida
 *       un 88 % suele estar más o menos entre 1800 y 2000. Referencias:
 *       precisones típicas de chess.com / Lichess por nivel, comprimidas
 *       en la cola alta para no premiar partidas tranquilas.
 *    b) Pérdida media en centipeones (ACPL) → Elo, también por tramos,
 *       inspirada en las pérdidas típicas por nivel en Lichess (p. ej.
 *       ~77 cp ≈ 1500, ~110 cp ≈ 1300) y comprimida arriba: un ACPL bajo
 *       en una partida silenciosa no basta para estimar 2500.
 *    El bruto es el promedio de (a) y (b). Si falta el ACPL (menos de 5
 *    jugadas juzgadas) se usa solo la precisión.
 *
 * 2) Ancla con el Elo del PGN (parecido a la "Game Rating" de chess.com)
 *    Se ignoran títulos BOT/COMPUTER y ratings ≥ 3000 (el 3000 inicial de
 *    una cuenta BOT de Lichess).
 *    - Si los dos bandos tienen un Elo usable: se parte del rating conocido,
 *      se acerca a mitad de camino al "performance" clásico según el resultado
 *      (tablas = Elo del rival; victoria = rival+400; derrota = rival−400)
 *      y se suma 30 Elo por cada punto de precisión por encima del rival.
 *      El resultado no puede alejarse más de ±400 del ancla.
 *    - Si solo un bando tiene Elo usable: se promedia el bruto con ese ancla
 *      y también se limita a ±400.
 *
 * 3) Poca muestra: si hay menos de 10 jugadas no triviales (ni de libro ni
 *    forzadas), la estimación se acerca a 1500 y se marca como de baja
 *    confianza para mostrarlo en la interfaz.
 *
 * Es una estimación aproximada de una sola partida y puede variar varios
 * cientos de puntos de una partida a otra.
 */

export interface PerformanceEstimate {
  elo: number;
  /** menos de 10 jugadas no triviales */
  lowConfidence: boolean;
  /** se usó el Elo del PGN como ancla */
  anchored: boolean;
}

/** Escalera conservadora precisión → Elo para UNA partida. 88 % ≈ 1950. */
const ACC_LADDER: [number, number][] = [
  [0, 100],
  [40, 400],
  [50, 700],
  [60, 1000],
  [70, 1200],
  [75, 1400],
  [80, 1600],
  [84, 1750],
  [86, 1850],
  [88, 1950],
  [90, 2100],
  [93, 2300],
  [96, 2500],
  [100, 2700],
];

/**
 * Escalera ACPL (centipeones) → Elo. Menor pérdida = mayor Elo.
 * 77 cp ≈ 1500 (pérdida típica de 1400–1599 en Lichess). Un ACPL muy bajo
 * se queda alrededor de 2000–2500, no de 2800.
 */
const ACPL_LADDER: [number, number][] = [
  [0, 2500],
  [8, 2300],
  [15, 2150],
  [25, 2000],
  [40, 1850],
  [55, 1700],
  [77, 1500],
  [110, 1300],
  [150, 1100],
  [200, 900],
  [300, 700],
  [500, 400],
];

function interpolate(ladder: [number, number][], x: number): number {
  if (x <= ladder[0][0]) return ladder[0][1];
  for (let i = 1; i < ladder.length; i++) {
    const [x0, y0] = ladder[i - 1];
    const [x1, y1] = ladder[i];
    if (x <= x1) return y0 + ((y1 - y0) * (x - x0)) / (x1 - x0);
  }
  return ladder[ladder.length - 1][1];
}

const round10 = (n: number) => Math.round(n / 10) * 10;

/** Elo según la precisión (redondeado a 10). null si no hay precisión. */
export function eloFromAccuracy(accuracy: number | null | undefined): number | null {
  if (accuracy === null || accuracy === undefined || Number.isNaN(accuracy)) return null;
  return round10(interpolate(ACC_LADDER, Math.max(0, Math.min(100, accuracy))));
}

/** Elo según la pérdida media en centipeones (redondeado a 10). */
export function eloFromCpLoss(acplCp: number | null | undefined): number | null {
  if (acplCp === null || acplCp === undefined || Number.isNaN(acplCp)) return null;
  return round10(interpolate(ACPL_LADDER, Math.max(0, acplCp)));
}

/**
 * Pérdida media en centipeones de un bando. Para cada jugada: eval antes − eval después
 * (desde el punto de vista de quien mueve, nunca negativa; la mejor jugada del motor = 0).
 * Las evaluaciones se limitan a ±1000 cp y los mates cuentan ±1000. No se cuentan las jugadas
 * de libro ni las forzadas (salirse del libro no penaliza). null si hay menos de 5 jugadas.
 */
export function averageCpLoss(
  moves: PlyMove[],
  analyses: (MoveAnalysis | undefined)[],
  evals: (PositionEval | undefined)[],
  color: Color,
): number | null {
  const cp = (s: Score) => {
    if (s.kind === 'cp') return Math.max(-1000, Math.min(1000, s.v));
    if (s.v === 0) return s.mated === 'b' ? 1000 : -1000;
    return s.v > 0 ? 1000 : -1000;
  };
  let sum = 0;
  let n = 0;
  moves.forEach((m, i) => {
    const a = analyses[i];
    const b = evals[i];
    const af = evals[i + 1];
    if (!a || !b || !af || m.color !== color) return;
    if (a.classification === 'book' || a.classification === 'forced') return;
    const before = cp(b.white);
    const after = cp(af.white);
    const loss = a.isBest ? 0 : Math.max(0, color === 'w' ? before - after : after - before);
    sum += loss;
    n++;
  });
  return n >= 5 ? sum / n : null;
}

/** Jugadas que sí se juzgan (ni de libro ni forzadas) de un bando. */
export function judgedMoveCount(moves: PlyMove[], analyses: (MoveAnalysis | undefined)[], color: Color): number {
  return moves.reduce((n, m, i) => {
    const a = analyses[i];
    if (!a || m.color !== color) return n;
    if (a.classification === 'book' || a.classification === 'forced') return n;
    return n + 1;
  }, 0);
}

/** Estimación bruta: promedio de precisión y ACPL, sin ancla. */
export function rawPerformance(accuracy: number | null | undefined, acplCp?: number | null): number | null {
  const a = eloFromAccuracy(accuracy);
  if (a === null) return null;
  const c = eloFromCpLoss(acplCp);
  if (c === null) return a;
  return (a + c) / 2;
}

/**
 * Elo usable del PGN. Se descarta si no es un número positivo, si es ≥ 3000
 * (rating inicial falso de un BOT de Lichess) o si el jugador tiene título BOT/COMPUTER.
 */
export function usableElo(headers: Record<string, string> | undefined, color: Color): number | null {
  if (!headers) return null;
  const raw = headers[color === 'w' ? 'WhiteElo' : 'BlackElo'];
  const elo = raw != null && raw !== '' && raw !== '?' ? parseInt(String(raw), 10) : NaN;
  if (!Number.isFinite(elo) || elo <= 0 || elo >= 3000) return null;
  const title = String(headers[color === 'w' ? 'WhiteTitle' : 'BlackTitle'] ?? '')
    .trim()
    .toUpperCase();
  if (title === 'BOT' || title === 'COMPUTER') return null;
  return elo;
}

function scoreFor(result: string | undefined, color: Color): number | null {
  if (result === '1/2-1/2') return 0.5;
  if (result === '1-0') return color === 'w' ? 1 : 0;
  if (result === '0-1') return color === 'w' ? 0 : 1;
  return null;
}

const ANCHOR_SPAN = 400;
const ACC_POINT_ELO = 30;
const LOW_SAMPLE = 10;

function shrinkIfFew(elo: number, judged?: number | null): number {
  if (judged == null || judged >= LOW_SAMPLE || elo <= 1500) return elo;
  const w = judged / (judged + 12);
  return 1500 + (elo - 1500) * w;
}

/**
 * Desempeño estimado de un bando. Si se pasan los headers y la precisión del
 * rival, aplica el ancla del PGN (ver el comentario del principio).
 * Sin contexto, devuelve solo la estimación bruta (redondeada a 10).
 */
export function estimatedElo(
  accuracy: number | null | undefined,
  acplCp?: number | null,
  opts?: {
    color?: Color;
    headers?: Record<string, string>;
    myAccuracy?: number | null;
    oppAccuracy?: number | null;
    judgedMoves?: number | null;
  },
): number | null {
  const r = estimateSide(accuracy, acplCp, opts);
  return r ? r.elo : null;
}

export function estimateSide(
  accuracy: number | null | undefined,
  acplCp?: number | null,
  opts?: {
    color?: Color;
    headers?: Record<string, string>;
    myAccuracy?: number | null;
    oppAccuracy?: number | null;
    judgedMoves?: number | null;
  },
): PerformanceEstimate | null {
  let raw = rawPerformance(accuracy, acplCp);
  if (raw === null) return null;
  raw = shrinkIfFew(raw, opts?.judgedMoves);
  const color = opts?.color;
  const headers = opts?.headers;
  const myAnchor = color && headers ? usableElo(headers, color) : null;
  const oppAnchor = color && headers ? usableElo(headers, color === 'w' ? 'b' : 'w') : null;
  let elo = raw;
  let anchored = false;
  if (myAnchor != null && oppAnchor != null && color) {
    anchored = true;
    const myAcc = opts?.myAccuracy ?? accuracy;
    const oppAcc = opts?.oppAccuracy;
    const accAdj = myAcc != null && oppAcc != null ? ACC_POINT_ELO * (myAcc - oppAcc) : 0;
    const sc = scoreFor(headers!.Result, color);
    const resultAdj = sc != null ? 0.5 * (oppAnchor + 400 * (2 * sc - 1) - myAnchor) : 0;
    elo = myAnchor + resultAdj + accAdj;
    elo = Math.max(myAnchor - ANCHOR_SPAN, Math.min(myAnchor + ANCHOR_SPAN, elo));
  } else if (myAnchor != null) {
    anchored = true;
    elo = 0.5 * raw + 0.5 * myAnchor;
    elo = Math.max(myAnchor - ANCHOR_SPAN, Math.min(myAnchor + ANCHOR_SPAN, elo));
  }
  return {
    elo: round10(elo),
    lowConfidence: (opts?.judgedMoves ?? LOW_SAMPLE) < LOW_SAMPLE,
    anchored,
  };
}

/** Desempeño estimado de los dos bandos de una partida. */
export function estimateGameRatings(
  headers: Record<string, string>,
  accuracy: Record<Color, number | null>,
  acpl: Record<Color, number | null> = { w: null, b: null },
  judged: Record<Color, number | null> = { w: null, b: null },
): Record<Color, PerformanceEstimate | null> {
  const res: Record<Color, PerformanceEstimate | null> = { w: null, b: null };
  for (const c of ['w', 'b'] as Color[]) {
    res[c] = estimateSide(accuracy[c], acpl[c], {
      color: c,
      headers,
      myAccuracy: accuracy[c],
      oppAccuracy: accuracy[c === 'w' ? 'b' : 'w'],
      judgedMoves: judged[c],
    });
  }
  return res;
}

/* =====================================================================
 * Consejos de entrenamiento
 * ===================================================================== */

export type TipTag = 'pawnEndgame' | 'rook' | 'kingSafety' | 'tactics' | 'phase';
export type Phase = 'opening' | 'middlegame' | 'endgame';

export const TIP_INFO: Record<TipTag, { icon: string; short: string }> = {
  pawnEndgame: { icon: '♟️', short: 'Finales de peones' },
  rook: { icon: '🏰', short: 'Actividad de la torre' },
  kingSafety: { icon: '👑', short: 'Seguridad del rey' },
  tactics: { icon: '⚠️', short: 'Piezas colgadas y tácticas' },
  phase: { icon: '📊', short: 'Errores por fase' },
};

export interface TipLink {
  label: string;
  url: string;
}

/** Trozo de texto o jugada clicable (ply 1..N) */
export type TipPart =
  | { text: string }
  | { ply: number; label: string; color: Color }
  /** jugada sugerida por el motor (no está en la partida): se muestra con la notación elegida */
  | { san: string; prefix: string; color: Color };

export interface CoachTip {
  tag: TipTag;
  title: string;
  parts: TipPart[];
  plies: number[];
  links: TipLink[];
}

const LINKS = {
  practice: { label: 'Práctica de finales de Lichess', url: 'https://lichess.org/practice' },
  pawnEndgame: { label: 'Puzzles de finales de peones', url: 'https://lichess.org/training/pawnEndgame' },
  rookEndgame: { label: 'Puzzles de finales de torres', url: 'https://lichess.org/training/rookEndgame' },
  endgame: { label: 'Puzzles de finales', url: 'https://lichess.org/training/endgame' },
  hanging: { label: 'Puzzles de piezas colgadas', url: 'https://lichess.org/training/hangingPiece' },
  kingsideAttack: { label: 'Puzzles de ataque al rey', url: 'https://lichess.org/training/kingsideAttack' },
  exposedKing: { label: 'Puzzles de rey expuesto', url: 'https://lichess.org/training/exposedKing' },
  opening: { label: 'Puzzles de apertura', url: 'https://lichess.org/training/opening' },
  middlegame: { label: 'Puzzles de medio juego', url: 'https://lichess.org/training/middlegame' },
};

const other = (c: Color): Color => (c === 'w' ? 'b' : 'w');
const SUFFIX: Record<string, string> = { blunder: '??', mistake: '?', inaccuracy: '?!' };

/** "46.Rc5" / "46...Rc5" + símbolo de la clasificación (? ??) */
export function moveLabel(game: ParsedGame, ply: number, an?: MoveAnalysis, withSuffix = true): string {
  const m = game.moves[ply - 1];
  const n = parseInt(m.fenBefore.split(' ')[5] || '1', 10);
  const suf = withSuffix && an && an.classification !== 'book' ? SUFFIX[an.classification] ?? '' : '';
  return `${n}${m.color === 'w' ? '.' : '...'}${m.san}${suf}`;
}

function isBad(an: MoveAnalysis | undefined): boolean {
  return !!an && (an.classification === 'mistake' || an.classification === 'blunder');
}

/** Piezas que no son rey ni peón (ambos bandos) */
function nonPawnPieces(fen: string): number {
  return (fen.split(' ')[0].match(/[qrbnQRBN]/g) || []).length;
}
function hasQueens(fen: string): boolean {
  return /[qQ]/.test(fen.split(' ')[0]);
}
function isPawnEnding(fen: string): boolean {
  return nonPawnPieces(fen) === 0;
}

/**
 * Fase (parecido al divisor de Lichess): final si quedan ≤ 4 piezas (sin reyes ni peones), o ≤ 6 sin damas
 * (p. ej. final de torres). Si no, apertura hasta la jugada 12 y después medio juego.
 */
export function phaseOf(fen: string, moveNumber: number): Phase {
  const n = nonPawnPieces(fen);
  if (n <= 4 || (n <= 6 && !hasQueens(fen))) return 'endgame';
  if (moveNumber <= 12) return 'opening';
  return 'middlegame';
}

const PHASE_NAME: Record<Phase, string> = { opening: 'la apertura', middlegame: 'el medio juego', endgame: 'el final' };

function expandBoard(fen: string): string[] {
  return fen
    .split(' ')[0]
    .split('/')
    .map((r) => r.replace(/\d/g, (d) => '.'.repeat(+d)));
}

/** Archivos (a–h) sin peones de `color` */
function filesWithoutPawns(fen: string, color: Color): Set<number> {
  const rows = expandBoard(fen);
  const pawn = color === 'w' ? 'P' : 'p';
  const res = new Set<number>();
  for (let f = 0; f < 8; f++) {
    let has = false;
    for (let r = 0; r < 8; r++) if (rows[r][f] === pawn) has = true;
    if (!has) res.add(f);
  }
  return res;
}

/** ¿Hay una torre de `color` en la fila `rank` (1..8)? */
function rookOnRank(fen: string, color: Color, rank: number): boolean {
  const rows = expandBoard(fen);
  return rows[8 - rank].includes(color === 'w' ? 'R' : 'r');
}

const VAL: Record<string, number> = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };

/** Casillas ocupadas por piezas de `victim` (no peones) que `attacker` puede capturar ganando material */
function hangingPieces(fen: string, victim: Color, alreadyCaptured = 0): { square: string; piece: string; gain: number }[] {
  const p = fen.split(' ');
  p[1] = other(victim); // que mueva el atacante
  p[3] = '-';
  let c: Chess;
  try {
    c = new Chess(p.join(' '));
  } catch {
    return [];
  }
  const out: { square: string; piece: string; gain: number }[] = [];
  const seen = new Set<string>();
  for (const m of c.moves({ verbose: true })) {
    if (!m.captured || m.captured === 'p' || seen.has(m.to)) continue;
    const target = c.get(m.to as Square);
    if (!target || target.color !== victim) continue;
    c.move(m);
    const defended = c.isAttacked(m.to as Square, victim);
    c.undo();
    if (m.piece === 'k' && defended) continue;
    const gain = VAL[m.captured] - (defended ? VAL[m.piece] : 0);
    // lo que la propia jugada acababa de capturar compensa (un cambio de piezas no es una pieza colgada)
    if (gain - alreadyCaptured >= 2) {
      seen.add(m.to);
      out.push({ square: m.to, piece: m.captured, gain });
    }
  }
  return out;
}

function givesCheck(fen: string, uci: string | undefined): boolean {
  if (!uci) return false;
  try {
    const c = new Chess(fen);
    const m = c.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
    return m.san.includes('+') || m.san.includes('#');
  } catch {
    return false;
  }
}

function sanOfUci(fen: string, uci: string | undefined): string | undefined {
  if (!uci) return undefined;
  try {
    const c = new Chess(fen);
    return c.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] }).san;
  } catch {
    return undefined;
  }
}

const PIECE_ES: Record<string, string> = { q: 'la dama', r: 'la torre', b: 'el alfil', n: 'el caballo', p: 'el peón' };

/**
 * Consejos de entrenamiento para un bando, a partir del análisis del motor.
 * Solo cuenta como error lo que dice la evaluación (Error / Error grave);
 * las jugadas de libro, y salirse del libro, no se marcan como error.
 */
export function trainingTips(
  game: ParsedGame,
  analyses: (MoveAnalysis | undefined)[],
  evals: (PositionEval | undefined)[],
  color: Color,
): CoachTip[] {
  const tips: CoachTip[] = [];
  const moves = game.moves;
  const N = moves.length;
  const complete = evals.length >= N + 1 && evals.slice(0, N + 1).every(Boolean);
  if (!complete) return tips;

  // jugadas propias con su símbolo (? ??); jugadas del rival sin símbolo
  const mv = (ply: number): TipPart => ({
    ply,
    label: moveLabel(game, ply, analyses[ply - 1], moves[ply - 1].color === color),
    color: moves[ply - 1].color,
  });
  const bestOf = (ply: number) => {
    const a = analyses[ply - 1];
    return a && !a.isBest ? a.bestSan : undefined;
  };
  const winBeforeFor = (ply: number, c: Color) => winFor(evals[ply - 1]!.white, c);
  const winAfterFor = (ply: number, c: Color) => winFor(evals[ply]!.white, c);

  const myPlies: number[] = [];
  moves.forEach((m, i) => {
    if (m.color === color) myPlies.push(i + 1);
  });
  const badPlies = myPlies.filter((p) => isBad(analyses[p - 1]));
  const used = new Set<number>();

  /* ---------- 1. Final de reyes y peones ---------- */
  {
    const cands: { ply: number; traded: boolean; tradedPly?: number }[] = [];
    for (const p of badPlies) {
      const m = moves[p - 1];
      if (isPawnEnding(m.fenBefore)) {
        // si el rival ya tenía ventaja antes de la jugada, el fallo no decidió el final: no lo contamos aquí
        const wb = winBeforeFor(p, color);
        if (wb < 40) continue;
        // sigue contando si la ventaja se perdió, o si es un error grave
        const wa = winAfterFor(p, color);
        // y solo si después de la jugada ya no estás claramente mejor (si sigues ganando, el fallo no cambió el final)
        if (wa < 55 && wb - wa >= 15) cands.push({ ply: p, traded: false });
        continue;
      }
      // cambio que deja solo reyes y peones: la jugada captura la última pieza, o el rival la cambia en la siguiente
      if (isPawnEnding(m.fenAfter)) {
        cands.push({ ply: p, traded: true });
        continue;
      }
      const next = moves[p];
      if (next && next.captured && isPawnEnding(next.fenAfter) && nonPawnPieces(m.fenAfter) <= 2) {
        // ¿se cambió la pieza que movió? (captura en su casilla de destino)
        const tradedPiece = next.to === m.to;
        if (tradedPiece) cands.push({ ply: p, traded: true, tradedPly: p + 1 });
      }
    }
    if (cands.length) {
      cands.sort((a, b) => (analyses[b.ply - 1]!.loss ?? 0) - (analyses[a.ply - 1]!.loss ?? 0));
      const main = cands[0];
      const parts: TipPart[] = [];
      const p = main.ply;
      const wb = winBeforeFor(p, color);
      const wa = winAfterFor(p, color);
      const best = bestOf(p);
      if (main.traded) {
        parts.push({ text: 'Con ' }, mv(p));
        if (main.tradedPly) parts.push({ text: ' (y el cambio ' }, mv(main.tradedPly), { text: ')' });
        parts.push({ text: ' se llegó a un final de solo reyes y peones' });
      } else {
        // ¿cómo se llegó al final de peones? Buscar hacia atrás el cambio de las últimas piezas
        let entry: number | null = null;
        for (let q = p; q >= 2 && p - q <= 8; q--) {
          if (!isPawnEnding(moves[q - 1].fenBefore)) {
            if (isPawnEnding(moves[q - 1].fenAfter)) entry = q;
            break;
          }
        }
        // el cambio pudo empezar una o dos jugadas antes (ofrecer el cambio, el rival captura, tú capturas)
        let first: number | null = null;
        if (entry) {
          first = entry;
          for (let k = 1; k <= 2 && entry - k >= 1; k++) {
            const a = moves[entry - k - 1];
            const b = moves[entry - k];
            if (a && b && a.to === b.to && (a.captured || b.captured || k === 2)) first = entry - k;
            else break;
          }
          if (first === entry) first = null;
        }
        if (entry && first) {
          parts.push({ text: 'Llegaste a un final de solo reyes y peones tras el cambio ' });
          for (let q = first; q <= entry; q++) {
            if (q > first) parts.push({ text: ' ' });
            parts.push(mv(q));
          }
          const wEntry = winAfterFor(entry, color);
          if (wEntry >= 70) parts.push({ text: ', que todavía estaba ganado para ti' });
          parts.push({ text: '. Luego, ' }, mv(p));
        } else if (entry) {
          parts.push({ text: 'Llegaste a un final de solo reyes y peones con ' }, mv(entry), { text: '. Luego, ' }, mv(p));
        } else {
          parts.push({ text: 'En el final de solo reyes y peones, ' }, mv(p));
        }
      }
      if (wb >= 70 && wa <= 40) parts.push({ text: ' cambió una posición ganadora por una perdida' });
      else parts.push({ text: ' empeoró mucho la posición' });
      parts.push({ text: '. ' });
      if (best) {
        parts.push({ text: 'La mejor era ' }, { san: best, prefix: labelNumber(game, p), color: moves[p - 1].color }, { text: '. ' });
      }
      const others = cands.slice(1).map((c) => c.ply);
      if (others.length) {
        parts.push({ text: 'También fallaste aquí: ' });
        others.forEach((o, i) => {
          if (i) parts.push({ text: ', ' });
          parts.push(mv(o));
        });
        parts.push({ text: '. ' });
      }
      parts.push({
        text: main.traded
          ? 'Consejo: cuenta el final de peones antes de cambiar. Mira qué rey llega antes a los peones, quién tiene la oposición y qué peón pasado puede avanzar.'
          : 'Consejo: cuenta el final de peones antes de mover el rey o cambiar. Mira qué rey llega antes a los peones, quién tiene la oposición y qué peón pasado puede avanzar.',
      });
      cands.forEach((c) => used.add(c.ply));
      tips.push({
        tag: 'pawnEndgame',
        title: main.traded ? 'Cuenta el final de peones antes de cambiar' : 'Cuenta el final de peones',
        parts,
        plies: cands.map((c) => c.ply),
        links: [LINKS.practice, LINKS.pawnEndgame],
      });
    }
  }

  /* ---------- 2. Torres: torre rival en tu 2ª fila / torre pasiva ---------- */
  {
    const secondRank = color === 'w' ? 2 : 7;
    const opp = other(color);
    // tramos en los que la torre rival está en tu segunda fila
    const spans: { start: number; end: number }[] = [];
    let cur: { start: number; end: number } | null = null;
    for (let ply = 1; ply <= N; ply++) {
      const fen = moves[ply - 1].fenAfter;
      const invaded = moves[ply - 1].color === opp && rookOnRank(fen, opp, secondRank);
      if (invaded) {
        if (!cur) cur = { start: ply, end: ply };
        else cur.end = ply;
      } else if (cur && moves[ply - 1].color === opp) {
        spans.push(cur);
        cur = null;
      } else if (cur) {
        cur.end = ply; // jugada propia: la torre sigue ahí
      }
    }
    if (cur) spans.push(cur);
    for (const s of spans) while (s.end > s.start && moves[s.end - 1].color !== opp) s.end--;
    const long = spans.filter((s) => s.end - s.start >= 3).sort((a, b) => b.end - b.start - (a.end - a.start))[0];

    // torre pasiva: mueves la torre y es error, y el motor prefería otra jugada de torre más activa (más adelantada)
    const passive: number[] = [];
    for (const p of badPlies) {
      if (used.has(p)) continue;
      const m = moves[p - 1];
      if (m.piece !== 'r') continue;
      const bestUci = analyses[p - 1]!.bestUci;
      const before = new Chess(m.fenBefore);
      const bestPiece = bestUci ? before.get(bestUci.slice(0, 2) as Square) : undefined;
      if (!bestPiece || bestPiece.type !== 'r') continue;
      const adv = (sq: string) => (color === 'w' ? +sq[1] : 9 - +sq[1]);
      if (adv(bestUci!.slice(2, 4)) > adv(m.to)) passive.push(p);
    }

    if (long || passive.length) {
      const parts: TipPart[] = [];
      const plies: number[] = [];
      if (long) {
        const rankName = color === 'w' ? 'segunda' : 'séptima';
        parts.push({ text: `La torre rival entró en tu ${rankName} fila con ` }, mv(long.start));
        if (long.end > long.start) parts.push({ text: ` y siguió en tu ${rankName} fila hasta ` }, mv(long.end));
        parts.push({ text: '. ' });
        plies.push(long.start);
      }
      if (passive.length) {
        parts.push({ text: long ? 'Además, con ' : 'Con ' });
        passive.slice(0, 2).forEach((p, i) => {
          if (i) parts.push({ text: ' y ' });
          parts.push(mv(p));
        });
        const b = bestOf(passive[0]);
        parts.push({ text: ' tu torre quedó pasiva' });
        if (b) parts.push({ text: '; era mejor ' }, { san: b, prefix: labelNumber(game, passive[0]), color: moves[passive[0] - 1].color }, { text: ', más activa' });
        parts.push({ text: '. ' });
        passive.forEach((p) => {
          plies.push(p);
          used.add(p);
        });
      }
      parts.push({
        text: 'Consejo: en los finales, una torre activa vale casi un peón. Pon tu torre a atacar peones (mejor detrás de los peones pasados) en vez de usarla para defender.',
      });
      tips.push({
        tag: 'rook',
        title: long ? `No dejes que la torre rival entre en tu ${color === 'w' ? 'segunda' : 'séptima'} fila` : 'Activa tu torre en los finales',
        parts,
        plies,
        links: [LINKS.rookEndgame, LINKS.endgame],
      });
    }
  }

  /* ---------- 3. Seguridad del rey ---------- */
  {
    const parts: TipPart[] = [];
    const plies: number[] = [];
    const opp = other(color);
    // a) enroque largo y columnas del flanco de dama abiertas o semiabiertas, seguido de jaques
    const castlePly = myPlies.find((p) => moves[p - 1].san.startsWith('O-O-O'));
    let castleIssue = false;
    if (castlePly) {
      const qsFiles = [0, 1, 2, 3]; // a–d
      let openPly: number | null = null;
      let openFile = '';
      for (let ply = castlePly; ply <= Math.min(N, castlePly + 16); ply++) {
        const fen = ply === castlePly ? moves[ply - 1].fenAfter : moves[ply - 1].fenAfter;
        const noMine = filesWithoutPawns(fen, color);
        const f = qsFiles.find((x) => noMine.has(x));
        if (f !== undefined) {
          openPly = ply;
          openFile = 'abcd'[f];
          break;
        }
      }
      const checks: number[] = [];
      for (let ply = castlePly + 1; ply <= Math.min(N, castlePly + 24); ply++) {
        const m = moves[ply - 1];
        if (m.color === opp && /[+#]/.test(m.san)) checks.push(ply);
      }
      if (openPly !== null && checks.length) {
        castleIssue = true;
        parts.push({ text: 'Enrocaste largo con ' }, mv(castlePly));
        const castleAn = analyses[castlePly - 1];
        if (castleAn && castleAn.classification === 'inaccuracy') parts.push({ text: ' (una pequeña imprecisión)' });
        parts.push({ text: '. ' });
        if (openPly === castlePly) parts.push({ text: `La columna ${openFile} ya estaba abierta o semiabierta hacia tu rey` });
        else parts.push({ text: `Después se abrió la columna ${openFile} hacia tu rey (desde ` }, mv(openPly), { text: ')' });
        parts.push({ text: ', y el rival te dio jaque con ' }, mv(checks[0]));
        if (checks.length > 1) parts.push({ text: ' y ' }, mv(checks[1]));
        parts.push({ text: '. ' });
        plies.push(castlePly);
      }
    }
    // b) errores tras los que el rival tenía un jaque fuerte (mejor jugada del motor = jaque)
    const missedChecks: number[] = [];
    for (const p of badPlies) {
      if (used.has(p) || p >= N) continue;
      const after = evals[p]!;
      const bestReply = after.lines[0]?.pv[0];
      if (bestReply && givesCheck(moves[p - 1].fenAfter, bestReply)) missedChecks.push(p);
    }
    if (missedChecks.length) {
      parts.push({ text: castleIssue ? 'Además, tras ' : 'Tras ' });
      missedChecks.slice(0, 3).forEach((p, i) => {
        if (i) parts.push({ text: ', ' });
        parts.push(mv(p));
      });
      const reply = sanOfUci(moves[missedChecks[0] - 1].fenAfter, evals[missedChecks[0]]!.lines[0]?.pv[0]);
      parts.push({
        text: ` el rival tenía un jaque fuerte${reply ? ` (${reply})` : ''}. Antes de mover, revisa los jaques que te puede dar el rival. `,
      });
      missedChecks.forEach((p) => plies.push(p));
    }
    if (parts.length) {
      parts.push({
        text: castleIssue
          ? 'Consejo: antes de enrocar largo, revisa qué columnas pueden abrirse hacia tu rey. Y en cada jugada, mira primero los jaques del rival.'
          : 'Consejo: antes de cada jugada, mira primero los jaques, capturas y amenazas del rival.',
      });
      tips.push({
        tag: 'kingSafety',
        title: castleIssue ? 'Cuidado con el rey tras el enroque largo' : 'Ojo con los jaques del rival',
        parts,
        plies,
        links: [LINKS.kingsideAttack, LINKS.exposedKing],
      });
    }
  }

  /* ---------- 4. Piezas colgadas / tácticas no vistas ---------- */
  {
    const rest = badPlies.filter((p) => !used.has(p));
    if (rest.length) {
      rest.sort((a, b) => analyses[b - 1]!.loss - analyses[a - 1]!.loss);
      const top = rest.slice(0, 3).sort((a, b) => a - b);
      const parts: TipPart[] = [];
      const hanging: string[] = [];
      top.forEach((p, i) => {
        if (i) parts.push({ text: '; ' });
        parts.push(mv(p));
        const m = moves[p - 1];
        const best = bestOf(p);
        const hung = hangingPieces(m.fenAfter, color, m.captured ? VAL[m.captured] : 0);
        if (hung.length) {
          hanging.push(p + '');
          parts.push({ text: ` dejó ${PIECE_ES[hung[0].piece]} en ${hung[0].square} al alcance del rival` });
        }
        if (best) parts.push({ text: hung.length ? '; era mejor ' : ': era mejor ' }, { san: best, prefix: labelNumber(game, p), color: moves[p - 1].color });
      });
      parts.push({ text: '. ' });
      parts.push({
        text: 'Consejo: antes de soltar la pieza, pregúntate «¿qué puede capturar o atacar mi rival ahora?». Mira jaques, capturas y amenazas, tuyas y del rival.',
      });
      tips.push({
        tag: 'tactics',
        title: hanging.length ? 'Piezas colgadas y tácticas que se escaparon' : 'Errores y tácticas que se escaparon',
        parts,
        plies: top,
        links: [LINKS.hanging],
      });
    }
  }

  /* ---------- 5. Errores por fase ---------- */
  {
    const count: Record<Phase, number> = { opening: 0, middlegame: 0, endgame: 0 };
    for (const p of badPlies) {
      const m = moves[p - 1];
      count[phaseOf(m.fenBefore, parseInt(m.fenBefore.split(' ')[5] || '1', 10))]++;
    }
    const totalBad = badPlies.length;
    const parts: TipPart[] = [];
    if (totalBad === 0) {
      parts.push({ text: '¡Muy bien! No tuviste errores ni errores graves en esta partida. 👏' });
    } else {
      parts.push({
        text: `Errores y errores graves: apertura ${count.opening} · medio juego ${count.middlegame} · final ${count.endgame}. `,
      });
      const worst = (Object.keys(count) as Phase[]).sort((a, b) => count[b] - count[a])[0];
      if (count[worst] > 0) parts.push({ text: `La mayoría llegaron en ${PHASE_NAME[worst]}. ` });
      parts.push({ text: 'Consejo: dedica tus próximos entrenamientos a esa fase.' });
    }
    const worst = (Object.keys(count) as Phase[]).sort((a, b) => count[b] - count[a])[0];
    const links = totalBad === 0 ? [] : [worst === 'opening' ? LINKS.opening : worst === 'middlegame' ? LINKS.middlegame : LINKS.endgame];
    tips.push({ tag: 'phase', title: '¿En qué fase fallas más?', parts, plies: [], links });
  }

  return tips;
}

/** "46." o "46..." para poner delante de una jugada sugerida del mismo bando */
function labelNumber(game: ParsedGame, ply: number): string {
  const m = game.moves[ply - 1];
  const n = parseInt(m.fenBefore.split(' ')[5] || '1', 10);
  return `${n}${m.color === 'w' ? '.' : '...'}`;
}

/** Etiquetas de debilidad detectadas (para el resumen de varias partidas) */
export function weaknessTags(tips: CoachTip[]): TipTag[] {
  return tips.filter((t) => t.tag !== 'phase' || t.plies.length > 0).map((t) => t.tag).filter((t, i, a) => a.indexOf(t) === i);
}
