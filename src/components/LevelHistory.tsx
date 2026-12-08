import { useEffect, useMemo, useRef, useState } from 'react';
import {
  HISTORY_EVENT,
  clearHistory,
  exportHistoryJson,
  importHistoryJson,
  loadHistory,
  myLevel,
  removeHistory,
  type LevelRecord,
  type PaceSummary,
  summarizeByPace,
} from '../history';

export default function LevelHistory() {
  const [games, setGames] = useState<LevelRecord[]>(() => loadHistory());
  const [msg, setMsg] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const onChange = () => setGames(loadHistory());
    window.addEventListener(HISTORY_EVENT, onChange);
    return () => window.removeEventListener(HISTORY_EVENT, onChange);
  }, []);

  const cards = useMemo(() => summarizeByPace(games), [games]);

  const download = () => {
    const blob = new Blob([exportHistoryJson(games)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'mi-nivel.json';
    a.click();
    URL.revokeObjectURL(url);
  };

  const onImport = async (f: File) => {
    const text = await f.text();
    const r = importHistoryJson(text);
    setGames(loadHistory());
    setMsg(r.ok ? `Importadas ${r.added} partidas nuevas y actualizadas ${r.updated}.` : r.error || 'No se pudo importar.');
  };

  return (
    <div className="nivel-panel" data-testid="my-level">
      <h2>Mi nivel</h2>
      <p className="muted">
        Cada partida que analices se guarda en este navegador, agrupada por ritmo. Puedes exportar el historial para no perderlo.
      </p>
      <div className="row wrap">
        <button className="btn ghost" onClick={download} disabled={!games.length} data-testid="nivel-export">
          Exportar JSON
        </button>
        <label className="btn ghost file">
          Importar JSON
          <input
            ref={fileRef}
            type="file"
            accept="application/json,.json"
            data-testid="nivel-import"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) onImport(f);
              e.target.value = '';
            }}
          />
        </label>
        {games.length > 0 && (
          <button
            className="btn ghost"
            data-testid="nivel-clear"
            onClick={() => {
              if (window.confirm('¿Borrar todo el historial de nivel de este navegador?')) {
                clearHistory();
                setGames([]);
              }
            }}
          >
            Borrar todo
          </button>
        )}
      </div>
      {msg && <div className="muted small">{msg}</div>}

      {cards.length === 0 && (
        <p className="muted" data-testid="nivel-empty">
          Todavía no hay partidas. Analiza una y su nivel aparecerá aquí.
        </p>
      )}

      {cards.map((c) => (
        <PaceCard
          key={c.pace}
          card={c}
          onRemove={(id) => {
            setGames(removeHistory(id));
          }}
        />
      ))}
    </div>
  );
}

function PaceCard({ card, onRemove }: { card: PaceSummary; onRemove: (id: string) => void }) {
  const [open, setOpen] = useState(false);
  const fide = card.fide;
  return (
    <div className="nivel-card fide" data-testid={'nivel-card-' + card.pace}>
      <div className="fide-head">
        <h3>{card.label}</h3>
        <span className={'nivel-conf nivel-conf-' + card.confidence} title="Confianza según el número de partidas: baja con menos de 10, media de 10 a 29, alta con 30 o más.">
          confianza {card.confidence}
        </span>
      </div>
      <div className="nivel-stats">
        <div>
          <div className="nivel-num">{card.n}</div>
          <div className="muted small">{card.n === 1 ? 'partida' : 'partidas'}</div>
        </div>
        <div>
          <div className="nivel-num" data-testid={'nivel-avg-' + card.pace}>{card.averageLevel ?? '—'}</div>
          <div className="muted small">nivel promedio</div>
        </div>
        <div>
          <div className="nivel-num" data-testid={'nivel-fide-' + card.pace}>{fide ? fide.rp : '—'}</div>
          <div className="muted small">desempeño FIDE</div>
        </div>
        {card.trend.length >= 2 && (
          <Sparkline values={card.trend} />
        )}
      </div>
      {fide && (
        <div className="muted small">
          Promedio de rivales {fide.ra} · {fide.points} pts en {fide.n}
        </div>
      )}
      <button className="btn ghost small-btn" onClick={() => setOpen((v) => !v)} data-testid={'nivel-toggle-' + card.pace}>
        {open ? 'Ocultar partidas' : `Ver partidas (${card.total})`}
      </button>
      {open && (
        <ul className="nivel-games">
          {card.games.map((g) => {
            const mine = myLevel(g);
            const opp = g.userColor === 'w' ? g.black : g.userColor === 'b' ? g.white : `${g.white} vs ${g.black}`;
            const when = formatDate(g.date);
            return (
              <li key={g.id}>
                <span className="gi-main">
                  <span className="gi-opp">
                    {g.userColor ? (
                      <>
                        <span className={'dot ' + (g.userColor === 'w' ? 'dot-w' : 'dot-b')} /> vs {opp}
                      </>
                    ) : (
                      <>{opp}</>
                    )}
                    {mine != null && <em> · {mine}</em>}
                  </span>
                  <span className="gi-meta">
                    {when}
                    {g.result && g.result !== '*' ? ` · ${g.result}` : ''}
                    {g.userColor == null ? ' · marca con qué bando jugaste' : ''}
                  </span>
                </span>
                <button className="btn ghost small-btn" title="Borrar esta partida" onClick={() => onRemove(g.id)} data-testid="nivel-del">
                  Borrar
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function Sparkline({ values }: { values: number[] }) {
  const w = 92;
  const h = 36;
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = Math.max(20, max - min);
  const pad = 3;
  const pts = values.map((v, i) => {
    const x = pad + (i * (w - pad * 2)) / (values.length - 1);
    const y = h - pad - ((v - min) / span) * (h - pad * 2);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });
  return (
    <svg className="nivel-spark" viewBox={`0 0 ${w} ${h}`} width={w} height={h} aria-hidden="true">
      <polyline fill="none" stroke="var(--green)" strokeWidth="2" points={pts.join(' ')} />
    </svg>
  );
}

function formatDate(iso: string): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return '';
  return new Date(t).toLocaleDateString('es-ES', { day: '2-digit', month: 'short', year: 'numeric' });
}
