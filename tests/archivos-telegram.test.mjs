// Un DOCUMENTO mandado por Telegram: se guarda en data/archivos/<tema>/ y al ejecutor
// le llega su ruta. Mismo arnés que entrada-telegram.test.mjs (update de verdad →
// enrutado de grammY), con la descarga interceptada: sin red y sin token real.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const raiz = mkdtempSync(join(tmpdir(), 'coord-arch-'));
const TOKEN = '123456:TOKEN-QUE-NO-PUEDE-SALIR';
process.env.BOT_TOKEN = TOKEN;
process.env.ALLOWED_USER_IDS = '4242';
process.env.DATA_DIR = join(raiz, 'casa', 'data');
process.env.COORD_WS_RAIZ = join(raiz, 'ws');
// Sin esto, `registrar()` escribe los fallos PROVOCADOS de este test en el log de errores
// REAL (foveal-vision-data/errores/): busca el repo de datos junto a COORD_HOME.
process.env.COORD_HOME = join(raiz, 'casa');
mkdirSync(join(raiz, 'casa', 'data', 'executors'), { recursive: true });
writeFileSync(join(raiz, 'casa', 'data', 'executors', 'eco.json'),
  JSON.stringify({ name: 'eco', command: 'cat', encargados: [] }));

const { crearBot } = await import('../src/bot.js');
const { guardarDocumento, nombreSeguro } = await import('../src/archivos.js');

const CHAT = -1004383895505, TEMA = 2, USUARIO = 4242;
const bot = await crearBot({ id: 1, is_bot: true, first_name: 'coord', username: 'coordbot',
  can_join_groups: true, can_read_all_group_messages: true, supports_inline_queries: false });

let salidas = [];
bot.api.config.use(async (_prev, method, payload) => {
  salidas.push({ method, payload });
  if (method === 'getFile') return { ok: true, result: { file_id: payload.file_id, file_unique_id: 'u', file_path: 'documents/file_7.json' } };
  if (method === 'sendMessage') return { ok: true, result: { message_id: 1, date: 0, chat: { id: CHAT, type: 'supergroup' }, text: payload.text } };
  return { ok: true, result: true };
});

let pedidas = [];
let respuestaDescarga = () => new Response('{"formato":"nivelador-depuracion/1"}', { status: 200 });
globalThis.fetch = async (url) => { pedidas.push(String(url)); return respuestaDescarga(); };

let n = 0;
const msg = (extra) => ({ update_id: ++n, message: { message_id: n, date: 0, message_thread_id: TEMA,
  chat: { id: CHAT, type: 'supergroup', title: 'p' }, from: { id: USUARIO, is_bot: false, first_name: 'd' }, ...extra } });
const textos = () => salidas.filter((s) => s.method === 'sendMessage').map((s) => s.payload.text).join('\n');
const doc = (nombre = 'sesion.json', size = 40) => ({ document: { file_id: 'F1', file_unique_id: 'u', file_name: nombre, file_size: size, mime_type: 'application/json' } });

test('sin sesión no se baja nada y se dice cómo seguir', async () => {
  salidas = []; pedidas = [];
  await bot.handleUpdate(msg(doc()));
  assert.match(textos(), /no hay sesión activa/);
  assert.equal(pedidas.length, 0);
});

test('con sesión: se guarda en data/archivos/<tema>/ y el ejecutor recibe la ruta y el pie', async () => {
  await bot.handleUpdate(msg({ text: '/use eco', entities: [{ type: 'bot_command', offset: 0, length: 4 }] }));
  salidas = []; pedidas = [];
  await bot.handleUpdate(msg({ ...doc(), caption: 'mira la marca 3' }));
  const t = textos();
  const ruta = t.match(/Archivo recibido por Telegram: (\S+)/)?.[1];
  assert.ok(ruta, t);
  assert.ok(ruta.startsWith(join(raiz, 'casa', 'data', 'archivos', `${CHAT}_${TEMA}`)), ruta);
  assert.equal(readFileSync(ruta, 'utf8'), '{"formato":"nivelador-depuracion/1"}');
  assert.match(t, /mira la marca 3/);
  assert.equal(pedidas[0], `https://api.telegram.org/file/bot${TOKEN}/documents/file_7.json`);
});

test('un fallo de descarga se dice en el chat SIN el token', async () => {
  salidas = [];
  respuestaDescarga = () => { const e = new TypeError(`fetch failed https://api.telegram.org/file/bot${TOKEN}/x`); e.cause = { code: 'ECONNRESET' }; throw e; };
  await bot.handleUpdate(msg(doc()));
  const t = textos();
  assert.match(t, /No pude guardar el archivo «sesion\.json»: la descarga falló \(ECONNRESET\)/);
  assert.ok(!t.includes(TOKEN), 'el token salió en el chat');
  respuestaDescarga = () => new Response('x', { status: 404 });
  salidas = [];
  await bot.handleUpdate(msg(doc()));
  assert.match(textos(), /HTTP 404/);
  respuestaDescarga = () => new Response('{"formato":"nivelador-depuracion/1"}', { status: 200 });
});

test('más de 20 MB se rechaza antes de pedir nada', async () => {
  salidas = []; pedidas = [];
  await bot.handleUpdate(msg(doc('grande.json', 25 * 1024 * 1024)));
  assert.match(textos(), /hasta 20 MB/);
  assert.equal(pedidas.length, 0);
  assert.ok(!salidas.some((s) => s.method === 'getFile'));
});

test('el nombre no puede escribir fuera de la carpeta del tema', async () => {
  assert.equal(nombreSeguro('../../etc/passwd'), 'etc_passwd');
  assert.equal(nombreSeguro(undefined), 'archivo');
  const dir = mkdtempSync(join(tmpdir(), 'coord-arch2-'));
  const g = await guardarDocumento({ file_id: 'x', file_name: '../../fuera.txt' }, 'tema', {
    token: 't', dir, getFile: async () => ({ file_path: 'a' }), fetchFn: async () => new Response('hola') });
  assert.ok(g.ruta.startsWith(join(dir, 'tema') + '/'), g.ruta);
  assert.ok(existsSync(g.ruta));
});
