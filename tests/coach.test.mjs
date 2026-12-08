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

test('Nivel: tablas 88,4 % vs 88,5 % con Elos 1708 y 1477 quedan alrededor de 1590', () => {
  const r = C.gameLevels({ eloW: 1708, eloB: 1477, accW: 88.4, accB: 88.5 });
  assert.ok(r.w && r.b);
  assert.ok(r.w.level >= 1550 && r.w.level <= 1650, 'Fritz ' + r.w.level);
  assert.ok(r.b.level >= 1550 && r.b.level <= 1650, 'Alejandro ' + r.b.level);
  assert.ok(Math.abs(r.w.level - r.b.level) <= 10, 'diferencia ' + Math.abs(r.w.level - r.b.level));
  assert.ok(r.b.level > r.w.level, 'Alejandro un poco por encima: ' + r.b.level + ' vs ' + r.w.level);
  // cerca del promedio de los Elos (1592,5)
  assert.ok(Math.abs((r.w.level + r.b.level) / 2 - 1592.5) <= 5);
});

test('Nivel: se ignora el BOT 3000; en la partida de Lichess las negras quedan claramente por encima', async () => {
  const { g, evals, an, acc } = await loadFixture();
  assert.equal(C.usableElo(g.headers, 'b'), null);
  assert.equal(C.usableElo(g.headers, 'w'), 1500);
  const r = C.gameLevels({
    eloW: C.usableElo(g.headers, 'w'),
    eloB: C.usableElo(g.headers, 'b'),
    accW: acc.w,
    accB: acc.b,
  });
  assert.ok(r.w && r.b, JSON.stringify(acc));
  assert.ok(r.b.level - r.w.level >= 200, 'margen a favor de negras: ' + r.w.level + ' vs ' + r.b.level);
  assert.equal(r.w.base, 1500);
});

test('Nivel: tabla conservadora de precisión (88 % ≈ 1850, 55 % ≈ 1000)', () => {
  assert.ok(Math.abs(C.eloFromAccuracy(88) - 1850) <= 30);
  assert.ok(C.eloFromAccuracy(88) >= 1800 && C.eloFromAccuracy(88) <= 1900);
  assert.ok(C.eloFromAccuracy(55) >= 900 && C.eloFromAccuracy(55) <= 1100);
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
