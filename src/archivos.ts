/**
 * Los ARCHIVOS que el dueño manda por Telegram (un documento: .json, .csv, .txt…).
 *
 * Hasta el 2026-12-17 un documento no tenía handler y se descartaba sin log (estaba
 * anotado en CLAUDE.md como pendiente). Ahora se baja a `data/archivos/<tema>/` y al
 * ejecutor del tema le llega, como un mensaje más, la RUTA del fichero: el ejecutor
 * decide qué hacer con él (`c` lo abre y lo analiza). El coordinador no sabe de
 * formatos: es transporte, como con el texto.
 *
 * Tres reglas, y las tres tienen test (tests/archivos-telegram.test.mjs):
 *  1. El token NUNCA sale en un error: va dentro de la URL de descarga, y un error
 *     se manda al chat y al journal.
 *  2. Más de 20 MB se rechaza ANTES de pedir nada, diciendo por qué: es el límite de
 *     `getFile` de la Bot API, y fallar a mitad sería peor.
 *  3. El nombre lo pone quien manda: se limpia (sin `/`, sin `..`) para que no pueda
 *     escribir fuera de la carpeta del tema.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DATA_DIR } from './config.js';

/** `getFile` de la Bot API no deja bajar más (documentado en core.telegram.org/bots/api#getfile). */
export const LIMITE_BYTES = 20 * 1024 * 1024;

export interface DocumentoTg {
  file_id: string;
  file_name?: string;
  file_size?: number;
  mime_type?: string;
}

export function nombreSeguro(n?: string): string {
  const limpio = (n ?? '').replace(/[^\w.\-]+/g, '_').replace(/^[._]+/, '').slice(0, 120);
  return limpio || 'archivo';
}

export interface OpcionesGuardar {
  token: string;
  getFile: (fileId: string) => Promise<{ file_path?: string }>;
  fetchFn?: typeof fetch;
  dir?: string;
  ahora?: Date;
}

export async function guardarDocumento(
  doc: DocumentoTg, sid: string, o: OpcionesGuardar,
): Promise<{ ruta: string; bytes: number }> {
  if (doc.file_size && doc.file_size > LIMITE_BYTES) {
    throw new Error(`pesa ${(doc.file_size / 1048576).toFixed(1)} MB y la Bot API sólo deja bajar hasta 20 MB`);
  }
  const f = await o.getFile(doc.file_id);
  if (!f.file_path) throw new Error('Telegram no dio la ruta del archivo (getFile sin file_path)');
  const fetchFn = o.fetchFn ?? fetch;
  let r: Response;
  try {
    r = await fetchFn(`https://api.telegram.org/file/bot${o.token}/${f.file_path}`);
  } catch (e) {
    // El mensaje de un fallo de red puede llevar la URL, y la URL lleva el token.
    const c = (e as { cause?: { code?: string } }).cause?.code;
    throw new Error(`la descarga falló (${c ?? 'red'})`);
  }
  if (!r.ok) throw new Error(`la descarga dio HTTP ${r.status}`);
  const buf = Buffer.from(await r.arrayBuffer());
  const carpeta = join(o.dir ?? join(DATA_DIR, 'archivos'), sid);
  await mkdir(carpeta, { recursive: true });
  const ts = (o.ahora ?? new Date()).toISOString().replace(/[:.]/g, '-');
  const ruta = join(carpeta, `${ts}-${nombreSeguro(doc.file_name)}`);
  await writeFile(ruta, buf);
  return { ruta, bytes: buf.length };
}

/** Lo que recibe el ejecutor: la ruta, y el pie del mensaje si lo hay. */
export function textoParaEjecutor(g: { ruta: string; bytes: number }, doc: DocumentoTg, pie?: string): string {
  const kb = (g.bytes / 1024).toFixed(0);
  const cabeza = `📎 Archivo recibido por Telegram: ${g.ruta} (${kb} KB, ${doc.mime_type ?? 'tipo desconocido'}, ` +
    `nombre original «${doc.file_name ?? '?'}»).`;
  return pie?.trim() ? `${cabeza}\n\n${pie.trim()}` : `${cabeza}\nÁbrelo y analízalo.`;
}
