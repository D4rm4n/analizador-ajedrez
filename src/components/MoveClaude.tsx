import { useEffect, useRef, useState } from 'react';
import type { MoveAnalysis, PlyMove, PositionEval } from '../types';
import { CLASS_INFO } from '../classes';
import { buildFichaError, CLAUDE_SYSTEM, CLAUDE_SYSTEM_GOOD } from '../ficha';
import { CLAUDE_KEY_STORAGE } from './ErrorsPanel';

// mismo caché que la pestaña Errores (posición + jugada)
const CACHE_PREFIX = 'analizador_claude_error:';
const BAD = ['inaccuracy', 'mistake', 'blunder'];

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

function RichText({ text }: { text: string }) {
  return (
    <div className="claude-text" data-testid="move-claude-text">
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

interface Props {
  move: PlyMove;
  an: MoveAnalysis;
  evalBefore?: PositionEval;
  evalAfter?: PositionEval;
}

export default function MoveClaude({ move, an, evalBefore, evalAfter }: Props) {
  const cacheKey = move.fenBefore + '|' + move.uci;
  const bad = BAD.includes(an.classification);
  const [state, setState] = useState<{ text?: string; loading?: boolean; error?: string; cached?: boolean } | null>(null);
  useEffect(() => {
    const c = cacheGet(cacheKey);
    setState(c ? { text: c, cached: true } : null);
  }, [cacheKey]);

  const [keyOpen, setKeyOpen] = useState(false);
  const [savedKey, setSavedKey] = useState(readKey);
  const [draft, setDraft] = useState('');
  const [keyMsg, setKeyMsg] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);

  const ask = async (force = false) => {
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
        setState({ text: c, cached: true });
        return;
      }
    }
    const label = CLASS_INFO[an.classification].label;
    const ficha = buildFichaError({
      fenBefore: move.fenBefore,
      playedSan: move.san,
      cls: an.classification === 'blunder' ? 'blunder' : 'mistake',
      clsLabel: label.toLowerCase(),
      contexto: 'jugada',
      evalBefore: evalBefore?.white,
      evalAfter: evalAfter?.white,
      bestSan: an.bestSan,
      bestLineSan: an.bestLineSan.slice(0, 8),
      punishLineSan: bad ? [move.san, ...an.afterLineSan.slice(0, 6)] : [],
    });
    setState({ loading: true });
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
          system: bad ? CLAUDE_SYSTEM : CLAUDE_SYSTEM_GOOD,
          messages: [{ role: 'user', content: ficha + '\n\nExplícame esta jugada siguiendo los 3 puntos indicados.' }],
        }),
      });
      if (!res.ok) {
        let msg = 'Claude respondió con un error (' + res.status + ').';
        if (res.status === 401) msg = 'La clave de Claude no es válida. Revísala en la cajita «Clave de Claude».';
        else if (res.status === 429) msg = 'Claude está recibiendo muchas consultas. Espera un momento y vuelve a intentar.';
        setState({ error: msg });
        return;
      }
      const data = await res.json();
      const text = (data.content || [])
        .filter((b: { type: string }) => b.type === 'text')
        .map((b: { text: string }) => b.text)
        .join('\n')
        .trim();
      if (!text) {
        setState({ error: 'Claude no devolvió texto. Intenta de nuevo.' });
        return;
      }
      cacheSet(cacheKey, text);
      setState({ text });
    } catch {
      setState({ error: 'No se pudo conectar con Claude. Revisa tu conexión a internet.' });
    }
  };

  return (
    <div className="move-claude" data-testid="move-claude">
      <div className="row wrap">
        <button className="btn claude-btn" onClick={() => ask(false)} disabled={!!state?.loading} data-testid="move-claude-ask">
          {state?.loading ? 'Claude está pensando…' : '🤖 Pídele a Claude que te explique esta jugada'}
        </button>
        {state?.text && (
          <button className="btn ghost small-btn" onClick={() => ask(true)} data-testid="move-claude-again">
            Reconsultar
          </button>
        )}
      </div>
      {state?.error && <div className="error">{state.error}</div>}
      {state?.text && (
        <>
          {state.cached && <div className="muted small">Explicación guardada de esta sesión (no gastó créditos otra vez).</div>}
          <RichText text={state.text} />
        </>
      )}
      <details className="claude-key" open={keyOpen} onToggle={(e) => setKeyOpen((e.currentTarget as HTMLDetailsElement).open)} data-testid="move-claude-key-box">
        <summary>🔑 Clave de Claude {savedKey ? <span className="muted small">(guardada)</span> : <span className="muted small">(sin guardar)</span>}</summary>
        <div className="claude-key-body">
          <input
            ref={inputRef}
            type="password"
            autoComplete="off"
            placeholder={savedKey ? '•••••••• (ya hay una clave guardada)' : 'Pega aquí tu clave sk-ant-…'}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            data-testid="move-claude-key-input"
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
