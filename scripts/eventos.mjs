// El REGISTRO DE EVENTOS del bot: lo que HIZO el coordinador, en un JSONL por día.
//
// Por qué existe
// --------------
// Pedido por el dueño el 2026-12-13, después de una noche sin respuesta que no se pudo
// reconstruir: el 2026-12-09 escribió a `c` en un dev recién rehecho, no contestó nada en
// 1 h 40 min, y al destruirlo se perdió lo único que habría dicho qué pasó —el journal del
// bot—. El log de mensajes (`mensajes.mjs`) tenía su párrafo, pero NO su `/use c`, ni si el
// turno había empezado, ni cuándo: guarda «qué se dijo», no «qué pasó». Se dio por hecho que
// el `/use c` no se había mandado, y era falso. Sus palabras: «me gustaría que todo se guarde
// (incluyendo el "/use c") … que tengas las herramientas para investigar cuando pasen estas
// cosas».
//
// Por qué un fichero APARTE y no más líneas en `data/mensajes/`
// -------------------------------------------------------------
// Porque aquél es la conversación que enseña la web de lectura, y mezclarle `/use c`,
// `#modelo` o «turno empezado» la volvería inconsistente: la web tendría que aprender a
// esconder categorías que nadie diseñó para leerse (regla de `mensajes.mjs`: un autor u
// origen que no se reconoce se RECHAZA). R8 de docs/reglas-de-diseno.md: el historial de
// «qué pasó» es otra cosa que «qué se dijo», y se escribe aparte.
//
// Lo que se anota (`tipo`), y nada más:
//
//   arranque        el bot arrancó: pid y commit que corre
//   entra           llegó un mensaje (Telegram o web), CON los comandos: `/use c` incluido
//   bloqueado       alguien fuera de la allowlist escribió (sólo su id, nunca el texto)
//   sale            el bot mandó algo a Telegram
//   sesion          se abrió (`/use`) o se cerró (`/end`) una sesión
//   turno           empieza / acaba un ejecutor: con su duración, si salió bien, y por qué no
//
// Las reglas que hay que respetar si se toca (las mismas que `mensajes.mjs`, por lo mismo):
// 1. ⚠⚠ ANOTAR NUNCA TUMBA EL COORDINADOR. Todo va en try/catch; lo peor es un console.error.
// 2. `DATA_DIR` se resuelve en UN sitio (`raizDatos` de `mensajes.mjs`), nunca cae a `'data'`.
// 3. Se REDACTA con `redactar.mjs` antes de tocar el disco, y la foto lo vuelve a pasar por
//    la rejilla antes de que viaje (`estado-por-tema.mjs`).
// 4. El texto se RECORTA con tope, y se dice dentro del propio texto.
// 5. Se escribe SEGÚN OCURRE, no al terminar (R12): un turno que nunca acaba deja su
//    `turno empieza` y ningún `turno acaba`, y ésa es justo la pista que faltó el 2026-12-09.
//
// Formato: una línea por evento; `ts` ISO con milisegundos (dos eventos del mismo segundo
// tienen que poder ordenarse) y `tipo` siempre; el resto depende del tipo.
//
//   {"ts":"2026-12-13T16:48:17.204Z","tipo":"entra","sesion":"-100…_main","origen":"telegram",
//    "user":884…,"comando":true,"texto":"/use c"}

import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { redactar, valoresSecretos } from './redactar.mjs';
import { raizDatos } from './mensajes.mjs';

/** Tope por texto. Un `sale` puede ser una salida de shell de megabytes; aquí interesa
 *  saber QUÉ se mandó y cuánto, no guardar otra copia entera. Se conserva el principio. */
export const TOPE_TEXTO = Number(process.env.COORD_EVENTOS_MAX ?? 2_000);

/** Cuántos días se guardan. Igual que el log de mensajes, y por lo mismo: el registro
 *  lleva lo que se dijo, y la purga acota cuánto se pierde si alguien entra. */
export const DIAS = Number(process.env.COORD_EVENTOS_DIAS ?? 30);

export const TIPOS = new Set(['arranque', 'entra', 'bloqueado', 'sale', 'sesion', 'turno']);

let secretos = null;   // se leen una vez, como en mensajes.mjs

export const dirEventos = () => join(raizDatos(), 'eventos');

/** El fichero de un día: `eventos/2026-12-13.jsonl` (UTC). */
export const rutaDia = (fecha = new Date()) => join(dirEventos(), `${fecha.toISOString().slice(0, 10)}.jsonl`);

function recorta(texto) {
  const t = String(texto ?? '');
  if (t.length <= TOPE_TEXTO) return t;
  return t.slice(0, TOPE_TEXTO) + ` […recortado: ${TOPE_TEXTO} de ${t.length} caracteres]`;
}

function red(texto) {
  if (secretos === null) {
    try { secretos = valoresSecretos().redactar; } catch { secretos = []; }
  }
  try { return redactar(String(texto ?? ''), secretos).texto; } catch { return String(texto ?? ''); }
}

/**
 * Anota un evento. NUNCA lanza; devuelve la línea escrita o `null`.
 *
 * Los campos de texto (`texto`, `motivo`) se recortan y redactan; el resto se guarda tal
 * cual, así que no metas en ellos nada que no sea un dato corto (ids, nombres, números).
 *
 * @param {{tipo:string, [k:string]:unknown}} e
 */
export function anotar(e) {
  try {
    if (!e || !TIPOS.has(e.tipo)) {
      console.error(`[eventos] tipo desconocido "${e?.tipo}": no se anota`);
      return null;
    }
    const ahora = new Date();
    const linea = { ts: ahora.toISOString(), ...e };
    for (const k of ['texto', 'motivo']) {
      if (linea[k] !== undefined) linea[k] = red(recorta(linea[k]));
    }
    const f = rutaDia(ahora);
    mkdirSync(dirEventos(), { recursive: true });
    // Una línea, un solo write en modo append: lo mismo que mensajes.mjs y por lo mismo.
    appendFileSync(f, JSON.stringify(linea) + '\n', 'utf8');
    return linea;
  } catch (err) {
    console.error(`[eventos] no pude anotar: ${err?.message ?? err}`);
    return null;
  }
}

/**
 * Los últimos `n` eventos (de los ficheros más recientes hacia atrás), en orden de tiempo.
 * Para `pulso.mjs`. Nunca lanza: si no puede leer, devuelve lo que tenga.
 */
export function ultimos(n = 200) {
  const out = [];
  try {
    const dir = dirEventos();
    if (!existsSync(dir)) return out;
    const dias = readdirSync(dir).filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort().reverse();
    for (const d of dias) {
      const lineas = readFileSync(join(dir, d), 'utf8').split('\n').filter((l) => l.trim());
      for (let i = lineas.length - 1; i >= 0 && out.length < n; i--) {
        try { out.push(JSON.parse(lineas[i])); } catch { /* línea rota: se salta */ }
      }
      if (out.length >= n) break;
    }
  } catch (err) {
    console.error(`[eventos] no pude leer: ${err?.message ?? err}`);
  }
  return out.reverse();
}

/** Borra los días más viejos que `DIAS`. NUNCA lanza. Devuelve cuántos ficheros quitó.
 *  Por fichero entero, no por línea: el nombre ES la fecha, así que no hay carrera con un
 *  append —el día de hoy nunca es más viejo que DIAS—. */
export function purgar(ahora = Date.now()) {
  let quitados = 0;
  try {
    const dir = dirEventos();
    if (!existsSync(dir)) return 0;
    const limite = new Date(ahora - DIAS * 86_400_000).toISOString().slice(0, 10);
    for (const f of readdirSync(dir)) {
      const m = /^(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(f);
      if (m && m[1] < limite) { unlinkSync(join(dir, f)); quitados++; }
    }
  } catch (err) {
    console.error(`[eventos] no pude purgar: ${err?.message ?? err}`);
  }
  return quitados;
}
