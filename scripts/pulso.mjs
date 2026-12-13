#!/usr/bin/env node
// El PULSO de esta máquina: ¿está el bot vivo, hay un turno en curso, y claude está
// trabajando o se ha quedado colgado? SÓLO LEE: no toca el turno, ni la sesión, ni claude.
//
//   node scripts/pulso.mjs              el informe, para leerlo una persona
//   node scripts/pulso.mjs --ocupado    exit 10 si hay trabajo en curso (y una línea por cada
//                                       cosa), 0 si no; otro código = no lo sé
//
// Desde el móvil se pide desde OTRA máquina, para no tocar la sesión ocupada:
//   bot Lanzador (mini) → /use lanzar → `pulso dev`     (do_droplet.py lo corre aquí dentro)
// o desde otro tema de este mismo bot: /use pulso.
//
// POR QUÉ EXISTE. Pedido por el dueño el 2026-12-13: «si hay forma de saber si aún funciona
// (que no se ha caído claude) sin detener su trabajo, sería bueno». El 2026-12-09 escribió a
// `c`, no hubo respuesta en 1 h 40 min y destruyó el dev sin saber si claude trabajaba o
// estaba colgado; el 2026-12-06 ya había pasado casi dos horas preguntando «¿terminaste?».
// Y `--ocupado` es lo que usa `do_droplet.py destroy` para no destruir un dev a mitad de un
// turno sin avisar (el «repetir confirma»).
//
// DE DÓNDE SALE CADA DATO, y ninguno se inventa:
//   · el bot y sus turnos: el LATIDO (`data/coordinador.json`, src/latido.ts), con SU regla de
//     caducidad: si `visto` tiene más de `vence_ms`, el bot no está vivo y sus turnos no cuentan.
//   · el proceso de claude: /proc. ⚠ Claude Code se reescribe el título y su cmdline queda en
//     `claude` a secas, así que el uuid de la conversación se lee del `sh -c claude … --resume
//     <uuid>` que lo envuelve (claude-session.mjs lo lanza con `shell: true`). Leído así en el
//     código; el título de claude, NO comprobado aquí en una máquina viva.
//   · si está haciendo algo: la CPU de todo su árbol de procesos, muestreada dos veces.
//   · qué está haciendo: el TRANSCRIPT, que claude escribe según trabaja
//     (`~/.claude/projects/*/<uuid>.jsonl`). La última línea es el último paso.
//   · lo que pasó antes: el registro de eventos (scripts/eventos.mjs).
//
// ⚠ LA LECTURA ES UNA ESTIMACIÓN, y lo dice. Claude pensando con esfuerzo `max` puede pasar
// minutos sin gastar CPU ni escribir una línea —está esperando a la API—, y eso por fuera es
// idéntico a un proceso colgado. Por eso hay tres palabras y no dos: trabajando, esperando, y
// «sin señales» sólo pasado SOSPECHA_MS, que es un umbral estimado, no medido.
//
// Sólo Linux para lo de /proc (la flota); en otro SO dice que no puede y enseña lo demás.

import { existsSync, readdirSync, readFileSync, statSync, openSync, readSync, closeSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { raizDatos } from './mensajes.mjs';
import { ultimos } from './eventos.mjs';
import { redactar, valoresSecretos } from './redactar.mjs';

/** Pasos o CPU en este plazo = trabajando. Estimado: un paso de herramienta normal dura segundos. */
export const ACTIVO_MS = 120_000;
/** Sin CPU ni pasos durante esto = sospechoso. ESTIMADO, no medido: un turno de pensar con
 *  esfuerzo max se ha visto durar minutos; 20 min sin una sola línea ya no es pensar. */
export const SOSPECHA_MS = Number(process.env.PULSO_SOSPECHA_MS ?? 20 * 60_000);
/** Por debajo de esto, la CPU del árbol se cuenta como «parado». */
export const CPU_ACTIVA = 1;   // %
/** Ticks por segundo de /proc. 100 en Linux (USER_HZ); leído, no medido en cada máquina. */
const HZ = 100;
/** Los procesos DESACOPLADOS que también son trabajo en curso (los lanza este mismo repo). */
const TRABAJOS_DESACOPLADOS = [
  { patron: /claude-resumer\.mjs/, que: 'un reanudador esperando a que se reinicie el límite de claude' },
  { patron: /repetir-bucle\.mjs/, que: 'un bucle de `repetir` escribiéndole a claude cada N' },
];

const UUID = /(--session-id|--resume)\s+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/;

// ------------------------------------------------------------------ el latido

export function leerLatido(dataDir = raizDatos(), ahora = Date.now()) {
  const f = join(dataDir, 'coordinador.json');
  if (!existsSync(f)) return { existe: false, vivo: false, turnos: [] };
  try {
    const l = JSON.parse(readFileSync(f, 'utf8'));
    const edadMs = ahora - Date.parse(l.visto);
    const vivo = Number.isFinite(edadMs) && edadMs <= (l.vence_ms ?? 45_000);
    const turnos = Object.entries(l.turnos ?? {}).map(([sesion, t]) => ({ sesion, ...t }));
    // La regla de caducidad del latido (src/latido.ts): si no está vivo, sus turnos NO cuentan.
    return { existe: true, vivo, edadMs, pid: l.pid, arrancado: l.arrancado, turnos: vivo ? turnos : [],
      turnosCaducados: vivo ? [] : turnos };
  } catch (e) {
    return { existe: true, vivo: false, turnos: [], error: `no pude leer el latido: ${e.message}` };
  }
}

// ------------------------------------------------------------------ /proc

/** Todos los procesos: pid → {pid, ppid, comm, args, ticks}. `null` si no hay /proc. */
export function procesos(proc = '/proc') {
  if (!existsSync(join(proc, '1'))) return null;
  const mapa = new Map();
  for (const d of readdirSync(proc)) {
    if (!/^\d+$/.test(d)) continue;
    try {
      const stat = readFileSync(join(proc, d, 'stat'), 'utf8');
      const cierre = stat.lastIndexOf(')');
      const comm = stat.slice(stat.indexOf('(') + 1, cierre);
      const f = stat.slice(cierre + 2).split(' ');
      // tras ")": 0 state, 1 ppid, …, 11 utime, 12 stime  (proc(5))
      let args = '';
      try { args = readFileSync(join(proc, d, 'cmdline'), 'utf8').split('\0').filter(Boolean).join(' '); } catch { /* murió */ }
      mapa.set(Number(d), { pid: Number(d), ppid: Number(f[1]), estado: f[0], comm, args: args || comm,
        ticks: Number(f[11]) + Number(f[12]) });
    } catch { /* el proceso terminó mientras se leía */ }
  }
  return mapa;
}

export function descendientes(mapa, raiz) {
  const hijos = new Map();
  for (const p of mapa.values()) {
    if (!hijos.has(p.ppid)) hijos.set(p.ppid, []);
    hijos.get(p.ppid).push(p.pid);
  }
  const out = [];
  const pila = [...(hijos.get(raiz) ?? [])];
  while (pila.length) {
    const pid = pila.pop();
    out.push(pid);
    pila.push(...(hijos.get(pid) ?? []));
  }
  return out;
}

/** Los `sh -c claude … --resume <uuid>` vivos: uno por conversación de claude en curso. */
export function claudesVivos(mapa) {
  const vistos = new Map();
  for (const p of mapa.values()) {
    const m = UUID.exec(p.args);
    if (!m || !/\bclaude\b/.test(p.args)) continue;
    // Si el envoltorio y claude traen los dos el uuid, nos quedamos con el más alto del árbol.
    const padre = mapa.get(p.ppid);
    if (padre && UUID.exec(padre.args)?.[2] === m[2]) continue;
    vistos.set(m[2], { pid: p.pid, uuid: m[2], modo: m[1] === '--resume' ? 'continúa' : 'nueva' });
  }
  return [...vistos.values()];
}

export function desacopladosVivos(mapa) {
  const out = [];
  for (const p of mapa.values()) {
    for (const t of TRABAJOS_DESACOPLADOS) if (t.patron.test(p.args) && p.comm !== 'sh') out.push({ pid: p.pid, que: t.que });
  }
  return out;
}

const ticksDe = (mapa, pids) => pids.reduce((s, pid) => s + (mapa.get(pid)?.ticks ?? 0), 0);

// ------------------------------------------------------------------ el transcript

export function rutaTranscript(uuid, home = homedir()) {
  const raiz = join(home, '.claude', 'projects');
  if (!existsSync(raiz)) return null;
  for (const proy of readdirSync(raiz)) {
    const f = join(raiz, proy, `${uuid}.jsonl`);
    if (existsSync(f)) return f;
  }
  return null;
}

/** Las últimas líneas de un fichero grande sin leerlo entero. */
function cola(ruta, bytes = 512 * 1024) {
  const tam = statSync(ruta).size;
  const desde = Math.max(0, tam - bytes);
  const fd = openSync(ruta, 'r');
  try {
    const buf = Buffer.alloc(tam - desde);
    readSync(fd, buf, 0, buf.length, desde);
    const txt = buf.toString('utf8');
    return desde ? txt.slice(txt.indexOf('\n') + 1) : txt;
  } finally { closeSync(fd); }
}

function resumirEntrada(input) {
  if (!input || typeof input !== 'object') return '';
  const v = input.command ?? input.file_path ?? input.path ?? input.pattern ?? input.url ?? input.description ?? input.prompt;
  return String(v ?? JSON.stringify(input)).replace(/\s+/g, ' ').slice(0, 110);
}

/** Los últimos `n` pasos de un transcript, del más viejo al más nuevo. */
export function pasosDe(texto, n = 5) {
  const pasos = [];
  const lineas = texto.split('\n').filter((l) => l.trim());
  for (let i = lineas.length - 1; i >= 0 && pasos.length < n; i--) {
    let e;
    try { e = JSON.parse(lineas[i]); } catch { continue; }
    const ts = e.timestamp ?? null;
    const c = e.message?.content;
    if (e.type === 'assistant' && Array.isArray(c)) {
      for (let j = c.length - 1; j >= 0 && pasos.length < n; j--) {
        const x = c[j];
        if (x.type === 'tool_use') pasos.push({ ts, desc: `🔧 ${x.name}: ${resumirEntrada(x.input)}` });
        else if (x.type === 'text' && x.text?.trim()) pasos.push({ ts, desc: `💬 «${x.text.replace(/\s+/g, ' ').slice(0, 110)}»` });
        else if (x.type === 'thinking') pasos.push({ ts, desc: '🤔 pensando' });
      }
    } else if (e.type === 'user') {
      if (Array.isArray(c) && c.some((x) => x.type === 'tool_result')) {
        const err = c.some((x) => x.type === 'tool_result' && x.is_error);
        pasos.push({ ts, desc: `↩ resultado de la herramienta${err ? ' (ERROR)' : ''}` });
      } else if (typeof c === 'string' && !c.startsWith('<')) {
        pasos.push({ ts, desc: `📨 tu mensaje: «${c.replace(/\s+/g, ' ').slice(0, 80)}»` });
      }
    }
  }
  return pasos.reverse();
}

// ------------------------------------------------------------------ la lectura

/** Una palabra y su porqué. Los umbrales son estimaciones (ver la cabecera). */
export function lectura({ hayProceso, cpuPct, edadPasoMs }) {
  if (!hayProceso) return { estado: 'sin-proceso', texto: '⚠ el turno figura en curso pero NO hay ningún proceso de claude: el ejecutor murió y el bot no se enteró, o es un ejecutor que no es claude' };
  const paso = Number.isFinite(edadPasoMs) ? edadPasoMs : Infinity;
  if ((cpuPct ?? 0) >= CPU_ACTIVA || paso <= ACTIVO_MS) {
    return { estado: 'trabajando', texto: '✅ TRABAJANDO: hay CPU o pasos recientes' };
  }
  if (paso <= SOSPECHA_MS) {
    return { estado: 'esperando', texto: `⏳ ESPERANDO: sin CPU y sin pasos desde hace ${dur(paso)}. Lo normal es que esté pensando o esperando a la API (con esfuerzo max puede tardar minutos sin escribir nada)` };
  }
  return { estado: 'sin-senales', texto: `⚠ SIN SEÑALES desde hace ${paso === Infinity ? 'siempre' : dur(paso)}: ni CPU ni pasos. Puede estar colgado (umbral estimado: ${dur(SOSPECHA_MS)})` };
}

export function dur(ms) {
  if (!Number.isFinite(ms)) return '?';
  const s = Math.round(ms / 1000);
  if (s < 90) return `${s} s`;
  const m = Math.round(s / 60);
  if (m < 90) return `${m} min`;
  return `${Math.floor(m / 60)} h ${m % 60} min`;
}

const hora = (iso) => (iso ? new Date(iso).toISOString().slice(11, 19) : '??:??:??');
const nombreTema = (s) => {
  const h = String(s).slice(String(s).lastIndexOf('_') + 1);
  return h === 'main' ? 'Tema principal' : `Tema ${h}`;
};

function uuidDeTema(sesion, dataDir) {
  try {
    const m = JSON.parse(readFileSync(join(dataDir, 'claude-sessions', `${sesion.replace(/[^\w.-]/g, '_')}.json`), 'utf8'));
    return m?.uuid ?? null;
  } catch { return null; }
}

const dormir = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Reúne todo. Devuelve los hechos; `informe()` y `--ocupado` los presentan.
 * `muestraMs`: cuánto se espera entre las dos lecturas de CPU.
 */
export async function medir({ dataDir = raizDatos(), home = homedir(), proc = '/proc', muestraMs = 2_000,
  propia = process.env.COORD_SESSION ?? '', ahora = () => Date.now() } = {}) {
  const latido = leerLatido(dataDir, ahora());
  latido.turnos = latido.turnos.filter((t) => t.sesion !== propia);
  const m1 = procesos(proc);
  const claudes = m1 ? claudesVivos(m1) : [];
  const desacoplados = m1 ? desacopladosVivos(m1) : [];
  const arbol = new Map(claudes.map((c) => [c.uuid, [c.pid, ...descendientes(m1, c.pid)]]));
  const t1 = new Map([...arbol].map(([u, pids]) => [u, ticksDe(m1, pids)]));
  let m2 = null;
  if (m1 && claudes.length && muestraMs > 0) { await dormir(muestraMs); m2 = procesos(proc); }

  const conversaciones = claudes.map((c) => {
    const pids = arbol.get(c.uuid);
    const t2 = m2 ? ticksDe(m2, pids.filter((p) => m2.has(p))) : t1.get(c.uuid);
    const cpuPct = m2 ? Math.max(0, ((t2 - t1.get(c.uuid)) / HZ) / (muestraMs / 1000) * 100) : null;
    // Los hijos que interesan son los de CLAUDE (lo que está corriendo: un build, un test),
    // no claude mismo: se quitan el envoltorio y sus hijos directos, que son claude.
    const directos = new Set(pids.filter((p) => m1.get(p)?.ppid === c.pid));
    const hijos = pids.slice(1).filter((p) => !directos.has(p)).map((p) => m1.get(p)).filter(Boolean);
    const ruta = rutaTranscript(c.uuid, home);
    let edadPasoMs = null, pasos = [];
    if (ruta) {
      edadPasoMs = ahora() - statSync(ruta).mtimeMs;
      try { pasos = pasosDe(cola(ruta)); } catch { /* ilegible: se dice abajo */ }
    }
    return { ...c, cpuPct, hijos, ruta, edadPasoMs, pasos };
  });

  // Emparejar turnos con conversaciones: por el uuid del marker del tema; si sólo hay uno de
  // cada, se emparejan sin más (un tema atado a un workspace guarda el marker igual).
  for (const t of latido.turnos) {
    const uuid = uuidDeTema(t.sesion, dataDir);
    t.conversacion = conversaciones.find((c) => c.uuid === uuid)
      ?? (latido.turnos.length === 1 && conversaciones.length === 1 ? conversaciones[0] : null);
  }
  return { latido, proc: Boolean(m1), conversaciones, desacoplados, eventos: ultimos(400), ahora: ahora() };
}

/** Lo que la máquina tiene entre manos AHORA, una línea por cosa. Vacío = libre. */
export function ocupaciones(h) {
  const out = [];
  for (const t of h.latido.turnos) {
    out.push(`${nombreTema(t.sesion)}: turno de «${t.ejecutor}» en curso desde ${hora(t.desde)} UTC (${dur(h.ahora - Date.parse(t.desde))})`);
  }
  const atendidas = new Set(h.latido.turnos.map((t) => t.conversacion?.uuid).filter(Boolean));
  for (const c of h.conversaciones) {
    if (!atendidas.has(c.uuid)) out.push(`claude trabajando fuera de un turno del bot (conversación ${c.uuid.slice(0, 8)})`);
  }
  for (const d of h.desacoplados) out.push(d.que);
  return out;
}

function red(texto) {
  let secretos = [];
  try { secretos = valoresSecretos().redactar; } catch { /* sólo por patrón */ }
  try { return redactar(texto, secretos).texto; } catch { return texto; }
}

export function informe(h) {
  const L = [];
  const lt = h.latido;
  L.push(`🫀 Pulso · ${new Date(h.ahora).toISOString().slice(0, 16).replace('T', ' ')} UTC`);
  if (!lt.existe) L.push('Bot: no hay latido (data/coordinador.json): el coordinador no ha arrancado nunca aquí');
  else if (lt.error) L.push(`Bot: ${lt.error}`);
  else if (lt.vivo) L.push(`Bot: vivo (latido hace ${dur(lt.edadMs)}, arrancado ${hora(lt.arrancado)} UTC)`);
  else L.push(`Bot: ⚠ CAÍDO o colgado: el último latido es de hace ${dur(lt.edadMs)}`
    + (lt.turnosCaducados.length ? ` (tenía ${lt.turnosCaducados.length} turno(s) en curso al callarse)` : ''));
  if (!h.proc) L.push('(sin /proc: no puedo ver procesos ni CPU en esta máquina)');

  if (!lt.turnos.length && !h.conversaciones.length) L.push('', 'Turnos en curso: ninguno.');
  for (const t of lt.turnos) {
    L.push('', `• ${nombreTema(t.sesion)} · ${t.ejecutor} · desde ${hora(t.desde)} UTC (${dur(h.ahora - Date.parse(t.desde))})`);
    const c = t.conversacion;
    if (!c) {
      if (t.ejecutor === 'c' || !h.proc) L.push(`  ${lectura({ hayProceso: false }).texto}`);
      else L.push('  (no es una conversación de claude: no hay transcript que leer)');
      continue;
    }
    L.push(...detalleConversacion(c));
  }
  const sueltas = h.conversaciones.filter((c) => !lt.turnos.some((t) => t.conversacion === c));
  for (const c of sueltas) {
    L.push('', `• claude fuera de un turno del bot (conversación ${c.uuid.slice(0, 8)})`);
    L.push(...detalleConversacion(c));
  }
  for (const d of h.desacoplados) L.push('', `• ${d.que} (pid ${d.pid})`);

  // Lo que ya terminó: el último turno de cada tema, del registro de eventos.
  const acabados = new Map();
  for (const e of h.eventos) if (e.tipo === 'turno' && e.fase === 'acaba') acabados.set(e.sesion, e);
  const ult = [...acabados.values()].sort((a, b) => (a.ts < b.ts ? 1 : -1)).slice(0, 3);
  if (ult.length) {
    L.push('', 'Últimos turnos terminados:');
    for (const e of ult) {
      L.push(`  ${hora(e.ts)} ${nombreTema(e.sesion)} · ${e.ejecutor} · ${dur(e.ms)} · ${e.ok ? 'ok' : `FALLÓ: ${String(e.motivo ?? '').split('\n')[0].slice(0, 100)}`}`);
    }
  } else if (!h.eventos.length) {
    L.push('', '(sin registro de eventos todavía: lo escribe el bot desde el 2026-12-13)');
  }
  return red(L.join('\n'));
}

function detalleConversacion(c) {
  const L = [];
  const cpu = c.cpuPct === null ? 'CPU ?' : `CPU ${c.cpuPct.toFixed(0)} % ahora mismo`;
  L.push(`  claude vivo (pid ${c.pid}, conversación ${c.modo}) · ${cpu}`);
  if (c.hijos.length) {
    L.push(`  procesos hijos: ${c.hijos.slice(0, 5).map((p) => `${p.comm} «${p.args.slice(0, 60)}»`).join(' · ')}`
      + (c.hijos.length > 5 ? ` · y ${c.hijos.length - 5} más` : ''));
  }
  if (!c.ruta) L.push('  (no encuentro su transcript en ~/.claude/projects: no sé por qué paso va)');
  else {
    L.push(`  último paso escrito hace ${dur(c.edadPasoMs)}:`);
    for (const p of c.pasos) L.push(`    ${hora(p.ts)} ${p.desc}`);
  }
  L.push(`  → ${lectura({ hayProceso: true, cpuPct: c.cpuPct, edadPasoMs: c.edadPasoMs }).texto}`);
  return L;
}

// --------------------------------------------------------------------- CLI

const esPrincipal = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (esPrincipal) {
  const args = process.argv.slice(2);
  try {
    const h = await medir({ muestraMs: args.includes('--ocupado') ? 0 : 2_000 });
    if (args.includes('--ocupado')) {
      const o = ocupaciones(h);
      if (!h.latido.existe && !h.proc) { console.log('no lo sé: ni latido ni /proc'); process.exit(2); }
      for (const l of o) console.log(red(l));
      process.exit(o.length ? 10 : 0);
    }
    console.log(informe(h));
    process.exit(0);
  } catch (e) {
    console.log(`❌ pulso: ${e.message}`);
    process.exit(2);
  }
}
