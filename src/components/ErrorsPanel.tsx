import { useEffect, useMemo, useRef, useState } from 'react';
import { Chess } from 'chess.js';
import type { Color, MoveAnalysis, ParsedGame, PositionEval } from '../types';
import { CLASS_INFO, ClassIcon, fmtLine, fmtSan, type Notation } from '../classes';
import { formatScore, lineWin } from '../analysis';
import { buildFichaError, CLAUDE_SYSTEM, lineaEs, sanEs } from '../ficha';

export const CLAUDE_KEY_STORAGE = 'analizador_claude_api_key';
const CACHE_PREFIX = 'analizador_claude_error:';

export interface ErrorItem {
  /** índice 0-based de la jugada en game.moves */
  index: number;
  color: Color;
  cls: 'mistake' | 'blunder';
}

export type RetryState =
  | { status: 'idle' }
  | { status: 'trying'; wrongSan?: string; repeated?: boolean; attempts: number }
  | { status: 'solved'; san: string; equivalent: boolean }
  | { status: 'revealed' };

interface Props {
  game: ParsedGame;
  analyses: (MoveAnalysis | undefined)[];
  evals: (PositionEval | undefined)[];
  complete: boolean;
  notation: Notation;
  /** bando de Alejandro si se conoce */
  mySide: Color | null;
  selected: number | null;
  onSelect: (index: number) => void;
  retry: RetryState;
  onRetryStart: () => void;
  onRetryExit: () => void;
  onReveal: () => void;
  onNext: () => void;
  hasNext: boolean;
  /** errores ya resueltos (índice de jugada) */
  solved: Record<number, { san: string; equivalent: boolean }>;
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
    return sessionStorage.getItem(CACHE_PREFIX + k) ?? localStorage.getItem(CACHE_PREFIX + k);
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

/** Texto de Claude con **negritas** sencillas, sin HTML */
function RichText({ text }: { text: string }) {
  return (
    <div className="claude-text" data-testid="claude-text">
      {text.split(/\n+/).map((line, i) => (
        <p key={i}>
          {line.split(/(\*\*[^*]+\*\*)/g).map((part, j) =>
            part.startsWith('**') && part.endsWith('**') ? <strong key={j}>{part.slice(2, -2)}</strong> : <span key={j}>{part}</span>,
          )}
        </p>
      ))}
    </div>
  );
}

export default function ErrorsPanel(p: Props) {
  const { game, analyses, evals, notation } = p;
  const [filter, setFilter] = useState<Color | 'both'>(p.mySide ?? 'both');
  const gameId = game.moves.length + '|' + (game.headers.White ?? '') + '|' + (game.headers.Black ?? '');
  const lastGame = useRef(gameId);
  const lastSide = useRef(p.mySide);
  useEffect(() => {
    if (lastGame.current !== gameId || lastSide.current !== p.mySide) {
      lastGame.current = gameId;
      lastSide.current = p.mySide;
      setFilter(p.mySide ?? 'both');
    }
  }, [gameId, p.mySide]);

  const all = useMemo<ErrorItem[]>(() => {
    const out: ErrorItem[] = [];
    game.moves.forEach((m, i) => {
      const a = analyses[i];
      if (a && (a.classification === 'mistake' || a.classification === 'blunder')) out.push({ index: i, color: m.color, cls: a.classification });
    });
    return out;
  }, [game, analyses]);
  const list = all.filter((e) => filter === 'both' || e.color === filter);

  // ---- clave de Claude ----
  const [savedKey, setSavedKey] = useState(readKey);
  const [keyDraft, setKeyDraft] = useState('');
  const [keyOpen, setKeyOpen] = useState(false);
  const keyInput = useRef<HTMLInputElement>(null);
  const [keyMsg, setKeyMsg] = useState('');

  // ---- explicación de Claude ----
  const [claude, setClaude] = useState<{ key: string; text?: string; loading?: boolean; error?: string; cached?: boolean } | null>(null);

  const sel = p.selected != null ? p.selected : null;
  const selMove = sel != null ? game.moves[sel] : undefined;
  const selAn = sel != null ? analyses[sel] : undefined;
  const cacheKey = selMove ? selMove.fenBefore + '|' + selMove.uci : '';

  useEffect(() => {
    if (!cacheKey) {
      setClaude(null);
      return;
    }
    const c = cacheGet(cacheKey);
    setClaude(c ? { key: cacheKey, text: c, cached: true } : null);
  }, [cacheKey]);

  const askClaude = async (force = false) => {
    if (sel == null || !selMove || !selAn) return;
    const key = readKey();
    if (!key) {
      setKeyOpen(true);
      setKeyMsg('Pega aquí tu clave de Claude y pulsa Guardar.');
      setTimeout(() => keyInput.current?.focus(), 50);
      return;
    }
    if (!force) {
      const c = cacheGet(cacheKey);
      if (c) {
        setClaude({ key: cacheKey, text: c, cached: true });
        return;
      }
    }
    const ficha = buildFichaError({
      fenBefore: selMove.fenBefore,
      playedSan: selMove.san,
      cls: selAn.classification === 'blunder' ? 'blunder' : 'mistake',
      evalBefore: evals[sel]?.white,
      evalAfter: evals[sel + 1]?.white,
      bestSan: selAn.bestSan,
      bestLineSan: selAn.bestLineSan.slice(0, 8),
      punishLineSan: [selMove.san, ...selAn.afterLineSan.slice(0, 6)],
    });
    setClaude({ key: cacheKey, loading: true });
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
          max_tokens: 600,
          temperature: 0.2,
          system: CLAUDE_SYSTEM,
          messages: [{ role: 'user', content: ficha + '\n\nExplícame este error siguiendo los 3 puntos indicados.' }],
        }),
      });
      if (!res.ok) {
        let msg = 'Claude respondió con un error (' + res.status + ').';
        if (res.status === 401) msg = 'La clave de Claude no es válida. Revísala en la cajita «Clave de Claude».';
        else if (res.status === 400 || res.status === 402) msg = 'Claude rechazó la consulta (' + res.status + '). Revisa que tu cuenta de Claude tenga créditos.';
        else if (res.status === 429) msg = 'Claude está recibiendo muchas consultas. Espera un momento y vuelve a intentar.';
        setClaude({ key: cacheKey, error: msg });
        return;
      }
      const data = await res.json();
      const text = (data.content || [])
        .filter((b: { type: string }) => b.type === 'text')
        .map((b: { text: string }) => b.text)
        .join('\n')
        .trim();
      if (!text) {
        setClaude({ key: cacheKey, error: 'Claude no devolvió texto. Intenta de nuevo.' });
        return;
      }
      cacheSet(cacheKey, text);
      setClaude({ key: cacheKey, text });
    } catch {
      setClaude({ key: cacheKey, error: 'No se pudo conectar con Claude. Revisa tu conexión a internet.' });
    }
  };

  const label = (i: number) => {
    const m = game.moves[i];
    const n = Math.ceil((i + 1) / 2);
    return `${n}${m.color === 'w' ? '.' : '...'}`;
  };

  const retrying = p.retry.status !== 'idle';
  const showSolution = p.retry.status === 'solved' || p.retry.status === 'revealed';

  // línea ganadora en español/notación elegida
  const bestLine = selMove && selAn ? fmtLine(selAn.bestLineSan.slice(0, 8), selMove.fenBefore, notation) : '';

  return (
    <div className="errors-panel" data-testid="errors-panel">
      <div className="errors-head">
        <div>
          <strong>Errores y blunders</strong>
          <div className="muted small">Toca un error y mueve en el tablero la jugada que crees que era la mejor.</div>
        </div>
        <div className="seg err-filter" data-testid="errors-filter">
          {(['w', 'b', 'both'] as const).map((f) => (
            <button key={f} className={filter === f ? 'on' : ''} onClick={() => setFilter(f)} data-testid={'errors-filter-' + f}>
              {f === 'w' ? 'Blancas' : f === 'b' ? 'Negras' : 'Ambos'}
            </button>
          ))}
        </div>
        {list.length > 0 && (
          <div className="err-solved-count" data-testid="errors-solved-count">
            Resueltos: {list.filter((e) => p.solved[e.index]).length} / {list.length}
          </div>
        )}
      </div>

      {!p.complete && <div className="muted small" data-testid="errors-progress">El análisis todavía está en curso; la lista se completa al terminar.</div>}

      {list.length === 0 ? (
        <div className="muted err-empty" data-testid="errors-empty">
          {p.complete ? 'No hay errores ni blunders ' + (filter === 'w' ? 'de las blancas' : filter === 'b' ? 'de las negras' : 'en esta partida') + '. ¡Muy bien!' : 'Todavía no aparecen errores.'}
        </div>
      ) : (
        <ul className="err-list" data-testid="errors-list">
          {list.map((e) => {
            const m = game.moves[e.index];
            const active = sel === e.index;
            return (
              <li key={e.index}>
                <button className={'err-item' + (active ? ' active' : '')} onClick={() => p.onSelect(e.index)} data-testid={'error-item-' + e.index}>
                  {p.solved[e.index] ? (
                    <span className="err-solved-mark" title="Resuelto" data-testid={'error-solved-' + e.index}>✓</span>
                  ) : (
                    <ClassIcon cls={e.cls} size={22} />
                  )}
                  <span className="err-move">
                    {label(e.index)} {fmtSan(m.san, notation, m.color)}
                  </span>
                  <span className="err-tag" style={{ color: CLASS_INFO[e.cls].color }}>{e.cls === 'blunder' ? 'Blunder' : 'Error'}</span>
                  <span className="err-eval">
                    {formatScore(evals[e.index]?.white)} → {formatScore(evals[e.index + 1]?.white)}
                  </span>
                  {active && showSolution && selAn?.bestSan && (
                    <span className="err-best" data-testid="error-best-inline">Mejor: {fmtSan(selAn.bestSan, notation, m.color)}</span>
                  )}
                </button>
              </li>
            );
          })}
        </ul>
      )}

      {sel != null && selMove && selAn && (
        <div className="err-detail" data-testid="error-detail">
          <div className="err-detail-title">
            <ClassIcon cls={selAn.classification} size={22} />
            <span>
              {label(sel)} {fmtSan(selMove.san, notation, selMove.color)} · {selAn.classification === 'blunder' ? 'Blunder' : 'Error'} ·{' '}
              {selMove.color === 'w' ? 'blancas' : 'negras'}
            </span>
          </div>

          {!retrying && (
            <div className="row wrap">
              <button className="btn primary" onClick={p.onRetryStart} data-testid="retry-start">
                🔁 Reintentar
              </button>
            </div>
          )}

          {retrying && (
            <div className={'retry-box retry-' + p.retry.status} data-testid="retry-box" data-status={p.retry.status}>
              {p.retry.status === 'trying' && !p.retry.wrongSan && (
                <div data-testid="retry-prompt">
                  Mueve en el tablero la jugada que crees que era la mejor para las {selMove.color === 'w' ? 'blancas' : 'negras'}.
                </div>
              )}
              {p.retry.status === 'trying' && p.retry.wrongSan && (
                <div className="retry-msg bad" data-testid="retry-wrong">
                  <span className="retry-msg-icon">✗</span>
                  <span>
                    <strong>{p.retry.repeated ? 'Esa fue la de la partida — inténtalo de nuevo' : 'Inténtalo de nuevo'}</strong>
                    {!p.retry.repeated && <span> {fmtSan(p.retry.wrongSan, notation, selMove.color)} no es la mejor jugada.</span>}
                    {p.retry.attempts > 1 && <span className="muted small"> (llevas {p.retry.attempts} intentos)</span>}
                  </span>
                </div>
              )}
              {p.retry.status === 'solved' && (
                <div className="retry-msg good" data-testid="retry-correct">
                  <span className="retry-msg-icon">✓</span>
                  <span>
                    <strong>¡Muy bien! Resolviste el error</strong>{' '}
                    {fmtSan(p.retry.san, notation, selMove.color)} {p.retry.equivalent ? 'es prácticamente igual de buena que la mejor jugada' : 'es la mejor jugada'}.
                  {bestLine && <div className="retry-line">Línea ganadora: {bestLine}</div>}
                  </span>
                </div>
              )}
              {p.retry.status === 'revealed' && (
                <div data-testid="retry-solution">
                  La mejor jugada era <strong>{fmtSan(selAn.bestSan, notation, selMove.color)}</strong>.
                  {bestLine && <div className="retry-line">Línea: {bestLine}</div>}
                  <div className="muted small">En la partida jugaste {fmtSan(selMove.san, notation, selMove.color)}.</div>
                </div>
              )}
              <div className="row wrap">
                {p.retry.status === 'trying' && (
                  <button className="btn ghost" onClick={p.onReveal} data-testid="retry-solution-btn">
                    Ver solución
                  </button>
                )}
                {(p.retry.status === 'solved' || p.retry.status === 'revealed') && (
                  <button className="btn ghost" onClick={p.onRetryStart} data-testid="retry-again">
                    🔁 Reintentar
                  </button>
                )}
                {p.hasNext && (
                  <button className="btn" onClick={p.onNext} data-testid="retry-next">
                    Siguiente error ▶
                  </button>
                )}
                <button className="btn ghost" onClick={p.onRetryExit} data-testid="retry-exit">
                  Salir
                </button>
              </div>
            </div>
          )}

          <div className="claude-box">
            <div className="row wrap">
              <button
                className="btn claude-btn"
                onClick={() => askClaude(false)}
                disabled={!!claude?.loading}
                data-testid="claude-ask"
              >
                {claude?.loading ? 'Claude está pensando…' : '🤖 Pídele a Claude que te explique el error'}
              </button>
              {claude?.text && (
                <button className="btn ghost small-btn" onClick={() => askClaude(true)} data-testid="claude-again">
                  Reconsultar
                </button>
              )}
            </div>
            <div className="muted small">Solo consulta a Claude cuando pulsas el botón (unos centavos por consulta).</div>
            {claude?.error && <div className="error" data-testid="claude-error">{claude.error}</div>}
            {claude?.text && (
              <>
                {claude.cached && <div className="muted small">Explicación guardada de esta sesión (no gastó créditos otra vez).</div>}
                <RichText text={claude.text} />
              </>
            )}
          </div>
        </div>
      )}

      <details
        className="claude-key"
        open={keyOpen}
        onToggle={(e) => setKeyOpen((e.currentTarget as HTMLDetailsElement).open)}
        data-testid="claude-key-box"
      >
        <summary>🔑 Clave de Claude {savedKey ? <span className="muted small">(guardada)</span> : <span className="muted small">(sin guardar)</span>}</summary>
        <div className="claude-key-body">
          <input
            ref={keyInput}
            type="password"
            autoComplete="off"
            placeholder={savedKey ? '•••••••• (ya hay una clave guardada)' : 'Pega aquí tu clave sk-ant-…'}
            value={keyDraft}
            onChange={(e) => setKeyDraft(e.target.value)}
            data-testid="claude-key-input"
          />
          <div className="row wrap">
            <button
              className="btn"
              disabled={!keyDraft.trim()}
              onClick={() => {
                const v = keyDraft.trim();
                try {
                  localStorage.setItem(CLAUDE_KEY_STORAGE, v);
                } catch {
                  /* ignorar */
                }
                setSavedKey(v);
                setKeyDraft('');
                setKeyMsg('Clave guardada.');
              }}
              data-testid="claude-key-save"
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
                setKeyDraft('');
                setKeyMsg('Clave borrada.');
              }}
              data-testid="claude-key-delete"
            >
              Borrar
            </button>
          </div>
          <div className="muted small">Tu clave se guarda solo en este navegador y nunca se sube a ningún servidor nuestro.</div>
          {keyMsg && <div className="small" data-testid="claude-key-msg">{keyMsg}</div>}
        </div>
      </details>
    </div>
  );
}

/** ¿La jugada uci es aceptable como solución? (la mejor, o la 2.ª línea si es casi igual de buena) */
export function isAcceptable(uci: string, before: PositionEval | undefined, bestUci: string | undefined): { ok: boolean; equivalent: boolean } {
  if (bestUci && uci === bestUci) return { ok: true, equivalent: false };
  const lines = before?.lines ?? [];
  if (lines[0] && lines[0].pv[0] === uci) return { ok: true, equivalent: false };
  const second = lines[1];
  if (second && second.pv[0] === uci && lines[0] && lineWin(lines[0]) - lineWin(second) <= 3) return { ok: true, equivalent: true };
  return { ok: false, equivalent: false };
}

/** SAN de una jugada uci en una posición (o null si es ilegal) */
export function uciToSan(fen: string, uci: string): string | null {
  try {
    const c = new Chess(fen);
    return c.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] }).san;
  } catch {
    return null;
  }
}

export { lineaEs, sanEs };
