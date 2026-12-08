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
    contents: `export * from './src/coach.ts'; export { parsePgn, classifyMove, sacrificeMap, gameAccuracy } from './src/analysis.ts';`,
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

test('Elo: crece con la precisión y está acotado', () => {
  const vals = [0, 20, 40, 50, 60, 70, 75, 80, 85, 90, 95, 100].map((a) => C.estimatedElo(a));
  for (let i = 1; i < vals.length; i++) assert.ok(vals[i] >= vals[i - 1], `no monótono en ${i}: ${vals}`);
  assert.ok(vals.every((v) => v >= 100 && v <= 3200));
  assert.equal(C.estimatedElo(null), null);
});

test('Elo: la escalera de precisión sigue las medianas publicadas de Lichess (blitz)', () => {
  // 1400–1600 → 77,4 %  ·  1800–2000 → 79,8 %  ·  2200–2400 → 83,4 %
  assert.ok(Math.abs(C.eloFromAccuracy(77.4) - 1500) <= 30);
  assert.ok(Math.abs(C.eloFromAccuracy(79.8) - 1900) <= 120);
  assert.ok(Math.abs(C.eloFromAccuracy(83.4) - 2300) <= 60);
});

test('Elo: fórmula de pérdida media en centipeones', () => {
  // 5189 − 849·ln(77) ≈ 1501
  assert.ok(Math.abs(C.eloFromCpLoss(77) - 1500) <= 15);
  assert.ok(C.eloFromCpLoss(20) > C.eloFromCpLoss(100));
  assert.equal(C.eloFromCpLoss(0.0001), 2850);
});

test('Elo: la partida de prueba da un desempeño razonable para cada bando', async () => {
  const { g, evals, an, acc } = await loadFixture();
  const w = C.estimatedElo(acc.w, C.averageCpLoss(g.moves, an, evals, 'w'));
  const b = C.estimatedElo(acc.b, C.averageCpLoss(g.moves, an, evals, 'b'));
  assert.ok(w >= 600 && w <= 1400, 'blancas ' + w);
  assert.ok(b >= 1000 && b <= 1800, 'negras ' + b);
  assert.ok(b > w, 'negras jugaron mejor');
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
