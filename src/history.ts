import { fidePerformanceFromSeries, scoreFromResult, type SeriesPerformance } from './fide';
import type { Color, ParsedGame } from './types';

/* =====================================================================
 * Historial de nivel por ritmo
 *
 * Cada partida analizada se guarda en el navegador (localStorage).
 * El ritmo se clasifica con los cortes de Lichess sobre el tiempo estimado
 *   estimado = base + 40 × incremento  (en segundos)
 *   < 180 → Bala,  < 480 → Blitz,  < 1500 → Rápidas,  ≥ 1500 → Clásicas.
 * Sin reloj, «-» o por correspondencia → Correspondencia/sin reloj.
 * Si no hay cabecera TimeControl (o es «?»), el ritmo queda
 * «Sin clasificar» hasta que el usuario lo elija.
 * ===================================================================== */

export type Pace = 'bullet' | 'blitz' | 'rapid' | 'classical' | 'correspondence' | 'unclassified';

export const PACE_LABELS: Record<Pace, string> = {
  bullet: 'Bala',
  blitz: 'Blitz',
  rapid: 'Rápidas',
  classical: 'Clásicas',
  correspondence: 'Correspondencia/sin reloj',
  unclassified: 'Sin clasificar',
};

export const PACE_ORDER: Pace[] = ['bullet', 'blitz', 'rapid', 'classical', 'correspondence', 'unclassified'];

export type Confidence = 'baja' | 'media' | 'alta';

export interface TimeControlInfo {
  pace: Pace;
  /** true si se pudo leer de la cabecera TimeControl (no hace falta preguntar). */
  fromHeader: boolean;
  estimated?: number;
  raw?: string;
}

export interface LevelRecord {
  id: string;
  moveHash: string;
  at: number;
  date: string;
  white: string;
  black: string;
  eloW: number | null;
  eloB: number | null;
  result: string;
  accW: number | null;
  accB: number | null;
  levelW: number | null;
  levelB: number | null;
  userColor: Color | null;
  pace: Pace;
}

export interface PaceSummary {
  pace: Pace;
  label: string;
  /** Partidas con bando del usuario y nivel. */
  n: number;
  total: number;
  averageLevel: number | null;
  fide: SeriesPerformance | null;
  confidence: Confidence;
  /** Últimas hasta 15 partidas usables, de más antigua a más reciente. */
  trend: number[];
  games: LevelRecord[];
}

const KEY = 'aa.levelHistory';
const MAX = 500;
const EVENT = 'aa-level-history';

export function classifyTimeControl(raw?: string | null): TimeControlInfo {
  const s = (raw ?? '').trim();
  if (!s || s === '?') return { pace: 'unclassified', fromHeader: false, raw: s || undefined };
  if (s === '-' || /^(unlimited|none)$/i.test(s) || /correspond/i.test(s)) {
    return { pace: 'correspondence', fromHeader: true, raw: s };
  }

  const perMove = /^(\d+)\s*\/\s*(\d+)$/.exec(s);
  if (perMove) {
    const moves = parseInt(perMove[1], 10);
    const secs = parseInt(perMove[2], 10);
    if (moves <= 10 && secs >= 3600) return { pace: 'correspondence', fromHeader: true, raw: s };
    return { ...paceFromEstimated(secs), fromHeader: true, raw: s };
  }

  const multi = /^(\d+)\s*\/\s*(\d+)(?::[^\+]*)?(?:\+(\d+))?$/.exec(s);
  if (multi) {
    const moves = parseInt(multi[1], 10);
    const secs = parseInt(multi[2], 10);
    const inc = multi[3] ? parseInt(multi[3], 10) : 0;
    if (moves <= 10 && secs >= 3600) return { pace: 'correspondence', fromHeader: true, raw: s };
    const estimated = secs + 40 * inc;
    return { ...paceFromEstimated(estimated), fromHeader: true, raw: s };
  }

  const clock = /^(\d+(?:\.\d+)?)\s*(?:\+\s*(\d+(?:\.\d+)?))?(?:\/\d+)?$/.exec(s);
  if (clock) {
    const base = parseFloat(clock[1]);
    const inc = clock[2] ? parseFloat(clock[2]) : 0;
    const estimated = base + 40 * inc;
    return { ...paceFromEstimated(estimated), fromHeader: true, raw: s };
  }

  return { pace: 'unclassified', fromHeader: false, raw: s };
}

function paceFromEstimated(estimated: number): { pace: Pace; estimated: number } {
  if (!Number.isFinite(estimated) || estimated < 0) return { pace: 'unclassified', estimated };
  if (estimated < 180) return { pace: 'bullet', estimated };
  if (estimated < 480) return { pace: 'blitz', estimated };
  if (estimated < 1500) return { pace: 'rapid', estimated };
  return { pace: 'classical', estimated };
}

function normName(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[_-]+/g, ' ')
    .replace(/[^\w\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** ¿Este nombre es de Alejandro? (LorDarman, Chesster9212 o Restrepo, Alejandro) */
export function isMyName(name?: string | null): boolean {
  const n = normName(name ?? '');
  if (!n) return false;
  if (n === 'lordarman' || n === 'chesster9212') return true;
  return n === 'restrepo alejandro' || n === 'alejandro restrepo';
}

/** Bando de Alejandro según los nombres del PGN, o null si no coincide ninguno. */
export function detectUserColor(headers?: Record<string, string> | null): Color | null {
  if (!headers) return null;
  const w = isMyName(headers.White);
  const b = isMyName(headers.Black);
  if (w && !b) return 'w';
  if (b && !w) return 'b';
  return null;
}

/** Hash estable de las jugadas (y del FEN inicial si no es la posición estándar). */
export function moveHash(game: { startFen?: string; standardStart?: boolean; moves: { uci: string }[] }): string {
  const custom = game.startFen && game.standardStart === false;
  const body = (custom ? game.startFen + '|' : '') + game.moves.map((m) => m.uci).join(' ');
  return 'moves:' + fnv1a(body);
}

function fnv1a(s: string): string {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16);
}

/** Id preferido: el de Lichess/Chess.com si aparece en la cabecera o en el import; si no, el hash de las jugadas. */
export function historyIds(game: Pick<ParsedGame, 'headers' | 'moves' | 'startFen' | 'standardStart'>, importedId?: string | null): { id: string; moveHash: string } {
  const mh = moveHash(game);
  const sid = siteGameId(game.headers, importedId);
  return { id: sid ?? mh, moveHash: mh };
}

export function siteGameId(headers?: Record<string, string> | null, importedId?: string | null): string | null {
  const pool = [importedId, headers?.Link, headers?.LichessURL, headers?.Site, headers?.GameId];
  for (const raw of pool) {
    const id = extractSiteId(raw);
    if (id) return id;
  }
  return null;
}

export function extractSiteId(raw?: string | null): string | null {
  if (!raw) return null;
  const s = raw.trim();
  if (!s) return null;
  const lichess = /lichess\.org\/(?:game\/)?([a-zA-Z0-9]{8,12})/i.exec(s);
  if (lichess) return 'lichess:' + lichess[1].slice(0, 8);
  const cc =
    /chess\.com\/(?:[^/\s]+\/)*?(?:game\/)?(?:live|daily|computer)\/(\d+)/i.exec(s) ||
    /chess\.com\/game\/(\d+)/i.exec(s);
  if (cc) return 'chesscom:' + cc[1];
  if (/^(https?:\/\/)/i.test(s)) return null;
  if (/^[a-zA-Z0-9_-]{6,}$/.test(s)) return 'site:' + s;
  return null;
}

export function dateFromHeaders(headers?: Record<string, string> | null): string {
  const d = (headers?.UTCDate || headers?.Date || '').trim();
  const t = (headers?.UTCTime || '').trim();
  if (/^\d{4}\.\d{2}\.\d{2}$/.test(d) && !d.includes('?')) {
    const iso = d.replace(/\./g, '-') + (t && /^\d{2}:\d{2}:\d{2}$/.test(t) ? 'T' + t + 'Z' : 'T12:00:00Z');
    const ms = Date.parse(iso);
    if (!Number.isNaN(ms)) return new Date(ms).toISOString();
  }
  return new Date().toISOString();
}

export function dateMs(r: LevelRecord): number {
  const a = Date.parse(r.date);
  return Number.isNaN(a) ? r.at : a;
}

/** Inserta o actualiza por id o por hash de jugadas (evita duplicados). */
export function upsertRecord(list: LevelRecord[], rec: LevelRecord): LevelRecord[] {
  const i = list.findIndex((x) => x.id === rec.id || (rec.moveHash && x.moveHash === rec.moveHash));
  if (i < 0) return [rec, ...list];
  const prev = list[i];
  const keepId = isSiteKey(prev.id) ? prev.id : rec.id;
  const merged: LevelRecord = { ...prev, ...rec, id: keepId, moveHash: rec.moveHash || prev.moveHash };
  return [merged, ...list.filter((_, j) => j !== i)];
}

function isSiteKey(id: string): boolean {
  return id.startsWith('lichess:') || id.startsWith('chesscom:') || id.startsWith('site:');
}

export function myLevel(r: LevelRecord): number | null {
  if (r.userColor === 'w') return r.levelW;
  if (r.userColor === 'b') return r.levelB;
  return null;
}

export function confidenceOf(n: number): Confidence {
  if (n >= 30) return 'alta';
  if (n >= 10) return 'media';
  return 'baja';
}

export function summarizeByPace(records: LevelRecord[]): PaceSummary[] {
  const by = new Map<Pace, LevelRecord[]>();
  for (const p of PACE_ORDER) by.set(p, []);
  for (const r of records) {
    const p: Pace = PACE_ORDER.includes(r.pace) ? r.pace : 'unclassified';
    by.get(p)!.push(r);
  }
  const out: PaceSummary[] = [];
  for (const pace of PACE_ORDER) {
    const games = (by.get(pace) ?? []).slice().sort((a, b) => dateMs(b) - dateMs(a) || b.at - a.at);
    if (!games.length) continue;
    const usable = games.filter((g) => (g.userColor === 'w' || g.userColor === 'b') && myLevel(g) != null);
    const chrono = usable.slice().sort((a, b) => dateMs(a) - dateMs(b) || a.at - b.at);
    const trend = chrono.map((g) => myLevel(g)!).slice(-15);
    const levels = usable.map((g) => myLevel(g)!);
    const averageLevel = levels.length ? Math.round(levels.reduce((s, x) => s + x, 0) / levels.length) : null;
    const fide = fidePerformanceFromSeries(
      usable.map((g) => ({
        opponentElo: (g.userColor === 'w' ? g.eloB : g.eloW) ?? undefined,
        result: seriesResult(g),
      })),
    );
    out.push({
      pace,
      label: PACE_LABELS[pace],
      n: usable.length,
      total: games.length,
      averageLevel,
      fide,
      confidence: confidenceOf(usable.length),
      trend,
      games,
    });
  }
  return out;
}

function seriesResult(g: LevelRecord): 'win' | 'loss' | 'draw' | 'other' {
  if (g.userColor !== 'w' && g.userColor !== 'b') return 'other';
  const s = scoreFromResult(g.result, g.userColor);
  if (s === 1) return 'win';
  if (s === 0.5) return 'draw';
  if (s === 0) return 'loss';
  return 'other';
}

function store(): { getItem(k: string): string | null; setItem(k: string, v: string): void } | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    return localStorage;
  } catch {
    return null;
  }
}

export function loadHistory(): LevelRecord[] {
  const s = store();
  if (!s) return [];
  try {
    const raw = JSON.parse(s.getItem(KEY) || 'null');
    const games = Array.isArray(raw) ? raw : raw && Array.isArray(raw.games) ? raw.games : [];
    return games.filter(isRecord);
  } catch {
    return [];
  }
}

function isRecord(x: unknown): x is LevelRecord {
  if (!x || typeof x !== 'object') return false;
  const r = x as LevelRecord;
  return typeof r.id === 'string' && typeof r.pace === 'string';
}

export function saveHistory(list: LevelRecord[]): void {
  const s = store();
  if (!s) return;
  let games = list;
  if (games.length > MAX) {
    games = games.slice().sort((a, b) => dateMs(b) - dateMs(a) || b.at - a.at).slice(0, MAX);
  }
  try {
    s.setItem(KEY, JSON.stringify({ v: 1, games }));
  } catch {
    /* cuota llena: ignorar */
  }
  notifyHistoryChanged();
}

export function upsertHistory(rec: LevelRecord): LevelRecord[] {
  const next = upsertRecord(loadHistory(), rec);
  saveHistory(next);
  return next;
}

export function removeHistory(id: string): LevelRecord[] {
  const next = loadHistory().filter((g) => g.id !== id);
  saveHistory(next);
  return next;
}

export function clearHistory(): void {
  saveHistory([]);
}

export function exportHistoryJson(list?: LevelRecord[]): string {
  return JSON.stringify({ v: 1, games: list ?? loadHistory() }, null, 2);
}

export function importHistoryJson(text: string): { ok: boolean; added: number; updated: number; error?: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, added: 0, updated: 0, error: 'El archivo no es un JSON válido.' };
  }
  const incoming = Array.isArray(raw) ? raw : raw && typeof raw === 'object' && Array.isArray((raw as { games?: unknown }).games) ? (raw as { games: unknown[] }).games : null;
  if (!incoming) return { ok: false, added: 0, updated: 0, error: 'No se encontraron partidas en el archivo.' };
  let list = loadHistory();
  let added = 0;
  let updated = 0;
  for (const item of incoming) {
    if (!isRecord(item)) continue;
    const rec: LevelRecord = {
      id: item.id,
      moveHash: typeof item.moveHash === 'string' ? item.moveHash : item.id,
      at: typeof item.at === 'number' ? item.at : Date.now(),
      date: typeof item.date === 'string' ? item.date : new Date().toISOString(),
      white: String(item.white ?? 'Blancas'),
      black: String(item.black ?? 'Negras'),
      eloW: numOrNull(item.eloW),
      eloB: numOrNull(item.eloB),
      result: String(item.result ?? '*'),
      accW: numOrNull(item.accW),
      accB: numOrNull(item.accB),
      levelW: numOrNull(item.levelW),
      levelB: numOrNull(item.levelB),
      userColor: item.userColor === 'w' || item.userColor === 'b' ? item.userColor : null,
      pace: PACE_ORDER.includes(item.pace as Pace) ? (item.pace as Pace) : 'unclassified',
    };
    const before = list.length;
    const had = list.some((x) => x.id === rec.id || (rec.moveHash && x.moveHash === rec.moveHash));
    list = upsertRecord(list, rec);
    if (had) updated++;
    else if (list.length > before) added++;
  }
  saveHistory(list);
  return { ok: true, added, updated };
}

function numOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

export function notifyHistoryChanged(): void {
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new Event(EVENT));
  }
}

export const HISTORY_EVENT = EVENT;
