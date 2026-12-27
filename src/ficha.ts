import { Chess, type Square } from 'chess.js';
import type { Score } from './types';

/* =====================================================================
 * Ficha exacta verificada para Claude (inspirada en la de Glosa v49).
 * Todo lo que se afirma del tablero sale de chess.js y de Stockfish,
 * para que Claude solo tenga que explicar, no calcular.
 * ===================================================================== */

const NOMBRE: Record<string, string> = { p: 'Peón', n: 'Caballo', b: 'Alfil', r: 'Torre', q: 'Dama', k: 'Rey' };
const PLURAL: Record<string, string> = { p: 'Peones', n: 'Caballos', b: 'Alfiles', r: 'Torres', q: 'Damas', k: 'Reyes' };
const ORDEN = ['k', 'q', 'r', 'b', 'n', 'p'];
const VALOR: Record<string, number> = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 100 };

/** SAN en notación española (Cf3, Axb5, Dd1) */
export function sanEs(san: string | undefined): string {
  let t = String(san || '');
  const map: Record<string, string> = { N: 'C', B: 'A', R: 'T', Q: 'D', K: 'R' };
  if (/^[NBRQK]/.test(t)) t = map[t[0]] + t.slice(1);
  return t.replace(/=([NBRQ])/, (_, p) => '=' + map[p]);
}

/** Línea en SAN español con números de jugada */
export function lineaEs(fen: string, sans: string[]): string {
  const parts = fen.split(' ');
  let color = parts[1] === 'b' ? 'b' : 'w';
  let num = parseInt(parts[5] || '1', 10);
  const out: string[] = [];
  sans.forEach((s, i) => {
    if (color === 'w') out.push(num + '.');
    else if (i === 0) out.push(num + '…');
    out.push(sanEs(s));
    if (color === 'b') num++;
    color = color === 'w' ? 'b' : 'w';
  });
  return out.join(' ');
}

/** "12. Cf3" / "12… Cf6" */
export function etiquetaJugada(fen: string, san: string): string {
  const parts = fen.split(' ');
  const num = parts[5] || '1';
  return (parts[1] === 'b' ? num + '… ' : num + '. ') + sanEs(san);
}

/** Evaluación desde el punto de vista de las blancas, en palabras */
export function evalEs(s: Score | undefined): string {
  if (!s) return 'sin evaluación';
  if (s.kind === 'mate') {
    if (s.v === 0) return s.mated === 'b' ? 'jaque mate, ganan las blancas' : 'jaque mate, ganan las negras';
    return 'mate en ' + Math.abs(s.v) + ' para las ' + (s.v > 0 ? 'blancas' : 'negras');
  }
  return (s.v > 0 ? '+' : '') + (s.v / 100).toFixed(2) + ' (punto de vista de las blancas)';
}

function inventario(c: Chess) {
  const out: Record<'w' | 'b', string[]> = { w: [], b: [] };
  const conteo = { w: 0, b: 0 };
  const piezas: { type: string; color: 'w' | 'b'; square: string }[] = [];
  for (const fila of c.board()) for (const sq of fila) if (sq) piezas.push(sq);
  for (const color of ['w', 'b'] as const) {
    for (const t of ORDEN) {
      const lista = piezas.filter((p) => p.color === color && p.type === t).map((p) => p.square).sort();
      if (!lista.length) continue;
      conteo[color] += lista.length;
      out[color].push((lista.length > 1 ? PLURAL[t] : NOMBRE[t]) + ' ' + lista.join(', '));
    }
  }
  return {
    blancas: 'Blancas (' + conteo.w + ' piezas): ' + (out.w.join('; ') || 'ninguna'),
    negras: 'Negras (' + conteo.b + ' piezas): ' + (out.b.join('; ') || 'ninguna'),
  };
}

function enroque(c: Chess, color: 'w' | 'b') {
  const r = c.getCastlingRights(color);
  const partes: string[] = [];
  if (r.k) partes.push('corto');
  if (r.q) partes.push('largo');
  return partes.length ? 'pueden enrocar ' + partes.join(' y ') : 'ya no pueden enrocar';
}

const piezaTxt = (p: { type: string; square: string }) => NOMBRE[p.type] + ' ' + p.square;

function hechos(c: Chess): string[] {
  const turno = c.turn();
  const legales = c.moves({ verbose: true });
  const jaques = legales.filter((m) => /[+#]/.test(m.san)).map((m) => sanEs(m.san));
  const capturas = legales
    .filter((m) => m.captured)
    .map((m) => {
      const capSq = m.flags.indexOf('e') >= 0 ? m.to[0] + m.from[1] : m.to;
      return sanEs(m.san) + ' (' + NOMBRE[m.piece] + ' ' + m.from + ' captura ' + NOMBRE[m.captured!] + ' ' + capSq + ')';
    });

  const atacadas: Record<'w' | 'b', string[]> = { w: [], b: [] };
  const indefensas: Record<'w' | 'b', string[]> = { w: [], b: [] };
  for (const fila of c.board()) {
    for (const p of fila) {
      if (!p || p.type === 'k') continue;
      const enemigo = p.color === 'w' ? 'b' : 'w';
      const atacantes = c.attackers(p.square as Square, enemigo) || [];
      const defensores = c.attackers(p.square as Square, p.color) || [];
      if (!atacantes.length) {
        if (!defensores.length) indefensas[p.color].push(piezaTxt(p) + ' (sin defensa, pero nadie la ataca)');
        continue;
      }
      const nombresAt = atacantes.map((s) => {
        const a = c.get(s);
        return a ? NOMBRE[a.type] + ' ' + s : s;
      });
      let txt = piezaTxt(p) + ' atacada por ' + nombresAt.join(', ');
      if (!defensores.length) txt += '; SIN DEFENSA';
      else {
        const nombresDef = defensores.map((s) => {
          const a = c.get(s);
          return a ? NOMBRE[a.type] + ' ' + s : s;
        });
        txt += '; defendida por ' + nombresDef.join(', ');
        if (atacantes.some((s) => {
          const a = c.get(s);
          return a && VALOR[a.type] < VALOR[p.type];
        }))
          txt += ' (la ataca una pieza de menor valor)';
      }
      atacadas[p.color].push(txt);
    }
  }
  const lado = (col: string) => (col === 'w' ? 'blancas' : 'negras');
  const lineas: string[] = [];
  lineas.push('Jugadas legales que dan jaque (' + lado(turno) + '): ' + (jaques.length ? jaques.join(', ') : 'ninguna'));
  lineas.push('Capturas legales (' + lado(turno) + '): ' + (capturas.length ? capturas.join('; ') : 'ninguna'));
  for (const col of ['w', 'b'] as const) {
    lineas.push('Piezas ' + lado(col) + ' atacadas: ' + (atacadas[col].length ? atacadas[col].join(' | ') : 'ninguna'));
  }
  for (const col of ['w', 'b'] as const) {
    if (indefensas[col].length) lineas.push('Piezas ' + lado(col) + ' sin defensa: ' + indefensas[col].join(' | '));
  }
  lineas.push('Jugadas legales de ' + lado(turno) + ' (' + legales.length + '): ' + legales.map((m) => sanEs(m.san)).join(', '));
  return lineas;
}

/** Ficha exacta de la posición que está AHORA en el tablero (después de la jugada seleccionada). */
export function buildFichaPosicion(fen: string, evalNow?: Score, bestLineSan: string[] = []): string {
  const c = new Chess(fen);
  const parts = fen.split(' ');
  const turno = parts[1] === 'b' ? 'Negras' : 'Blancas';
  const inv = inventario(c);
  const out: string[] = [];
  out.push('POSICIÓN ACTUAL EN EL TABLERO (después de la jugada seleccionada; FEN): ' + fen);
  if (c.isCheckmate()) out.push('La posición es jaque mate.');
  else if (c.isStalemate() || c.isDraw()) out.push('La posición es tablas (ahogado o tablas por regla).');
  else out.push('Jugada número ' + (parts[5] || '1') + '. Le toca mover a: ' + turno + '.');
  out.push('Jaque: ' + (c.isCheck() ? 'SÍ, ' + turno.toLowerCase() + ' están en jaque' : 'no') + '.');
  out.push('Enroque: blancas ' + enroque(c, 'w') + '; negras ' + enroque(c, 'b') + '.');
  out.push('Evaluación de Stockfish de esta posición: ' + evalEs(evalNow));
  out.push('Inventario exacto de piezas:');
  out.push('- ' + inv.blancas);
  out.push('- ' + inv.negras);
  if (!c.isGameOver()) {
    out.push('Hechos tácticos verificados en esta posición:');
    for (const h of hechos(c)) out.push('- ' + h);
  }
  if (bestLineSan.length) out.push('Única línea de Stockfish desde esta posición: ' + lineaEs(fen, bestLineSan));
  return out.join('\n');
}

export interface FichaErrorInput {
  /** FEN justo antes del error */
  fenBefore: string;
  /** jugada que se hizo en la partida (SAN inglés) */
  playedSan: string;
  /** clasificación */
  cls: 'mistake' | 'blunder';
  /** etiqueta libre de la clasificación (p. ej. Brillante); si falta se usa error/blunder */
  clsLabel?: string;
  /** texto para la posición: error (por defecto) o jugada */
  contexto?: 'error' | 'jugada';
  evalBefore?: Score;
  evalAfter?: Score;
  /** mejor jugada de Stockfish (SAN inglés) */
  bestSan?: string;
  /** línea principal #1 de Stockfish desde la posición antes del error (SAN inglés) */
  bestLineSan: string[];
  /** línea de Stockfish tras el error: cómo castiga el rival (SAN inglés) */
  punishLineSan: string[];
}

/** Construye la ficha exacta verificada de un error de la partida. */
export function buildFichaError(i: FichaErrorInput): string {
  const c = new Chess(i.fenBefore);
  const parts = i.fenBefore.split(' ');
  const turno = parts[1] === 'b' ? 'Negras' : 'Blancas';
  const inv = inventario(c);
  const out: string[] = [];
  out.push('FICHA EXACTA VERIFICADA (generada por chess.js y Stockfish; es la única fuente de verdad sobre el tablero)');
  out.push('Posición ANTES de la ' + (i.contexto === 'jugada' ? 'jugada' : 'error') + ' (FEN): ' + i.fenBefore);
  out.push('Jugada número ' + (parts[5] || '1') + '. Le toca mover a: ' + turno + '.');
  out.push('Jaque: ' + (c.isCheck() ? 'SÍ, ' + turno.toLowerCase() + ' están en jaque' : 'no') + '.');
  out.push('Enroque: blancas ' + enroque(c, 'w') + '; negras ' + enroque(c, 'b') + '.');
  out.push('');
  out.push('INVENTARIO EXACTO DE TODAS LAS PIEZAS EN EL TABLERO:');
  out.push(inv.blancas);
  out.push(inv.negras);
  out.push('');
  out.push('HECHOS TÁCTICOS VERIFICADOS:');
  for (const h of hechos(c)) out.push('- ' + h);
  out.push('');
  out.push('LA JUGADA QUE SE HIZO EN LA PARTIDA:');
  out.push('- Jugada: ' + etiquetaJugada(i.fenBefore, i.playedSan) + ' (clasificada por Stockfish como ' + (i.clsLabel ?? (i.cls === 'blunder' ? 'error grave / blunder' : 'error')) + ')');
  out.push('- Evaluación antes de la jugada: ' + evalEs(i.evalBefore));
  out.push('- Evaluación después de la jugada: ' + evalEs(i.evalAfter));
  if (i.punishLineSan.length) {
    // la línea de castigo empieza con la jugada hecha y sigue con la respuesta del rival
    const after = new Chess(i.fenBefore);
    try {
      after.move(i.playedSan);
    } catch {
      /* ignorar */
    }
    out.push('- Cómo sigue Stockfish tras esa jugada ' + (i.contexto === 'jugada' ? '' : '(castigo del rival)') + ': ' + lineaEs(i.fenBefore, i.punishLineSan));
  }
  out.push('');
  out.push('ÚNICA LÍNEA DE STOCKFISH (la principal, desde la posición antes de la ' + (i.contexto === 'jugada' ? 'jugada' : 'error') + '):');
  out.push('- Mejor jugada: ' + (i.bestSan ? etiquetaJugada(i.fenBefore, i.bestSan) : 'desconocida'));
  if (i.bestLineSan.length) out.push('- Variante principal: ' + lineaEs(i.fenBefore, i.bestLineSan));
  return out.join('\n');
}

export const CLAUDE_SYSTEM = `Eres un coach de ajedrez que habla en español natural y cercano con un jugador de club que quiere mejorar. Te doy una FICHA EXACTA VERIFICADA (chess.js + Stockfish) de la posición justo antes de un error de su partida.

Reglas estrictas:
- La ficha es la única fuente de verdad. Está PROHIBIDO mencionar piezas o casillas que no estén en el Inventario Exacto, e inventar jugadas que no sean legales.
- No calcules por tu cuenta ni propongas otra jugada distinta a la mejor jugada de Stockfish.
- Usa notación española (C = caballo, A = alfil, T = torre, D = dama, R = rey).
- Sé breve y claro: nada de introducciones ni despedidas.

Explica en exactamente 3 puntos breves:
1. Por qué fue un error: qué cedió, qué dejó colgado o qué permitió concretamente la jugada que se hizo (usa el castigo del rival si aparece en la ficha).
2. Por qué la jugada buena era superior: la idea y el plan concreto en palabras humanas.
3. Qué debes mejorar en posiciones así: un hábito concreto (buscar más actividad, ser más sólido, preparar mejor el ataque antes de lanzarlo, frenar el contrajuego rival, revisar las amenazas del rival antes de mover, etc.).

Formato: tres párrafos numerados "1.", "2." y "3." con un título corto en negrita.`;

export const CLAUDE_SYSTEM_GOOD = `Eres un coach de ajedrez que habla en español natural y cercano con un jugador de club que quiere mejorar. Te doy una FICHA EXACTA VERIFICADA (chess.js + Stockfish) de la posición justo antes de una jugada buena de la partida (brillante, genial, mejor, excelente, buena, de libro o forzada).

Reglas estrictas:
- La ficha es la única fuente de verdad. Está PROHIBIDO mencionar piezas o casillas que no estén en el Inventario Exacto, e inventar jugadas que no sean legales.
- No calcules por tu cuenta ni propongas otra jugada distinta a la de Stockfish.
- Usa notación española (C = caballo, A = alfil, T = torre, D = dama, R = rey).
- Sé breve y claro: nada de introducciones ni despedidas.

Explica en exactamente 3 puntos breves:
1. Qué hace esta jugada: qué logra concretamente en la posición (desarrollo, ataque, defensa, ganancia de material, mejora de una pieza, etc.).
2. Por qué es tan fuerte: la idea detrás, comparándola con lo que permitía la posición.
3. Cuál es el plan que desbloquea: qué debe hacer ese bando en las siguientes jugadas, en palabras humanas.

Formato: tres párrafos numerados "1.", "2." y "3." con un título corto en negrita.`;
