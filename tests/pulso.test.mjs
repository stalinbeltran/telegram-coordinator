// El PULSO (scripts/pulso.mjs): ¿sigue vivo claude, sin tocarlo?
//
// Qué cuesta caro si se rompe (R10):
//   1. `--ocupado` diciendo LIBRE con un turno en curso: `destroy` se llevaría el trabajo de
//      claude sin avisar, que es justo lo del 2026-12-09.
//   2. `--ocupado` diciendo OCUPADO con un latido CADUCADO: un bot muerto con un turno
//      fantasma bloquearía el destroy para siempre (regla 3 de escritura: sin dueño vivo, no
//      hay cerrojo). Lo que impide eso es la caducidad del latido, y se prueba.
//   3. Leer mal el uuid: claude se reescribe el título, así que el uuid sale del `sh -c` que
//      lo envuelve. Si se lee del proceso equivocado, el informe habla de otra conversación.
//   4. Un secreto en el informe, que acaba en el chat.
//
// /proc es de mentira (un directorio con stat y cmdline), así que corre en cualquier SO.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const raiz = mkdtempSync(join(tmpdir(), 'coord-pulso-'));
const datos = join(raiz, 'casa', 'data');
process.env.DATA_DIR = datos;
process.env.COORD_HOME = join(raiz, 'casa');
process.env.HOME = raiz;
process.env.USERPROFILE = raiz;
mkdirSync(datos, { recursive: true });

const P = await import('../scripts/pulso.mjs');

const UUID = '0b9e6f1c-1111-4222-8333-444455556666';
const SESION = '-1004383895505_main';

/** Un /proc de mentira. procs: [{pid, ppid, comm, args, ticks}] */
function proc(procs) {
  const d = mkdtempSync(join(tmpdir(), 'proc-'));
  for (const p of [{ pid: 1, ppid: 0, comm: 'systemd', args: '/sbin/init', ticks: 0 }, ...procs]) {
    mkdirSync(join(d, String(p.pid)));
    // proc(5): pid (comm) state ppid pgrp session tty tpgid flags minflt cminflt majflt cmajflt utime stime …
    writeFileSync(join(d, String(p.pid), 'stat'),
      `${p.pid} (${p.comm}) S ${p.ppid} 0 0 0 0 0 0 0 0 0 ${p.ticks ?? 0} 0 0 0 20 0 1 0 100 0 0`);
    writeFileSync(join(d, String(p.pid), 'cmdline'), (p.args ?? p.comm).split(' ').join('\0') + '\0');
  }
  return d;
}

const ARBOL = [
  { pid: 100, ppid: 1, comm: 'node', args: 'node src/index.ts' },                     // el bot
  { pid: 200, ppid: 100, comm: 'node', args: 'node scripts/claude-session.mjs --model fable' },
  { pid: 300, ppid: 200, comm: 'sh', args: `/bin/sh -c claude -p --permission-mode bypassPermissions --resume ${UUID}` },
  { pid: 400, ppid: 300, comm: 'claude', args: 'claude', ticks: 500 },                // título reescrito
  { pid: 500, ppid: 400, comm: 'bash', args: 'bash -c ./gradlew assembleDebug' },
  { pid: 600, ppid: 500, comm: 'java', args: 'java -Xmx2g GradleDaemon', ticks: 9000 },
];

function latido({ visto = Date.now(), turnos = {} } = {}) {
  writeFileSync(join(datos, 'coordinador.json'), JSON.stringify({ pid: 100, arrancado: new Date().toISOString(),
    visto: new Date(visto).toISOString(), vence_ms: 45_000, turnos }));
}
function marker(uuid = UUID) {
  mkdirSync(join(datos, 'claude-sessions'), { recursive: true });
  writeFileSync(join(datos, 'claude-sessions', `${SESION.replace(/[^\w.-]/g, '_')}.json`), JSON.stringify({ uuid }));
}
function transcript(lineas, haceMs = 10_000) {
  const d = join(raiz, '.claude', 'projects', '-home-deploy-src-telegram-coordinator');
  mkdirSync(d, { recursive: true });
  const f = join(d, `${UUID}.jsonl`);
  writeFileSync(f, lineas.map((l) => JSON.stringify(l)).join('\n') + '\n');
  const t = (Date.now() - haceMs) / 1000;
  utimesSync(f, t, t);
}

test('el uuid se lee del `sh -c` que envuelve a claude, porque claude se reescribe el título', () => {
  const m = P.procesos(proc(ARBOL));
  const c = P.claudesVivos(m);
  assert.equal(c.length, 1);
  assert.equal(c[0].uuid, UUID);
  assert.equal(c[0].pid, 300, 'el envoltorio, raíz del árbol de esa conversación');
  assert.equal(c[0].modo, 'continúa');
});

test('--ocupado: un turno en curso con latido VIVO es trabajo en curso', async () => {
  latido({ turnos: { [SESION]: { desde: new Date(Date.now() - 600_000).toISOString(), ejecutor: 'c' } } });
  marker();
  const h = await P.medir({ proc: proc(ARBOL), muestraMs: 0 });
  const o = P.ocupaciones(h);
  assert.equal(o.length, 1, o.join('\n'));
  assert.match(o[0], /Tema principal: turno de «c» en curso desde .* \(10 min\)/);
});

test('--ocupado: con el latido CADUCADO el turno no cuenta (sin dueño vivo no hay cerrojo)', async () => {
  latido({ visto: Date.now() - 10 * 60_000, turnos: { [SESION]: { desde: new Date().toISOString(), ejecutor: 'c' } } });
  const h = await P.medir({ proc: proc([]), muestraMs: 0 });
  assert.deepEqual(P.ocupaciones(h), [], 'un turno fantasma de un bot muerto bloquearía el destroy para siempre');
  assert.match(P.informe(h), /CAÍDO o colgado.*tenía 1 turno/);
});

test('--ocupado: claude vivo SIN turno del bot también es trabajo (un bot reiniciado no lo ve)', async () => {
  latido({ turnos: {} });
  const h = await P.medir({ proc: proc(ARBOL), muestraMs: 0 });
  assert.equal(P.ocupaciones(h).length, 1);
  assert.match(P.ocupaciones(h)[0], /claude trabajando fuera de un turno/);
});

test('--ocupado: un reanudador desacoplado esperando también cuenta', async () => {
  latido({ turnos: {} });
  const h = await P.medir({ proc: proc([{ pid: 700, ppid: 1, comm: 'node', args: 'node scripts/claude-resumer.mjs --wait 3600' }]), muestraMs: 0 });
  assert.match(P.ocupaciones(h).join('\n'), /reanudador/);
});

test('--ocupado: sin turnos ni procesos, LIBRE', async () => {
  latido({ turnos: {} });
  const h = await P.medir({ proc: proc([]), muestraMs: 0 });
  assert.deepEqual(P.ocupaciones(h), []);
});

test('el informe dice qué hace claude: CPU, hijos (el build, no claude) y los últimos pasos', async () => {
  latido({ turnos: { [SESION]: { desde: new Date(Date.now() - 3_600_000).toISOString(), ejecutor: 'c' } } });
  marker();
  transcript([
    { type: 'user', timestamp: '2026-12-13T17:00:00Z', message: { content: 'agrega la pantalla de ajustes' } },
    { type: 'assistant', timestamp: '2026-12-13T17:00:05Z', message: { content: [{ type: 'thinking' }, { type: 'text', text: 'Voy a compilar' }] } },
    { type: 'assistant', timestamp: '2026-12-13T17:00:09Z', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: './gradlew assembleDebug' } }] } },
  ]);
  const h = await P.medir({ proc: proc(ARBOL), muestraMs: 0 });
  const t = P.informe(h);
  assert.match(t, /Bot: vivo/);
  assert.match(t, /Tema principal · c · desde/);
  assert.match(t, /claude vivo \(pid 300, conversación continúa\)/);
  assert.match(t, /procesos hijos: bash «bash -c \.\/gradlew assembleDebug» · java/, 'los hijos son el build');
  assert.doesNotMatch(t, /hijos: claude/, 'claude no es hijo de sí mismo');
  assert.match(t, /🔧 Bash: \.\/gradlew assembleDebug/);
  assert.match(t, /📨 tu mensaje: «agrega la pantalla de ajustes»/);
  assert.match(t, /TRABAJANDO/, 'último paso hace 10 s');
});

test('la lectura: trabajando / esperando / sin señales, y sin proceso', () => {
  assert.equal(P.lectura({ hayProceso: true, cpuPct: 50, edadPasoMs: 3_600_000 }).estado, 'trabajando');
  assert.equal(P.lectura({ hayProceso: true, cpuPct: 0, edadPasoMs: 30_000 }).estado, 'trabajando');
  assert.equal(P.lectura({ hayProceso: true, cpuPct: 0, edadPasoMs: 5 * 60_000 }).estado, 'esperando');
  assert.equal(P.lectura({ hayProceso: true, cpuPct: 0, edadPasoMs: P.SOSPECHA_MS + 1 }).estado, 'sin-senales');
  assert.equal(P.lectura({ hayProceso: true, cpuPct: 0, edadPasoMs: null }).estado, 'sin-senales');
  assert.equal(P.lectura({ hayProceso: false }).estado, 'sin-proceso');
});

test('la CPU se mide entre DOS lecturas del árbol entero, build incluido', async () => {
  latido({ turnos: {} });
  const d = proc(ARBOL);
  const h = P.medir({ proc: d, muestraMs: 200 });
  // Mientras espera, el java del build gasta 0,1 s de CPU (10 ticks).
  await new Promise((r) => setTimeout(r, 50));
  writeFileSync(join(d, '600', 'stat'), '600 (java) S 500 0 0 0 0 0 0 0 0 0 9010 0 0 0 20 0 1 0 100 0 0');
  const r = await h;
  assert.equal(Math.round(r.conversaciones[0].cpuPct), 50, '0,1 s de CPU en 0,2 s = 50 %');
});

test('el informe no deja pasar un secreto (acaba en el chat)', async () => {
  latido({ turnos: { [SESION]: { desde: new Date().toISOString(), ejecutor: 'c' } } });
  marker();
  const tg = `123456789:${'D'.repeat(35)}`;
  transcript([{ type: 'assistant', timestamp: '2026-12-13T17:00:09Z',
    message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: `curl api.telegram.org/bot${tg}/getMe` } }] } }]);
  const t = P.informe(await P.medir({ proc: proc(ARBOL), muestraMs: 0 }));
  assert.doesNotMatch(t, /123456789:DDDD/, 'UN TOKEN EN EL INFORME');
});

test('un turno de `c` sin proceso de claude se denuncia', async () => {
  latido({ turnos: { [SESION]: { desde: new Date().toISOString(), ejecutor: 'c' } } });
  const t = P.informe(await P.medir({ proc: proc([]), muestraMs: 0 }));
  assert.match(t, /NO hay ningún proceso de claude/);
});
