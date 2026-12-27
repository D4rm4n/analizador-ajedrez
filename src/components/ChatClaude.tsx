import { useEffect, useMemo, useRef, useState } from 'react';
import type { Color, MoveAnalysis, ParsedGame, PositionEval } from '../types';
import { formatScore, uciLineToSan } from '../analysis';
import { CLASS_INFO } from '../classes';
import { buildFichaError, buildFichaPosicion, etiquetaJugada, sanEs } from '../ficha';
import { buildInforme } from './GmDiagnosis';
import { CLAUDE_KEY_STORAGE } from './ErrorsPanel';

const BAD = ['inaccuracy', 'mistake', 'blunder'];
/** Historial del chat por partida, solo en memoria (se pierde al recargar la página). */
const chatStore = new Map<string, ChatMsg[]>();

export interface ChatMsg {
  role: 'user' | 'assistant';
  text: string;
  /** jugada que estaba seleccionada cuando se hizo la pregunta */
  ctx?: string;
  error?: boolean;
}

interface Props {
  game: ParsedGame | null;
  analyses: (MoveAnalysis | undefined)[];
  evals: (PositionEval | undefined)[];
  complete: boolean;
  accuracy: Record<Color, number | null>;
  levels: Record<Color, { level: number; label: string } | null>;
  mySide: Color | null;
  /** posición mostrada en el tablero: 0 = inicial, k = después de la jugada k */
  ply: number;
}

function readKey(): string {
  try {
    return localStorage.getItem(CLAUDE_KEY_STORAGE) || '';
  } catch {
    return '';
  }
}

export const CHAT_SYSTEM = `Eres un Gran Maestro de ajedrez que hace de entrenador y conversa con Alejandro, un jugador de club que quiere mejorar. Hablas en español claro, directo y cercano, como un entrenador que revisa la partida junto a él.

Recibes datos VERIFICADOS generados por el analizador de partidas de Alejandro (Stockfish + chess.js): un RESUMEN VERIFICADO DE LA PARTIDA y la ficha de la POSICIÓN Y JUGADA ACTUALMENTE SELECCIONADA en el tablero.

Reglas estrictas:
- Esos datos verificados son la única fuente de verdad. Está PROHIBIDO inventar piezas, casillas, jugadas, variantes o cifras que no estén en ellos. Solo menciona jugadas que aparezcan en la ficha, en el resumen o en las líneas de Stockfish.
- No calcules variantes por tu cuenta ni propongas jugadas distintas a las de Stockfish. Si hace falta una línea, usa la línea única de Stockfish.
- Usa notación española (C = caballo, A = alfil, T = torre, D = dama, R = rey).
- Responde exactamente lo que Alejandro preguntó, sin desviarte.
- Si pregunta por una jugada, explícale el POR QUÉ (qué cedió o qué logró) y el plan concreto que debía seguir o que se abre.
- Si pregunta por mentalidad, táctica o mejora general, básate en patrones concretos de ESTA partida (sus errores, las fases donde falló, las ventajas que dejó escapar), no en consejos genéricos.
- Si la pregunta se refiere a "esta jugada" o "aquí", usa la jugada y posición actualmente seleccionada que aparece en los datos.
- Si los datos no alcanzan para responder algo con seguridad, dilo con honestidad en vez de inventar.
- Sé conciso (normalmente entre 2 y 5 párrafos cortos o una lista breve) para que tu respuesta siempre termine completa. Nada de introducciones largas ni despedidas.`;

/** Texto con formato sencillo: negritas, títulos y listas. */
function RichText({ text }: { text: string }) {
  const lines = text.split(/\n/);
  return (
    <div className="chat-rich">
      {lines.map((line, i) => {
        if (!line.trim()) return null;
        const clean = line.replace(/^#+\s*/, '');
        const bullet = /^\s*[-*•]\s+/.test(clean);
        const body = bullet ? clean.replace(/^\s*[-*•]\s+/, '') : clean;
        return (
          <p key={i} className={bullet ? 'chat-li' : ''}>
            {bullet && <span className="chat-bullet">• </span>}
            {body.split(/(\*\*[^*]+\*\*)/g).map((part, j) =>
              part.startsWith('**') && part.endsWith('**') ? <strong key={j}>{part.slice(2, -2)}</strong> : <span key={j}>{part}</span>,
            )}
          </p>
        );
      })}
    </div>
  );
}

export function chatContextLabel(game: ParsedGame, analyses: (MoveAnalysis | undefined)[], evals: (PositionEval | undefined)[], ply: number): string {
  if (ply <= 0) return 'Posición inicial · Resumen de la partida';
  const m = game.moves[ply - 1];
  if (!m) return 'Posición inicial · Resumen de la partida';
  const a = analyses[ply - 1];
  const sym = a ? CLASS_INFO[a.classification].symbol : '';
  const mark = sym && /^[!?]+$/.test(sym) ? sym : '';
  const before = evals[ply - 1]?.white;
  const after = evals[ply]?.white;
  const ev = before && after ? ' (' + formatScore(before) + ' → ' + formatScore(after) + ')' : '';
  return 'Jugada ' + etiquetaJugada(m.fenBefore, m.san) + mark + ev + ' · Resumen de la partida';
}

/** Bloque verificado de la jugada / posición seleccionada. */
function buildContextoActual(game: ParsedGame, analyses: (MoveAnalysis | undefined)[], evals: (PositionEval | undefined)[], ply: number): string {
  const out: string[] = [];
  out.push('=== POSICIÓN Y JUGADA ACTUALMENTE SELECCIONADA EN EL TABLERO ===');
  if (ply <= 0) {
    out.push('El tablero muestra la POSICIÓN INICIAL de la partida (todavía no se ha seleccionado ninguna jugada).');
  } else {
    const m = game.moves[ply - 1];
    const a = analyses[ply - 1];
    const quien = m.color === 'w' ? 'Blancas' : 'Negras';
    out.push('Jugada seleccionada: ' + etiquetaJugada(m.fenBefore, m.san) + ' (la jugó ' + quien + ').');
    if (a) {
      const bad = BAD.includes(a.classification);
      out.push(
        buildFichaError({
          fenBefore: m.fenBefore,
          playedSan: m.san,
          cls: a.classification === 'blunder' ? 'blunder' : 'mistake',
          clsLabel: CLASS_INFO[a.classification].label.toLowerCase(),
          contexto: 'jugada',
          evalBefore: evals[ply - 1]?.white,
          evalAfter: evals[ply]?.white,
          bestSan: a.bestSan,
          bestLineSan: a.bestLineSan.slice(0, 8),
          punishLineSan: bad ? [m.san, ...a.afterLineSan.slice(0, 6)] : a.afterLineSan.length ? [m.san, ...a.afterLineSan.slice(0, 5)] : [],
        }),
      );
    } else {
      out.push('(Esta jugada todavía no tiene análisis de Stockfish.)');
    }
  }
  const fenNow = ply <= 0 ? game.startFen : game.moves[ply - 1].fenAfter;
  const evNow = evals[ply];
  const lineNow = evNow?.lines?.[0] ? uciLineToSan(fenNow, evNow.lines[0].pv, 8) : [];
  out.push('');
  out.push(buildFichaPosicion(fenNow, evNow?.white, lineNow));
  const next: string[] = [];
  for (let k = ply; k < Math.min(game.moves.length, ply + 4); k++) {
    const mv = game.moves[k];
    if (mv.color === 'w') next.push(Math.floor(k / 2) + 1 + '.');
    else if (k === ply) next.push(Math.floor(k / 2) + 1 + '…');
    next.push(sanEs(mv.san));
  }
  if (next.length) out.push('Siguientes jugadas que se hicieron en la partida: ' + next.join(' '));
  return out.join('\n');
}

export default function ChatClaude(p: Props) {
  const gameId = useMemo(
    () => (p.game ? p.game.headers.White + '|' + p.game.headers.Black + '|' + p.game.headers.Date + '|' + p.game.moves.map((m) => m.uci).join('') : ''),
    [p.game],
  );
  const [msgs, setMsgs] = useState<ChatMsg[]>(() => chatStore.get(gameId) ?? []);
  const msgsRef = useRef(msgs);
  const gameIdRef = useRef(gameId);
  useEffect(() => {
    if (gameIdRef.current !== gameId) {
      gameIdRef.current = gameId;
      const m = chatStore.get(gameId) ?? [];
      msgsRef.current = m;
      setMsgs(m);
      setLoading(false);
    }
  }, [gameId]);

  const [side, setSide] = useState<Color>(p.mySide ?? 'w');
  const lastSide = useRef(p.mySide);
  const lastGame = useRef(gameId);
  useEffect(() => {
    if (lastGame.current !== gameId || lastSide.current !== p.mySide) {
      lastGame.current = gameId;
      lastSide.current = p.mySide;
      setSide(p.mySide ?? 'w');
    }
  }, [gameId, p.mySide]);

  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [keyOpen, setKeyOpen] = useState(false);
  const [savedKey, setSavedKey] = useState(readKey);
  const [draft, setDraft] = useState('');
  const [keyMsg, setKeyMsg] = useState('');
  const keyInputRef = useRef<HTMLInputElement>(null);
  const textRef = useRef<HTMLTextAreaElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const abortRef = useRef<AbortController | null>(null);

  const ctxLabel = p.game ? chatContextLabel(p.game, p.analyses, p.evals, p.ply) : '';

  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [msgs, loading]);

  const update = (id: string, next: ChatMsg[]) => {
    chatStore.set(id, next);
    if (gameIdRef.current === id) {
      msgsRef.current = next;
      setMsgs(next);
    }
  };

  const openKey = (msg: string) => {
    setKeyOpen(true);
    setKeyMsg(msg);
    setTimeout(() => keyInputRef.current?.focus(), 50);
  };

  const send = async (raw: string) => {
    const q = raw.trim();
    if (!q || !p.game || !p.complete || loading) return;
    const key = readKey();
    if (!key) {
      setInput(q);
      openKey('Pega aquí tu clave de Claude, pulsa Guardar y luego Enviar.');
      return;
    }
    const id = gameId;
    const game = p.game;
    const ctx = chatContextLabel(game, p.analyses, p.evals, p.ply);
    const prev = msgsRef.current.filter((m) => !m.error);
    // últimos 6 mensajes previos (3 pares), empezando siempre por una pregunta del usuario
    let hist = prev.slice(-6);
    while (hist.length && hist[0].role !== 'user') hist = hist.slice(1);
    const apiMsgs: { role: 'user' | 'assistant'; content: string }[] = [];
    for (const m of hist) {
      const content = m.role === 'user' && m.ctx ? '[Pregunta hecha con: ' + m.ctx + ']\n' + m.text : m.text;
      const last = apiMsgs[apiMsgs.length - 1];
      if (last && last.role === m.role) last.content += '\n\n' + content;
      else apiMsgs.push({ role: m.role, content });
    }
    if (apiMsgs.length && apiMsgs[apiMsgs.length - 1].role === 'user') apiMsgs.pop();
    apiMsgs.push({ role: 'user', content: '[Pregunta hecha con el tablero en: ' + ctx + ']\n' + q });

    const informe = buildInforme(game, p.analyses, p.evals, p.accuracy, p.levels, side);
    const actual = buildContextoActual(game, p.analyses, p.evals, p.ply);
    const system =
      CHAT_SYSTEM +
      '\n\nAlejandro juega en esta conversación con ' + (side === 'w' ? 'BLANCAS' : 'NEGRAS') + '. Cuando diga "yo" o "mi", se refiere a ese bando.\n\n=== RESUMEN VERIFICADO DE LA PARTIDA ===\n' +
      informe +
      '\n\n' +
      actual;

    const withUser = [...msgsRef.current, { role: 'user' as const, text: q, ctx }];
    update(id, withUser);
    setInput('');
    setLoading(true);
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    try {
      const res = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        signal: ctrl.signal,
        headers: {
          'content-type': 'application/json',
          'x-api-key': key,
          'anthropic-version': '2023-06-01',
          'anthropic-dangerous-direct-browser-access': 'true',
        },
        body: JSON.stringify({
          model: 'claude-sonnet-4-6',
          max_tokens: 650,
          temperature: 0.3,
          system,
          messages: apiMsgs,
        }),
      });
      if (!res.ok) {
        let msg = 'Claude respondió con un error (' + res.status + ').';
        if (res.status === 401) msg = 'La clave de Claude no es válida. Revísala en «🔑 Clave de Claude».';
        else if (res.status === 429) msg = 'Claude está recibiendo muchas consultas. Espera un momento y vuelve a intentar.';
        else if (res.status === 400) msg = 'Claude rechazó la consulta. Revisa tu clave o tus créditos en Anthropic.';
        update(id, [...withUser, { role: 'assistant', text: msg, error: true }]);
        return;
      }
      const data = await res.json();
      const text = (data.content || [])
        .filter((b: { type: string }) => b.type === 'text')
        .map((b: { text: string }) => b.text)
        .join('\n')
        .trim();
      update(id, [...withUser, text ? { role: 'assistant', text } : { role: 'assistant', text: 'Claude no devolvió texto. Intenta de nuevo.', error: true }]);
    } catch (e) {
      if ((e as { name?: string })?.name === 'AbortError') return;
      update(id, [...withUser, { role: 'assistant', text: 'No se pudo conectar con Claude. Revisa tu conexión a internet.', error: true }]);
    } finally {
      if (abortRef.current === ctrl) abortRef.current = null;
      if (gameIdRef.current === id) setLoading(false);
    }
  };

  const curCls = p.game && p.ply > 0 ? p.analyses[p.ply - 1]?.classification : undefined;
  const firstChip = curCls && BAD.includes(curCls) ? '¿Por qué esta jugada es un error?' : '¿Por qué funciona o falla esta jugada?';
  const chips = [firstChip, '¿Qué plan debería seguir aquí?', '¿Cómo mejoro mis tácticas según esta partida?', '¿Qué debo trabajar en mi mentalidad?'];

  const onChip = (q: string) => {
    if (!p.complete) return;
    if (!readKey()) {
      setInput(q);
      openKey('Pega aquí tu clave de Claude, pulsa Guardar y luego Enviar.');
      return;
    }
    void send(q);
  };

  const clear = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    setLoading(false);
    update(gameId, []);
  };

  const keyBox = (
    <details className="claude-key chat-key" open={keyOpen} onToggle={(e) => setKeyOpen((e.currentTarget as HTMLDetailsElement).open)} data-testid="chat-key-box">
      <summary>🔑 Clave de Claude {savedKey ? <span className="muted small">(guardada)</span> : <span className="muted small">(sin guardar)</span>}</summary>
      <div className="claude-key-body">
        <input
          ref={keyInputRef}
          type="password"
          autoComplete="off"
          placeholder={savedKey ? '•••••••• (ya hay una clave guardada)' : 'Pega aquí tu clave sk-ant-…'}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          data-testid="chat-key-input"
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
              setKeyMsg('Clave guardada. Ya puedes enviar tu pregunta.');
              setTimeout(() => textRef.current?.focus(), 50);
            }}
            data-testid="chat-key-save"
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
            data-testid="chat-key-delete"
          >
            Borrar
          </button>
        </div>
        <div className="muted small">Tu clave se guarda solo en este navegador y nunca se sube a ningún servidor nuestro.</div>
        {keyMsg && <div className="small">{keyMsg}</div>}
      </div>
    </details>
  );

  if (!p.game) {
    return (
      <div className="chat-panel" data-testid="chat-panel">
        <div className="chat-empty" data-testid="chat-empty">
          <div className="chat-empty-icon">💬</div>
          <h3>Chat con Claude</h3>
          <p>Primero carga y analiza una partida. Así Claude puede responder tus preguntas con base en el análisis de Stockfish y no inventar nada.</p>
        </div>
        {keyBox}
      </div>
    );
  }

  return (
    <div className="chat-panel" data-testid="chat-panel">
      <div className="chat-top">
        <div className="chat-ctx" data-testid="chat-context" title="Claude responde teniendo en cuenta la jugada que ves en el tablero y el resumen de la partida">
          <span className="chat-ctx-lbl">Contexto:</span> <span data-testid="chat-context-text">{ctxLabel}</span>
        </div>
        <div className="chat-top-row">
          <div className="seg gm-side" data-testid="chat-side" title="¿Con qué bando juegas?">
            {(['w', 'b'] as Color[]).map((c) => (
              <button key={c} className={side === c ? 'on' : ''} onClick={() => setSide(c)} data-testid={'chat-side-' + c}>
                {c === 'w' ? 'Blancas' : 'Negras'}
              </button>
            ))}
          </div>
          <button className="btn ghost small-btn" onClick={clear} disabled={!msgs.length && !loading} data-testid="chat-clear">
            Limpiar chat
          </button>
        </div>
        {keyBox}
      </div>

      <div className="chat-msgs" ref={listRef} data-testid="chat-msgs">
        {!msgs.length && (
          <div className="chat-welcome" data-testid="chat-welcome">
            <strong>Pregúntale a Claude lo que quieras sobre esta partida.</strong>
            <div className="muted small">
              Por ejemplo: por qué una jugada fue un error, qué plan seguir, cómo mejorar tus tácticas o tu mentalidad. Claude responde con base en el análisis de esta partida y en la jugada que tengas en el tablero.
            </div>
            <div className="muted small">Solo se consulta a Claude cuando envías un mensaje.</div>
          </div>
        )}
        {msgs.map((m, i) => (
          <div key={i} className={'chat-row ' + m.role} data-testid={'chat-msg-' + m.role}>
            <div className={'chat-bubble ' + m.role + (m.error ? ' err' : '')}>
              {m.role === 'user' && m.ctx && <div className="chat-bubble-ctx">{m.ctx.replace(' · Resumen de la partida', '')}</div>}
              {m.role === 'assistant' ? <RichText text={m.text} /> : <div className="chat-user-text">{m.text}</div>}
            </div>
          </div>
        ))}
        {loading && (
          <div className="chat-row assistant" data-testid="chat-thinking">
            <div className="chat-bubble assistant thinking">Claude está pensando…</div>
          </div>
        )}
      </div>

      <div className="chat-chips" data-testid="chat-chips">
        {chips.map((q, i) => (
          <button key={q} className="chat-chip" onClick={() => onChip(q)} disabled={!p.complete || loading} data-testid={'chat-chip-' + i}>
            {q}
          </button>
        ))}
      </div>

      {!p.complete && <div className="muted small chat-wait">Podrás preguntarle a Claude cuando termine el análisis de la partida.</div>}

      <div className="chat-input-row">
        <textarea
          ref={textRef}
          rows={2}
          value={input}
          placeholder="Escribe tu pregunta a Claude… (Enter envía, Shift+Enter salto de línea)"
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              void send(input);
            }
          }}
          disabled={!p.complete}
          data-testid="chat-input"
        />
        <button className="btn claude-btn" onClick={() => void send(input)} disabled={!p.complete || loading || !input.trim()} data-testid="chat-send">
          Enviar
        </button>
      </div>
    </div>
  );
}
