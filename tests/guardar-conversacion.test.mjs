// Archivar las conversaciones de Claude Code en el repo de datos.
//
// El esfuerzo está donde está la consecuencia (R10), y aquí es MUY desigual:
//
//   1. LA REDACCIÓN — el repo de datos es PÚBLICO y git no olvida. Un secreto
//      que se cuele no se puede deshacer: hay que rotar la credencial. Es lo
//      único de este script que no admite un fallo, así que se prueba lo que
//      RECHAZA y lo que redacta, no el camino feliz.
//   2. QUE REDACTE DE MÁS — medido el 2026-08-31: filtrar sólo por longitud
//      borraba `CLAUDE_PERMISSION_MODE` (= `bypassPermissions`, configuración)
//      de las 18 veces que aparece. Silencioso, y destroza justo el texto que se
//      guarda para poder leerlo.
//   3. que el hook rompa una sesión — sale con 0 pase lo que pase.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { gunzipSync, gzipSync } from 'node:zlib';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const RAIZ = dirname(dirname(fileURLToPath(import.meta.url)));
const GUION = join(RAIZ, 'scripts', 'guardar-conversacion.mjs');

/** Una máquina de mentira: HOME propio, repo de datos propio, un transcript. */
function maquina({ secretos = '', lineas = [] } = {}) {
  const raiz = mkdtempSync(join(tmpdir(), 'conv-'));
  const casa = join(raiz, 'src', 'telegram-coordinator');
  const datos = join(raiz, 'src', 'foveal-vision-data');
  const proy = join(raiz, '.claude', 'projects', '-x');
  for (const d of [casa, join(datos, 'conversaciones'), proy, join(raiz, '.config')]) {
    mkdirSync(d, { recursive: true });
  }
  writeFileSync(join(raiz, '.config', 'dev-secrets.env'), secretos);
  writeFileSync(join(datos, 'conversaciones', 'README.md'), 'cabecera\n<!-- INDICE -->\nviejo\n');
  writeFileSync(join(proy, 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.jsonl'),
    lineas.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return { raiz, casa, datos, proy };
}

function correr(m, ...extra) {
  // ⚠ stdout Y stderr: los AVISOS (lo dudoso, lo rechazado, "no encuentro el
  // repo") van por stderr, y son justo lo que hay que comprobar. Capturar sólo
  // stdout hacía pasar por vacío el caso interesante.
  const r = spawnSync('node', [GUION, '--sin-git', ...extra], {
    encoding: 'utf8', cwd: m.casa,
    env: { ...process.env, HOME: m.raiz, COORD_HOME: m.casa },
  });
  return { salida: (r.stdout ?? '') + (r.stderr ?? ''), codigo: r.status };
}

const MSG = (t) => ({ type: 'user', timestamp: '2026-08-31T10:00:00.000Z',
                      message: { content: t } });

function guardado(m) {
  const dir = join(m.datos, 'conversaciones', '2026');
  if (!existsSync(dir)) return null;
  const mes = join(dir, readdirSync(dir)[0]);
  const f = readdirSync(mes)[0];
  return gunzipSync(readFileSync(join(mes, f))).toString('utf8');
}

// --------------------------------------------------- 1. la redacción, la puerta

test('un secreto del .env NO llega al fichero guardado', () => {
  const m = maquina({
    secretos: 'GITHUB_TOKEN=ghp_UNSECRETOMUYLARGOQUENODEBEVIAJAR123456\n',
    lineas: [MSG('mira este token: ghp_UNSECRETOMUYLARGOQUENODEBEVIAJAR123456 ya está')],
  });
  correr(m);
  const txt = guardado(m);
  assert.ok(txt, 'se guardó algo');
  assert.doesNotMatch(txt, /ghp_UNSECRETOMUYLARGOQUENODEBEVIAJAR/,
    'EL SECRETO LLEGÓ AL REPO PÚBLICO');
  assert.match(txt, /REDACTADO:GITHUB_TOKEN/, 'y se ve que estuvo ahí');
});

test('un secreto por PATRÓN se redacta aunque no esté en ningún .env', () => {
  // el caso real: una clave que apareció en la conversación y que esta máquina
  // no tiene en sus ficheros (la pegó el usuario, la imprimió un error...)
  const m = maquina({
    lineas: [MSG('sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA fin')],
  });
  correr(m);
  assert.doesNotMatch(guardado(m), /sk-ant-api03-A{10}/);
});

test('si TRAS redactar sigue habiendo forma de secreto, NO se guarda', () => {
  // Se fuerza con un patrón que la redacción por valor no puede cubrir y que la
  // rejilla final sí ve. En un repo público, a medias es peor que nada.
  const m = maquina({ lineas: [MSG('-----BEGIN RSA PRIVATE KEY-----\nabc\n')] });
  const { salida } = correr(m);
  // o lo redactó entero (bien) o se negó (bien); lo que NO puede es guardarlo
  const txt = guardado(m);
  if (txt) assert.doesNotMatch(txt, /BEGIN RSA PRIVATE KEY-----\nabc/);
  else assert.match(salida, /NO la guardo/);
});

// ------------------------------------- 2. redactar de MÁS también es un fallo

test('la CONFIGURACIÓN no se redacta aunque sea larga', () => {
  // Medido el 2026-08-31: con el filtro sólo por longitud, `bypassPermissions`
  // (17 chars) desaparecía de las 18 veces que sale en una conversación normal.
  // El nombre de la variable es lo que decide, que es la convención de siempre.
  const m = maquina({
    secretos: 'CLAUDE_PERMISSION_MODE=bypassPermissions\nFV_WEB_UNIT=foveal-vision-web.service\n',
    lineas: [MSG('corre con bypassPermissions sobre foveal-vision-web.service')],
  });
  correr(m);
  const txt = guardado(m);
  assert.match(txt, /bypassPermissions/, 'se redactó configuración: el archivo pierde sentido');
  assert.match(txt, /foveal-vision-web\.service/);
});

test('un valor largo con nombre que no parece de credencial se AVISA', () => {
  // No se redacta (no parece secreto) pero tampoco se calla: decidir en silencio
  // en cualquiera de los dos sentidos es el fallo.
  const m = maquina({
    secretos: 'ALGO_RARO=valorlargonoobviamentesecreto123\n',
    lineas: [MSG('usa valorlargonoobviamentesecreto123 aquí')],
  });
  const { salida } = correr(m);
  assert.match(salida, /ALGO_RARO/);
  assert.match(salida, /NO se redacta/);
});

// ------------------------------------------------------- 3. lo demás no rompe

test('el hook sale con 0 aunque no haya repo de datos', () => {
  const m = maquina({ lineas: [MSG('hola')] });
  execFileSync('rm', ['-rf', m.datos]);
  const { codigo, salida } = correr(m, '--hook');
  assert.equal(codigo, 0, 'un hook JAMÁS puede impedir que arranque una sesión');
  assert.match(salida, /no encuentro el repo de datos/);
});

test('--seco no escribe nada', () => {
  const m = maquina({ lineas: [MSG('hola')] });
  const { salida } = correr(m, '--seco');
  assert.match(salida, /se guardaría/);
  assert.equal(guardado(m), null, '--seco escribió');
});

test('el índice enlaza a un fichero que EXISTE y cuenta los mensajes del usuario', () => {
  const m = maquina({
    lineas: [MSG('primera pregunta del usuario'),
             { type: 'assistant', message: { content: 'respuesta' } },
             MSG('<system-reminder>ruido</system-reminder>'),
             MSG('segunda pregunta')],
  });
  correr(m);
  const readme = readFileSync(join(m.datos, 'conversaciones', 'README.md'), 'utf8');
  assert.match(readme, /^cabecera/, 'la cabecera del README se conserva');
  assert.doesNotMatch(readme, /viejo/, 'el índice anterior se reescribe, no se acumula');
  const rel = readme.match(/\]\(([^)]+\.jsonl\.gz)\)/)?.[1];
  assert.ok(rel, 'hay enlace');
  assert.ok(existsSync(join(m.datos, 'conversaciones', rel)),
    `el enlace del índice está roto: ${rel}`);
  assert.match(readme, /\| 2 \|/, 'cuenta 2 mensajes de usuario, no el ruido del sistema');
  assert.match(readme, /primera pregunta del usuario/, 'el titular es el primer mensaje real');
});

test('archivar dos veces no reescribe lo que no cambió', () => {
  // Una conversación en curso se archiva muchas veces; cada reescritura sería un
  // objeto nuevo en git para siempre.
  const m = maquina({ lineas: [MSG('hola')] });
  correr(m);
  const { salida } = correr(m);
  assert.match(salida, /0 guardada\(s\), 1 sin cambios/);
});

// ------------------- 4. el índice describe EL DISCO, no los transcripts vivos
//
// El fallo, medido el 2026-09-02 en la máquina real: 7 ficheros archivados y 4
// filas. El índice se construía de `~/.claude/projects/`, así que un transcript
// que desaparece —y aquí desaparecen: la máquina se rehace— dejaba su `.gz` en
// git sin nada que lo nombrara. Guardado e inencontrable, sin un solo error.

/** Las filas del índice: [{fecha, sesion, rel}] */
function indice(m) {
  const readme = readFileSync(join(m.datos, 'conversaciones', 'README.md'), 'utf8');
  return [...readme.matchAll(/^\| (\d{4}-\d{2}-\d{2}) \| \[`([0-9a-f]{8})`\]\(([^)]+)\)/gm)]
    .map(([, fecha, sesion, rel]) => ({ fecha, sesion, rel }));
}

/** Deja un .gz archivado a mano, como si lo hubiera escrito una máquina anterior. */
function archivar(m, fecha, sesion, mensajes) {
  const dir = join(m.datos, 'conversaciones', fecha.slice(0, 4), '09-septiembre');
  mkdirSync(dir, { recursive: true });
  const texto = mensajes.map((t) => JSON.stringify(MSG(t))).join('\n') + '\n';
  writeFileSync(join(dir, `${fecha}-${sesion}.jsonl.gz`), gzipSync(Buffer.from(texto)));
  // con `/` en cualquier sistema: es un enlace de markdown, no una ruta del disco
  return ['2026', '09-septiembre', `${fecha}-${sesion}.jsonl.gz`].join('/');
}

test('una conversación archivada SIN transcript vivo conserva su fila', () => {
  // El caso de verdad: la máquina se rehizo y `~/.claude/projects` está vacío,
  // pero el repo de datos sigue trayendo lo de antes.
  const m = maquina({ lineas: [MSG('la sesión de hoy')] });
  const rel = archivar(m, '2026-09-01', 'deadbeef', ['lo de una máquina anterior']);
  correr(m);
  const filas = indice(m);
  const vieja = filas.find((f) => f.sesion === 'deadbeef');
  assert.ok(vieja, 'la conversación archivada desapareció del índice');
  assert.equal(vieja.rel, rel);
  assert.ok(existsSync(join(m.datos, 'conversaciones', vieja.rel)), 'enlace roto');
  assert.equal(filas.length, 2, 'y la sesión viva sigue teniendo la suya');
});

test('el resumen de una archivada sale del propio fichero, no del transcript', () => {
  const m = maquina({ lineas: [MSG('la sesión de hoy')] });
  archivar(m, '2026-09-01', 'deadbeef', ['de qué iba aquella', 'y una segunda']);
  correr(m);
  const readme = readFileSync(join(m.datos, 'conversaciones', 'README.md'), 'utf8');
  const fila = readme.split('\n').find((l) => l.includes('deadbeef'));
  assert.match(fila, /de qué iba aquella/, 'el titular no sale del fichero archivado');
  assert.match(fila, /\| 2 \|/, 'no cuenta los mensajes del fichero archivado');
});

test('un .gz borrado del disco PIERDE su fila: el índice no acumula', () => {
  // La otra mitad: describir el disco significa describirlo entero, también
  // cuando algo se quita a propósito (p. ej. una conversación con un secreto).
  const m = maquina({ lineas: [MSG('la sesión de hoy')] });
  const rel = archivar(m, '2026-09-01', 'deadbeef', ['esto se va a borrar']);
  correr(m);
  assert.ok(indice(m).some((f) => f.sesion === 'deadbeef'));
  execFileSync('rm', ['-f', join(m.datos, 'conversaciones', rel)]);
  correr(m);
  assert.ok(!indice(m).some((f) => f.sesion === 'deadbeef'),
    'el índice enlaza a un fichero que ya no está');
});

test('dos snapshots del MISMO id dan dos filas, no una', () => {
  // Los ids se DERIVAN de `<tema>#<época>`: al rehacer la máquina el tema vuelve
  // a la época 0 y el mismo id sale otra vez para otra conversación. Agrupar por
  // id escondería una de las dos.
  const m = maquina({ lineas: [MSG('la sesión de hoy')] });
  archivar(m, '2026-09-01', 'deadbeef', ['la primera']);
  archivar(m, '2026-09-02', 'deadbeef', ['la primera', 'la segunda']);
  correr(m);
  assert.equal(indice(m).filter((f) => f.sesion === 'deadbeef').length, 2);
});

// ------------------- 5. UN fichero por conversación, fechado cuando EMPEZÓ
//
// Antes la fecha era el mtime del transcript, así que una conversación que
// duraba tres días dejaba tres ficheros, cada uno conteniendo entero al
// anterior. Medido el 2026-09-02: 7 ficheros para 4 conversaciones.

/** Un mensaje con su instante, para poder simular días distintos. */
const MSG_EN = (t, iso) => ({ type: 'user', timestamp: iso, message: { content: t } });

/** Todos los .gz archivados, con su ruta relativa. */
function ficheros(m) {
  const raiz = join(m.datos, 'conversaciones');
  const out = [];
  for (const a of readdirSync(raiz)) {
    if (!/^\d{4}$/.test(a)) continue;
    for (const mes of readdirSync(join(raiz, a))) {
      for (const f of readdirSync(join(raiz, a, mes))) out.push(join(a, mes, f));
    }
  }
  return out.sort();
}

test('una conversación de varios días es UN fichero, con la fecha en que empezó', () => {
  const m = maquina({ lineas: [MSG_EN('el primer día', '2026-09-01T09:00:00.000Z')] });
  correr(m);
  assert.deepEqual(ficheros(m), [join('2026', '09-septiembre', '2026-09-01-aaaaaaaa.jsonl.gz')]);

  // al día siguiente la misma conversación sigue, y el transcript crece
  writeFileSync(join(m.proy, 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.jsonl'),
    [MSG_EN('el primer día', '2026-09-01T09:00:00.000Z'),
     MSG_EN('y el segundo', '2026-09-02T09:00:00.000Z')].map((l) => JSON.stringify(l)).join('\n') + '\n');
  correr(m);

  assert.deepEqual(ficheros(m), [join('2026', '09-septiembre', '2026-09-01-aaaaaaaa.jsonl.gz')],
    'la conversación se partió en un fichero por día');
  assert.equal(indice(m).length, 1, 'y en el índice sale una vez, no dos');
  assert.match(guardado(m), /y el segundo/, 'el fichero no se actualizó con lo nuevo');
});

test('el índice dice cuándo fue la ÚLTIMA actividad, que el nombre ya no dice', () => {
  const m = maquina({ lineas: [MSG_EN('hola', '2026-09-01T09:00:00.000Z'),
                               MSG_EN('adiós', '2026-09-03T18:30:00.000Z')] });
  correr(m);
  const readme = readFileSync(join(m.datos, 'conversaciones', 'README.md'), 'utf8');
  assert.match(readme, /\| 2026-09-01 \|/, 'la fila va fechada por el inicio');
  assert.match(readme, /2026-09-03 18:30/, 'no dice cuándo se tocó por última vez');
});

test('sin ningún timestamp cae al mtime, y lo DICE', () => {
  // No es un caso hipotético: es el fallback, y un fichero fechado por mtime sí
  // puede duplicarse mañana. Callarlo sería el fallo silencioso de siempre.
  const m = maquina({ lineas: [{ type: 'user', message: { content: 'sin instante' } }] });
  const { salida } = correr(m);
  assert.match(salida, /sin ningún timestamp/);
  assert.match(salida, /mtime/);
  assert.equal(ficheros(m).length, 1);
});

test('dos conversaciones DISTINTAS con el mismo id y el mismo inicio no se pisan', () => {
  // El id se deriva de `<tema>#<época>`: al rehacer la máquina el tema vuelve a
  // la época 0 y el mismo id puede empezar otra conversación el mismo día.
  const m = maquina({ lineas: [MSG_EN('la primera de todas', '2026-09-01T09:00:00.000Z')] });
  correr(m);
  // otra conversación, mismo id y mismo día, primera línea distinta
  writeFileSync(join(m.proy, 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.jsonl'),
    JSON.stringify(MSG_EN('otra cosa completamente', '2026-09-01T11:00:00.000Z')) + '\n');
  const { salida } = correr(m);

  assert.match(salida, /otra conversación distinta/, 'no avisó de la colisión');
  assert.equal(ficheros(m).length, 2, 'una pisó a la otra');
  const textos = ficheros(m).map((f) =>
    gunzipSync(readFileSync(join(m.datos, 'conversaciones', f))).toString('utf8'));
  assert.ok(textos.some((t) => t.includes('la primera de todas')), 'se perdió la primera');
  assert.ok(textos.some((t) => t.includes('otra cosa completamente')), 'se perdió la segunda');
});

// ------------------------------------- 4. la COPIA LIGERA del dev (2026-12-13)
//
// El dev clona el repo de datos sin historia y con sparse-checkout: de
// `conversaciones/` sólo trae el índice y la última. Lo demás sigue en git pero NO
// en el disco, y un archivador que sólo mira el disco pisaría o desindexaría en
// silencio. Aquí se reproduce con un sparse-checkout de verdad.

const GITENV = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't',
                 GIT_COMMITTER_EMAIL: 't@t', GIT_CONFIG_NOSYSTEM: '1' };
const g = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8',
  env: { ...process.env, ...GITENV }, stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** Una máquina cuyo repo de datos es una copia ligera de un remoto que tiene `viejas`. */
function maquinaLigera(viejas, lineas) {
  const m = maquina({ lineas });
  const srv = join(m.raiz, 'srv.git');
  g(m.raiz, 'init', '-q', '--bare', '-b', 'main', srv);
  g(m.datos, 'init', '-q', '-b', 'main');
  g(m.datos, 'config', 'core.autocrlf', 'false');
  for (const [fecha, sesion, msgs] of viejas) archivar(m, fecha, sesion, msgs);
  mkdirSync(join(m.datos, 'coordinador'), { recursive: true });
  writeFileSync(join(m.datos, 'coordinador', 'README.md'), 'fotos\n');
  mkdirSync(join(m.datos, '2026'), { recursive: true });
  writeFileSync(join(m.datos, '2026', 'estudio.bin'), 'dato de un estudio\n');
  g(m.datos, 'add', '-A'); g(m.datos, 'commit', '-qm', 'init');
  g(m.datos, 'remote', 'add', 'origin', srv); g(m.datos, 'push', '-q', '-u', 'origin', 'main');
  // la copia ligera: fuera del disco todo menos el índice y las carpetas del coordinador
  g(m.datos, 'sparse-checkout', 'set', '--no-cone', '/*', '!/*/', '/coordinador/',
    '/conversaciones/README.md');
  return { ...m, srv };
}

function correrConGit(m) {
  const r = spawnSync('node', [GUION], { encoding: 'utf8', cwd: m.casa,
    env: { ...process.env, ...GITENV, HOME: m.raiz, COORD_HOME: m.casa } });
  return { salida: (r.stdout ?? '') + (r.stderr ?? ''), codigo: r.status };
}

test('copia ligera: NO pisa una conversación que está en git y no en el disco', () => {
  const m = maquinaLigera([['2026-09-01', 'aaaaaaaa', ['la de una máquina anterior']]],
    [MSG_EN('otra conversación, mismo id y mismo día', '2026-09-01T11:00:00.000Z')]);
  assert.ok(!existsSync(join(m.datos, 'conversaciones', '2026')), 'la copia no es ligera');
  const { salida } = correr(m);
  assert.match(salida, /otra conversación distinta/, 'no vio la que está sólo en git');
  const vieja = g(m.datos, 'show', 'HEAD:conversaciones/2026/09-septiembre/2026-09-01-aaaaaaaa.jsonl.gz');
  assert.ok(vieja.length, 'la de git sigue');
  assert.ok(existsSync(join(m.datos, 'conversaciones', '2026', '09-septiembre',
    '2026-09-01-aaaaaaaa-2.jsonl.gz')), 'la nueva no fue a -2');
});

test('copia ligera: el índice CONSERVA las filas de lo que no se trajo', () => {
  const m = maquinaLigera([], [MSG('la sesión de antes')]);
  // primero una máquina completa archiva y escribe su fila…
  g(m.datos, 'sparse-checkout', 'disable');
  correr(m);
  g(m.datos, 'add', '-A'); g(m.datos, 'commit', '-qm', 'antes');
  // …y la siguiente nace ligera, con otra conversación
  g(m.datos, 'sparse-checkout', 'set', '--no-cone', '/*', '!/*/', '/coordinador/',
    '/conversaciones/README.md');
  // la máquina nueva no tiene el transcript de antes, sólo el de hoy
  rmSync(join(m.proy, 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.jsonl'));
  writeFileSync(join(m.proy, 'bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee.jsonl'),
    JSON.stringify(MSG_EN('la de hoy', '2026-12-13T10:00:00.000Z')) + '\n');
  correr(m);
  const filas = indice(m);
  assert.ok(filas.some((f) => f.sesion === 'aaaaaaaa'), 'se perdió del índice la que no se trajo');
  assert.ok(filas.some((f) => f.sesion === 'bbbbbbbb'), 'falta la de hoy');
  const readme = readFileSync(join(m.datos, 'conversaciones', 'README.md'), 'utf8');
  assert.match(readme.split('\n').find((l) => l.includes('aaaaaaaa')), /la sesión de antes/,
    'la fila conservada perdió su titular');
});

test('copia ligera: commitea y empuja lo nuevo SIN borrar lo que no se trajo', () => {
  const m = maquinaLigera([['2026-09-01', 'cccccccc', ['una vieja']]],
    [MSG_EN('la de hoy', '2026-12-13T10:00:00.000Z')]);
  const { salida, codigo } = correrConGit(m);
  assert.equal(codigo, 0, salida);
  const enRemoto = g(m.srv, 'ls-tree', '-r', '--name-only', 'main');
  assert.match(enRemoto, /2026-12-13-aaaaaaaa\.jsonl\.gz/, 'la nueva no llegó al remoto');
  assert.match(enRemoto, /2026-09-01-cccccccc\.jsonl\.gz/, 'SE BORRÓ una conversación que no se trajo');
  assert.match(enRemoto, /2026\/estudio\.bin/, 'SE BORRÓ el dato de un estudio que no se trajo');
});
