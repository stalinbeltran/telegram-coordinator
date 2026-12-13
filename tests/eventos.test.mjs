// El registro de EVENTOS del bot (scripts/eventos.mjs), y su encaje con el orquestador.
//
// Qué cuesta caro si se rompe (R10), por orden:
//   1. Que ANOTAR tumbe el coordinador: un fallo de disco se convertiría en una caída del bot.
//   2. Que un turno que empieza y NO acaba no deje huella: es exactamente la pista que faltó
//      el 2026-12-09, y la razón de anotar según ocurre (R12) y no al terminar.
//   3. Que lo de TODOS los ejecutores se anote, no sólo `c`: el registro es de lo que hizo el
//      bot, no de la conversación (al revés que `mensajes.mjs`, que respeta `registrar`).
//   4. Un secreto en disco sin redactar.
//
// ⚠ DATA_DIR a un temporal, como en todo arnés de aquí.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const raiz = mkdtempSync(join(tmpdir(), 'coord-eventos-'));
const datos = join(raiz, 'casa', 'data');
process.env.BOT_TOKEN = '123456:TEST-token';
process.env.ALLOWED_USER_IDS = '4242';
process.env.DATA_DIR = datos;
process.env.COORD_HOME = join(raiz, 'casa');
process.env.HOME = raiz;            // sin ficheros de secretos reales: redacta sólo por patrón
process.env.USERPROFILE = raiz;

mkdirSync(join(datos, 'executors'), { recursive: true });
writeFileSync(join(datos, 'fuentes.json'), JSON.stringify({ fuentes: [] }));
const exec = (nombre, extra) => writeFileSync(
  join(datos, 'executors', `${nombre}.json`),
  JSON.stringify({ name: nombre, command: 'cat', encargados: [], ...extra }));
exec('eco', {});                                 // SIN registrar: igual se anota el turno
exec('roto', { command: 'node -e "console.error(String.fromCharCode(115,101,32,114,111,109,112,105,111));process.exit(7)"' });

const ev = await import('../scripts/eventos.mjs');
const { processIncoming } = await import('../src/orchestrator.js');

const todos = () => {
  const dir = join(datos, 'eventos');
  if (!existsSync(dir)) return [];
  return readdirSync(dir).sort().flatMap((f) =>
    readFileSync(join(dir, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)));
};

test('anotar escribe una línea por evento, con ts y tipo, en el fichero del día', () => {
  const l = ev.anotar({ tipo: 'entra', sesion: '-100_main', origen: 'telegram', comando: true, texto: '/use c' });
  assert.ok(l, 'devuelve la línea');
  assert.match(l.ts, /^\d{4}-\d{2}-\d{2}T.*\.\d{3}Z$/, 'con milisegundos: dos eventos del mismo segundo se ordenan');
  const f = ev.rutaDia(new Date(l.ts));
  assert.ok(existsSync(f), 'el fichero del día');
  assert.ok(todos().some((e) => e.texto === '/use c' && e.comando === true), 'EL /use c QUEDA ANOTADO');
});

test('un tipo desconocido se rechaza y no se escribe', () => {
  const antes = todos().length;
  assert.equal(ev.anotar({ tipo: 'inventado', texto: 'x' }), null);
  assert.equal(todos().length, antes);
});

test('el texto se redacta y se recorta, y se dice que se recortó', () => {
  const tg = `123456789:${'C'.repeat(35)}`;
  const largo = 'x'.repeat(ev.TOPE_TEXTO + 50);
  const a = ev.anotar({ tipo: 'sale', sesion: 's', texto: `token ${tg}` });
  const b = ev.anotar({ tipo: 'sale', sesion: 's', texto: largo });
  assert.doesNotMatch(a.texto, /123456789:CCCC/, 'UN TOKEN LLEGÓ AL DISCO');
  assert.ok(b.texto.length < largo.length, 'recortado');
  assert.match(b.texto, /recortado/, 'y lo dice');
});

test('ANOTAR NUNCA LANZA, ni con el directorio inservible', { skip: process.platform === 'win32' }, () => {
  const dir = join(datos, 'eventos');
  mkdirSync(dir, { recursive: true });
  chmodSync(dir, 0o500);
  try {
    assert.doesNotThrow(() => ev.anotar({ tipo: 'sale', sesion: 's', texto: 'x' }));
  } finally {
    chmodSync(dir, 0o700);
  }
});

test('un turno deja EMPIEZA y ACABA, con duración y ok — de cualquier ejecutor, no sólo de `c`', async () => {
  await processIncoming('eco', 'hola', '-100_1');
  const t = todos().filter((e) => e.tipo === 'turno' && e.sesion === '-100_1');
  assert.deepEqual(t.map((e) => e.fase), ['empieza', 'acaba']);
  assert.equal(t[0].ejecutor, 'eco');
  assert.equal(t[1].ok, true);
  assert.equal(typeof t[1].ms, 'number');
  assert.ok(Date.parse(t[0].ts) <= Date.parse(t[1].ts));
});

test('un turno que FALLA dice por qué en `motivo`', async () => {
  await processIncoming('roto', 'lo que sea', '-100_2');
  const acaba = todos().find((e) => e.tipo === 'turno' && e.sesion === '-100_2' && e.fase === 'acaba');
  assert.equal(acaba.ok, false);
  assert.match(acaba.motivo, /se rompio/);
});

test('el EMPIEZA se escribe ANTES de que acabe el turno: un turno colgado deja huella', async () => {
  // Un ejecutor que tarda: mientras corre, el registro ya tiene su `empieza` y no su `acaba`.
  exec('lento', { command: 'node -e "setTimeout(()=>{},700)"' });
  const p = processIncoming('lento', 'x', '-100_3');
  await new Promise((r) => setTimeout(r, 300));
  const enCurso = todos().filter((e) => e.tipo === 'turno' && e.sesion === '-100_3');
  assert.deepEqual(enCurso.map((e) => e.fase), ['empieza'], 'a mitad del turno sólo está el empieza');
  await p;
  assert.deepEqual(todos().filter((e) => e.tipo === 'turno' && e.sesion === '-100_3').map((e) => e.fase),
    ['empieza', 'acaba']);
});

test('ultimos() devuelve los N más recientes en orden de tiempo', () => {
  const u = ev.ultimos(3);
  assert.equal(u.length, 3);
  assert.ok(u.every((e, i) => i === 0 || u[i - 1].ts <= e.ts));
  assert.deepEqual(u, todos().slice(-3));
});

test('purgar quita los días más viejos que DIAS y deja hoy', () => {
  const dir = join(datos, 'eventos');
  const viejo = new Date(Date.now() - (ev.DIAS + 2) * 86_400_000).toISOString().slice(0, 10);
  writeFileSync(join(dir, `${viejo}.jsonl`), '{"ts":"x","tipo":"sale"}\n');
  assert.equal(ev.purgar(), 1);
  assert.ok(!existsSync(join(dir, `${viejo}.jsonl`)));
  assert.ok(existsSync(ev.rutaDia()), 'el de hoy sigue');
});
