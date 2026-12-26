import { useEffect, useMemo, useRef, useState } from 'react';
import type { Classification, Color, MoveAnalysis, ParsedGame, PositionEval } from '../types';
import { formatScore, winFor } from '../analysis';
import { phaseOf, type Phase } from '../coach';
import { sanEs } from '../ficha';
import { CLAUDE_KEY_STORAGE } from './ErrorsPanel';

const CACHE_PREFIX = 'analizador_claude_diagnostico:';
const PHASES: Phase[] = ['opening', 'middlegame', 'endgame'];
const PHASE_ES: Record<Phase, string> = { opening: 'Apertura', middlegame: 'Medio juego', endgame: 'Final' };

interface Props {
  game: ParsedGame;
  analyses: (MoveAnalysis | undefined)[];
  evals: (PositionEval | undefined)[];
  complete: boolean;
  accuracy: Record<Color, number | null>;
  levels: Record<Color, { level: number; label: string } | null>;
  mySide: Color | null;
}

function readKey(): string {
  try {
    return localStorage.getItem(CLAUDE_KEY_STORAGE) || '';
  } catch {
    return '';
  }
}
function cacheGet(k: string): string | null {
  try {
    return sessionStorage.getItem(CACHE_PREFIX + k);
  } catch {
    return null;
  }
}
function cacheSet(k: string, v: string) {
  try {
    sessionStorage.setItem(CACHE_PREFIX + k, v);
  } catch {
    /* ignorar */
  }
}

const moveNo = (fen: string) => parseInt(fen.split(' ')[5] || '1', 10);
const label = (i: number, color: Color) => `${Math.floor(i / 2) + 1}${color === 'w' ? '.' : '…'}`;

/** Informe verificado y compacto de la partida para el diagnóstico. */
export function buildInforme(
  game: ParsedGame,
  analyses: (MoveAnalysis | undefined)[],
  evals: (PositionEval | undefined)[],
  accuracy: Record<Color, number | null>,
  levels: Record<Color, { level: number; label: string } | null>,
  side: Color,
): string {
  const h = game.headers;
  const me = side === 'w' ? 'Blancas' : 'Negras';
  const rival = side === 'w' ? h.Black || 'Negras' : h.White || 'Blancas';
  const yo = side === 'w' ? h.White || 'Blancas' : h.Black || 'Negras';
  const out: string[] = [];
  out.push('INFORME VERIFICADO DE LA PARTIDA (generado por el analizador con Stockfish y chess.js; es la única fuente de verdad)');
  out.push(`Jugador evaluado: ${me} (${yo}). Rival: ${rival}.`);
  const res = h.Result || '*';
  const resTxt =
    res === '1/2-1/2' ? 'tablas' : res === '1-0' ? 'ganaron las blancas' : res === '0-1' ? 'ganaron las negras' : 'sin resultado';
  out.push(`Resultado: ${res} (${resTxt}).`);
  const opening = game.opening || h.Opening;
  out.push(`Apertura: ${opening ? opening.replace('|', ' · ') : 'no identificada'}${h.ECO ? ' (ECO ' + h.ECO + ')' : ''}.`);
  const first: string[] = [];
  game.moves.slice(0, 16).forEach((m, i) => {
    if (m.color === 'w') first.push(`${Math.floor(i / 2) + 1}.`);
    first.push(sanEs(m.san));
  });
  out.push('Primeras jugadas: ' + first.join(' '));
  out.push(`Total de jugadas de la partida: ${Math.ceil(game.moves.length / 2)}.`);
  out.push('');

  const mine = game.moves.map((m, i) => ({ m, i, a: analyses[i] })).filter((x) => x.m.color === side && x.a);
  const count = (cls: Classification[], list = mine) => list.filter((x) => cls.includes(x.a!.classification)).length;
  const acc = accuracy[side];
  const lvl = levels[side];
  out.push('RESUMEN DEL JUGADOR:');
  out.push(`- Precisión total: ${acc != null ? acc.toFixed(1) + ' %' : 'sin datos'}`);
  out.push(`- Nivel estimado según la precisión: ${lvl ? lvl.level + ' (' + lvl.label + ')' : 'sin datos'}`);
  out.push(
    `- Jugadas: ${mine.length} · brillantes/grandes: ${count(['brilliant', 'great'])} · mejores/excelentes: ${count(['best', 'excellent'])} · imprecisiones: ${count(['inaccuracy'])} · errores: ${count(['mistake'])} · blunders: ${count(['blunder'])}`,
  );
  const opp = side === 'w' ? 'b' : 'w';
  if (accuracy[opp] != null) out.push(`- Precisión del rival: ${accuracy[opp]!.toFixed(1)} %`);
  out.push('');

  out.push('DESGLOSE POR FASES (del jugador evaluado):');
  for (const ph of PHASES) {
    const list = mine.filter((x) => phaseOf(x.m.fenBefore, moveNo(x.m.fenBefore)) === ph);
    if (!list.length) {
      out.push(`- ${PHASE_ES[ph]}: no hubo jugadas del jugador en esta fase.`);
      continue;
    }
    const judged = list.filter((x) => x.a!.classification !== 'book' && x.a!.classification !== 'forced');
    const avg = judged.length ? judged.reduce((s, x) => s + x.a!.accuracy, 0) / judged.length : null;
    const book = list.filter((x) => x.a!.classification === 'book').length;
    out.push(
      `- ${PHASE_ES[ph]}: ${list.length} jugadas${book ? ' (' + book + ' de libro)' : ''} · precisión media ${avg != null ? avg.toFixed(1) + ' %' : 'sin datos'} · imprecisiones: ${count(['inaccuracy'], list)} · errores: ${count(['mistake'], list)} · blunders: ${count(['blunder'], list)}`,
    );
  }
  out.push('');

  const bad = mine
    .filter((x) => x.a!.classification === 'mistake' || x.a!.classification === 'blunder')
    .sort((a, b) => b.a!.loss - a.a!.loss)
    .slice(0, 10)
    .sort((a, b) => a.i - b.i);
  out.push(`ERRORES Y BLUNDERS DEL JUGADOR (${bad.length}${bad.length < count(['mistake', 'blunder']) ? ' más graves de ' + count(['mistake', 'blunder']) : ''}):`);
  if (!bad.length) out.push('- Ninguno.');
  for (const x of bad) {
    const ph = PHASE_ES[phaseOf(x.m.fenBefore, moveNo(x.m.fenBefore))];
    const before = evals[x.i]?.white;
    const after = evals[x.i + 1]?.white;
    const wb = winFor(before ?? { kind: 'cp', v: 0 }, side);
    const wa = winFor(after ?? { kind: 'cp', v: 0 }, side);
    let nota = '';
    if (wb >= 75 && wa < 60) nota = ' · TENÍA VENTAJA GRANDE Y LA DEJÓ ESCAPAR';
    else if (wb >= 60 && wa < 45) nota = ' · tenía ventaja y pasó a estar peor';
    const punish = x.a!.afterLineSan.slice(0, 3).map(sanEs).join(' ');
    out.push(
      `- ${label(x.i, side)} ${sanEs(x.m.san)} (${x.a!.classification === 'blunder' ? 'blunder' : 'error'}, ${ph}) · mejor jugada de Stockfish: ${sanEs(x.a!.bestSan) || 'desconocida'} · evaluación ${formatScore(before)} → ${formatScore(after)}${punish ? ' · respuesta del rival según Stockfish: ' + punish : ''}${nota}`,
    );
  }
  out.push('Nota: las evaluaciones son desde el punto de vista de las blancas (+ ventaja blanca, − ventaja negra).');
  return out.join('\n');
}

export const GM_SYSTEM = `Eres un Gran Maestro de ajedrez que hace de entrenador. Hablas en español natural, directo, honesto y sin rodeos, como un GM que revisa la partida con un jugador de club que quiere mejorar de verdad.

Te doy un INFORME VERIFICADO de una partida (Stockfish + chess.js). Reglas estrictas:
- El informe es la única fuente de verdad. Está PROHIBIDO inventar jugadas, casillas, piezas o cifras que no estén en el informe.
- Solo menciona jugadas que aparezcan en el informe, en notación española (C, A, T, D, R).
- Basa tus conclusiones en los datos: precisión, fases, errores y blunders concretos.
- Nada de introducciones ni despedidas. No uses tablas.
- Sé conciso para que quepan los 3 bloques completos: como máximo dos párrafos breves en los bloques 1 y 2, y tres acciones cortas en el bloque 3.

Estructura la respuesta en exactamente 3 bloques, cada uno con su título en negrita:
1. **Diagnóstico directo de tu partida**: qué hizo bien y dónde se le fue realmente la partida o la ventaja.
2. **Qué estás haciendo mal**: los patrones reales detectados según sus fases y los errores concretos de esta partida.
3. **Plan concreto para mejorar**: exactamente 3 acciones específicas según lo que falló (apertura, táctica, actividad, conversión de ventaja, solidez, finales, etc.).`;

function RichText({ text }: { text: string }) {
  return (
    <div className="claude-text" data-testid="gm-text">
      {text.split(/\n+/).map((line, i) => (
        <p key={i}>
          {line.split(/(\*\*[^*]+\*\*)/g).map((part, j) =>
            part.startsWith('**') && part.endsWith('**') ? <strong key={j}>{part.slice(2, -2)}</strong> : <span key={j}>{part.replace(/^#+\s*/, '')}</span>,
          )}
        </p>
      ))}
    </div>
  );
}

export default function GmDiagnosis(p: Props) {
  const [side, setSide] = useState<Color>(p.mySide ?? 'w');
  const lastSide = useRef(p.mySide);
  const gameId = useMemo(
    () => `${p.game.headers.White}|${p.game.headers.Black}|${p.game.headers.Date}|${p.game.moves.map((m) => m.uci).join('')}`,
    [p.game],
  );
  const lastGame = useRef(gameId);
  useEffect(() => {
    if (lastGame.current !== gameId || lastSide.current !== p.mySide) {
      lastGame.current = gameId;
      lastSide.current = p.mySide;
      setSide(p.mySide ?? 'w');
    }
  }, [gameId, p.mySide]);

  const cacheKey = gameId + '|' + side;
  const [state, setState] = useState<{ key: string; text?: string; loading?: boolean; error?: string; cached?: boolean } | null>(null);
  useEffect(() => {
    const c = cacheGet(cacheKey);
    setState(c ? { key: cacheKey, text: c, cached: true } : null);
  }, [cacheKey]);

  const [keyOpen, setKeyOpen] = useState(false);
  const [savedKey, setSavedKey] = useState(readKey);
  const [draft, setDraft] = useState('');
  const [keyMsg, setKeyMsg] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);

  const ask = async (force = false) => {
    if (!p.complete) return;
    const key = readKey();
    if (!key) {
      setKeyOpen(true);
      setKeyMsg('Pega aquí tu clave de Claude y pulsa Guardar.');
      setTimeout(() => inputRef.current?.focus(), 50);
      return;
    }
    if (!force) {
      const c = cacheGet(cacheKey);
      if (c) {
        setState({ key: cacheKey, text: c, cached: true });
        return;
      }
    }
    const informe = buildInforme(p.game, p.analyses, p.evals, p.accuracy, p.levels, side);
    setState({ key: cacheKey, loading: true });
    try {
      const res = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': key,
          'anthropic-version': '2023-06-01',
          'anthropic-dangerous-direct-browser-access': 'true',
        },
        body: JSON.stringify({
          model: 'claude-sonnet-4-6',
          max_tokens: 750,
          temperature: 0.25,
          system: GM_SYSTEM,
          messages: [{ role: 'user', content: informe + '\n\nHazme el diagnóstico de Gran Maestro de esta partida en los 3 bloques indicados.' }],
        }),
      });
      if (!res.ok) {
        let msg = 'Claude respondió con un error (' + res.status + ').';
        if (res.status === 401) msg = 'La clave de Claude no es válida. Revísala en la cajita «Clave de Claude».';
        else if (res.status === 429) msg = 'Claude está recibiendo muchas consultas. Espera un momento y vuelve a intentar.';
        setState({ key: cacheKey, error: msg });
        return;
      }
      const data = await res.json();
      const text = (data.content || [])
        .filter((b: { type: string }) => b.type === 'text')
        .map((b: { text: string }) => b.text)
        .join('\n')
        .trim();
      if (!text) {
        setState({ key: cacheKey, error: 'Claude no devolvió texto. Intenta de nuevo.' });
        return;
      }
      cacheSet(cacheKey, text);
      setState({ key: cacheKey, text });
    } catch {
      setState({ key: cacheKey, error: 'No se pudo conectar con Claude. Revisa tu conexión a internet.' });
    }
  };

  return (
    <div className="gm-card" data-testid="gm-card">
      <div className="gm-head">
        <h3>🎓 Diagnóstico del Gran Maestro (Claude)</h3>
        <div className="seg gm-side" data-testid="gm-side">
          {(['w', 'b'] as Color[]).map((c) => (
            <button key={c} className={side === c ? 'on' : ''} onClick={() => setSide(c)} data-testid={'gm-side-' + c}>
              {c === 'w' ? 'Blancas' : 'Negras'}
            </button>
          ))}
        </div>
      </div>
      <div className="muted small">Claude revisa tu apertura, cómo se desarrolló la partida, tu precisión por fases y tus errores, y te dice qué estás haciendo mal y cómo mejorar.</div>
      <div className="row wrap">
        <button className="btn claude-btn" onClick={() => ask(false)} disabled={!p.complete || !!state?.loading} data-testid="gm-ask">
          {state?.loading ? 'Claude está pensando…' : 'Pedir diagnóstico de Gran Maestro a Claude'}
        </button>
        {state?.text && (
          <button className="btn ghost small-btn" onClick={() => ask(true)} data-testid="gm-again">
            Reconsultar
          </button>
        )}
      </div>
      <div className="muted small">
        {p.complete ? 'Solo consulta a Claude cuando pulsas el botón.' : 'Disponible cuando termine el análisis de la partida.'}
      </div>
      {state?.error && <div className="error" data-testid="gm-error">{state.error}</div>}
      {state?.text && (
        <>
          {state.cached && <div className="muted small">Diagnóstico guardado de esta sesión (no gastó créditos otra vez).</div>}
          <RichText text={state.text} />
        </>
      )}
      <details className="claude-key" open={keyOpen} onToggle={(e) => setKeyOpen((e.currentTarget as HTMLDetailsElement).open)} data-testid="gm-key-box">
        <summary>🔑 Clave de Claude {savedKey ? <span className="muted small">(guardada)</span> : <span className="muted small">(sin guardar)</span>}</summary>
        <div className="claude-key-body">
          <input
            ref={inputRef}
            type="password"
            autoComplete="off"
            placeholder={savedKey ? '•••••••• (ya hay una clave guardada)' : 'Pega aquí tu clave sk-ant-…'}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            data-testid="gm-key-input"
          />
          <div className="row wrap">
            <button
              className="btn"
              disabled={!draft.trim()}
              onClick={() => {
                const v = draft.trim();
                try {
                  localStorage.setItem(CLAUDE_KEY_STORAGE, v);
                } catch {
                  /* ignorar */
                }
                setSavedKey(v);
                setDraft('');
                setKeyMsg('Clave guardada.');
              }}
              data-testid="gm-key-save"
            >
              Guardar
            </button>
            <button
              className="btn ghost"
              onClick={() => {
                try {
                  localStorage.removeItem(CLAUDE_KEY_STORAGE);
                } catch {
                  /* ignorar */
                }
                setSavedKey('');
                setDraft('');
                setKeyMsg('Clave borrada.');
              }}
              data-testid="gm-key-delete"
            >
              Borrar
            </button>
          </div>
          <div className="muted small">Tu clave se guarda solo en este navegador y nunca se sube a ningún servidor nuestro.</div>
          {keyMsg && <div className="small">{keyMsg}</div>}
        </div>
      </details>
    </div>
  );
}
