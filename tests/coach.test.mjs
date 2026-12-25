// Tests de "Desempeño estimado" (Elo) y de los consejos de entrenamiento.
// Uso: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const dir = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(dir, '..');

// compila coach.ts + analysis.ts (TypeScript) a un módulo temporal
const out = path.join(root, 'node_modules', '.tmp', 'coach-test-bundle.mjs');
fs.mkdirSync(path.dirname(out), { recursive: true });
await esbuild.build({
  stdin: {
    contents: `export * from './src/coach.ts'; export * from './src/fide.ts'; export { parsePgn, classifyMove, sacrificeMap, gameAccuracy } from './src/analysis.ts'; export * from './src/history.ts';`,
    resolveDir: root,
    loader: 'ts',
  },
  bundle: true,
  platform: 'node',
  format: 'esm',
  outfile: out,
  define: { 'import.meta.env.BASE_URL': '"/"' },
  logLevel: 'warning',
});
const C = await import(out);
globalThis.fetch = async () => ({ ok: true, json: async () => JSON.parse(fs.readFileSync(path.join(root, 'public', 'book.json'), 'utf8')) });

async function loadFixture() {
  const g = await C.parsePgn(fs.readFileSync(path.join(dir, 'fixture-alejandro-vs-grokie.pgn'), 'utf8'));
  const evals = JSON.parse(fs.readFileSync(path.join(dir, 'fixture-evals-alejandro-vs-grokie.json'), 'utf8'));
  const sm = C.sacrificeMap(g);
  const an = g.moves.map((m, i) => C.classifyMove(m, g.moves[i - 1], evals[i], evals[i + 1], sm[i]));
  return { g, evals, an, acc: C.gameAccuracy(g.moves, an, evals) };
}
const text = (t) => t.parts.map((p) => ('text' in p ? p.text : 'san' in p ? p.prefix + p.san : p.label)).join('');

test('FIDE: tabla de dp (1 → +800, ½ → 0, 0 → −800 y valores intermedios)', () => {
  assert.equal(C.fideDp(1), 800);
  assert.equal(C.fideDp(0.5), 0);
  assert.equal(C.fideDp(0), -800);
  assert.equal(C.fideDp(0.75), 193);
  assert.equal(C.fideDp(0.25), -193);
  assert.equal(C.fideDp(0.84), 284);
  // el 0,5 % se redondea hacia arriba: 74,5 % → 75 %
  assert.equal(C.fideDp(0.745), 193);
});

test('Nivel: se calcula solo con la precisión (escala por tramos), sin anclarse al Elo base', () => {
  const r = C.gameLevels({ eloW: 1708, eloB: 1477, accW: 88.4, accB: 88.5 });
  assert.ok(r.w && r.b);
  // 88,4 % está entre 85 % (2000) y 90 % (2300)
  assert.ok(Math.abs(r.w.level - 2204) <= 2, 'blancas ' + r.w.level);
  assert.ok(Math.abs(r.b.level - 2210) <= 2, 'negras ' + r.b.level);
  // con Elos base muy distintos el resultado no cambia
  const r2 = C.gameLevels({ eloW: 1000, eloB: 1100, accW: 88.4, accB: 88.5 });
  assert.equal(r2.w.level, r.w.level);
  assert.equal(r2.b.level, r.b.level);
});

test('Nivel: se ignora el BOT 3000; en la partida de Lichess las negras quedan claramente por encima', async () => {
  const { g, acc } = await loadFixture();
  assert.equal(C.usableElo(g.headers, 'b'), null);
  assert.equal(C.usableElo(g.headers, 'w'), 1500);
  const r = C.gameLevels({
    eloW: C.usableElo(g.headers, 'w'),
    eloB: C.usableElo(g.headers, 'b'),
    accW: acc.w,
    accB: acc.b,
  });
  assert.ok(r.w && r.b, JSON.stringify(acc));
  assert.equal(r.w.level, Math.round(C.eloFromAccuracy(acc.w)));
  assert.equal(r.b.level, Math.round(C.eloFromAccuracy(acc.b)));
  if (acc.b > acc.w) assert.ok(r.b.level > r.w.level);
});

test('Nivel: escala realista precisión → Elo y etiquetas', () => {
  const pts = [[50, 800], [62, 1150], [72, 1450], [80, 1750], [85, 2000], [90, 2300], [93, 2500], [96, 2680], [99, 2850], [100, 2850]];
  for (const [a, e] of pts) assert.equal(Math.round(C.eloFromAccuracy(a)), e, a + ' %');
  assert.ok(C.eloFromAccuracy(90) >= 2250, '90 % nunca cerca de 1200');
  assert.equal(C.levelLabelFromAccuracy(90), 'Nivel FM / IM');
  assert.equal(C.levelLabelFromAccuracy(81), 'Club fuerte');
  assert.equal(C.levelLabelFromAccuracy(99.5), 'Super-GM');
  // partida corta: solo aviso, el número no baja
  const corta = C.gameLevels({ eloW: 1200, eloB: 1200, accW: 90, accB: 60, judgedW: 5, judgedB: 5 });
  assert.equal(corta.w.level, 2300);
  assert.equal(corta.w.lowConfidence, true);
});

test('FIDE: conjunto de partidas = promedio de rivales + dp(porcentaje)', () => {
  const r = C.fidePerformanceFromSeries([
    { opponentElo: 1500, result: 'win' },
    { opponentElo: 1600, result: 'draw' },
    { opponentElo: 3000, result: 'win' }, // se ignora
    { opponentElo: 1400, result: 'loss' },
  ]);
  // 3 partidas usables, 1,5 puntos (50 %), promedio 1500, dp 0
  assert.equal(r.n, 3);
  assert.equal(r.ra, 1500);
  assert.equal(r.dp, 0);
  assert.equal(r.rp, 1500);
});

test('Ritmo: cortes de Lichess (base + 40 × incremento)', () => {
  const p = (tc) => C.classifyTimeControl(tc);
  assert.equal(p('60+0').pace, 'bullet');
  assert.equal(p('179+0').pace, 'bullet');
  assert.equal(p('180+0').pace, 'blitz');
  assert.equal(p('180+2').pace, 'blitz');
  assert.equal(p('300+0').pace, 'blitz');
  assert.equal(p('479+0').pace, 'blitz');
  assert.equal(p('480+0').pace, 'rapid');
  assert.equal(p('600+0').pace, 'rapid');
  assert.equal(p('900+10').pace, 'rapid');
  assert.equal(p('1499+0').pace, 'rapid');
  assert.equal(p('1500+0').pace, 'classical');
  assert.equal(p('1800+0').pace, 'classical');
  assert.equal(p('-').pace, 'correspondence');
  assert.equal(p('1/86400').pace, 'correspondence');
  assert.equal(p('40/7200').pace, 'classical');
  assert.equal(p('').pace, 'unclassified');
  assert.equal(p('').fromHeader, false);
  assert.equal(p('?').fromHeader, false);
  assert.equal(p('180+0').fromHeader, true);
  assert.equal(p('180+2').estimated, 260);
});

test('Historial: se reconoce a Alejandro por el nombre', () => {
  assert.equal(C.detectUserColor({ White: 'LorDarman', Black: 'Fritz' }), 'w');
  assert.equal(C.detectUserColor({ White: 'Fritz', Black: 'Chesster9212' }), 'b');
  assert.equal(C.detectUserColor({ White: 'Partida evaluada', Black: 'Restrepo, Alejandro' }), 'b');
  assert.equal(C.detectUserColor({ White: 'Alejandro Restrepo', Black: 'X' }), 'w');
  assert.equal(C.detectUserColor({ White: 'Foo', Black: 'Bar' }), null);
});

test('Historial: deduplicación por id o hash de jugadas y promedio por ritmo', () => {
  const a = {
    id: 'lichess:abcd1234', moveHash: 'moves:aaa', at: 1, date: '2026-01-01T00:00:00Z',
    white: 'LorDarman', black: 'X', eloW: 1500, eloB: 1600, result: '1-0',
    accW: 80, accB: 70, levelW: 1550, levelB: 1450, userColor: 'w', pace: 'blitz',
  };
  let list = C.upsertRecord([], a);
  list = C.upsertRecord(list, { ...a, levelW: 1650, at: 2 });
  assert.equal(list.length, 1);
  assert.equal(list[0].levelW, 1650);

  list = C.upsertRecord(list, { ...a, id: 'moves:bbb', moveHash: 'moves:aaa', levelW: 1700 });
  assert.equal(list.length, 1, 'el mismo hash no debe duplicar');
  assert.equal(list[0].levelW, 1700);
  assert.equal(list[0].id, 'lichess:abcd1234');

  list = C.upsertRecord(list, {
    ...a, id: 'lichess:zzzzzzzz', moveHash: 'moves:ccc', levelW: 1400,
    date: '2026-01-02T00:00:00Z', result: '0-1', eloB: 1500,
  });
  assert.equal(list.length, 2);

  const blitz = C.summarizeByPace(list).find((x) => x.pace === 'blitz');
  assert.ok(blitz);
  assert.equal(blitz.n, 2);
  assert.equal(blitz.averageLevel, 1550);
  assert.equal(blitz.confidence, 'baja');
  assert.equal(blitz.fide.n, 2);
  assert.equal(blitz.fide.ra, 1550);
  assert.equal(blitz.fide.rp, 1550);
  assert.equal(C.confidenceOf(9), 'baja');
  assert.equal(C.confidenceOf(10), 'media');
  assert.equal(C.confidenceOf(30), 'alta');
});

test('Historial: el hash de las jugadas es estable y el id de Lichess se extrae de la cabecera', async () => {
  const { g } = await loadFixture();
  const ids = C.historyIds(g);
  assert.match(ids.moveHash, /^moves:/);
  assert.equal(C.historyIds(g).moveHash, ids.moveHash);
  const id = C.extractSiteId(g.headers.Site) || C.extractSiteId(g.headers.Link);
  if (id) assert.match(id, /^(lichess|chesscom|site):/);
  assert.equal(C.extractSiteId('https://lichess.org/abcdefgh/black'), 'lichess:abcdefgh');
  assert.equal(C.extractSiteId('https://www.chess.com/game/live/123456789'), 'chesscom:123456789');
});

test('Consejos: final de peones para Alejandro (blancas) con 49.Kc6??', async () => {
  const { g, evals, an } = await loadFixture();
  const tips = C.trainingTips(g, an, evals, 'w');
  const pe = tips.find((t) => t.tag === 'pawnEndgame');
  assert.ok(pe, 'falta el consejo de final de peones');
  assert.match(text(pe), /49\.Kc6\?\?/);
  assert.match(text(pe), /cuenta el final de peones/i);
  assert.match(text(pe), /49\.g5/);
  // 46.Rc5 es la mejor jugada del motor: puede mencionarse como el cambio que llevó al final de peones,
  // pero nunca con símbolo de error (? ??)
  const all = tips.map(text).join(' ');
  assert.match(all, /46\.Rc5 46\.\.\.Rxc5 47\.Kxc5/);
  assert.ok(!/46\.Rc5\?/.test(all), '46.Rc5 no debe marcarse como error');
});

test('Consejos: torre rival en la segunda fila y torre pasiva', async () => {
  const { g, evals, an } = await loadFixture();
  const tips = C.trainingTips(g, an, evals, 'w');
  const r = tips.find((t) => t.tag === 'rook');
  assert.ok(r, 'falta el consejo de torres');
  assert.match(text(r), /30\.\.\.Rd2/);
  assert.match(text(r), /37\.Rd3\?\?/);
});

test('Consejos: seguridad del rey tras el enroque largo', async () => {
  const { g, evals, an } = await loadFixture();
  const tips = C.trainingTips(g, an, evals, 'w');
  const k = tips.find((t) => t.tag === 'kingSafety');
  assert.ok(k, 'falta el consejo de seguridad del rey');
  assert.match(text(k), /9\.O-O-O/);
  assert.match(text(k), /columna b/);
  assert.match(text(k), /17\.\.\.Qa3\+/);
});

test('Consejos: errores por fase y sin consejos mientras falten evaluaciones', async () => {
  const { g, evals, an } = await loadFixture();
  const tips = C.trainingTips(g, an, evals, 'w');
  const ph = tips.find((t) => t.tag === 'phase');
  assert.ok(ph);
  assert.match(text(ph), /final/);
  const partial = evals.slice();
  partial[10] = undefined;
  assert.deepEqual(C.trainingTips(g, an, partial, 'w'), []);
});

test('Consejos: las jugadas de libro (gambitos) no se marcan como error', async () => {
  const { g, an } = await loadFixture();
  // 2.f4 (gambito de rey) está en el libro aunque el motor prefiera Nf3
  assert.equal(an[2].classification, 'book');
});
