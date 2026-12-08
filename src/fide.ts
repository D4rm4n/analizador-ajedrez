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
