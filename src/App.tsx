import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Chess } from 'chess.js';
import Board from './components/Board';
import EvalBar from './components/EvalBar';
import EvalGraph from './components/EvalGraph';
import Importer, { type ImportedGame } from './components/Importer';
import FreePanel, { isTerminal, type WhyInfo } from './components/FreePanel';
import { EngineControls, SoundControls } from './components/Controls';
import { MoveCard, MoveList, PlayerBar } from './components/ReviewParts';
import { Engine, LiveEngine, evaluatePosition, type LiveUpdate } from './engine';
import { START_FEN, classifyMove, gameAccuracy, lineToWhiteScore, materialBalance, parsePgn, sacrificeMap, winFor } from './analysis';
import MaterialGraph from './components/MaterialGraph';
import GambitStats from './components/GambitStats';
import LevelHistory from './components/LevelHistory';
import { saveAnalyzed } from './gambits';
import CoachPanel from './components/CoachPanel';
import { trainingTips, weaknessTags } from './coach';
import { gameLevels, parseEloInput, usableElo } from './fide';
import { PACE_LABELS, PACE_ORDER, classifyTimeControl, dateFromHeaders, detectUserColor, historyIds, upsertHistory, type Pace } from './history';
import { CLASS_INFO, CLASS_ORDER, ClassIcon, fmtLine, fmtSan, type Notation } from './classes';
import { SAMPLES } from './samples';
import { DEFAULT_ENGINE, DEFAULT_SOUND, depthCapMs, usePersistent, type EngineSettings } from './settings';
import { play, setMuted, setVolume, soundForSan } from './sound';
import { addLine, addMove, deleteNode, newTree, promote, type VTree } from './tree';
import GmDiagnosis from './components/GmDiagnosis';
import ChatClaude from './components/ChatClaude';
import ErrorsPanel, { isAcceptable, uciToSan, type RetryState } from './components/ErrorsPanel';
import type { Classification, Color, MoveAnalysis, ParsedGame, PositionEval, Score } from './types';

type Tab = 'summary' | 'moves' | 'errors' | 'chat' | 'free';
const GOOD: Classification[] = ['brilliant', 'great', 'best', 'excellent', 'good', 'book', 'forced'];

export default function App() {
  const [pgn, setPgn] = useState('');
  const [game, setGame] = useState<ParsedGame | null>(null);
  const [evals, setEvals] = useState<(PositionEval | undefined)[]>([]);
  const [ply, setPly] = useState(0);
  const [orientation, setOrientation] = useState<'white' | 'black'>('white');
  const [engineCfg, setEngineCfg] = usePersistent<EngineSettings>('aa.engine', DEFAULT_ENGINE);
  const [soundCfg, setSoundCfg] = usePersistent('aa.sound', DEFAULT_SOUND);
  const [prefs, setPrefs] = usePersistent<{ notation: Notation; liveLimit: number; pawnSacs: boolean }>('aa.prefs', { notation: 'figurine', liveLimit: 0, pawnSacs: true });
  const notation = prefs.notation;
  const [status, setStatus] = useState<'idle' | 'loading' | 'analyzing' | 'done' | 'error'>('idle');
  const [error, setError] = useState('');
  const [tab, setTab] = useState<Tab>('moves');
  const [showInput, setShowInput] = useState(true);
  const [engineName, setEngineName] = useState('Stockfish');
  const [usedCfg, setUsedCfg] = useState<EngineSettings>(engineCfg);
  const engineRef = useRef<Engine | null>(null);
  const runRef = useRef(0);
  const startedAt = useRef(0);
  const loadedPgn = useRef('');
  const loadedMeta = useRef<{ id: string; userColor: Color } | null>(null);
  const [inputTab, setInputTab] = useState<'review' | 'gambits' | 'level'>('review');
  const [paceChoice, setPaceChoice] = useState<Pace>('unclassified');
  const [colorChoice, setColorChoice] = useState<Color | null>(null);
  const [choiceKey, setChoiceKey] = useState('');
  const [elapsed, setElapsed] = useState(0);
  const [userColor, setUserColor] = useState<Color | undefined>(undefined);
  // ---- pestaña Errores / Reintentar ----
  const [errSel, setErrSel] = useState<number | null>(null);
  const [retry, setRetry] = useState<RetryState>({ status: 'idle' });
  const [retryFen, setRetryFen] = useState<{ fen: string; uci: string } | null>(null);
  const [boardSync, setBoardSync] = useState(0);
  // jugada fallida mostrada un instante antes de devolver la pieza
  const [wrongPreview, setWrongPreview] = useState<{ fen: string; uci: string } | null>(null);
  const wrongTimer = useRef<number | null>(null);
  // errores resueltos en esta partida (índice de jugada -> jugada acertada)
  const [solvedMap, setSolvedMap] = useState<Record<number, { san: string; equivalent: boolean }>>({});

  // ---- análisis libre ----
  const [tree, setTree] = useState<VTree | null>(null);
  const [cur, setCur] = useState(0);
  const [why, setWhy] = useState<WhyInfo | null>(null);
  const [live, setLive] = useState<LiveUpdate | null>(null);
  const liveRef = useRef<LiveEngine | null>(null);
  const [freeFenInput, setFreeFenInput] = useState('');

  useEffect(() => {
    setMuted(soundCfg.muted);
    setVolume(soundCfg.volume);
  }, [soundCfg]);

  const total = game?.moves.length ?? 0;
  const done = evals.filter(Boolean).length;
  const freeMode = tab === 'free' && !!tree && !showInput;

  const sacs = useMemo(() => (game ? sacrificeMap(game) : []), [game]);
  const cache = useRef(new Map<number, { b: PositionEval; a: PositionEval; r: MoveAnalysis }>());
  const analyses = useMemo<(MoveAnalysis | undefined)[]>(() => {
    if (!game) return [];
    return game.moves.map((m, i) => {
      const b = evals[i];
      const a = evals[i + 1];
      if (!b || !a) return undefined;
      const c = cache.current.get(i);
      if (c && c.b === b && c.a === a) return c.r;
      const r = classifyMove(m, game.moves[i - 1], b, a, sacs[i]);
      cache.current.set(i, { b, a, r });
      return r;
    });
  }, [game, evals, sacs]);

  const accuracy = useMemo(
    () => (game ? gameAccuracy(game.moves, analyses, evals) : { w: null, b: null }),
    [game, analyses, evals],
  );

  const analysisComplete = !!game && status === 'done' && evals.length >= game.moves.length + 1 && evals.every(Boolean);
  const [eloInput, setEloInput] = useState<{ w: string; b: string }>({ w: '', b: '' });
  const gameKey = game
    ? `${game.headers.White}|${game.headers.Black}|${game.headers.Date}|${game.headers.Result}|${game.moves.length}`
    : '';
  useEffect(() => {
    if (!game) {
      setEloInput({ w: '', b: '' });
      return;
    }
    setEloInput({
      w: usableElo(game.headers, 'w')?.toString() ?? '',
      b: usableElo(game.headers, 'b')?.toString() ?? '',
    });
  }, [game, gameKey]);
  const levels = useMemo(() => {
    if (!game) return { w: null, b: null };
    const judged = (c: Color) =>
      game.moves.reduce((n, m, i) => {
        const a = analyses[i];
        if (!a || m.color !== c) return n;
        if (a.classification === 'book' || a.classification === 'forced') return n;
        return n + 1;
      }, 0);
    return gameLevels({
      eloW: parseEloInput(eloInput.w),
      eloB: parseEloInput(eloInput.b),
      accW: accuracy.w,
      accB: accuracy.b,
      judgedW: judged('w'),
      judgedB: judged('b'),
    });
  }, [game, eloInput, accuracy, analyses]);
  const headerPace = useMemo(() => classifyTimeControl(game?.headers.TimeControl), [game]);
  const nameColor = useMemo(() => (game ? detectUserColor(game.headers) : null), [game]);
  if (choiceKey !== gameKey) {
    setChoiceKey(gameKey);
    const tc = classifyTimeControl(game?.headers.TimeControl);
    setPaceChoice(tc.fromHeader ? tc.pace : 'unclassified');
    setColorChoice(game ? (detectUserColor(game.headers) ?? loadedMeta.current?.userColor ?? null) : null);
  }
  const pace = headerPace.fromHeader ? headerPace.pace : paceChoice;
  const mySide = colorChoice;
  useEffect(() => {
    if (!game || !analysisComplete) return;
    if (levels.w == null && levels.b == null) return;
    const ids = historyIds(game, loadedMeta.current?.id);
    upsertHistory({
      id: ids.id,
      moveHash: ids.moveHash,
      at: Date.now(),
      date: dateFromHeaders(game.headers),
      white: game.headers.White || 'Blancas',
      black: game.headers.Black || 'Negras',
      eloW: parseEloInput(eloInput.w),
      eloB: parseEloInput(eloInput.b),
      result: game.headers.Result || '*',
      accW: accuracy.w,
      accB: accuracy.b,
      levelW: levels.w?.level ?? null,
      levelB: levels.b?.level ?? null,
      userColor: mySide,
      pace,
    });
  }, [game, gameKey, analysisComplete, eloInput, accuracy, levels, mySide, pace]);
  const tips = useMemo(() => {
    const r: Record<Color, ReturnType<typeof trainingTips>> = { w: [], b: [] };
    if (!game || !analysisComplete) return r;
    for (const c of ['w', 'b'] as Color[]) r[c] = trainingTips(game, analyses, evals, c);
    return r;
  }, [game, analyses, evals, analysisComplete]);

  const start = useCallback(
    async (text: string, opts: { userColor?: Color; keepView?: boolean; gameId?: string } = {}) => {
      setError('');
      let g: ParsedGame;
      try {
        g = await parsePgn(text);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        play('illegal');
        return;
      }
      loadedPgn.current = text;
      if (!opts.keepView) {
        loadedMeta.current = opts.gameId && opts.userColor ? { id: opts.gameId, userColor: opts.userColor } : null;
        setUserColor(opts.userColor);
      }
      const cfg = engineCfg;
      setUsedCfg(cfg);
      const run = ++runRef.current;
      engineRef.current?.terminate();
      cache.current.clear();
      setGame(g);
      setEvals([]);
      if (!opts.keepView) {
        setPly(0);
        setTab('moves');
        setOrientation(opts.userColor === 'b' ? 'black' : 'white');
        setTree(null);
        setWhy(null);
        setErrSel(null);
        setRetry({ status: 'idle' });
        setRetryFen(null);
        setWrongPreview(null);
        setSolvedMap({});
      }
      setShowInput(false);
      setStatus('loading');
      startedAt.current = performance.now();
      let engine: Engine;
      try {
        engine = new Engine(2);
        engineRef.current = engine;
        await Promise.race([
          engine.ready,
          new Promise((_, rej) => setTimeout(() => rej(new Error('El motor tardó demasiado en cargar.')), 30000)),
        ]);
      } catch (e) {
        setStatus('error');
        setError('No se pudo iniciar Stockfish: ' + (e instanceof Error ? e.message : String(e)));
        return;
      }
      if (run !== runRef.current) return;
      setEngineName(engine.name);
      setStatus('analyzing');
      engine.newGame();
      const ucis = g.moves.map((m) => m.uci);
      const arr: (PositionEval | undefined)[] = new Array(g.moves.length + 1).fill(undefined);
      const depth = cfg.mode === 'depth' ? cfg.depth : null;
      const ms = cfg.mode === 'depth' ? depthCapMs(cfg.depth) : cfg.ms;
      for (let i = 0; i <= g.moves.length; i++) {
        const fen = i === 0 ? g.startFen : g.moves[i - 1].fenAfter;
        const ev = await evaluatePosition(engine, g.startFen, ucis.slice(0, i), fen, depth, ms);
        if (run !== runRef.current) return;
        arr[i] = ev;
        setEvals([...arr]);
        setElapsed(performance.now() - startedAt.current);
      }
      setStatus('done');
      // guardar en caché el primer error del usuario (para "Mis gambitos")
      const meta = loadedMeta.current;
      if (meta) {
        try {
          const sm = sacrificeMap(g);
          const an = g.moves.map((m, i) => classifyMove(m, g.moves[i - 1], arr[i]!, arr[i + 1]!, sm[i]));
          const idx = g.moves.findIndex((m, i) => m.color === meta.userColor && ['mistake', 'blunder'].includes(an[i].classification));
          const acc = gameAccuracy(g.moves, an, arr);
          saveAnalyzed(meta.id, {
            firstError: idx >= 0 ? parseInt(g.moves[idx].fenBefore.split(' ')[5] || '1', 10) : null,
            userColor: meta.userColor,
            accuracy: acc[meta.userColor],
            weaknesses: weaknessTags(trainingTips(g, an, arr, meta.userColor)),
            at: Date.now(),
          });
        } catch {
          /* ignorar */
        }
      }
      if (!opts.keepView) setTab((t) => (t === 'moves' ? 'summary' : t));
    },
    [engineCfg],
  );

  useEffect(
    () => () => {
      engineRef.current?.terminate();
      liveRef.current?.terminate();
    },
    [],
  );

  /* ---------------- navegación de la partida ---------------- */
  const result = game?.headers.Result;
  const go = useCallback(
    (p: number) => {
      const np = Math.max(0, Math.min(total, p));
      if (game && np > ply) {
        const decisive = result === '1-0' || result === '0-1' || result === '1/2-1/2';
        play(soundForSan(game.moves[np - 1].san, np === total && decisive));
      }
      setPly(np);
    },
    [total, ply, game, result],
  );

  /* ---------------- análisis libre ---------------- */
  const curNode = tree ? tree.nodes[cur] : null;

  useEffect(() => {
    if (!freeMode || !curNode) {
      liveRef.current?.stop();
      return;
    }
    if (!liveRef.current) {
      liveRef.current = new LiveEngine(3);
    }
    const le = liveRef.current;
    le.onUpdate = (u) => setLive(u);
    setLive(null);
    if (isTerminal(curNode.fen)) {
      le.stop();
      return;
    }
    le.analyse(curNode.fen, prefs.liveLimit || null);
  }, [freeMode, curNode?.fen, prefs.liveLimit]);

  const liveLines = live && curNode && live.fen === curNode.fen ? live.lines : [];
  const liveScore: Score | undefined = useMemo(() => {
    if (!curNode) return undefined;
    const c = new Chess(curNode.fen);
    if (c.isCheckmate()) return { kind: 'mate', v: 0, mated: c.turn() };
    if (c.isStalemate() || c.isInsufficientMaterial()) return { kind: 'cp', v: 0 };
    if (!liveLines[0]) return undefined;
    return lineToWhiteScore(liveLines[0], c.turn());
  }, [curNode, liveLines]);

  const enterFree = useCallback((fen: string) => {
    const t = newTree(fen);
    setTree(t);
    setCur(t.root);
    setWhy(null);
    setTab('free');
    setShowInput(false);
  }, []);

  const currentFen = useCallback(() => {
    if (!game) return START_FEN;
    return ply > 0 ? game.moves[ply - 1].fenAfter : game.startFen;
  }, [game, ply]);

  const freeMove = useCallback(
    (uci: string) => {
      let t = tree;
      let from = cur;
      if (!freeMode || !t) {
        t = newTree(currentFen());
        from = t.root;
        setWhy(null);
        setTab('free');
        setShowInput(false);
      }
      const r = addMove(t, from, uci);
      if (!r) {
        play('illegal');
        setTree(t);
        return;
      }
      const [nt, id] = r;
      setTree(nt);
      setCur(id);
      play(soundForSan(nt.nodes[id].san!));
    },
    [tree, cur, freeMode, currentFen],
  );

  const playLine = useCallback(
    (pv: string[]) => {
      if (!tree) return;
      const [nt, ids] = addLine(tree, cur, pv);
      if (!ids.length) return;
      setTree(nt);
      setCur(ids[ids.length - 1]);
      play(soundForSan(nt.nodes[ids[ids.length - 1]].san!));
    },
    [tree, cur],
  );

  const freeGo = useCallback(
    (id: number | undefined) => {
      if (!tree || id === undefined || !tree.nodes[id]) return;
      const n = tree.nodes[id];
      // sonido solo al avanzar (el nuevo nodo es hijo del actual o descendiente)
      let x: number | null = n.parent;
      while (x !== null && x !== cur) x = tree.nodes[x].parent;
      if (x === cur && n.san) play(soundForSan(n.san));
      setCur(id);
    },
    [tree, cur],
  );

  const whyAnalyze = useCallback(
    (p: number) => {
      if (!game) return;
      const move = game.moves[p - 1];
      const an = analyses[p - 1];
      const before = evals[p - 1];
      const after = evals[p];
      let t = newTree(move.fenBefore);
      let playedIds: number[];
      let bestIds: number[] = [];
      [t, playedIds] = addLine(t, t.root, [move.uci, ...(after?.lines[0]?.pv ?? []).slice(0, 9)]);
      if (before?.lines[0]) [t, bestIds] = addLine(t, t.root, before.lines[0].pv.slice(0, 10));
      setTree(t);
      setCur(playedIds[0]);
      setWhy({
        ply: p,
        san: move.san,
        color: move.color,
        cls: an?.classification ?? 'good',
        playedIds,
        bestIds,
        bestSan: an?.bestSan,
        loss: an?.loss ?? 0,
      });
      setTab('free');
      play(soundForSan(move.san));
    },
    [game, analyses, evals],
  );

  const loadFen = useCallback(
    (fen: string) => {
      try {
        const c = new Chess(fen);
        enterFree(c.fen());
        return true;
      } catch {
        play('illegal');
        return false;
      }
    },
    [enterFree],
  );

  /* ---------------- teclado ---------------- */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT')) return;
      if (e.key === 'f' || e.key === 'F') {
        setOrientation((o) => (o === 'white' ? 'black' : 'white'));
        e.preventDefault();
        return;
      }
      if (freeMode && tree) {
        const n = tree.nodes[cur];
        if (e.key === 'ArrowLeft') freeGo(n.parent ?? undefined);
        else if (e.key === 'ArrowRight') freeGo(n.children[0]);
        else if (e.key === 'ArrowUp' || e.key === 'Home') freeGo(tree.root);
        else if (e.key === 'ArrowDown' || e.key === 'End') {
          let x = n;
          while (x.children[0] !== undefined) x = tree.nodes[x.children[0]];
          freeGo(x.id);
        } else return;
        e.preventDefault();
        return;
      }
      if (!game) return;
      if (e.key === 'ArrowLeft') go(ply - 1);
      else if (e.key === 'ArrowRight') go(ply + 1);
      else if (e.key === 'ArrowUp' || e.key === 'Home') go(0);
      else if (e.key === 'ArrowDown' || e.key === 'End') go(total);
      else return;
      e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [game, ply, total, go, freeMode, tree, cur, freeGo]);

  const loadFile = (f: File) => {
    const r = new FileReader();
    r.onload = () => setPgn(String(r.result));
    r.readAsText(f);
  };

  const pickImported = (g: ImportedGame) => {
    setPgn(g.pgn);
    setInputTab('review');
    start(g.pgn, { userColor: g.userColor, gameId: g.url ?? g.id });
  };


  /* ---------------- pestaña Errores / Reintentar ---------------- */
  const errorsMode = tab === 'errors' && !!game && !showInput;
  const retryActive = errorsMode && errSel != null && retry.status !== 'idle';
  const errorIndices = useMemo(() => {
    if (!game) return [] as number[];
    return game.moves.map((_, i) => i).filter((i) => {
      const a = analyses[i];
      return !!a && (a.classification === 'mistake' || a.classification === 'blunder');
    });
  }, [game, analyses]);

  const clearWrongTimer = () => {
    if (wrongTimer.current != null) {
      window.clearTimeout(wrongTimer.current);
      wrongTimer.current = null;
    }
  };

  const selectError = useCallback(
    (i: number) => {
      if (!game) return;
      clearWrongTimer();
      setWrongPreview(null);
      setErrSel(i);
      setRetryFen(null);
      setPly(i); // posición justo antes del error
      setOrientation(game.moves[i].color === 'b' ? 'black' : 'white');
      const solved = solvedMap[i];
      if (solved) {
        // ya resuelto: se muestra la felicitación; «Reintentar» permite volver a intentarlo
        const an = analyses[i];
        const m = game.moves[i];
        if (an?.bestUci) {
          const c = new Chess(m.fenBefore);
          try {
            c.move({ from: an.bestUci.slice(0, 2), to: an.bestUci.slice(2, 4), promotion: an.bestUci[4] });
            setRetryFen({ fen: c.fen(), uci: an.bestUci });
          } catch {
            /* ignorar */
          }
        }
        setRetry({ status: 'solved', san: solved.san, equivalent: solved.equivalent });
      } else {
        // sin resolver: el tablero queda listo para intentar la jugada directamente
        setRetry({ status: 'trying', attempts: 0 });
      }
      setBoardSync((n) => n + 1);
    },
    [game, solvedMap, analyses],
  );

  const startRetry = useCallback(() => {
    if (errSel == null) return;
    clearWrongTimer();
    setWrongPreview(null);
    setRetry({ status: 'trying', attempts: 0 });
    setRetryFen(null);
    setPly(errSel);
    setBoardSync((n) => n + 1);
  }, [errSel]);

  const exitRetry = useCallback(() => {
    clearWrongTimer();
    setWrongPreview(null);
    setRetry({ status: 'idle' });
    setRetryFen(null);
    setBoardSync((n) => n + 1);
    if (errSel != null) setPly(errSel);
  }, [errSel]);

  const retryMove = useCallback(
    (uci: string) => {
      if (!game || errSel == null || retry.status !== 'trying' || wrongPreview) return;
      const m = game.moves[errSel];
      const an = analyses[errSel];
      const san = uciToSan(m.fenBefore, uci);
      if (!san) {
        play('illegal');
        setBoardSync((n) => n + 1);
        return;
      }
      const res = isAcceptable(uci, evals[errSel], an?.bestUci);
      if (res.ok) {
        const c = new Chess(m.fenBefore);
        c.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
        setRetryFen({ fen: c.fen(), uci });
        setRetry({ status: 'solved', san, equivalent: res.equivalent });
        setSolvedMap((prev) => ({ ...prev, [errSel]: { san, equivalent: res.equivalent } }));
        play(soundForSan(san));
      } else {
        // mostrar la jugada fallida un instante y luego devolver la pieza
        const c = new Chess(m.fenBefore);
        c.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
        setWrongPreview({ fen: c.fen(), uci });
        setRetry({ status: 'trying', wrongSan: san, repeated: uci === m.uci, attempts: retry.attempts + 1 });
        play('illegal');
        clearWrongTimer();
        wrongTimer.current = window.setTimeout(() => {
          wrongTimer.current = null;
          setWrongPreview(null);
          setBoardSync((n) => n + 1); // devolver la pieza a su sitio
        }, 450);
      }
    },
    [game, errSel, retry, analyses, evals, wrongPreview],
  );

  const revealSolution = useCallback(() => {
    if (!game || errSel == null) return;
    clearWrongTimer();
    setWrongPreview(null);
    const an = analyses[errSel];
    const m = game.moves[errSel];
    if (an?.bestUci) {
      const c = new Chess(m.fenBefore);
      try {
        c.move({ from: an.bestUci.slice(0, 2), to: an.bestUci.slice(2, 4), promotion: an.bestUci[4] });
        setRetryFen({ fen: c.fen(), uci: an.bestUci });
      } catch {
        /* ignorar */
      }
    }
    setRetry({ status: 'revealed' });
  }, [game, errSel, analyses]);

  // siguiente error del mismo bando que el seleccionado (o cualquiera si no hay más)
  const nextErrorIndex = useMemo(() => {
    if (errSel == null || !game) return null;
    const same = errorIndices.filter((i) => game.moves[i].color === game.moves[errSel].color && i > errSel);
    if (same.length) return same[0];
    const later = errorIndices.filter((i) => i > errSel);
    return later.length ? later[0] : null;
  }, [errSel, game, errorIndices]);

  const goNextError = useCallback(() => {
    if (nextErrorIndex == null) return;
    selectError(nextErrorIndex);
    setRetry({ status: 'trying', attempts: 0 });
  }, [nextErrorIndex, selectError]);

  // si el usuario navega la partida con las flechas mientras reintenta, salir del modo
  useEffect(() => {
    if (retryActive && errSel != null && ply !== errSel && !retryFen) {
      setRetry({ status: 'idle' });
    }
  }, [ply, retryActive, errSel, retryFen]);

  /* ---------------- datos de la posición mostrada ---------------- */
  const move = game && ply > 0 ? game.moves[ply - 1] : undefined;
  const an = ply > 0 ? analyses[ply - 1] : undefined;
  let fen: string;
  let lastMove: [string, string] | undefined;
  let boardScore: Score | undefined;
  const arrows: { uci: string; brush: string }[] = [];
  let badge: { square: string; cls: Classification } | undefined;

  if (freeMode && curNode) {
    fen = curNode.fen;
    lastMove = curNode.uci ? [curNode.uci.slice(0, 2), curNode.uci.slice(2, 4)] : undefined;
    boardScore = liveScore;
    const seen = new Set<string>();
    liveLines.slice(0, 3).forEach((l, i) => {
      const u = l.pv[0];
      if (!u || seen.has(u)) return;
      seen.add(u);
      arrows.push({ uci: u, brush: i === 0 ? 'best' : i === 1 ? 'alt1' : 'alt2' });
    });
    if (why && cur === tree!.root && tree!.nodes[why.playedIds[0]]) {
      arrows.push({ uci: tree!.nodes[why.playedIds[0]].uci!, brush: 'played' });
    }
    if (why && cur === why.playedIds[0]) badge = { square: curNode.uci!.slice(2, 4), cls: why.cls };
  } else {
    fen = game ? (move ? move.fenAfter : game.startFen) : START_FEN;
    lastMove = move ? [move.from, move.to] : undefined;
    boardScore = evals[ply]?.white;
    if (an && move && !an.isBest && an.bestUci && an.classification !== 'book' && an.classification !== 'forced') {
      arrows.push({ uci: an.bestUci, brush: 'best' });
    }
    const e0 = evals[ply];
    if (!move && e0?.lines[0]) arrows.push({ uci: e0.lines[0].pv[0], brush: 'best' });
    if (move && an) badge = { square: move.to, cls: an.classification };
  }
  if (errorsMode && errSel != null) {
    // en la pestaña Errores no se muestra la flecha de la mejor jugada hasta resolver o ver la solución
    arrows.length = 0;
    badge = undefined;
    if (retryFen && retry.status !== 'idle' && retry.status !== 'trying') {
      fen = retryFen.fen;
      lastMove = [retryFen.uci.slice(0, 2), retryFen.uci.slice(2, 4)];
      boardScore = undefined;
    } else if (wrongPreview && retry.status === 'trying') {
      fen = wrongPreview.fen;
      lastMove = [wrongPreview.uci.slice(0, 2), wrongPreview.uci.slice(2, 4)];
      boardScore = evals[errSel]?.white;
    } else if (game) {
      fen = game.moves[errSel].fenBefore;
      lastMove = errSel > 0 ? [game.moves[errSel - 1].from, game.moves[errSel - 1].to] : undefined;
      boardScore = evals[errSel]?.white;
    }
  }
  const inCheck = useMemo(() => {
    try {
      return new Chess(fen).inCheck();
    } catch {
      return false;
    }
  }, [fen]);

  const h = game?.headers ?? {};
  const players = {
    w: { name: h.White || 'Blancas', elo: h.WhiteElo },
    b: { name: h.Black || 'Negras', elo: h.BlackElo },
  };
  const topColor: Color = orientation === 'white' ? 'b' : 'w';
  const botColor: Color = orientation === 'white' ? 'w' : 'b';

  const counts = useMemo(() => {
    const c: Record<Color, Record<string, number>> = { w: {}, b: {} };
    analyses.forEach((a, i) => {
      if (!a || !game) return;
      const col = game.moves[i].color;
      c[col][a.classification] = (c[col][a.classification] ?? 0) + 1;
    });
    return c;
  }, [analyses, game]);

  const balance = useMemo(() => (game ? materialBalance(game) : []), [game]);

  type SacItem = { ply: number; color: Color; amount: number; pawn: boolean; cls: Classification; ok: boolean; comp: { held: boolean; min: number; lostBefore: boolean } | null };
  const sacrifices = useMemo(() => {
    const s: Record<Color, SacItem[]> = { w: [], b: [] };
    if (!game) return s;
    analyses.forEach((a, i) => {
      if (!a) return;
      const pawn = !a.sacrifice && a.pawnSacrifice;
      if (!a.sacrifice && !(prefs.pawnSacs && pawn)) return;
      const m = game.moves[i];
      // ¿se mantuvo la compensación? prob. de ganar del que sacrifica >= 35 % durante las ~5 jugadas siguientes
      const end = Math.min(game.moves.length, i + 1 + 10);
      let min = 100;
      let complete = true;
      for (let k = i + 1; k <= end; k++) {
        const e = evals[k];
        if (!e) { complete = false; break; }
        min = Math.min(min, winFor(e.white, m.color));
      }
      s[m.color].push({
        ply: i + 1,
        color: m.color,
        amount: pawn ? a.pawnSacAmount : a.sacrificeAmount,
        pawn,
        cls: a.classification,
        ok: GOOD.includes(a.classification),
        comp: complete ? { held: a.winBefore >= 35 && min >= 35, min, lostBefore: a.winBefore < 35 } : null,
      });
    });
    return s;
  }, [analyses, game, evals, prefs.pawnSacs]);

  const maxDown = useMemo(() => {
    const r: Record<Color, { amount: number; ply: number }> = { w: { amount: 0, ply: 0 }, b: { amount: 0, ply: 0 } };
    // un déficit solo cuenta si dura al menos 2 medias jugadas (ignora el instante entre captura y recaptura)
    balance.forEach((b, i) => {
      const next = i + 1 < balance.length ? balance[i + 1] : b;
      const wDown = Math.min(-b, -next);
      const bDown = Math.min(b, next);
      if (wDown > r.w.amount) r.w = { amount: wDown, ply: i };
      if (bDown > r.b.amount) r.b = { amount: bDown, ply: i };
    });
    return r;
  }, [balance]);

  const moveLabel = (p: number) => {
    const m = game!.moves[p - 1];
    const n = Math.ceil(p / 2);
    return `${n}${m.color === 'w' ? '.' : '...'} ${fmtSan(m.san, notation, m.color)}`;
  };

  const progressPct = total ? (done / (total + 1)) * 100 : 0;
  const busy = status === 'analyzing' || status === 'loading';

  const navFirst = () => (freeMode && tree ? freeGo(tree.root) : go(0));
  const navPrev = () => (freeMode && tree ? freeGo(tree.nodes[cur].parent ?? undefined) : go(ply - 1));
  const navNext = () => (freeMode && tree ? freeGo(tree.nodes[cur].children[0]) : go(ply + 1));
  const navLast = () => {
    if (freeMode && tree) {
      let x = tree.nodes[cur];
      while (x.children[0] !== undefined) x = tree.nodes[x.children[0]];
      freeGo(x.id);
    } else go(total);
  };

  const selectTab = (t: Tab) => {
    if (t === 'free') {
      if (!tree) enterFree(currentFen());
      else setTab('free');
    } else setTab(t);
  };

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <span className="logo">♞</span>
          <span>Analizador de Partidas</span>
        </div>
        <div className="top-controls">
          <SoundControls value={soundCfg} onChange={setSoundCfg} />
          <label>
            Notación
            <select value={notation} onChange={(e) => setPrefs({ ...prefs, notation: e.target.value as Notation })}>
              <option value="figurine">Figuras (♘f3)</option>
              <option value="es">Española (Cf3)</option>
              <option value="en">Inglesa (Nf3)</option>
            </select>
          </label>
          {(game || tree) && (
            <button className="btn ghost" onClick={() => setShowInput((s) => !s)} data-testid="new-game">
              {showInput ? 'Volver al análisis' : '＋ Nueva partida'}
            </button>
          )}
        </div>
        {busy && <div className="top-progress" style={{ width: `${progressPct}%` }} />}
      </header>

      <main className="layout">
        <section className="board-area">
          <PlayerBar name={players[topColor].name} elo={players[topColor].elo} color={topColor} acc={freeMode ? null : accuracy[topColor]} />
          {retryActive && errSel != null && game && retry.status === 'trying' && retry.wrongSan && (
            <div className="retry-banner bad" data-testid="board-feedback" data-kind="wrong">
              <span className="retry-banner-icon">✗</span>
              <span>
                <strong>{retry.repeated ? 'Esa fue la de la partida — inténtalo de nuevo' : 'Inténtalo de nuevo'}</strong>
                {!retry.repeated && <span className="retry-banner-sub"> {fmtSan(retry.wrongSan, notation, game.moves[errSel].color)} no es la mejor jugada.</span>}
              </span>
            </div>
          )}
          {retryActive && errSel != null && game && retry.status === 'solved' && (
            <div className="retry-banner good" data-testid="board-feedback" data-kind="solved">
              <span className="retry-banner-icon">✓</span>
              <span>
                <strong>¡Muy bien! Resolviste el error</strong>
                <span className="retry-banner-sub">
                  {' '}{fmtSan(retry.san, notation, game.moves[errSel].color)} {retry.equivalent ? 'es prácticamente igual de buena que la mejor jugada' : 'es la mejor jugada'}.
                  {analyses[errSel]?.bestLineSan.length ? ' Línea: ' + fmtLine(analyses[errSel]!.bestLineSan.slice(0, 8), game.moves[errSel].fenBefore, notation) : ''}
                </span>
              </span>
            </div>
          )}
          <div className="board-row">
            <EvalBar score={boardScore} orientation={orientation} />
            <Board key={retryActive ? "retry-" + boardSync : "board"} fen={fen} orientation={orientation} lastMove={lastMove} arrows={arrows} badge={badge} check={inCheck} syncKey={boardSync} onMove={retryActive ? (retry.status === 'trying' ? retryMove : undefined) : freeMove} />
          </div>
          <PlayerBar name={players[botColor].name} elo={players[botColor].elo} color={botColor} acc={freeMode ? null : accuracy[botColor]} />
        </section>

        <aside className="panel">
          {showInput && (
            <div className="input-panel">
              <div className="seg top-seg">
                <button className={inputTab === 'review' ? 'on' : ''} onClick={() => setInputTab('review')} data-testid="input-review">
                  Revisar partida
                </button>
                <button className={inputTab === 'gambits' ? 'on' : ''} onClick={() => setInputTab('gambits')} data-testid="input-gambits">
                  Mis gambitos
                </button>
                <button className={inputTab === 'level' ? 'on' : ''} onClick={() => setInputTab('level')} data-testid="input-level">
                  Mi nivel
                </button>
              </div>
              {inputTab === 'gambits' && <GambitStats onPick={pickImported} />}
              {inputTab === 'level' && <LevelHistory />}
              {inputTab === 'review' && (<>
              <h2>Revisión de partida</h2>
              <p className="muted">Pega una partida en formato PGN, sube un archivo .pgn o importa tus partidas recientes. Stockfish analizará cada jugada directamente en tu navegador.</p>
              <h3>Importar mis partidas</h3>
              <Importer onPick={pickImported} />
              <h3>O pega un PGN</h3>
              <textarea
                value={pgn}
                onChange={(e) => setPgn(e.target.value)}
                placeholder={'[Event "..."]\n1. e4 e5 2. Nf3 Nc6 ...'}
                spellCheck={false}
                data-testid="pgn-input"
              />
              <div className="row wrap">
                <label className="btn ghost file">
                  Subir .pgn
                  <input type="file" accept=".pgn,.txt,text/plain" onChange={(e) => e.target.files?.[0] && loadFile(e.target.files[0])} />
                </label>
                {SAMPLES.map((s, i) => (
                  <button key={s.id} className="btn ghost" title={s.name} onClick={() => setPgn(s.pgn)} data-testid={'sample-' + s.id}>
                    {['Ejemplo: Ópera de Morphy', 'Ejemplo: Partida del siglo', 'Ejemplo: Partida inmortal (gambito)'][i]}
                  </button>
                ))}
              </div>
              <EngineControls value={engineCfg} onChange={setEngineCfg} />
              <button className="btn primary big" disabled={!pgn.trim()} onClick={() => start(pgn)} data-testid="analyze">
                Analizar partida
              </button>
              {error && <div className="error">{error}</div>}
              <h3>Análisis libre</h3>
              <p className="muted">Mueve las piezas tú mismo y Stockfish te muestra las 3 mejores líneas en tiempo real. También puedes arrastrar una pieza en el tablero directamente.</p>
              <div className="row wrap">
                <button className="btn ghost" onClick={() => enterFree(START_FEN)} data-testid="free-start">
                  Desde la posición inicial
                </button>
              </div>
              <form className="import-row" onSubmit={(e) => { e.preventDefault(); if (loadFen(freeFenInput.trim())) setFreeFenInput(''); else setError('FEN no válido.'); }}>
                <input value={freeFenInput} onChange={(e) => setFreeFenInput(e.target.value)} placeholder="…o pega un FEN" data-testid="free-fen" />
                <button className="btn" type="submit" disabled={!freeFenInput.trim()}>Analizar FEN</button>
              </form>
              </>)}
            </div>
          )}

          {!showInput && (game || tree) && (
            <>
              <div className="tabs">
                {game && (
                  <>
                    <button className={tab === 'summary' ? 'on' : ''} onClick={() => selectTab('summary')} data-testid="tab-summary">
                      Resumen
                    </button>
                    <button className={tab === 'moves' ? 'on' : ''} onClick={() => selectTab('moves')} data-testid="tab-moves">
                      Análisis
                    </button>
                    <button
                      className={tab === 'errors' ? 'on' : ''}
                      onClick={() => {
                        selectTab('errors');
                        setRetry({ status: 'idle' });
                        setRetryFen(null);
                      }}
                      data-testid="tab-errors"
                    >
                      Errores
                    </button>
                    <button className={tab === 'chat' ? 'on' : ''} onClick={() => selectTab('chat')} data-testid="tab-chat">
                      Chat
                    </button>
                  </>
                )}
                {!game && (
                  <button className={tab === 'chat' ? 'on' : ''} onClick={() => selectTab('chat')} data-testid="tab-chat">
                    Chat
                  </button>
                )}
                <button className={tab === 'free' ? 'on' : ''} onClick={() => selectTab('free')} data-testid="tab-free">
                  Análisis libre
                </button>
              </div>

              {game && tab !== 'free' && (
                <div className="engine-bar">
                  <EngineControls
                    value={engineCfg}
                    onChange={setEngineCfg}
                    positions={total + 1}
                    onReanalyze={() => start(loadedPgn.current, { keepView: true })}
                    busy={false}
                    compact
                  />
                </div>
              )}

              {busy && tab !== 'free' && (
                <div className="progress" data-testid="progress">
                  <div className="progress-text">
                    {status === 'loading'
                      ? 'Cargando Stockfish…'
                      : `Analizando… ${done}/${total + 1} posiciones · ${usedCfg.mode === 'depth' ? `profundidad ${usedCfg.depth}` : `${usedCfg.ms / 1000} s por jugada`}`}
                  </div>
                  <div className="bar">
                    <div style={{ width: `${progressPct}%` }} />
                  </div>
                </div>
              )}
              {error && <div className="error">{error}</div>}

              {game && tab === 'summary' && (
                <div className="summary" data-testid="summary">
                  <div className="game-title">
                    <strong>{players.w.name}</strong> vs <strong>{players.b.name}</strong>
                    <span className="muted"> · {h.Result ?? ''} {h.Date && h.Date !== '????.??.??' ? '· ' + h.Date.replace(/\./g, '/') : ''}</span>
                    {game.opening && <div className="opening">📖 {game.opening}</div>}
                  </div>
                  <EvalGraph evals={evals} analyses={analyses} total={total} ply={ply} onSelect={(p) => go(p)} height={80} />
                  <div className="acc-row">
                    {(['w', 'b'] as Color[]).map((c) => (
                      <div key={c} className={'acc-card ' + c} data-testid={'acc-' + c}>
                        <div className="acc-name">{players[c].name}</div>
                        <div className="acc-val">{accuracy[c] !== null ? accuracy[c]!.toFixed(1) : '—'}</div>
                        <div className="acc-lbl">Precisión</div>
                      </div>
                    ))}
                  </div>
                  <div className="fide" data-testid="game-level" title="Se calcula directamente con la precisión de cada bando: 50 % ≈ 800, 72 % ≈ 1450, 80 % ≈ 1750, 85 % ≈ 2000, 90 % ≈ 2300, 93 % ≈ 2500, 96 % ≈ 2680, 99 % ≈ 2850. No depende del Elo del PGN ni del resultado.">
                    <div className="fide-head">
                      <h3>Nivel en esta partida</h3>
                      <span className="muted small">Según la precisión de cada bando. El Elo del PGN solo se usa en Mi nivel.</span>
                    </div>
                    <div className="fide-grid">
                      {(['w', 'b'] as Color[]).map((c) => (
                        <div key={c} className={'fide-col ' + c} data-testid={'level-col-' + c}>
                          <label className="fide-label">
                            Elo {c === 'w' ? 'blancas' : 'negras'}
                            <input
                              inputMode="numeric"
                              value={eloInput[c]}
                              placeholder="—"
                              onChange={(e) => setEloInput((prev) => ({ ...prev, [c]: e.target.value }))}
                              data-testid={'fide-elo-' + c}
                            />
                          </label>
                          <div className="fide-rp" data-testid={'level-' + c}>
                            {levels[c] != null ? (
                              <>
                                Nivel en esta partida <strong data-testid={'level-num-' + c}>{levels[c]!.level}</strong>
                                <div className="level-tag" data-testid={'level-label-' + c}>{levels[c]!.label}</div>
                                {levels[c]!.lowConfidence && <div className="acc-elo-note">poca muestra (menos de 10 jugadas juzgadas)</div>}
                              </>
                            ) : (
                              <span className="muted">Nivel en esta partida —</span>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                    <div className="level-meta" data-testid="level-meta">
                      {headerPace.fromHeader ? (
                        <span className="muted">
                          Ritmo <strong title={game.headers.TimeControl || ''}>{PACE_LABELS[pace]}</strong>
                        </span>
                      ) : (
                        <label>
                          Ritmo
                          <select value={paceChoice} onChange={(e) => { setPaceChoice(e.target.value as Pace); }} data-testid="pace-select">
                            {PACE_ORDER.map((p) => (
                              <option key={p} value={p}>{PACE_LABELS[p]}</option>
                            ))}
                          </select>
                        </label>
                      )}
                      {nameColor ? (
                        <span className="muted">Jugaste con {nameColor === 'w' ? 'blancas' : 'negras'}</span>
                      ) : (
                        <label>
                          Yo jugué con
                          <select
                            value={colorChoice ?? ''}
                            onChange={(e) => setColorChoice(e.target.value === 'w' || e.target.value === 'b' ? (e.target.value as Color) : null)}
                            data-testid="side-select"
                          >
                            <option value="">— elige —</option>
                            <option value="w">blancas</option>
                            <option value="b">negras</option>
                          </select>
                        </label>
                      )}
                      {analysisComplete && (levels.w != null || levels.b != null) && (
                        <span className="muted small">Guardada en Mi nivel</span>
                      )}
                    </div>
                  </div>
                  <table className="counts">
                    <thead>
                      <tr>
                        <th />
                        <th>Blancas</th>
                        <th />
                        <th>Negras</th>
                      </tr>
                    </thead>
                    <tbody>
                      {CLASS_ORDER.map((c) => (
                        <tr key={c}>
                          <td className="cl-name" style={{ color: CLASS_INFO[c].color }}>{CLASS_INFO[c].label}</td>
                          <td className="num">{counts.w[c] ?? 0}</td>
                          <td className="ic"><ClassIcon cls={c} size={20} /></td>
                          <td className="num">{counts.b[c] ?? 0}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>

                  <GmDiagnosis
                    game={game}
                    analyses={analyses}
                    evals={evals}
                    complete={analysisComplete}
                    accuracy={accuracy}
                    levels={levels}
                    mySide={mySide ?? userColor ?? null}
                  />

                  <div className="sacs" data-testid="sacrifices">
                    <div className="sacs-head">
                      <h3>Sacrificios</h3>
                      <label className="toggle" title="Contar también los peones entregados a propósito">
                        <input type="checkbox" checked={prefs.pawnSacs} onChange={(e) => setPrefs({ ...prefs, pawnSacs: e.target.checked })} data-testid="pawn-sacs" />
                        <span className="toggle-track"><span /></span>
                        Incluir peones (gambitos)
                      </label>
                    </div>
                    <p className="muted small">
                      Jugadas que entregan material {prefs.pawnSacs ? '(piezas o peones)' : '(≥ 2 puntos)'} sin recuperarlo de inmediato.
                      «Compensación» = el bando que sacrifica mantiene ≥ 35 % de prob. de ganar durante las 5 jugadas siguientes.
                    </p>
                    <div className="mat-head small muted">Balance de material (blancas − negras)</div>
                    <MaterialGraph
                      balance={balance}
                      ply={ply}
                      onSelect={(p) => go(p)}
                      marks={[...sacrifices.w, ...sacrifices.b].map((x) => ({ ply: x.ply, ok: x.comp ? x.comp.held : null }))}
                    />
                    <div className="sac-cols">
                      {(['w', 'b'] as Color[]).map((c) => {
                        const list = sacrifices[c];
                        const held = list.filter((x) => x.comp?.held).length;
                        const judged = list.filter((x) => x.comp && !x.comp.lostBefore).length;
                        return (
                          <div key={c} className="sac-col" data-testid={'sac-col-' + c}>
                            <div className="sac-head">{players[c].name}</div>
                            <div className="sac-stats">
                              <button className="link" onClick={() => go(maxDown[c].ply)} data-testid={'maxdown-' + c}>
                                Máximo material abajo: <strong>{maxDown[c].amount > 0 ? `−${maxDown[c].amount}` : '0'}</strong>
                              </button>
                              {judged > 0 && (
                                <span>
                                  Compensación mantenida: <strong>{held}/{judged}</strong>
                                </span>
                              )}
                            </div>
                            {list.length === 0 && <div className="muted small">Ninguno</div>}
                            {list.map((s) => (
                              <button key={s.ply} className={'sac ' + (s.ok ? 'ok' : 'bad')} onClick={() => { setPly(s.ply); setTab('moves'); }} data-testid="sac-item">
                                <ClassIcon cls={s.cls} size={16} />
                                <span className="sac-move">
                                  {moveLabel(s.ply)} {s.pawn && <span className="sac-tag">{s.amount > 1 ? `${s.amount} peones` : 'peón'}</span>}
                                </span>
                                <span className="sac-amt">−{s.amount}</span>
                                <span className="sac-verdict">{s.ok ? 'Correcto' : 'Incorrecto'} · {CLASS_INFO[s.cls].label}</span>
                                <span className={'sac-comp ' + (s.comp ? (s.comp.lostBefore ? '' : s.comp.held ? 'held' : 'lost') : '')}>
                                  {!s.comp
                                    ? 'Compensación: analizando…'
                                    : s.comp.lostBefore
                                      ? 'Compensación: — (la posición ya estaba perdida)'
                                      : s.comp.held
                                        ? `✓ Compensación (mín. ${s.comp.min.toFixed(0)} %)`
                                        : `✗ Sin compensación (cayó a ${s.comp.min.toFixed(0)} %)`}
                                </span>
                              </button>
                            ))}
                          </div>
                        );
                      })}
                    </div>
                  </div>

                  <CoachPanel
                    tips={tips}
                    names={{ w: players.w.name, b: players.b.name }}
                    notation={notation}
                    onSelect={(p) => { setPly(p); setTab('moves'); }}
                    done={analysisComplete}
                    userColor={userColor}
                  />

                  <button className="btn primary big full" onClick={() => { setTab('moves'); if (ply === 0) go(1); }}>
                    Revisar jugada por jugada
                  </button>
                  <div className="engine-note muted small">
                    Motor: {engineName} (WASM lite, 1 hilo) · {usedCfg.mode === 'depth' ? `profundidad ${usedCfg.depth}` : `${usedCfg.ms / 1000} s por jugada`}
                    {status === 'done' && ` · ${(elapsed / 1000).toFixed(0)} s`}
                  </div>
                </div>
              )}

              {game && tab === 'moves' && (
                <div className="review">
                  <MoveCard ply={ply} game={game} an={an} ev={evals[ply]} evBefore={ply > 0 ? evals[ply - 1] : undefined} notation={notation} onWhy={whyAnalyze} />
                  <EvalGraph evals={evals} analyses={analyses} total={total} ply={ply} onSelect={(p) => go(p)} height={56} />
                  <MoveList game={game} analyses={analyses} ply={ply} onSelect={go} notation={notation} />
                </div>
              )}

              {game && tab === 'errors' && (
                <ErrorsPanel
                  game={game}
                  analyses={analyses}
                  evals={evals}
                  complete={analysisComplete}
                  notation={notation}
                  mySide={mySide ?? userColor ?? null}
                  selected={errSel}
                  onSelect={selectError}
                  retry={retry}
                  onRetryStart={startRetry}
                  onRetryExit={exitRetry}
                  onReveal={revealSolution}
                  onNext={goNextError}
                  hasNext={nextErrorIndex != null}
                  solved={solvedMap}
                />
              )}

              {tab === 'chat' && (
                <ChatClaude
                  game={game}
                  analyses={analyses}
                  evals={evals}
                  complete={analysisComplete}
                  accuracy={accuracy}
                  levels={levels}
                  mySide={mySide ?? userColor ?? null}
                  ply={ply}
                />
              )}

              {freeMode && tree && (
                <FreePanel
                  tree={tree}
                  cur={cur}
                  setCur={freeGo}
                  lines={liveLines}
                  liveDepth={live?.depth ?? 0}
                  liveDone={!!live?.done}
                  limit={prefs.liveLimit}
                  setLimit={(d) => setPrefs({ ...prefs, liveLimit: d })}
                  notation={notation}
                  why={why}
                  onPlayLine={playLine}
                  onBack={game ? () => setTab('moves') : undefined}
                  onLoadFen={loadFen}
                  onDelete={(id) => { const p = tree.nodes[id].parent!; setTree(deleteNode(tree, id)); setCur(p); }}
                  onPromote={(id) => setTree(promote(tree, id))}
                  terminal={isTerminal(tree.nodes[cur].fen)}
                />
              )}

              <div className="nav">
                <button onClick={navFirst} title="Inicio (↑ / Inicio)" data-testid="nav-first">⏮</button>
                <button onClick={navPrev} title="Anterior (←)" data-testid="nav-prev">◀</button>
                <button onClick={navNext} title="Siguiente (→)" data-testid="nav-next">▶</button>
                <button onClick={navLast} title="Final (↓ / Fin)" data-testid="nav-last">⏭</button>
                <button onClick={() => setOrientation((o) => (o === 'white' ? 'black' : 'white'))} title="Girar tablero (F)" data-testid="flip">⟲</button>
              </div>
            </>
          )}
        </aside>
      </main>
    </div>
  );
}
