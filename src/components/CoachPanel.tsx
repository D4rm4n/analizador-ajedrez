import { useState } from 'react';
import { TIP_INFO, type CoachTip, type TipPart } from '../coach';
import { fmtSan, type Notation } from '../classes';
import type { Color } from '../types';

/** Muestra "46.Rc5??" con la notación elegida (figuras / española / inglesa) */
function PartText({ part, notation, onSelect }: { part: TipPart; notation: Notation; onSelect: (ply: number) => void }) {
  if ('text' in part) return <>{part.text}</>;
  if ('san' in part) return <>{part.prefix + fmtSan(part.san, notation, part.color)}</>;
  const m = /^(\d+)(\.{1,3})(.*?)(\?\?|\?!|\?)?$/.exec(part.label);
  const label = m ? `${m[1]}${m[2]}${fmtSan(m[3], notation, part.color)}${m[4] ?? ''}` : part.label;
  return (
    <button className="tip-move" onClick={() => onSelect(part.ply)} title="Ver esta jugada en el tablero">
      {label}
    </button>
  );
}

export default function CoachPanel({
  tips,
  names,
  notation,
  onSelect,
  done,
  userColor,
}: {
  tips: Record<Color, CoachTip[]>;
  names: Record<Color, string>;
  notation: Notation;
  onSelect: (ply: number) => void;
  done: boolean;
  userColor?: Color;
}) {
  const [side, setSide] = useState<Color>(userColor ?? 'w');
  const list = tips[side];
  return (
    <div className="coach" data-testid="coach">
      <div className="coach-head">
        <h3>💡 Consejos de entrenamiento</h3>
        <div className="seg small-seg">
          {(['w', 'b'] as Color[]).map((c) => (
            <button key={c} className={side === c ? 'on' : ''} onClick={() => setSide(c)} data-testid={'coach-side-' + c}>
              <span className={'dot ' + (c === 'w' ? 'dot-w' : 'dot-b')} /> {names[c]}
            </button>
          ))}
        </div>
      </div>
      {!done && <div className="muted small">Los consejos aparecen cuando termina el análisis.</div>}
      {done && list.length === 0 && <div className="muted small">Sin consejos para esta partida.</div>}
      {done &&
        list.map((t) => (
          <div key={t.tag} className={'tip tip-' + t.tag} data-testid={'tip-' + t.tag} data-side={side}>
            <div className="tip-title">
              <span>{TIP_INFO[t.tag].icon}</span> {t.title}
            </div>
            <div className="tip-body">
              {t.parts.map((p, i) => (
                <PartText key={i} part={p} notation={notation} onSelect={onSelect} />
              ))}
            </div>
            {t.links.length > 0 && (
              <div className="tip-links">
                <span className="muted">Para entrenar:</span>{' '}
                {t.links.map((l, i) => (
                  <span key={l.url}>
                    {i > 0 && ' · '}
                    <a href={l.url} target="_blank" rel="noreferrer">
                      {l.label}
                    </a>
                  </span>
                ))}
              </div>
            )}
          </div>
        ))}
    </div>
  );
}
