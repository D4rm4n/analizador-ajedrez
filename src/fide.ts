import type { Color } from './types';

/* =====================================================================
 * Desempeño FIDE (Rp)
 * =====================================================================
 *
 * Fórmula oficial: Rp = Ra + dp
 *   Ra = Elo del rival (o promedio de Elos de los rivales, en un conjunto)
 *   dp = diferencia de la tabla 8.1.1 del Reglamento de Ratings de la FIDE
 *        (la misma que la tabla 1.4.9 / antigua 1.48 del Reglamento de Títulos)
 *
 * El porcentaje de puntos se redondea al entero más cercano; el 0,5 % se
 * redondea hacia arriba. Con una sola partida: 1 → dp +800, ½ → 0, 0 → −800.
 */

/** dp para p = 0,00 … 0,50 (porcentaje 0…50). Para p > 50 se usa −dp(1−p). */
const FIDE_DP_LOW: readonly number[] = [
  -800, -677, -589, -538, -501, -470, -444, -422, -401, -383, // 0–9 %
  -366, -351, -336, -322, -309, -296, -284, -273, -262, -251, // 10–19
  -240, -230, -220, -211, -202, -193, -184, -175, -166, -158, // 20–29
  -149, -141, -133, -125, -117, -110, -102, -95, -87, -80, // 30–39
  -72, -65, -57, -50, -43, -36, -29, -21, -14, -7, // 40–49
  0, // 50
];

/** dp según la fracción de puntos (0…1), tabla oficial FIDE. */
export function fideDp(p: number): number {
  const pct = Math.max(0, Math.min(100, Math.round(p * 100)));
  return pct <= 50 ? FIDE_DP_LOW[pct] : -FIDE_DP_LOW[100 - pct];
}

/**
 * Desempeño FIDE: Rp = Ra + dp(puntos / partidas).
 * Ra es el Elo del rival, o el promedio de los rivales. null si faltan datos.
 */
export function fidePerformance(opponentElo: number, points: number, games = 1): number | null {
  if (!Number.isFinite(opponentElo) || games <= 0 || !Number.isFinite(points)) return null;
  if (points < 0 || points > games) return null;
  const ra = Math.round(opponentElo); // 0,5 hacia arriba (Math.round)
  return ra + fideDp(points / games);
}

/** Puntos de un bando según el resultado del PGN (1, ½ o 0). null si no hay resultado. */
export function scoreFromResult(result: string | undefined, color: Color): number | null {
  if (result === '1/2-1/2') return 0.5;
  if (result === '1-0') return color === 'w' ? 1 : 0;
  if (result === '0-1') return color === 'w' ? 0 : 1;
  return null;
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

/** Interpreta el Elo que escribió el usuario en el cuadrito. */
export function parseEloInput(text: string): number | null {
  const t = text.trim();
  if (!t) return null;
  const n = Number(t.replace(',', '.'));
  if (!Number.isFinite(n) || n <= 0 || n >= 3000) return null;
  return Math.round(n);
}

export interface SeriesGame {
  opponentElo?: number;
  result: 'win' | 'loss' | 'draw' | 'other';
}

export interface SeriesPerformance {
  rp: number;
  n: number;
  ra: number;
  points: number;
  dp: number;
}

function usableOpponentElo(elo?: number): number | null {
  if (elo == null || !Number.isFinite(elo) || elo <= 0 || elo >= 3000) return null;
  return elo;
}

const SCORE: Record<SeriesGame['result'], number | null> = { win: 1, draw: 0.5, loss: 0, other: null };

/** Desempeño FIDE de un conjunto de partidas: promedio de Elos de rivales + dp(porcentaje). */
export function fidePerformanceFromSeries(games: SeriesGame[]): SeriesPerformance | null {
  let sumRa = 0;
  let points = 0;
  let n = 0;
  for (const g of games) {
    const ra = usableOpponentElo(g.opponentElo);
    const s = SCORE[g.result];
    if (ra == null || s == null) continue;
    sumRa += ra;
    points += s;
    n++;
  }
  if (n === 0) return null;
  const ra = Math.round(sumRa / n);
  const dp = fideDp(points / n);
  return { rp: ra + dp, n, ra, points, dp };
}

/* =====================================================================
 * Nivel en esta partida (una sola partida)
 * =====================================================================
 *
 * El desempeño FIDE de una partida (Rp = Elo del rival + dp) en unas tablas
 * le da a cada uno el Elo del otro, aunque hayan jugado con una precisión
 * parecida. Aquí el «nivel» se calcula así:
 *
 *   1) base = promedio de los Elos usables (los del cuadrito, ya filtrados:
 *      no BOT ni ≥ 3000). Si solo hay uno, se usa ese. Si no hay ninguno,
 *      se usa el promedio de una tabla conservadora de precisión → Elo
 *      (una sola partida: 55 % ≈ 1000, 88 % ≈ 1850).
 *   2) nivel = base + K · (precisión propia − precisión del rival),
 *      con K = 18 Elo por cada punto de precisión.
 *   3) El resultado se limita a ±400 de la base, para que un desliz o un
 *      tramo fácil no dispare el número.
 *   4) Si hay menos de 10 jugadas no triviales (ni de libro ni forzadas)
 *      en algún bando, el ajuste se reduce (se acerca a la base) y se
 *      marca como de baja confianza («poca muestra»).
 *
 * No se usa el resultado (1-0 / tablas / 0-1): la idea es que unas tablas
 * con la misma precisión den un nivel parecido para los dos, cerca del
 * promedio de sus Elos.
 */

/** Elo por punto de diferencia de precisión. */
const ACC_K = 18;
/** Máximo alejamiento de la base. */
const LEVEL_SPAN = 400;
const LOW_SAMPLE = 10;

/**
 * Tabla conservadora precisión → Elo para UNA partida.
 * Una precisión alta en una partida tranquila no implica un Elo de maestro:
 * 88 % ≈ 1850, 55 % ≈ 1000.
 */
const ACC_LADDER: [number, number][] = [
  [0, 200],
  [40, 500],
  [50, 800],
  [55, 1000],
  [60, 1150],
  [70, 1400],
  [75, 1550],
  [80, 1650],
  [84, 1750],
  [88, 1850],
  [90, 2000],
  [95, 2300],
  [100, 2500],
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

/** Elo aproximado según la precisión de una sola partida (tabla conservadora). */
export function eloFromAccuracy(accuracy: number): number {
  return interpolate(ACC_LADDER, Math.max(0, Math.min(100, accuracy)));
}

export interface GameLevel {
  level: number;
  base: number;
  lowConfidence: boolean;
}

/**
 * Nivel de cada bando en esta partida: promedio de Elos ajustado por la
 * diferencia de precisión. null en un bando si aún no hay precisión.
 */
export function gameLevels(opts: {
  eloW: number | null;
  eloB: number | null;
  accW: number | null;
  accB: number | null;
  judgedW?: number | null;
  judgedB?: number | null;
}): Record<Color, GameLevel | null> {
  const accs = [opts.accW, opts.accB].filter((a): a is number => a != null && !Number.isNaN(a));
  const elos = [opts.eloW, opts.eloB].filter((e): e is number => e != null);
  let base: number | null = null;
  if (elos.length) base = elos.reduce((s, e) => s + e, 0) / elos.length;
  else if (accs.length) base = accs.reduce((s, a) => s + eloFromAccuracy(a), 0) / accs.length;
  if (base == null) return { w: null, b: null };

  const judged = [opts.judgedW, opts.judgedB].filter((n): n is number => n != null);
  const few = judged.some((n) => n < LOW_SAMPLE);
  // con poca muestra el ajuste se acerca a la base
  const sample = judged.length ? Math.min(...judged) : LOW_SAMPLE;
  const shrink = few ? sample / (sample + 8) : 1;

  const levelOf = (mine: number | null, opp: number | null): GameLevel | null => {
    if (mine == null) return null;
    const delta = opp != null ? mine - opp : 0;
    const raw = base! + ACC_K * delta * shrink;
    const capped = Math.max(base! - LEVEL_SPAN, Math.min(base! + LEVEL_SPAN, raw));
    return { level: Math.round(capped), base: Math.round(base!), lowConfidence: few };
  };

  return {
    w: levelOf(opts.accW, opts.accB),
    b: levelOf(opts.accB, opts.accW),
  };
}
