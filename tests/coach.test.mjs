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
    contents: `export * from './src/coach.ts'; export * from './src/fide.ts'; export { parsePgn, classifyMove, sacrificeMap, gameAccuracy } from './src/analysis.ts';`,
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

test('FIDE: partida contra Fritz (Alejandro 1477 negras, Fritz 1708 blancas, tablas)', () => {
  const w = C.fidePerformance(1477, C.scoreFromResult('1/2-1/2', 'w'));
  const b = C.fidePerformance(1708, C.scoreFromResult('1/2-1/2', 'b'));
  assert.equal(w, 1477); // Fritz: Elo del rival + 0
  assert.equal(b, 1708); // Alejandro: Elo del rival + 0
});

test('FIDE: se ignora el rating 3000 / título BOT; una victoria vale +800', async () => {
  const { g } = await loadFixture();
  assert.equal(g.headers.BlackElo, '3000');
  assert.equal(g.headers.BlackTitle, 'BOT');
  assert.equal(C.usableElo(g.headers, 'b'), null);
  assert.equal(C.usableElo(g.headers, 'w'), 1500);
  assert.equal(g.headers.Result, '0-1');
  // las negras ganaron: Rp = Elo de blancas + 800; las blancas no se pueden calcular sin Elo del rival
  assert.equal(C.fidePerformance(C.usableElo(g.headers, 'w'), C.scoreFromResult(g.headers.Result, 'b')), 2300);
  assert.equal(C.fidePerformance(C.usableElo(g.headers, 'b') ?? NaN, C.scoreFromResult(g.headers.Result, 'w') ?? 0), null);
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
