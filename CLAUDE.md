# CLAUDE.md — Guía del proyecto para Claude

Este archivo explica **qué es este proyecto, cómo está pensado y qué reglas
respetar**. Léelo antes de proponer cambios. Si una petición choca con la
filosofía de aquí, dilo en vez de romperla en silencio.

## Qué es

Un **coordinador** de Telegram: un proceso Node.js que recibe mensajes del dueño
por Telegram, los enruta a programas **ejecutores** (uno por sesión), pasa la
salida a **encargados** que devuelven comandos, y el coordinador ejecuta esos
comandos (correr algo en el shell, o responder al usuario por Telegram).

Caso de uso: operar la máquina (o un droplet) a distancia desde Telegram,
incluyendo conversar con `claude` con memoria por conversación.

## Filosofía de funcionamiento (NO romper)

1. **El coordinador es inmutable; los ejecutores/encargados son dinámicos.**
   Añadir o cambiar ejecutores/encargados **nunca** debe requerir recompilar ni
   reempaquetar el coordinador. Son **datos** (archivos JSON), no código. El
   código de `src/` es genérico y estable: no sabe de benchmarks, de proveedores
   de nube ni de ningún proyecto en concreto.

   **Y no viven sólo aquí: cada repo trae los suyos.** El coordinador escanea las
   fuentes de `data/fuentes.json` (por defecto, `~/src/*/telegram`), así que un
   repo que declare `telegram/executors/*.json` aporta sus comandos al bot con
   sólo estar clonado. Nada que copiar, nada que aplicar, nada que reiniciar. Ver
   [`docs/ejecutores-federados.md`](docs/ejecutores-federados.md).

2. **Todo ejecutor/encargado es una plantilla de comando de shell.** No hay
   "tipos especiales" cableados en el coordinador. La lógica nueva se agrega
   definiendo comandos (o pequeños scripts en `scripts/`), no editando el
   enrutado.

3. **Los errores nunca tumban el coordinador.** Cualquier fallo de un comando se
   captura y se reporta **a Telegram y a la terminal** (`console.error`), con el
   mismo texto en ambos lados (ver `fail()` en `orchestrator.ts` y el logging en
   `runner.ts`/`index.ts`). El proceso sigue vivo.

4. **El dueño manda comandos como si estuviera en la máquina.** Es ejecución
   remota de comandos por diseño. La **única** barrera es la allowlist
   (`ALLOWED_USER_IDS`). Nunca debilites esa allowlist ni la hagas opcional.

5. **Multiplataforma.** Debe correr en la terminal de VS Code (Windows) y en
   Linux (droplet). Para lógica que dependa del SO, prefiere scripts en Node
   (`node ...`) porque Node siempre está presente; evita asumir bash o cmd.

## Flujo (una vuelta completa)

```
Tú (Telegram; un TEMA del grupo = una SESIÓN)
  → Coordinador  ── ¿comando de control? (/use /end /who /ws /pegado /executors /whoami) → responde
  → EJECUTOR ligado a la sesión (comando shell)  → una salida de texto
  → cada ENCARGADO del ejecutor recibe esa salida → devuelve "comandos":
        >>USER <texto>   → enviar <texto> al usuario por Telegram
        >>SHELL <cmd>    → ejecutar <cmd> y enviar su salida
        (sin prefijo)    → equivale a >>USER con todo el texto
  → Coordinador ejecuta esos comandos y te responde en el MISMO tema
```

- El **input** al ejecutor/encargado se pasa por **stdin**; si la plantilla
  contiene `{{input}}`, se sustituye ahí en su lugar.
- Si el ejecutor falla, se reporta el error y **no** se corren los encargados.
- Si el ejecutor no tiene encargados, se devuelve su salida cruda.

## Sesiones

- Una **sesión** = un ejecutor ligado a un **tema de Telegram**
  (`sessionId = "<chatId>_<threadId>"`). Varios temas = varias sesiones en
  paralelo (mismo ejecutor en conversaciones distintas, p.ej. revisar carpetas
  distintas a la vez).
- Se abre con `/use <ejecutor>` y se cierra con `/end`. Persisten en
  `data/sessions/` (estado efímero, ignorado por git).
- El coordinador solo recuerda **qué ejecutor** está ligado. **No** mantiene la
  conversación interna del ejecutor: un ejecutor con estado (como `c`) debe
  guardar/leer su propio estado por sesión.

### Identidad de sesión expuesta a los comandos

El coordinador pasa estas variables de entorno a TODO comando (ejecutor,
encargado, `>>SHELL`), para habilitar ejecutores con estado sin cablear nada:

- `COORD_SESSION` (`<chatId>_<threadId>`), `COORD_CHAT`, `COORD_THREAD`.
- `COORD_HOME`: la raíz del repo del coordinador. Hace falta desde que cada
  ejecutor corre en el directorio de **su** repo: el cwd ya no apunta aquí, y es
  así como un ejecutor de fuera encuentra `notify.mjs` o `desacoplar.sh` sin
  suponer que el coordinador está en `~/src`. Viaja también por `desacoplar.sh`.

## Conexión con Telegram

- **Bot API con long polling** (grammY). Sin IP pública, webhook ni túneles.
  No cambiar a webhook salvo necesidad real (sería más configuración).
- Solo puede correr **una** instancia haciendo polling a la vez (un segundo
  proceso da error 409). Al reiniciar, detén el anterior.

## Kit de arranque (sembrado automático en `data/` al primer arranque)

- Ejecutor **`shell`** (`node scripts/shell-cwd.mjs`): ejecuta lo que envíes, con
  el directorio de trabajo (`cd`) persistente por tema.
- Ejecutor **`definer`** (`node scripts/define.mjs`): crea ejecutores/encargados
  con parámetros simples (encabezado + comando). Ver README.
- Ejecutor **`c`** (`node scripts/claude-session.mjs`): conversa con `claude`
  con **memoria por tema** (continuidad nativa `--session-id`/`--resume`).
- Ejecutor **`creset`** (`node scripts/claude-reset.mjs`): corta la conversación
  de `c` en **este** tema y empieza otra en blanco. Ver más abajo.
- Encargado **`echo`**: reenvía la salida del ejecutor al usuario (`>>USER`).

Con `shell`/`definer` + `echo` puedes construir todo lo demás desde Telegram sin
tocar código.

## Estructura

```
src/
  index.ts         punto de entrada: llama a arrancar() y nada más
  bot.ts           bot, allowlist, comandos de control, logging IN/OUT, troceo
                   de la SALIDA y reensamblado de la ENTRADA. `crearBot()` se
                   importa sin arrancar nada: por eso este camino SÍ se testea
  buffer.ts        une los mensajes que Telegram PARTE por su límite de longitud
  archivos.ts      los DOCUMENTOS que llegan por Telegram: a data/archivos/<tema>/ y su
                   ruta al ejecutor
  config.ts        carga .env (process.loadEnvFile, sin dependencias) + validación
  registry.ts      cargar/guardar ejecutores y encargados + sembrado del kit
  sessions.ts      sesiones por tema (en memoria + persistidas)
  workspaces.ts    QUÉ WORKSPACE usa cada tema; re-enraíza el cwd de los
                   comandos bajo él. `/ws` lo ata, y sobrevive a `/end`
  runner.ts        ejecución de shell: timeout que MATA el árbol de procesos,
                   captura de errores, env extra, nunca lanza
  protocol.ts      parseo de >>USER / >>SHELL
  orchestrator.ts  flujo ejecutor → encargados → comandos; fail() loguea+devuelve
scripts/
  define.mjs           crea ejecutores/encargados desde texto simple
  claude-session.mjs   wrapper de claude con continuidad por sesión
  claude-marker.mjs    estado por tema de esa conversación (época + uuid)
  claude-reset.mjs     sube la época: conversación nueva sin cambiar de tema
  shell-cwd.mjs        shell con directorio de trabajo persistente por sesión
  guardar-conversacion.mjs  archiva las conversaciones de Claude Code en el repo
                       de DATOS, REDACTADAS. Corre solo en los dos hooks
  estado-por-tema.mjs  la FOTO del historial de la web (data/mensajes) al almacén
                       y su RESTAURACIÓN al nacer el dev. La llaman el archivador,
                       el pre_destroy y el post de types/dev.json
  notify.mjs           aviso a Telegram desde un proceso desacoplado
  destino-telegram.mjs ¿a QUÉ tema avisar si nadie lo dijo? Respaldo: lee el
                       estado por tema. Principal > más reciente; caduca a 7 días
  cargar-secretos.mjs  los DOS ficheros de secretos, para lo desacoplado
  desacoplar.sh        corre algo en su PROPIO cgroup (sobrevive al restart
                       del coordinador, NO a que muera su padre)
  desacoplar-persistente.sh  lo lanza como UNIDAD de systemd (padre PID 1):
                       sobrevive a las dos cosas. Para lo que alquila/vigila
  workspace.mjs        ¿en qué copia estoy y está sana? · `--nuevo` MONTA una
  sesiones.mjs         ¿quién más trabaja aquí AHORA? (lo corre el hook al abrir)
  workspaces-locales.mjs  qué workspaces hay en ESTA máquina; lo comparten
                       `cerrable.mjs` y `workspace.mjs` (dos copias divergen)
  cerrable.mjs         ¿se puede APAGAR este server, o se pierde algo?
  test-executor.mjs    harness para depurar un ejecutor SIN Telegram
  bench-preflight.mjs  ¿tiene esta máquina con qué medir? (--fix arregla)
  vast-sweep.sh        barrido en Vast: medir + publicar + no dejar nada vivo
data/
  fuentes.json         dónde buscar ejecutores ADEMÁS de aquí (es dato)
  executors/*.json     { name, command, encargados: [], timeoutMs?,
                         descripcion?, ejemplos?, cwd?, requiere?,
                         registrar?, alAbrir? }
  encargados/*.json     { name, command, timeoutMs?, descripcion?, cwd?,
                         requiere? }
  sessions/*.json       (efímero, ignorado por git)
  buffer/*.json         (pegado a medias por tema, ignorado por git)
  claude-sessions/*.json (markers de claude por sesión, ignorado por git)
  shell-cwd/*.json      (directorio actual por sesión, ignorado por git)
  ws/*.json             (workspace de cada tema, ignorado por git)

  ...y en CUALQUIER otro repo de ~/src (ver data/fuentes.json):
  <repo>/telegram/executors/*.json    sus ejecutores, junto al código que llaman
  <repo>/telegram/encargados/*.json   sus encargados
docs/
  WORKSPACE.ejemplo.json    plantilla de identidad de un workspace
  revision-2026-08-22.md    qué se hizo en agosto y qué documentación
                            habría ahorrado las vueltas (los ocho patrones)
  reglas-de-diseno.md       las 19 reglas de DISEÑO de aplicaciones, por
                            disparador: al partir en piezas, al conectarlas,
                            al decidir dónde vive un artefacto...
  agentes.md                los tres agentes (revisor/arquitecto/verificador)
                            y el triage que OBLIGA a llamarlos
  ejecutores-federados.md   propuesta: que cada repo traiga sus ejecutores
                            y el coordinador los descubra (NO implementada)
reportes/
  README.md                 SOLO UN PUNTERO desde el 2026-08-29: los reportes
                            viven en el repo central `estudios-redes-neuronales`

...y FUERA de este repo, en ~/src/estudios-redes-neuronales (el repo central):
  ESTADO.md                 en que quedo cada parametro. SE REESCRIBE
  reportes/README.md        el INDICE: la tabla cronologica de todos los
                            barridos, con horas, instancias y coste real
  reportes/<tipo>/<año>/<mes>/<fecha>-<estudio>.md
                            un reporte por barrido terminado, clasificado
                            (estudios · infraestructura · sintesis · arquitectura)
```

## Detalles técnicos que importan

- **Timeout de comandos** (`COMMAND_TIMEOUT_MS`, 30s por defecto): en Windows con
  `shell:true`, matar solo el shell deja vivos a los hijos y el comando se cuelga
  para siempre. Por eso `runner.ts` mata **todo el árbol** (`taskkill /T /F` en
  Windows, kill de grupo en POSIX). No reintroduzcas el `timeout` de `spawn`.
- **Timeout por ejecutor/encargado (es DATO, no código):** cada JSON puede
  declarar `timeoutMs`. Ausente = usa el global; `0` o negativo = **sin timeout**
  (corre hasta terminar). Así los ejecutores con tareas largas (p.ej. `c` →
  `claude`, ya viene con `timeoutMs: 0`) no se cancelan a los 30s, sin cablear
  excepciones en el coordinador; el resto conserva la red de seguridad del
  timeout global. Se puede fijar al crear con `definer` usando el token
  `timeout=<ms>` en el encabezado (`exec c echo claude-watch timeout=0`).
- **Los ejecutores se DESCUBREN, no se copian, y cada uno corre en su repo.**
  `registry.ts` lee varias fuentes en orden; `data/` es la fuente 0, implícita y
  siempre primera, y las demás salen de `data/fuentes.json` (o de
  `COORD_FUENTES`, separado por comas). Cuatro cosas que hay que respetar si se
  toca esto, y las cuatro tienen test:
  1. **`data/` manda.** Lo local siempre puede pisar a lo descubierto, y una
     lista de fuentes vacía, ausente o rota deja el comportamiento de siempre en
     vez de dejar al bot sin ejecutores.
  2. **El cwd de un ejecutor es la raíz del repo que lo declara** (el padre de
     `telegram/`), o `cwd` si lo declara, resuelto contra esa raíz. Por eso los
     ejecutores de otros repos ya no empiezan por `cd "$HOME/src/…"` — y por eso
     el coordinador deja de suponer dónde está clonado nada.
  3. **Las colisiones se avisan, nunca se resuelven en silencio**: gana la
     primera fuente, la pisada queda en `origen.pisados`, y lo dicen tanto el
     arranque del bot como `/executors`. Un ejecutor que hace otra cosa de la que
     crees es peor que uno que falta.
  4. **Un JSON roto de un repo ajeno no puede tumbar la lista.** Se salta con
     aviso, como ya se hacía por fichero.

  La descripción va en el **mismo JSON** que el ejecutor (`descripcion`,
  `ejemplos`), y la imprimen `/executors`, `/executors <nombre>` y `/use`. Antes
  hacía falta un catálogo aparte en otro repo, con dos sitios que podían divergir.

  **La federación ata un comando a un REPO; `requiere` cubre lo que depende de un
  BINARIO.** `c` vive en `data/executors/` de este repo, que en una máquina con el
  bot **siempre** está —es el propio servicio—, así que salía en `/executors`
  aunque `claude` no estuviera instalado: pasa en el mini, donde
  `cloud-init.mini.yaml` no lleva Claude Code porque no cabe en 512 MB. Un JSON
  puede declarar `requiere: ["claude"]` y el registry rellena `falta` con los que
  no estén en el PATH.

  Tres decisiones que hay que respetar si se toca:
  1. **Se MARCA, no se esconde** (`⛔ falta claude` en `/executors`). Un comando
     escondido no se distingue de un repo sin clonar, y entonces no sabes si
     instalar algo o clonar algo.
  2. **`/use` avisa pero NO bloquea.** La comprobación mira el PATH de *este*
     proceso; un falso negativo que impidiera abrir una sesión que sí funciona
     sería peor que el aviso. Si de verdad falta, el ejecutor falla con su error.
  3. **La caché del PATH caduca a los 30 s**, y la regla va escrita junto a ella:
     esto se llama por mensaje, así que sin caché se mira el disco cada vez, y con
     caché eterna habría que reiniciar el bot tras instalar algo.

  Qué va en cada máquina está en
  [`digital-ocean-dropplet-auto-launching/docs/reparto-mini-dev.md`](https://github.com/stalinbeltran/digital-ocean-dropplet-auto-launching/blob/main/docs/reparto-mini-dev.md).
- **El shell de un comando es `/bin/sh`, y en Ubuntu eso es `dash`, no bash.**
  `runner.ts` y `shell-cwd.mjs` lanzan con `spawn(cmd, { shell: true })`, que en
  POSIX usa `/bin/sh`. Así que **no** hay expansión de llaves (`{a,b}.json` llega
  literal y `rm` se queja de un fichero con ese nombre), ni `[[ ]]`, ni arrays, ni
  `source`. Mordió al escribir el comando de limpieza de los ejecutores copiados
  (2026-08-22): se veía correcto y fallaba en la máquina. Escribe los nombres
  sueltos o un `for`, y si necesitas bash de verdad, pídelo explícito
  (`bash -c '…'`). Es la parte concreta de la regla 5 de la filosofía.
- **`claude -p` es sin estado** por invocación: la continuidad la da
  `claude-session.mjs` con un UUID estable derivado de `COORD_SESSION`.
- **Ese UUID no se guarda, se DERIVA — y por eso hace falta `/use creset`.** Al
  derivarse del tema, dentro de un tema la conversación era la misma *para
  siempre*: crecía sin techo y nada la cortaba. Ni `/end` (que solo suelta la
  atadura con el ejecutor, `sessions.ts`), ni reiniciar el bot, ni cambiar de
  variante de modelo, ni chocar con el límite de uso (ahí no cortar es
  deliberado: conservar el contexto). La única salida era abrir un tema nuevo,
  perdiendo con él el `cd` del shell y todo el hilo.

  La solución no rompe la derivación, la **parametriza**: el marker guarda una
  **época** y el uuid sale de `<tema>#<época>` (`scripts/claude-marker.mjs`).
  `creset` sube la época → uuid que claude no ha visto → conversación en blanco,
  mismo tema, sin tocar el coordinador. La época 0 se deriva del tema a secas, así
  que las conversaciones anteriores a esto siguen siendo las mismas.

  La conversación vieja **no se borra**: deja de estar referenciada. Y la época
  vive en `data/` (efímero): si se pierde con la máquina se vuelve a la 0, que es
  el mismo precio que ya se paga al rehacer el servidor.

  Al crear/reanudar, si un modo falla se prueba el contrario: marker y almacén de
  claude pueden desincronizarse en **los dos** sentidos (borrar el marker con
  `~/.claude` intacta, o rehacer `data/` sin rehacer `~/.claude`). Se reporta el
  error del modo que *tocaba*, que es el que explica algo.
- **Telegram PARTE los mensajes largos, y el coordinador los vuelve a unir.** El
  límite de la Bot API son 4096 caracteres, así que una instrucción larga pegada
  desde el móvil llega en varios mensajes. Antes cada trozo disparaba el ejecutor
  por su cuenta: con `c`, un pegado de 4 trozos eran **4 turnos de claude en
  serie**, y los 3 primeros actuaban sobre media instrucción (con
  `bypassPermissions`, actuaban de verdad).

  `src/buffer.ts` los acumula en `data/buffer/<sesión>.json` y los une antes de
  llamar al ejecutor. **Toda la regla sale de qué se puede observar**: *«no viene
  nada más»* NO es observable desde aquí; lo único observable es *«este mensaje no
  viene lleno»*.

      length >= 4096  ⇒ viene lleno ⇒ hay más: se guarda y se espera
      cualquier otro  ⇒ cierra: se une todo y se manda al ejecutor

  `N` no aparece en ninguna decisión: 2 trozos o 20 se tratan igual, sin caso
  especial.

  Seis decisiones que hay que respetar si se toca, y todas tienen test:

  1. **Es universal: no hay campo que lo active por ejecutor.** El límite es de
     Telegram, no de ningún ejecutor — igual que el troceo de la **salida**, que ya
     se aplica a todos sin que nadie opine. Esto es su simétrico en la entrada.
  2. **El criterio es la LONGITUD, nunca un temporizador de silencio.** Un
     temporizador gravaría los mensajes cortos, que son el 99 %, y sobre todo
     dispararía **fuera** del bucle de updates de grammY —que los procesa en serie
     (`node_modules/grammy/out/bot.js:189-194`, v1.44.0)—, pudiendo lanzar un
     ejecutor en paralelo con el mensaje siguiente: dos `claude --resume <mismo
     uuid>` a la vez. Con la longitud, ese problema no llega a existir.
  3. **Los dos casos que la regla no puede cerrar sola se ANUNCIAN.** Un pegado que
     mida múltiplo exacto de 4096, y un mensaje legítimo de exactamente esa
     longitud, dejan el último trozo lleno y se quedan esperando. Para eso están el
     acuse de recibo y `/pegado ya`. Y `/pegado` es comando de **control**, como
     `/ws`: la salida de emergencia no puede vivir dentro de aquello de lo que
     quieres salir.
  4. **Se guarda ANTES de avisar**, y del segundo trozo en adelante el aviso se
     **edita** en vez de mandar otro: 20 trozos serían 20 mensajes en dos segundos
     contra un límite de ~1/s por chat. Si el aviso falla no se pierde nada, porque
     el trozo ya está en disco. El buffer es la fuente de verdad; el aviso, una
     comodidad — la misma regla que rige para `notify.mjs`.
  5. **Un `/` con pegado a medias es continuación, no un comando fallido.** El
     `return` mudo de antes descartaba **sin decir nada** cualquier texto que
     empezara por `/`; con buffer, eso ensamblaba una instrucción **mutilada** y la
     ejecutaba entera. Ahora se absorbe, y sin nada pendiente además avisa en vez
     de tragárselo.
     ⚠ Lo que **no** se puede evitar: un trozo que empiece exactamente por `/use`,
     `/end`, `/ws`… lo ejecuta grammY antes de que el buffer lo vea.
  6. **Caduca a los 30 min, y lo vencido se APARTA: ni se pega ni se borra**
     (`data/buffer/<sesión>.caducado-<ts>.json`). Pegar lo de esta mañana al mensaje
     de esta tarde es corrupción silenciosa; tirarlo, perder una instrucción larga
     tecleada desde el móvil.

  ⚠⚠ **El umbral es un número MEDIDO, y todavía NO está medido contra un corte
  real** (2026-09-03: leído de la doc de la Bot API). Si el cliente corta por
  palabra **por debajo** de 4096, ningún trozo llega al umbral y esto **no dispara
  nunca**: no falla a gritos, falla no haciendo nada. Se ajusta con
  `COORD_INPUT_LIMIT`, y `COORD_INPUT_LIMIT=0` lo apaga entero sin desplegar nada.
  Se mide pegando un texto largo y mirando el log, que ya lo registra:

  ```bash
  journalctl -u telegram-coordinator -o cat | grep '^\[IN\]' | sed 's/.*text=//' | awk '{print length($0)}'
  ```

  ⚠ **Y si tu cliente lo manda como fichero `.txt`** en vez de partirlo, esto no
  sirve de nada: hoy un documento **no tiene handler** y se descarta sin log. Ése
  sería otro arreglo, y la medición de arriba es la que distingue los dos casos.
  ✅ **Desde el 2026-12-17 un documento SÍ tiene handler** (`src/archivos.ts`): se guarda en
  `data/archivos/<tema>/` y al ejecutor le llega su ruta (y el pie del mensaje). Hasta 20 MB
  (límite de `getFile`); el token nunca sale en un error. 5 tests en
  `tests/archivos-telegram.test.mjs`. Lo usa la sesión de depuración del nivelador.

  16 tests: `tests/buffer.test.mjs` (la máquina de estados) y
  `tests/entrada-telegram.test.mjs` (el camino real de un mensaje: enrutado de
  grammY, buffer y un ejecutor de verdad). **Cuatro de los siete de integración
  fallan con `COORD_INPUT_LIMIT=0`**, o sea con el comportamiento anterior.
- **El `cd` tampoco sobrevive entre mensajes** (cada comando es un `spawn` nuevo;
  un hijo no puede cambiar el cwd de su padre). Mismo patrón de solución: el
  ejecutor `shell` es `scripts/shell-cwd.mjs`, que guarda el directorio por sesión
  en `data/shell-cwd/` y ejecuta cada comando con ese `cwd`. No hay nada cableado
  en el coordinador: el estado vive en el script, como en `claude-session.mjs`.
- **Un mensaje = un proceso que muere al responder, y se lleva todo lo que lanzó.**
  `claude-session.mjs` hace `spawn('claude', ['-p', …])`: el proceso existe para producir
  *una* respuesta y sale. Todo lo que ese proceso haya arrancado en segundo plano muere con
  él. Hay dos consecuencias, y la segunda se olvida:
  1. **El trabajo largo hay que desacoplarlo.** `setsid`/`detached: true` + `unref()` le da
     grupo propio y sobrevive. Es lo que ya hace `claude-watch.mjs` al lanzar
     `claude-resumer.mjs` («grupo propio: no muere con este encargado»).

     **Pero «grupo propio» no es «cgroup propio», y contra `systemctl` manda el cgroup.**
     `setsid` cambia la sesión y el grupo de procesos; el cgroup se hereda y no se toca.
     El servicio es `KillMode=control-group` (el default), así que un `systemctl restart`
     mata **todo** lo que haya en `/system.slice/telegram-coordinator.service`, incluido lo
     que se creía a salvo. Comprobado: un `setsid sleep` acaba con `ppid=1`, sesión y pgid
     propios… y exactamente el mismo cgroup que el bot.

     Medido el 2026-08-19: el resumer esperó sus 220 min, despertó puntual a las 22:00:32 y
     arrancó `claude --resume`; a las 22:05:36 se reinició el coordinador para darle el
     `DO_TOKEN` y lo mató con la respuesta a medias. Nunca llegó nada a Telegram.

     **La solución es `scripts/desacoplar.sh`**: mete el comando en su propio cgroup con
     `systemd-run --scope`, y cae a `setsid` donde no se pueda (sin sudo, sin systemd,
     Windows). Ya lo usan `claude-watch.mjs` para el resumer y el ejecutor `bench` para la
     flota. Para trabajo largo nuevo, lánzalo por ahí en vez de `setsid` a pelo.

     ⚠⚠ **PERO `--scope` TAMPOCO sobrevive a que muera SU PADRE, y eso costó dinero
     (2026-08-31).** El cgroup propio lo protege del `systemctl restart`; el proceso **sigue
     siendo hijo** del que lo lanzó, así que un **tree-kill al padre** se lo lleva entero. Es
     esta misma regla ("«sobrevive» siempre lleva complemento") incumplida en el fichero que
     la ilustra.

     Medido: se lanzó `entrenar_vast.py` con `desacoplar.sh` desde una sesión de Claude Code;
     la sesión terminó, el harness mató el árbol de su comando, y el scope se fue con él. El
     entrenamiento en la máquina de Vast **siguió vivo** (1 h 38 min de reloj cuando se
     descubrió) y el proceso que baja los pesos **y destruye la instancia** había
     desaparecido: trabajo intacto, factura corriendo, nadie mirando. **Y no era la primera
     vez que moría un vigilante.**

     **Para trabajo largo cuya muerte cuesta dinero: `scripts/desacoplar-persistente.sh`**,
     que registra una **unidad** de systemd (`systemd-run` SIN `--scope`) — padre **PID 1**,
     `Restart=on-failure`, `systemctl status <nombre>` y log en `/tmp/<nombre>.log`.

     | | restart del coordinador | muerte de su padre |
     |---|---|---|
     | `Bash(run_in_background)` del **harness** de Claude Code | ❌ | ❌ |
     | `desacoplar.sh` (scope) | ✅ | ❌ |
     | `desacoplar-persistente.sh` (unidad) | ✅ | ✅ |

     Cuál usar: **el corto para lo que puede morir con su turno** (la mayoría), **el
     persistente para cualquier cosa que alquile o vigile una máquina**. Si dudas, el
     persistente. Y **no cae a `setsid` si no hay systemd: se niega** — caer daría justo la
     falsa sensación de persistencia que costó la máquina.

     ⚠ **Y la red por debajo, para cuando aun así pase:** `cerrable.mjs` avisa **aparte** de
     una máquina de Vast viva **sin ningún vigilante** (`⚠ N máquina(s) Vast SIN VIGILANTE`),
     con el comando de `adoptar_vast.py` para recogerla. Antes «hay máquina» y «hay proceso»
     se contaban por separado y ese estado —el único en que la instancia **no se destruye
     nunca**, ni con el server encendido— no se leía por ningún lado. Dos tests.

     **No cambies el `KillMode` del unit**, que es la salida obvia y aquí es una trampa: el
     `MainPID` es `npm start` y el que hace polling es un **nieto**, así que
     `KillMode=process` dejaría vivo al viejo mientras arranca el nuevo → dos instancias
     haciendo polling → **error 409**, justo el fallo que rompe la comunicación.

     ⚠⚠ **Y por eso el aviso NUNCA puede poder tumbar el trabajo: `|| true`, siempre.**
     Medido el 2026-09-04. Un entrenamiento se lanzó con `desacoplar-persistente.sh` y el comando
     acababa en `node notify.mjs "…"`. La cadena **terminó bien** —37 épocas y sus cinco
     evaluaciones—, y entonces `notify.mjs` salió con ≠ 0 (*«Falta BOT_TOKEN: no hay a dónde
     avisar»*, que es exactamente lo que la regla de abajo dice que va a pasar). Con `set -e` eso
     tumbó la cadena entera, y una unidad de systemd es `Restart=on-failure`: la relanzó **62
     veces**, cada una re-evaluando desde cero hasta chocar con `run_exists`.

     No corrompió nada de milagro —re-evaluar es idempotente y `fv-train` se niega a
     sobrescribir—, pero es la regla *«el aviso es una comodidad, la fuente de verdad es el
     artefacto en disco»* incumplida por el lado que no se ve venir: **si el aviso puede matar el
     trabajo, ya no es una comodidad**. Y en una unidad con `Restart=on-failure`, un fallo al
     final no es un fallo: es un **bucle**.

     ```sh
     node "$COORD_HOME/scripts/notify.mjs" "…" || true
     ```

     ⚠⚠ **Y ARREGLADO EN CÓDIGO el 2026-09-04, porque el `|| true` ya había fallado como
     arreglo.** Esto mismo pasó el **2026-09-02** con la sonda L1 —terminó bien, el aviso falló,
     la unidad se quedó reiniciándose cada 30 s— y se resolvió poniendo `|| true` **en aquel
     sitio de llamada**. Dos días después volvió a morder en otro. Un arreglo que hay que
     recordar en cada sitio nuevo no es un arreglo: es una nota.

     La causa raíz estaba en `desacoplar-persistente.sh`. El limitador de systemd por defecto es
     `StartLimitBurst=5` en `StartLimitIntervalSec=10s`, y con `RestartSec=30` **nunca caben 5
     arranques en 10 s**: el limitador no salta jamás y `on-failure` es un bucle infinito. Por
     eso fueron 62 y no 5. Ahora la ventana es de **30 min** —alcanzable— así que un trabajo que
     falla 5 veces **se rinde y queda en `failed`**, visible en `systemctl status`, en vez de
     reintentar para siempre.

     **Las dos capas hacen falta y son distintas**: el `|| true` evita que un aviso marque el
     trabajo como fallido; el límite acota **cualquier** bucle, incluido el que nadie ha previsto.
     Dos tests en `tests/desacoplar-persistente.test.mjs` —uno mide el comportamiento real
     (lanzar algo que siempre falla y comprobar que se rinde), el otro fija la relación
     `ventana > RestartSec × burst`—; **los dos fallan con el código anterior**.

     **Y no le pases secretos**: `sudo` escribe la lista entera de `--preserve-env` en claro
     en el journal, así que `BOT_TOKEN`/`DO_TOKEN` por ahí acaban en disco en cada
     lanzamiento. Solo viaja lo que no es credencial (`COORD_*`, `HOME`, `PATH`) y el
     **cwd**, que es lo que permite a cada trabajo cargar los suyos de disco.

     **Y son DOS ficheros, no uno.** Ésta es la parte que costó: `.env` (configuración del
     servicio: `BOT_TOKEN`) y `~/.config/dev-secrets.env` (secretos de la máquina:
     `CLAUDE_CODE_OAUTH_TOKEN`, `GITHUB_TOKEN`, los de las nubes). El bot no nota la
     diferencia porque su unit arranca con `bash -lc` y `.bashrc` carga el segundo; **un
     proceso desacoplado sí la nota**. Para eso está `scripts/cargar-secretos.mjs`: cárgalo
     al principio de cualquier script que pueda correr desacoplado, siempre y sin
     condiciones (`loadEnvFile` no pisa lo que ya está en el entorno, así que es gratis).

     Medido el 2026-08-23: el resumer despertaba puntual, lanzaba `claude --resume` sin
     `CLAUDE_CODE_OAUTH_TOKEN` y contestaba **«Not logged in · Please run /login»**. Llevaba
     un `if (!process.env.BOT_TOKEN) loadEnvFile('.env')`, o sea **el guard sobre la variable
     equivocada**: `BOT_TOKEN` sí se recuperaba, así que la carga nunca llegaba a
     ejecutarse — y el token que faltaba estaba en el otro fichero. Un guard que pregunta
     por A para cargar B es un fallo que sólo aparece cuando A está y B no.

     **Y el reanudador tenía SU PROPIO reloj, más corto que el trabajo.** Medido el
     2026-08-23: el límite saltó a las 21:22 con un estudio a medias, el resumer despertó
     puntual a las 22:40, reinyectó el «continúa»… y a las **22:50:31 —exactamente 10
     minutos después— mató la llamada**. Era su `CLAUDE_RETRY_RUN_TIMEOUT_MS`, 600.000 ms
     por defecto. El trabajo duraba una hora (alquilar nueve máquinas, entrenar, recogerlas)
     y **se completó entero**: lo único que se perdió fue la **entrega**. Desde Telegram se
     vio como «nunca me respondiste», que es el peor síntoma posible — indistinguible de que
     no se hubiera hecho nada.

     Tres cosas que dejar escritas, porque las tres se pueden repetir:

     1. **El tope del reanudador contradecía al propio proyecto.** El ejecutor `c` lleva
        `timeoutMs: 0` precisamente porque las tareas de claude son largas; el resumer existe
        para **continuar una de esas**, y traía 10 minutos. Un límite puesto en dos sitios con
        criterios opuestos gana siempre el más corto, y en silencio. Ahora son 6 h — y **no 0**,
        a propósito: el resumer tiene el cerrojo de la sesión, y uno colgado para siempre
        bloquearía las reanudaciones siguientes.
     2. **Matar el envoltorio no es matar el trabajo.** El `child.kill()` mataba
        `claude-session.mjs` y dejaba a `claude` **huérfano**, gastando tokens contra una
        tubería que ya no leía nadie. Es la misma lección que `runner.ts` aprendió en Windows,
        y la solución es la misma: `detached` + matar el **grupo**.
     3. **Un corte propio se anuncia como propio.** El caso caía en el «error desconocido»
        genérico, así que ni el usuario ni el siguiente turno podían distinguir «claude falló»
        de «lo maté yo y el trabajo quizá esté hecho». Ahora el aviso dice quién cortó, cuánto
        esperó, y **que hay que mirar el disco antes de repetir nada**.
  2. **El vigilante también muere — así que nadie avisa de nada.** Un watcher armado dentro
     del turno (cualquier cosa que espere a que termine el trabajo) se muere al acabar la
     respuesta, y entre un mensaje y el siguiente **no queda nada vivo que pueda mandar un
     aviso**. Medido el 2026-08-14 con un benchmark de 11 min en `foveal-vision`: el trabajo,
     relanzado con `setsid`, sobrevivió y terminó bien; los tres vigilantes armados para
     avisar murieron los tres con su turno, y el aviso prometido no llegó nunca. El usuario
     tuvo que preguntar «¿cómo va?» para que se mirara el resultado.

  **Regla práctica**: desacopla el trabajo **y el aviso**. Lo que no puede hacerse es
  esperar dentro del turno.

  **El aviso lo da `scripts/notify.mjs`** (existe desde 2026-08-14; antes esto no se podía
  cumplir y la regla era «no prometas un aviso»). Corre desacoplado y se manda el mensaje él
  mismo por Bot API con lo que heredó del entorno (`BOT_TOKEN`, `COORD_CHAT`, `COORD_THREAD`),
  que es lo que `claude-resumer.mjs` ya hacía para su caso particular:

  ```sh
  setsid sh -c '<trabajo largo>; node scripts/notify.mjs "terminó: <dónde está el resultado>"' &
  ```

  Y para **despertar la conversación** además de avisar, sin nada nuevo: `claude-session.mjs`
  lee el prompt por stdin y escribe la respuesta por stdout, así que se componen con una
  tubería.

  ```sh
  setsid sh -c '<trabajo>; echo "<qué mirar>" | node scripts/claude-session.mjs | node scripts/notify.mjs' &
  ```

  ⚠⚠ **Y el token se carga POR RUTA ABSOLUTA, no relativo al cwd** — desde el 2026-09-04, que es
  cuando dejó de perderse el aviso. `notify.mjs` hacía `existsSync('.env')`, o sea `.env` **del
  directorio actual**, y un trabajo desacoplado corre en el directorio de **su** repo
  (`desacoplar.sh` conserva el cwd a propósito). Medido cambiando **sólo** el cwd, mismo comando y
  mismo entorno:

  | desde | |
  |---|---|
  | `~/src/foveal-vision` | exit 2, «Falta BOT_TOKEN» — **ni lo intenta** |
  | `~/src/telegram-coordinator` | exit 1, «fetch failed» — sí tenía token |

  **Y por eso parecía intermitente**, que es lo que más despista: dependía de si la plantilla del
  ejecutor cargaba `.env` por su cuenta. `bench`, `estudio` y `estudio-stride` hacen
  `. "$COORD_HOME/.env"` y **sí** avisaban; `entrenar`, `continuar` y `entrenar-vast` no lo hacen y
  **no** avisaban. Un fallo que depende de qué comando lances se acaba atribuyendo a «cosas de la
  red». Ahora usa `cargar-secretos.mjs` —que resuelve contra `COORD_HOME` y sabe que son **dos**
  ficheros— así que arreglar la raíz arregló los tres ejecutores sin tocar sus plantillas.

  ⚠ **Y si NADIE dice a qué tema avisar, se BUSCA** (`scripts/destino-telegram.mjs`, 2026-09-04).
  Un proceso que no nace de un mensaje —un `cron`, un `ssh`, un script a mano— no tiene
  `COORD_CHAT`, y antes perdía el aviso entero. Pero el destino **no es un secreto perdido**: el
  coordinador guarda estado **por tema** y el nombre del fichero **es** la identidad del tema
  (`data/<sessions|ws|claude-sessions|shell-cwd|buffer>/<chatId>_<threadId>.json`).

  Tres reglas, en este orden, y las tres tienen test:

  1. **Sólo cuentan los temas VIVOS.** «Vivo» no se le puede preguntar a Telegram desde aquí; lo
     observable es cuándo se tocó por última vez su estado, que el coordinador reescribe en cada
     mensaje. **Caduca a los 7 días** — su regla de caducidad, escrita al lado, como manda la
     regla 3 de escritura.
  2. **Entre los vivos gana el PRINCIPAL**: el que **no** está atado a un workspace
     (`data/ws/<s>.json` con `ws: null`). Es la misma noción que usa el automontaje.
  3. **Si no hay principal distinguible, el de actividad MÁS RECIENTE.**

  Y si no queda ninguno vivo, **se falla como siempre** (exit 2): inventarse un destino es peor que
  no avisar, porque un aviso en el tema equivocado se lee como que el trabajo era de otra cosa.

  ⚠ **Es un RESPALDO, nunca un atajo**: si viene `COORD_CHAT`, manda ése y esto ni se llama.
  Cambiar un dato por una suposición es la forma cara de romper esto, y tiene su test.

  ⚠ **Y el mensaje DICE que llegó por ahí** (`— sin destino explícito → tema principal (actividad
  hace 4 min)`). Un mensaje que aparece en un tema al que nadie lo dirigió tiene que explicar por
  qué está ahí.

  ⚠⚠ **El arnés de los tests fija `DATA_DIR` a un directorio VACÍO, y eso es una barrera de
  seguridad, no comodidad.** Desde que el avisador **busca** destino, un test sin `COORD_CHAT`
  alcanzaría el `data/` real, sacaría de ahí el chat de verdad del dueño e intentaría enviarle un
  mensaje. Un test no puede poder hacer eso. Quien quiera probar el respaldo pone **su**
  `DATA_DIR`.

  Aun así, **di siempre dónde queda el resultado** (fichero, log, directorio) y compruébalo al
  principio del turno siguiente: el aviso puede fallar —red caída, hilo borrado— y `notify.mjs`
  solo puede dejar constancia del fallo en su propio log, que nadie está mirando. El aviso es
  una comodidad; el artefacto en disco es la fuente de verdad.

  ### ⚠⚠ Al lanzar algo largo desde una sesión de Claude Code: el `run_in_background` del harness NO vale

  **No sobrevive a nada de esto: ni el trabajo, ni el aviso.** Es la regla de esta misma sección
  con otra víctima, y la trampa está en el nombre: *background* suena a «sigue por su cuenta», y
  lo que hace es **atarse al proceso de la sesión**. En una sesión de Telegram —que es un
  `claude -p` por mensaje— eso significa que **cada** `run_in_background` muere al acabar el
  turno, sin excepción y sin que nadie lo diga a tiempo.

  **Medido el 2026-09-01**, dos veces seguidas y con la misma tarea (una demostración en CPU de
  `foveal-vision`, ~5 min):

  | Lanzada con | Qué pasó |
  |---|---|
  | `Bash(run_in_background: true)` | las 4 tareas volvieron como `stopped` —*«no completion record … may have been running when the previous Claude Code process exited»*—, el directorio de salida quedó **vacío** y su fichero de salida decía `[killed]` |
  | `desacoplar-persistente.sh demo-contrafactico …` | la unidad siguió `active` **a través del final de la sesión**, terminó sola y dejó sus 3 PNG y su log |

  O sea que **no es sólo que el aviso llegue tarde: el trabajo muere también**, y el síntoma que
  se ve desde Telegram es *«nunca me respondiste»* — indistinguible de que no se hubiera hecho
  nada. El mismo síntoma que ya costó el resumer del 2026-08-23.

  **Qué hacer en su lugar. Son dos cosas separadas porque son dos fallos separados:**

  1. **El trabajo** → `scripts/desacoplar-persistente.sh <nombre> <comando>` (padre PID 1). No
     `desacoplar.sh`: el fin del turno es exactamente «muere su padre», que es la columna donde
     el scope pierde.
  2. **El aviso** → `node "$COORD_HOME/scripts/notify.mjs" "…"` **dentro** del comando
     desacoplado. La notificación del harness **no** es un sustituto: vive en el proceso de la
     sesión, que es justo el que se muere.

  ⚠ **Y no prometas «te aviso cuando termine» apoyándote en la notificación del harness.** Se
  promete un aviso que el mecanismo no puede dar. Di **dónde queda el resultado** (fichero, log,
  unidad) y compruébalo al principio del turno siguiente — la regla de arriba, que aquí no es
  una recomendación sino lo único que funciona.

  ⚠ **Un log vacío NO significa que no haya arrancado.** `python` bufferiza su salida cuando no
  es un tty, así que el log de una unidad se queda en blanco hasta que el proceso sale. Se
  comprueba con `systemctl is-active <nombre>`, no con `tail`. Y si quieres ver el progreso,
  `python -u` (o `PYTHONUNBUFFERED=1`).

  #### ✅ Medido el 2026-09-07: las DOS mitades a la vez, y el lanzador se COMMITEA

  Hasta hoy las medidas eran de trabajos que **morían**. Ésta es la primera en que se ve lo que
  sobrevive y lo que no **en el mismo suceso**, y por eso vale como comprobación del mecanismo y
  no sólo como aviso.

  Un barrido de `experimentos-cnn` (5 redes × 300 épocas, ~20 min) se lanzó con
  `desacoplar-persistente.sh` como unidad **`esq2d-barrido`** a las 14:11:32 UTC. A mitad, el
  proceso de Claude Code que la lanzó terminó:

  | | qué pasó |
  |---|---|
  | la **unidad** (padre PID 1) | siguió `active`, `Result=success`, **`NRestarts=0`**, y un brazo entero terminó sus 300 épocas **después** de que muriera la sesión ✅ |
  | los **vigilantes** del harness (`Bash(run_in_background)`, un `until systemctl is-active…; do sleep 30; done`) | los dos quedaron marcados **`stopped` sin registro de finalización** ❌ |

  ⚠ El propio harness dice que no puede distinguir «lo pararon» de «estaba corriendo cuando el
  proceso salió», así que lo que queda **probado** es que se pararon sin reportar — y que el
  trabajo no. Para lo que se decide con esto, es lo mismo: **un vigilante que vive en la sesión
  no sirve para vigilar**.

  **Y una tercera cosa, que no estaba escrita y cuesta turnos hasta que se sabe: un `sleep` en
  una tarea en segundo plano NO hace esperar al modelo.** Las llamadas del turno vuelven al
  instante, así que «esperar» encadenando `sleep`s no espera nada: gasta turnos y el reloj no
  avanza. La única espera real es **terminar el turno** — y como la notificación del harness
  muere con la sesión, lo que de verdad contesta *«¿cómo va?»* es **leer el disco**.

  **Qué hacer, entonces, y es una obligación y no un consejo:**

  1. **El lanzador va en git, no en la terminal.** Tecleado no deja rastro de *qué* se lanzó: si
     el resultado sale raro, no hay forma de saber si se corrió eso o algo parecido. Commiteado,
     *«¿cuál se usó?»* es una pregunta con respuesta y `git log` la fecha. El de este barrido es
     [`experimentos-cnn/2026-09-07-esquinas-diagonales/nn/lanzar_barrido.sh`](https://github.com/stalinbeltran/experimentos-cnn/blob/main/2026-09-07-esquinas-diagonales/nn/lanzar_barrido.sh).
  2. **Ese lanzador trae su `--estado`**, que lee del **disco** —no del log— y contesta de una
     vez: qué unidad, si está activa, `Result`, **`NRestarts`**, por qué época va cada brazo y
     qué salidas existen ya. Sin eso, «cómo va» se responde con cuatro comandos que hay que
     recordar, y no se responde.
  3. **`NRestarts` se mira siempre.** Una unidad que falló y se relanzó sola **parece
     «corriendo»** y está repitiendo trabajo desde cero. Es el fallo del 2026-09-02 y del
     2026-09-04 (62 relanzamientos), y sin ese número no se ve.
  4. **El lanzador se niega a lanzar dos veces.** Dos procesos escribiendo los mismos pesos y el
     mismo `metrics.jsonl` los corrompen, y el segundo lanzamiento es lo más fácil de hacer por
     error justo cuando no sabes si el primero sigue vivo.

  #### ⚠⚠ Medido el 2026-09-08: `Result=success` NO dice que se corriera lo que pediste

  **Un lanzador con varios modos corrió el modo equivocado, y todos los indicadores decían
  verde.** Se pidió evaluar tres kernels (`lanzar.sh kernel a.npy b.npy c.npy`) y la unidad
  corrió **la calibración**. Salió con `Result=success`, `NRestarts=0` y `ExecMainStatus=0`, o
  sea que el freno la daba por buena; **lo único que delataba el fallo era que no aparecía
  ningún resultado nuevo en `resultados/`**.

  La causa cabe en una línea. La rama que acepta varios ficheros hace `shift` para recorrerlos,
  y el despacho de más abajo **releía `$1`** para elegir qué orden construir:

  ```sh
  case "$1" in
      kernel) shift; for K in "$@"; do …; done ;;   # ← se come el "kernel" de $1
  esac
  …
  if [ "$1" = "kernel" ]; then   # ← FALSO: $1 ya es la ruta del primer .npy
      ORDEN="… evaluar_kernel.py …"
  else
      ORDEN="… calibrar.py --todo"   # ← y cae aquí, en silencio
  fi
  ```

  **Las cuatro reglas que salen de aquí, y son de escribir el lanzador, no de este caso:**

  1. **El modo se guarda al entrar y no se vuelve a leer del argumento.** `MODO="$1"` en la
     primera línea. Releer un argumento que ya has consumido es la forma barata de que un
     despacho mienta — y con `shift`, `getopts` o cualquier bucle sobre `"$@"`, consumirlo es
     lo normal.
  2. **El último caso del despacho SE NIEGA; nunca es una acción por defecto.** Un `else` mudo
     que ejecuta algo es exactamente cómo se acaba corriendo lo que nadie pidió. Aquí el
     defecto era la calibración —reanudable e idempotente, así que no destruyó nada **de
     milagro**—; con cualquier otra orden por defecto habría sido peor.
  3. **El lanzador IMPRIME la orden antes de desacoplar**, siempre. El fallo fue invisible
     porque nadie veía qué se iba a correr: entre teclear el comando y leer un log ya no queda
     nada que enseñe la decisión.
  4. **Y trae un modo SECO** (`BANCOK_SECO=1 …`) que imprime unidad y orden **sin lanzar**.
     ⚠ El seco va **antes** del guardia de «ya está corriendo»: un ensayo no lanza nada, así
     que no puede haber doble lanzamiento, y bloquearlo impediría mirar qué se lanzaría **justo
     cuando hay algo vivo**, que es cuando más falta hace. Lo descubrió la propia prueba, que
     fallaba según si había una unidad corriendo.

  **Y la lección general, que es la que se repite y vale para todo lo desacoplado:**
  `Result=success` dice *«lo que se lanzó terminó bien»*, **no** *«se hizo lo que pediste»*. Es
  la regla del proyecto sobre el aviso y la fuente de verdad —*«el artefacto en disco es la
  fuente de verdad»*— aplicada al **código de salida**: se comprueba el **artefacto**, y si el
  artefacto no aparece, la unidad verde no es una defensa.

  ⚠ **Con una prueba, no con un comentario** (R17). Un comentario no impide que alguien vuelva
  a releer `$1`. El experimento `banco-k` de `experimentos-cnn` trae
  `nn/probar_lanzador.sh`, que usa el modo seco para comprobar que **cada** modo produce su
  orden y que uno desconocido **se niega**; medido el 2026-09-08, **2 de sus 5 casos fallan**
  con el código anterior. Un lanzador nuevo con varios modos copia esa prueba: es cinco líneas
  por modo y caza justo la clase de fallo que el freno no ve.
- **Modelo y esfuerzo de claude son DATO, no código:** `claude-session.mjs`
  acepta `--model <alias|nombre>` y `--effort <low|medium|high|xhigh|max>` y los
  reenvía a `claude`. Se declaran en la plantilla del ejecutor (`c` trae
  `--model fable --effort max`), así que las variantes se crean con `definer` sin
  tocar el coordinador. Sin flags, manda el default de claude. El hilo depende del tema
  (`COORD_SESSION`), no del ejecutor: cambiar de variante en el mismo tema
  **conserva** la conversación.
  Y se cambia **desde la conversación**: una primera línea `#modelo opus high` en
  un mensaje a `c` guarda un override por tema en `data/claude-profile/`
  (`scripts/claude-profile.mjs`) que pisa la plantilla campo a campo; `#modelo
  global …` fija el default de todos los temas, `#modelo reset` lo quita y
  `#modelo` a secas lo consulta. El texto que siga a esa línea va a claude con
  el perfil nuevo; una orden sola no llama a claude ni toca el marker. Va con
  `#` porque `/` es control del coordinador y no llega al ejecutor.

  **Y sobrevive a destruir el dev** (2026-10-17). `claude-profile/` viaja en la foto
  del almacén (`estado-por-tema.mjs`), pero la restauración se quedaba con la
  **primera máquina por orden alfabético**, o sea la más vieja: medido ese día, un
  dev nuevo volvía a `opus/low` del 10-07 en los dos temas, con `opus/high` elegido
  después. Ahora gana el **`updated` más reciente**; `#modelo reset` deja una
  **lápida** con fecha en vez de borrar (borrar no viajaba y el reset se deshacía
  al renacer); y cada cambio lanza la foto **al momento**, porque una orden sola no
  llama a claude y no corre el hook que fotografía. `/use c` dice el perfil **del
  tema** con el campo genérico `alAbrir` del JSON (`{{command}} --perfil`): un
  comando cuya salida `/use` añade al saludo, sin que el coordinador sepa de
  modelos. Seis tests nuevos; los seis fallan con el código anterior.
- **Permisos de claude** (`CLAUDE_PERMISSION_MODE`): `default` (pide permiso,
  suele bloquear en `-p`), `acceptEdits`, o `bypassPermissions` (⚠️ autonomía
  total). Tras cambiarlo, reiniciar el bot.

## `repetir`: escribirle a claude solo, cada N y con tope

**Por qué existe.** `claude -p` da **un** paso por mensaje: le dices algo, lo hace, se
acaba. Encadenar pasos exigía un mensaje humano por paso. `repetir` reinyecta una frase
tuya a la conversación de `c` de **este tema** —el mismo uuid, o sea el **turno
siguiente** del mismo hilo— cada N y un número acotado de veces.

Pedido por el dueño el 2026-09-08, y **configurable a propósito, nunca automático**: no
hay hook, ni cron del sistema, ni nada que se encienda solo. Existe mientras tú lo tengas
armado.

### Cómo se usa — sesión REAL, ejecutada el 2026-09-08 (salvo donde se marca)

```
tú → /use repetir
tú → ver
bot ← Nada armado en este tema.
      `cada 30m x8 <frase>` para armar · `seco …` para ver el plan sin arrancar.

tú → seco 30m x8 revisa el barrido y sigue con lo que falte
bot ← 🧪 SECO — no he llamado a claude ni he arrancado nada.
      Frase:    «revisa el barrido y sigue con lo que falte»
      Cadencia: cada 30 min · 8 vuelta(s) · 4 h en total
      Hilo:     la conversación de `c` de ESTE tema
      Disparos: 17:16 · 17:46 · 18:16 · 18:46 · 19:16 · 19:46 · 20:16 · 20:46 UTC

      Para arrancarlo de verdad, repite el mensaje con `cada` en vez de `seco`.

tú → cada 1h x20 lo que sea
bot ← ❌ Tope: 10 h como máximo, y 20 × 1 h son 20 h.
      Con esa cadencia caben 10 vueltas (`x10`).

tú → cada 60s x2 <la frase>
bot ← ▶️ Armada. Primera vuelta a las 16:47 UTC (en 1 min).
      Tienes ese rato para `off` antes de que escriba nada.
      …
      unidad: `repetir-latido-prueba` · log `/tmp/repetir-latido-prueba.log`

tú → ver
bot ← 🔁 Viva · vuelta 1 de 2 hecha(s)
      cada 1 min · próxima 16:48 UTC
      «<la frase>»

  (16:47) bot ← 🔁 vuelta 1/2 → <la respuesta de claude>
  (16:48) bot ← 🔁 vuelta 2/2 → <la respuesta de claude>
          bot ← ✅ Repetición terminada: 2 vuelta(s).

tú → off                                    ← ejemplo, NO ejecutado en vivo (sí en test)
bot ← ⏹️ Cortada en la vuelta 2 de 8. No escribirá más en este tema.
```

⚠ Las horas del `seco` son de una corrida real de ese comando; el **`cada`** que se
ejecutó en vivo fue `60s x2`, no `30m x8` — no se pagan 4 h para documentar. Es la regla 6
de escritura aplicada a sí misma: **el diálogo se marca donde no está ejecutado**.

### Los topes son DUROS y los fijó el dueño

**20 vueltas · 10 h, el que se alcance primero.** No es estilo: el bot corre con
`CLAUDE_PERMISSION_MODE=bypassPermissions`, así que cada vuelta puede alquilar máquinas de
Vast sin nadie mirando. Y el de 10 h se mide **desde que se armó**, no como
`cadencia × vueltas`: el tope de cada llamada a claude es *lo que queda* hasta él, así que
ninguna vuelta puede empujar la repetición más allá — y ninguna se corta antes de tiempo
por un reloj inventado aparte, que es lo que costó la entrega del 2026-08-23.

### Las siete decisiones que hay que respetar si se toca

1. **El motor es una UNIDAD de systemd, no un `setsid` ni un scope.** El fin del turno es
   exactamente «muere su padre», que es la columna donde `desacoplar.sh` pierde. Va por
   `desacoplar-persistente.sh`, padre PID 1.
2. **`off` hace las DOS cosas**: `systemctl stop` y borrar el estado. Cada una cubre el
   fallo de la otra — el stop necesita sudo, y el borrado sólo se nota cuando el bucle
   despierta (duerme a trozos de 5 s). Si el stop falla, se **dice** y se da el comando.
3. **Una vuelta se SALTA si hay alguien más en el hilo**, y se avisa. Dos señales, porque
   miden cosas distintas: `pgrep` del uuid (un turno **en curso**, que el marker no delata
   porque sólo se escribe al acabar) y el mtime del marker dentro de una ventana de 3 min
   (uno recién terminado, contigo probablemente aún escribiendo). Sin esto habría dos
   `claude --resume <mismo uuid>`, que es justo lo que `src/buffer.ts` evita en la entrada
   — y esto dispara **fuera** del bucle serial de grammY, donde esa protección no llega.
4. **Una vuelta saltada CONSUME vuelta.** El tope es de intentos y de tiempo, no de
   escrituras logradas: si no, un tema activo estiraría la repetición indefinidamente.
5. **El aviso lo manda `notify.mjs`, no un `fetch` propio.** Trocea, reintenta y comprueba
   `body.ok` — el `tg()` de `claude-resumer.mjs` **no mira la respuesta de la API**, así que
   un 400 (hilo borrado) se pierde en silencio. No se reescribe ese fallo: se reutiliza lo
   que ya lo arregló.
6. **El bucle sale SIEMPRE con 0.** Es una unidad con `Restart=on-failure`, y ahí un fallo
   al final no es un fallo: es un bucle (62 relanzamientos el 2026-09-04).
7. **El freno lo cuenta, y mira en el `data/` DEL COORDINADOR** — ⚠⚠ y aquí ya falló una
   vez, el mismo día de escribirlo: `CASA` en `cerrable.mjs` es el **workspace**, o sea el
   padre del coordinador. Con `join(CASA, 'data', …)` el freno decía **«ninguna repetición
   armada» con una viva**. El falso verde, otra vez, y lo pilló una **prueba en vivo**, no
   la lectura. Tres tests en `tests/cerrable-casa.test.mjs`; **dos fallan con esa ruta**.

⚠ **`DATA_DIR` viaja ahora por `desacoplar-persistente.sh`**, y hacía falta: sin él, un
trabajo lanzado desde un tema atado a un workspace escribía su estado en el `data/` de la
**copia**, donde no lo lee nadie. No es una credencial; es dónde vive el estado por tema.

### Qué está verificado (2026-09-08) y qué no

| | |
|---|---|
| ✅ arma, escribe 2 vueltas al tema, avisa de cada una y se borra al terminar | en vivo, unidad `repetir-latido-prueba`, `Result=success`, `NRestarts=0` |
| ✅ los dos topes rechazan y dicen qué SÍ cabe · `seco` no arranca nada · `off` borra aunque no haya unidad · se salta la vuelta si hay alguien · 3 fallos seguidos paran | 11 tests en `tests/repetir.test.mjs` |
| ✅ el freno la ve, y busca en el sitio correcto | 3 tests en `tests/cerrable-casa.test.mjs` (2 fallan con el bug) |
| ✅ `off` sobre una unidad VIVA | en vivo: `active` → `inactive`, estado borrado, y el freno pasó de `1 repetición(es) viva(s): 2 vuelta(s) por escribir` a limpio |
| ✅ continuidad acumulada del hilo | claude contó **3** y **4** mensajes en las dos vueltas — los dos latidos de las 13:51 más éstas, o sea 3 h después y por otro mecanismo |
| ❌ una repetición larga de verdad (30 min × 8) | **no medido**: sólo `60s × 2` y `5m × 2` |
| ❌ que una vuelta se salte por actividad tuya, en vivo | probado en test, **no** contra un tema real |


## ⏳ LO PRIMERO SI ACABAS DE NACER: qué quedó a medias (2026-09-10, actualizado esa noche)

⚠ **AÑADIDO el 2026-10-16, el dueño, minutos antes de destruir el dev:** el REVISOR de dígitos de rizo-2 (`experimentos-cnn`,
`2026-10-11-rizo-dos/web/`, puerto 8050) **no viene en los repos que clona un dev nuevo**: se repone con los cuatro comandos del
final del README de rizo-2 (§ «PENDIENTE: revisar el feature vértice»), y ahí mismo está lo que quedó por revisar. Las
etiquetas a mano del dueño (`web/etiquetas-4.json`) y las recetas de arranque viajan en git; los compositores se reentrenan solos al
instalar (~2 h con extra la primera vez: calcula las features de extra, 471 s medidos, y entrena 5 recetas). ✅ **Desde el 2026-10-16 ya no**: los pesos de cada compositor se guardan en el almacén
(`foveal-vision-data/experimentos-cnn-resultados/rizo-2/revisor/`, con su huella) y se restauran al arrancar; un dev nuevo sólo
reentrena lo que cambió. Y `experimentos-cnn` ya va en `types/dev.json`. ✅ **Y desde esa tarde no hay nada que teclear**: el
`post` del tipo `dev` termina con `web/reponer.sh` (venv, delgado, unidad `rizo2-revisor`, puerto 8050), y al almacén va también la
**caché de features** (`revisor/cache/*.npz`). ⚠ **Los 5 `.pt` del almacén ese día son EMULADOS** (`web/emular.py`, redes sin
entrenar, `val` ≈ 0,08) para probar la restauración destruyendo el dev: el log de la unidad lo grita por compositor. Para los de
verdad, `/api/reentrenar` en la app. Si al nacer `/use revisor` → `url` no da la URL, el `post` falló (AVISO en el log del
Lanzador): `instalar` lo repone. Detalle y lo medido, en el README de rizo-2 § «PENDIENTE: revisar el feature vértice».
✅ **HECHO y LANZADO el 2026-10-16 (tarde), por orden del dueño: los compositores se entrenan en SERVERS EN PARALELO**, un
droplet `dev` sin servicios por receta (`rizo2-<id>`), cada uno corre `servidor.py entrenar <id>` por consola, empuja su `.pt`
al almacén (con `pull --rebase` y reintento: cuatro empujan a la vez) y se destruye pase lo que pase. Es
`experimentos-cnn/2026-10-11-rizo-dos/web/entrenar_paralelo.sh` (`lanzar · seco · estado · off`), unidad
`rizo2-entrenar-paralelo` por `desacoplar-persistente.sh`; desde Telegram `/use rizo2-paralelo`. El freno lo cuenta (droplets
DO sueltos + el script en `TRABAJOS`). ⚠ La app NO recarga sola los pesos nuevos: tras el aviso, `/use revisor` → `instalar`
(o reiniciar la unidad `rizo2-revisor`), y los restaura del almacén si la huella coincide. ✅ **Medido ese día**: las 4 recetas emuladas, 15:52 → 16:12 UTC, val 0,968–0,9716, `NRestarts=0`, 0 droplets
vivos al terminar, aviso en Telegram; detalle en el README de rizo-2 § 96. **Los 5 compositores son reales desde entonces.** ⚠ **Y esa misma tarde el dueño los QUITÓ todos** («elimina todas las que tienen golpes»): el revisor tiene **UNA** receta, «aprobadas + vértice, sin golpes» (val **0,9759**, 17/26 4l, mejor que con golpes), entrenada en un droplet con el mismo mecanismo. README de rizo-2 § 97; la regla «sin golpes por defecto», en el CLAUDE.md de `experimentos-cnn`.
✅ **Verificado en el dev el 2026-10-16: un entrenamiento REAL pisa al emulado** en el almacén (mismo fichero, commit
`rizo-2 revisor: pesos de «…»`, sin campo `emulado`): «aprobada + vértice», 15:08 → 15:21 UTC, val 0,9728. Los otros 4 siguen emulados. Ver el README de rizo-2.

Ese día se construyeron dos cosas que funcionaban en test y no se habían visto
funcionar enteras, porque el ciclo que las prueba es *destruir un server y
relanzarlo*. **El ciclo ocurrió esa misma noche y esta máquina es su resultado**,
así que el punto 1 ya está medido — y lo que salió de él no es lo que esta lista
esperaba: mereció la pena correrlo. Lo que sigue sin cerrar, en cada punto.

0. ✅ **EL ALMACÉN: MEDIDO el 2026-10-01 desde el dev nuevo — las dos mitades en verde.**
   El dueño destruyó el dev ese día **a propósito** para medir lo que el ciclo del mini no
   midió: que un dev recién nacido queda conectado al almacén (el volumen `datos` del mini,
   § «EL ALMACÉN») y que puede parir máquinas que también se conecten. *«Es necesario probar
   destruyendo dev porque nos ha pasado que algo falta.»* Salieron las dos:

   - **Este dev nació conectado**: `origin` en el almacén, el alias puesto, `estado` y
     `probar` en verde, y `main` en `d69f7a3d` — 5 commits que **sólo existen en el
     almacén**, así que el `post` corrió `conectar` de verdad, no sólo escribió el alias.
   - **Y pare máquinas conectadas**: `prueba-almacen` (`--type dev --service ''`), lanzada
     desde aquí, nació conectada, **leyó y escribió** (`probar` ok ×5 desde dentro), con sus
     tres servicios `inactive` (sin bot, sin 409), y se destruyó sola. 6 min 36 s, ≈0,004 $.

   Las salidas, pegadas, en `docs/almacen.md` § 5.2 del lanzador (`7c0c8d6`); el guion y su
   log, en el almacén (`foveal-vision-data/temporal/dev/2026-10-01/`, `f7fefc06`).

   ⚠ **Y lo que destapó** — el «algo falta» no estaba en el almacén, estaba alrededor. Tres
   de las cuatro, resueltas ese mismo día: el freno y la clave de Vast **en código y con
   test** (R17); el llavero, que no es código sino estado de la flota, **completado en las
   dos máquinas**, que es donde vive (cada una pare a la otra con el suyo):
   1. ✅ **`bench-control` clonaba el repo de datos y NO se conectaba**: su `post` no
      llevaba `almacen conectar`, así que habría empujado a GitHub —la copia congelada—
      **en silencio**. Estaba **abandonado de hecho desde el 2026-08-23** (`dev` asumió su
      papel: alquilar y apagar en Vast), y el dueño lo **retiró** ese mismo día: tipo
      borrado y corregidos los sitios que lo daban por vigente. Hoy sólo `dev` y `mini`
      clonan el repo de datos, y los dos se conectan.
   2. ✅ **El freno no veía droplets de DO** (dijo 🟢 con el hijo facturando). Ver § «¿Se
      puede apagar este server?», donde está el arreglo y sus cinco decisiones.
   3. ✅ **El llavero: 14/14 en las dos máquinas.** `FVW_WEB_TOKEN` es el token vivo de la web
      de foveal-vision (el manual de secretos manda llevarlo en el llavero);
      `TGL_CLAUDE_PERMISSION_MODE` = `acceptEdits`, que es lo que ya valía sin ella
      (`claude-session.mjs:52`; el mini no tiene Claude Code). Las dos `TGL2_` —el bot de
      staging— **salieron del llavero** ese mismo día: el dueño dijo *«No necesito el bot de
      staging»*, y la vía para rehacer el mini con el viejo vivo pasa a ser nacer con
      `--service ''` (`flota-simetrica.md` §5 del lanzador, `c14a504`).
      ⚠ **Y si algún día hace falta un token nuevo: no se pega en el chat.** El bot escribe el
      texto entero de cada mensaje en el journal (`src/bot.ts:207`, `[IN] … text=…`).
   4. ✅ **Vast: de 19 claves a 1.** Toda la flota usa para Vast la **clave de flota**
      (`VAST_SSH_KEY_FILE` en dev-secrets.env, que pone `_mandar_clave_flota`), así que ya no
      nace una por máquina; las 19 viejas se podaron. La excepción a «un proveedor, una clave»
      está escrita donde vive esa regla, `vast_instance.py` (DEFAULTS).

   **Para repetirlo.** La mitad 1 cuesta 10 s y vale en cada dev nuevo; la 2, sólo si
   cambia el tipo `dev` o el almacén:

   ```bash
   cd ~/src/digital-ocean-dropplet-auto-launching
   git -C ~/src/foveal-vision-data remote -v       # origin → almacen:/mnt/datos/git/foveal-vision-data.git · github → GitHub
   grep -A6 "Host almacen" ~/.ssh/config           # el alias con la IP del mini y HostKeyAlias
   python3 scripts/do_droplet.py almacen estado    # volumen conectado y montado · usuario datos · nadie borra: si
   python3 scripts/do_droplet.py almacen probar    # ok ×5: entra, borrar NO, forzar NO, root limpia
   ```

   Si `origin` sigue en GitHub o falta el alias, el `post` de `types/dev.json` (`almacen
   conectar`) **no corrió o falló** y el motivo está en el log del `launch`, que vive en el
   mini (el bot Lanzador lo publicó en Telegram). Repara con `almacen conectar` y busca la
   causa: un `post` que falla sólo deja un `AVISO` (`ejecutar_post` no es fatal a propósito).

   **La mitad 2 va como UNIDAD, nunca desde el turno**: alquila, y el `destroy` tiene que
   llegar aunque la sesión muera. El guion que se usó está en el almacén
   (`temporal/dev/2026-10-01/prueba-almacen-hijo.sh`: launch → mira dentro → `probar` dentro
   → `destroy` sin condiciones → sale con 0) y se lanza con
   `scripts/desacoplar-persistente.sh prueba-almacen-hijo sh <guion>`. Las tres preguntas
   del gasto: un `s-2vcpu-4gb` (0,0357 $/h) unos 7 min; lo apaga el propio guion, y si este
   dev muere a mitad, `apagar-do` desde el mini (tag `ephemeral`). ✅ `--service ''` **ya
   está medido**: `launch` lo acepta y el hijo nace sin ningún servicio, o sea sin 409.

   Lo que YA está medido y no hay que repetir: el ciclo del mini (`docs/almacen.md` § 5.1) y
   las dos mitades de este punto (§ 5.2).

1. ✅ **La app móvil: EL CICLO YA OCURRIÓ (2026-09-10, noche). Arreglado y
   verificado en vivo — pero no por el motivo que esta lista esperaba.**
   Este server **es** el dev nuevo (nació a las 20:00 UTC). Lo que sí salió: el
   nodo se unió desde una máquina **virgen** con `--auth-key=file:` —que era el ❌
   más temido de la lista— sin filtrar la clave, y recuperó el nombre `dev`.
   **Y aun así la app no se veía**, por un fallo que nadie había previsto: el
   `serve` se quedó publicando bajo `dev-2`, el nombre que el nodo tenía **antes**
   de recuperar el bueno. O sea que **la reparación fue la que rompió**, y ninguna
   de las dos direcciones servía.
   ⚠⚠ **La lección, que es de las que se repiten:** se vigilaba la deriva
   «nombre pedido ↔ nombre del nodo», y el nodo tenía el nombre **correcto**, así
   que el freno no podía saltar. La que mordió es **la otra mitad del par**:
   «nodo ↔ serve». Y el paso de reponer el serve **ya existía y se ejecutó** —
   reintentar a ciegas no arregla esto, porque el reintento es lo que lo escribe
   mal. El freno va en el **dato** (comparar el host publicado con el del nodo),
   no en el timing.
   Arreglado en `claude-code-webapp-mobile` (`448b579`), 8 tests nuevos, 105/105.
   El detalle medido, en
   [`docs/pendiente-verificar.md`](https://github.com/stalinbeltran/claude-code-webapp-mobile/blob/main/docs/pendiente-verificar.md).
   ⚠ **Lo que SIGUE sin verse**: el `pre_destroy` disparado por un `destroy` de
   verdad. Esta máquina es la que nació, no la que murió.
   ⚠⚠ **Y VOLVIÓ A PASAR EL 2026-09-15, por una tercera puerta — arreglado ese
   día.** Este dev nació con la web móvil inalcanzable **otra vez**, y otra vez
   sin que ningún freno pudiera saltar: la unidad arrancó **sin token** a las
   15:36:42 —y el bind se decide **al arrancar**—, el token apareció a las
   15:46:53, y desde entonces `instalar`, `arrancar` y `estado` daban los tres
   **verde** mientras el móvil seguía sin poder entrar. Ninguno lo arreglaba:
   `instalar` no reiniciaba la unidad, `arrancar` hacía `start` sobre algo ya
   activo (no-op) y `estado` deducía el bind **del disco**.
   **La forma es la de siempre y por eso se repite**: se vigilaba un par
   («¿hay token?») y el fallo estaba en el **otro** («¿lo está usando el proceso
   vivo?»). El freno va en el **dato observable** —aquí, el socket—, nunca en lo
   que debería haber pasado.
   Arreglado en `claude-code-webapp-mobile` (`6f1207f`): **el token lo crea el
   servidor al arrancar**, así que no puede faltar; `estado` pregunta a `ss` y
   **grita** si disco y socket no coinciden. 8 tests nuevos, 106/106.

   ⚠ **Y lo que esto significa para ti si acabas de nacer: la URL de la web móvil
   CAMBIA con cada dev.** Es una decisión del dueño de ese día —*«el token se crea
   nuevo siempre»*—, así que `CWEB_TOKEN` ya **no** viaja en el llavero
   (`ce5f724` del lanzador). No hay nada que configurar; la URL se pide, y la da
   ya comprobada (no la compone a ciegas):

   ```
   /use cweb   →   url
   ```

   ⚠⚠ **Y OTRA VEZ EL MISMO DÍA, por una CUARTA puerta — y ésta no estaba en la
   máquina.** El dev seguía sin verse desde el móvil **después** de `6f1207f`, y
   el motivo es el que ninguna de las tres puertas anteriores podía tener: el
   **puerto 8020 no estaba abierto en `ufw`**. Medido: `ss` decía `0.0.0.0:8020`,
   había token, la unidad estaba `active` con `Result=success` y `NRestarts=0`, y
   `curl` desde la propia máquina daba **200** — porque ese tráfico va por `lo` y
   `ufw` lo deja pasar. El `8010` de `foveal-vision-web` sí funcionaba desde el
   móvil, y **esa asimetría era todo el diagnóstico**: dos apps iguales, una
   abierta en el cortafuegos y la otra no.

   **La causa raíz no estaba en el dev ni en la app: estaba en el MINI.** Su copia
   del lanzador llevaba **6 commits de retraso** (HEAD del 11-sep, la era de
   Tailscale), así que parió este dev con la receta vieja, en la que
   `services/claude-web.json` decía `install: node scripts/acceso.mjs unir` — un
   script **borrado el 12-sep**. La cadena, sin un solo error a la vista:

       install → MODULE_NOT_FOUND → `|| echo AVISO` → log del provision, que NO
       sobrevive → provision sale con 0 → nadie se entera

   Y quien abre el puerto en `ufw` es precisamente ese `cweb instalar` que nunca
   corrió. **El arreglo llevaba tres días en `main`** — de ahí que la conversación
   anterior «lo corrigiera» y no funcionara: se corrigió en git, y el mini seguía
   lanzando con la receta de antes.

   **Las tres lecciones, y la primera es la que se repite:**
   1. **«Está corregido en `main`» no es «está en la máquina que lo corre».** El
      `⚠` de más abajo —*«un tipo que cambia sólo llega a las máquinas creadas
      después, y sólo si el mini tiene el repo del lanzador al día»*— estaba
      escrito **y no protegía nada**, porque nada lo comprobaba. Escrito como nota,
      mordió.
   2. **El dato que falta no siempre está en la máquina que falla.** Aquí estaba en
      **quien la parió**, así que ningún preflight, ni `cweb estado`, ni el freno
      del propio dev podía verlo. Por eso el freno va en `launch`, del lado del
      lanzador.
   3. **Un `AVISO` que sólo vive en un log que no sobrevive es un aviso que no
      existe.** Es la misma regla que el § del log de errores (punto 4): *un
      artefacto que sólo sobrevive si alguien se acuerda, no sobrevive*.

   ✅ **Y la lección se aplicó, con lo que esta máquina tiene TRES apps web.** El
   2026-09-17 nació `gauss-p` (`experimentos-cnn`, visor para elegir el `sigma` de la
   gaussiana de `banco-k`) en el **8030**, y se construyó con las cuatro puertas de
   arriba delante: el **token lo crea el servidor al arrancar** —no se configura, así
   que no puede faltar—, el puerto se abrió en `ufw` **en el mismo paso** que la unidad,
   y su `estado` pregunta al **socket** (`ss`) y al **cortafuegos**, nunca al disco,
   diciendo además lo único que no puede comprobar: *«la red de en medio»*. Desde
   Telegram, `/use gaussp` → `url`.
   ⚠ Y una quinta puerta que se descubrió al escribirla: `StartLimitIntervalSec` y
   `StartLimitBurst` van en **`[Unit]`**, no en `[Service]`. Puestas en `[Service]`,
   systemd las **ignora** con un aviso en el journal que nadie mira — o sea el
   limitador de reinicios que existe para acotar el bucle de `Restart=`, apagado en
   silencio. Se comprueba con `systemctl show <unidad> -p StartLimitIntervalUSec`.
   ⚠ **ACTUALIZADO el 2026-10-07: ya no son tres en el dev.** `claude-web` se mudó al **mini**
   ese día, y `gauss-p` (y `sispla-demo`) se **retiraron** por orden del dueño (*«ya no deben
   ejecutarse»*). Medido ese día con `ss -ltnp` y `ufw status`: en el **dev** sólo queda
   **8010** `foveal-vision-web`; en el **mini**, **8020** `claude-web` y **8040**
   `graph-simulator`. Lo de arriba sobre las cuatro puertas sigue valiendo para la próxima app.

   ✅ **Arreglado el 2026-09-15 en el lanzador (`e1a6171`):**
   `comprobar_lanzador_al_dia()` es la **primera** comprobación de `launch` —local,
   **0,2 s medidos**— y **mata antes de crear nada** si esta copia está por detrás
   de su remoto, con el número de commits y el comando que lo arregla. Tres estados
   como `comprobar_github_token`: al día pasa, **viejo mata**, y la **duda avisa y
   sigue** (sin red no se podría lanzar nunca, y eso es estorbar en vez de
   proteger). Emergencia: `--sin-version`. **17 casos** en
   `tests/test_lanzador_al_dia.py`, los cinco primeros contra repos git de verdad;
   todos caen con el código anterior. Comprobado reproduciendo el HEAD real del
   mini: dice *«6 commit(s) por detrás de origin/main»* y no deja lanzar.

   ⚠ **Lo que NO está arreglado, y hay que decidirlo:** `provision` **sigue
   saliendo con 0** cuando el `install` de un servicio falla — el `AVISO` está en
   `do_droplet.py` (`|| echo "  AVISO: …: falló la instalación."`) y se pierde con
   el log. El freno de arriba tapa **la causa de hoy** (receta vieja), no **la
   clase entera** (un `install` que falla por cualquier otro motivo). No se metió en
   el mismo commit a propósito: `provision` es también **el remedio**, y bloquearlo
   sería meter la salida de emergencia dentro de aquello de lo que quieres salir.

   ⚠ **Y un hallazgo aparte, que dejó al dueño sin el mando que lo diagnosticaba:**
   `/use cweb` → `url` falló con *«este tema trabaja en el workspace
   `~/ws/tema-2`, y ahí no está el repo `claude-code-webapp-mobile`»*. O sea que
   **el único mando que sabía decir «ufw bloquea el 8020» era inalcanzable desde el
   móvil**, que es desde donde se opera. Es la decisión 2 del § `/ws` mordiendo por
   el lado bueno (se negó en vez de mentir), pero el efecto es que un diagnóstico
   quedó fuera de alcance justo cuando hacía falta. Salidas de hoy: `/ws off` en
   ese tema, o clonar el repo en el workspace.

2. **`launch` no comprueba el llavero, y una máquina puede nacer coja.**
   De las 17 variables que exige `llavero.json`, al dev le faltaban 5 — entre
   ellas `DO_SSH_USER`, que está en esa lista **precisamente porque** su ausencia
   ya hizo que un mini renacido cayera al default `root`. La lección se aprendió,
   se anotó, y el mecanismo sigue permitiendo repetirla. Se descubrió a mano, al
   ir a rehacer el mini; **nada lo comprueba en código**.
   El fallo, lo que hay que decidir antes de arreglarlo y los cinco tests que
   pide, en
   [`digital-ocean-dropplet-auto-launching/docs/pendiente-preflight-llavero.md`](https://github.com/stalinbeltran/digital-ocean-dropplet-auto-launching/blob/main/docs/pendiente-preflight-llavero.md).
   ⚠ **No lo "arregles" rellenando el llavero de esta máquina**: eso arregla este
   server, y estos servers se destruyen.

3. **Una cosa que sólo puede hacer el dueño: rotar la `TS_AUTHKEY`.**
   Se filtró en claro en el journal el 2026-09-10 (arreglado en código; **la clave
   filtrada sigue siendo válida hasta que se rote, y es `Reusable`**). Desde aquí
   no se puede comprobar si ya se hizo.
   ✅ Lo otro que había aquí —borrar el nodo `dev` viejo en la consola— **ya no
   hace falta**: comprobado el 2026-09-10 por la noche, la tailnet tiene 2 nodos
   (`dev` y el móvil). Se limpió.

4. ⚠ **El log de errores se ESCRIBE, no se empuja — y ningún Claude sabe que existe.**
   ⚠ **ACTUALIZADO el 2026-10-01: el destino ya no es GitHub, es el ALMACÉN** (§ «EL
   ALMACÉN», más abajo): el `origin` del repo de datos apunta al volumen del mini. Lo de
   abajo sigue en pie en lo que importa —**nadie commitea ni empuja `errores/`**—; el
   último rescate a mano fue ese mismo día (`15e683b`: el mini con una línea sin empujar).
   **Pedido por el dueño el 2026-09-11**, y son **dos** cosas que hay que hacer juntas
   porque por separado ninguna sirve: que el log **sobreviva a la máquina**, y que
   **alguien lo lea**.

   **(a) Nadie lo commitea.** `scripts/errores.mjs:51-56` elige
   `foveal-vision-data/errores/` y su **única** llamada a git es un `rev-parse` para anotar
   la versión del código (línea 69). El comentario de la línea 52 da el motivo de escribir
   ahí: en el repo de código quedaría *«donde nadie lo mira y sin commitear»*. **Pero en el
   de datos tampoco lo commitea nadie**, así que el acoplamiento que justifica arrastrar ese
   repo **no entrega lo que promete**.

   **Medido el 2026-09-11, destruyendo el mini.** Tenía **8 registros en disco y 4
   commiteados**; los 4 de ese día —los cuatro `ejecutor_fallo` de `lanzar`, *«Ya existe un
   droplet llamado 'dev'»*— existían **sólo en el disco de una máquina que se estaba
   destruyendo**. Se sacaron por SSH minutos antes de que se fuera. En el dev, el último
   commit que tocó `errores/` era del **2026-09-08 y hecho a mano**.

   > **Un artefacto que sólo sobrevive si alguien se acuerda, no sobrevive.** Es la regla 3
   > de escritura por el otro lado: allí un marcador sin dueño vivo no es un cerrojo; aquí
   > un registro sin quien lo empuje no es un registro.

   ⚠ **Tres cosas que decidir ANTES de tocarlo, y ninguna es obvia:**
   1. **El push no puede poder tumbar el bot.** `registrar` **nunca lanza**, y eso está
      garantizado a propósito (`src/orchestrator.ts:22`). Meterle git por dentro es meterle
      red y disco: si eso escapa, **un error se convierte en una caída**. Es exactamente lo
      que ya se pagó dos veces con `notify.mjs` (2026-09-02 y 2026-09-04, 62 relanzamientos)
      y cuya lección es *«si el aviso puede matar el trabajo, ya no es una comodidad»*.
   2. **Un push por error, no.** Dos máquinas escriben **el mismo fichero del mes** y eso
      **choca**: medido ese día, `errores/2026/09-septiembre/2026-09.jsonl` tenía 4 líneas
      de `dev` y 4 de `mini`. Las salidas —un fichero por máquina, o `pull --rebase` antes
      de empujar, o un volcado periódico en vez de uno por error— **no son equivalentes** y
      hay que elegir, no improvisar.
   3. **Tampoco síncrono en el camino del mensaje**: un error costaría entonces una ida y
      vuelta de red.

   ✅ **Lo que NO hay que resolver: la redacción ya está.** `errores.mjs:38,77-80` usa
   `redactar.mjs`, el mismo módulo que el archivador de conversaciones. Empujar esto a git
   no abre la puerta que § «Las conversaciones se archivan solas» cierra.

   **(b) Y que Claude sepa que se están guardando** — la mitad que el dueño nombró aparte, y
   la que de verdad hace útil a la otra. Hoy **nada** lo dice: el hook `SessionStart` no los
   menciona, no hay ejecutor que los lea, y este fichero no los nombraba hasta ahora. Un
   Claude recién nacido no sabe que ese fichero existe, así que el dato se recoge y **no se
   usa jamás** — que sale igual que no recogerlo, pero cuesta. El propósito que el dueño
   escribió al crear el archivo de conversaciones (2026-08-31) era *«contar con data útil en
   caso de necesitarlo para depurar»*; esto es eso, a medias.

   ⚠ **Y la restricción que decide el diseño de (b): un aviso que sale siempre se deja de
   leer en una semana** (patrón B, ya documentado aquí). O sea que **no** puede ser «los
   errores» en cada arranque: tiene que ser **los que no se han visto**, o nada.

   **Mientras no esté hecho**, lo que sí se puede hacer hoy y cuesta un comando:

   ```bash
   ls ~/src/foveal-vision-data/errores/$(date -u +%Y)/*/                # ¿hay algo?
   cd ~/src/foveal-vision-data && git status --porcelain -- errores/    # ¿sin empujar?
   ```

## ✅ HECHO el 2026-10-07: el historial de «Claude web» sobrevive a destruir el dev (opción A)

**Pedido por el dueño ese día** («quiero poder revisar la conversación en claude web»); el
análisis, las opciones y lo medido están en
[`docs/conversaciones-sobreviven-al-dev-2026-10-06.md`](docs/conversaciones-sobreviven-al-dev-2026-10-06.md).
Lo que la web enseña es el **log de mensajes** del coordinador (`data/mensajes/`), no los
transcripts de claude, y hasta ese día moría con la máquina. Ahora:

- **La FOTO.** `scripts/estado-por-tema.mjs --foto` copia `data/mensajes/` y
  `data/claude-profile/` a `foveal-vision-data/coordinador/<máquina>/`, **redactando otra vez y
  pasando la rejilla línea a línea**, y la empuja al almacén. La hace el **archivador en cada
  turno de `c`** (mismo hook, mismo push: cero viajes nuevos) y el `pre_destroy` del servicio
  antes de un `destroy`. `<máquina>` es el id del droplet (`do-<id>`), nunca el hostname.
- **La RESTAURACIÓN.** `--restaurar` corre en el `post` de `types/dev.json`, **después** de
  `almacen conectar`: lee `origin/main` del almacén (no el árbol de trabajo), **fusiona por `id`
  sin quitar una línea local**, aplica la ventana de la purga, y deja una **línea frontera** de
  `sistema` por tema (`origen: restaurar`): la web enseña una conversación que claude **ya no
  tiene**, y la frontera lo dice y dice cómo seguir (`/use c`). Repetirla sólo añade lo que falte.
- **Desde Telegram: `/use historial`** → `estado` · `foto` · `restaurar` · `seco`.

Qué viaja es una **lista declarada** (`VIAJAN`/`NO_VIAJAN` en el script; un test falla si una
carpeta de `data/` queda sin clasificar): viajan `mensajes/` y `claude-profile/`; **no** viajan
`sessions/` (el bot lo lee al arrancar, `src/sessions.ts`: restaurarlo haría que la web enseñara un
ejecutor ligado que el bot no tiene), `ws/` (`workspaces.ts` da por decidido un tema con fichero
aunque `~/ws/tema-N` no exista: trabajaría en `~/src` sin avisar), `shell-cwd/`,
`claude-sessions/` (la memoria de claude: sería A+, que no se pidió), `buffer/` y `repeticiones/`
(texto sin redactar) y `entrada/`.

Medido ese día en este dev, con el código ya escrito y antes de fusionarlo a `main`:

    $ node scripts/estado-por-tema.mjs --foto --seco
    🧪 SECO — no escribo nada. Cambiaría 3 fichero(s):
       coordinador/do-606776120/mensajes/-1004383895505_2.jsonl
       coordinador/do-606776120/mensajes/-1004383895505_main.jsonl
       coordinador/do-606776120/claude-profile/-1004383895505_main.json
    $ node scripts/estado-por-tema.mjs --restaurar --seco
    Nada que restaurar: el almacén (0 máquina(s) anteriores) no tiene nada que no esté ya aquí.

⚠ **Lo que NO devuelve**: la última respuesta de un dev destruido **desde la consola** de DO (el
log la anota después del `SessionEnd`, y sin `destroy` no corre `pre_destroy`); nada más viejo que
la purga (30 días / 300 por tema); y la memoria de `c`, que sigue empezando en blanco en cada dev.
⚠ **La primera restauración de verdad ocurrirá en el PRÓXIMO dev**: aquí está medida en seco y en
test, y la foto en vivo. Compruébala al nacer: la salida del `post` (la publica el Lanzador) dice
«✅ Restaurado del almacén …» o «❌ NO restauro: <motivo>», y la web enseña la frontera en cada tema.
Y hace falta que el mini tenga el lanzador al día (`actualizar`), que `launch` ya exige.

**Y lo que esto destapó, arreglado en el lanzador el mismo día**: `almacen conectar` dejaba en
AVISO (exit 0) el clon de GitHub que `provision` trae, que desde la compactación del 10-03 **no
comparte historia** con el almacén; el hook del archivador commiteaba encima y su push fallaba en
silencio. Medido en este dev recién nacido: `main...origin/main [ahead 758, behind 52]`, y tres
archivos del día sin poder empujar. Ahora `sincronizar_clon_con_almacen` **reajusta** el clon a
`origin/main` si lo único local es regenerable (`conversaciones/`, `coordinador/`) y **se niega**
si hay trabajo que no lo es; `tests/test_almacen_sincronizar.py`, 17 casos con repos git de
verdad. La trampa que NO se hizo: fusionar las dos historias habría metido **366 MB** (16.342
objetos) en el almacén y deshecho la compactación. El clon de este dev se reparó a mano con el
mismo criterio (rama `respaldo-github-2026-10-07`, `reset --hard origin/main`, rearchivar).

Tests: 15 en `tests/estado-por-tema.test.mjs`; en el lanzador 17 nuevos más los invariantes de
`post` (todo tipo con el coordinador restaura después de conectar) y de `pre_destroy`.

### ✅ Y desde el mismo día, la web vive en el MINI: una sola app, también sin dev

Decisión del dueño del 2026-10-07: *«que siempre sea el mini el que tenga el claude web»*. La
web (`claude-code-webapp-mobile`) corre **sólo en el mini**, en modo remoto: copia el historial
del dev por SSH cada 3 s, o la foto del almacén de arriba si no hay dev, y reenvía lo que
escribas a `data/entrada` del dev (que `src/entrada.ts` ya atendía); **sin dev, avisa y no envía
nada**. El enlace se pide al **bot Lanzador** (`/use cweb` → `url`) y no cambia al rehacer el dev.
Probado ese día en Chrome: misma conversación que la web del dev, un mensaje escrito en el mini
contestado por claude del dev en 24 s, y el caso sin dev. Detalle en la P12 de
`claude-code-webapp-mobile/docs/decisiones.md`.

✅ **RESUELTO el mismo 2026-10-07: la flota se mudó a `sfo2`, y con ella el almacén.** `nyc1`
había dejado de ofrecer `s-1vcpu-512mb-10gb` (el mini) y `s-2vcpu-4gb` (el dev), medido contra
`/v2/sizes`. El dueño pidió moverlo todo a una región que sí los tenga, volumen incluido: el mini
se rehízo en `sfo2` (IP **159.65.77.58**) con el almacén copiado a un `datos` **nuevo** de `sfo2`,
y con eso **la web del mini sí se recreó desde cero**: los cinco servicios `active` y claude-web
copiando el historial del dev. El dev de ese día sigue en `nyc1`; el siguiente nace en `sfo2`.
Sesión, salidas y lo que cambió, en
[`docs/almacen.md` §7 del lanzador](https://github.com/stalinbeltran/digital-ocean-dropplet-auto-launching/blob/edd3aa6/docs/almacen.md#7-la-mudanza-a-sfo2-ejecutada-el-2026-10-07).
⚠ **Las URL del mini guardadas antes de ese día ya no valen** (IP y tokens nuevos): pídelas al
Lanzador. **Y antes de rehacer cualquier máquina, mira `/v2/sizes`**: un plan desaparece de una
región sin aviso.

## 🧠 La MEMORIA de Claude vive en GIT (`memoria/`), porque `~/.claude/` muere con el dev (2026-10-15)

**Pedido por el dueño ese día**: *«esta máquina se descarta; si la memoria vive en el server, tenerla en memoria no
sirve»*. La memoria persistente de Claude Code (`~/.claude/projects/<slug>/memory/*.md` + `MEMORY.md`) se trata igual que
las conversaciones: `scripts/memoria.mjs` la **restaura** del repo en `SessionStart` y la **guarda y empuja** en
`SessionEnd` (y también en `SessionStart`, por si la sesión anterior murió sin cerrar). Vive en **este** repo, en
`memoria/`, porque es el que todo dev clona y donde están los hooks; no en el de datos.

Cinco reglas, todas con test (`tests/memoria.test.mjs`):
1. **Restaurar no pisa lo local**: copia lo que falta y une el índice línea a línea. Lo local es lo más reciente.
2. **Guardar copia lo local encima** y commitea **sólo `memoria/`** (nunca `-A`: no arrastra trabajo a medias). Si el
   push choca, `pull --rebase` y otro intento; si falla, queda commiteado y se reintenta en el siguiente hook.
3. **Rejilla**: una memoria con forma de secreto (`redactar.mjs`) **no se guarda** y se dice cuál. Git no olvida.
4. **El hook nunca impide trabajar**: con `--hook` sale con 0 siempre.
5. Dónde está la memoria local se **declara** (`MEMORIA_DIR`) o se deduce con la regla de Claude Code (la ruta del
   proyecto con todo lo que no es alfanumérico → `-`). ⚠ Eso significa que la memoria es **por ruta de proyecto**: una
   sesión en `~/ws/tema-2/telegram-coordinator` tiene otro slug y otra carpeta local, pero **restaura del mismo
   `memoria/`** de su copia del repo.

```
node scripts/memoria.mjs --estado      # qué hay en cada lado y qué difiere
node scripts/memoria.mjs --restaurar   # repo → local (lo que falte)
node scripts/memoria.mjs --guardar     # local → repo, commit y push de memoria/
```

⚠ **Lo que NO cubre**: una memoria escrita y la máquina destruida **antes** de que corra ningún hook (el `SessionEnd`
no corre con SIGKILL; el `SessionStart` siguiente ya es en otra máquina). Si acabas de escribir algo que importa,
`--guardar` a mano. Y las memorias son del **proyecto** (coordinador): lo que es regla de un experimento va en el
`CLAUDE.md` o el README de ese repo, no aquí.

## Seguridad (tratar con seriedad)

- La allowlist `ALLOWED_USER_IDS` es la única defensa. No la elimines ni la
  hagas permisiva por conveniencia.
- Con `bypassPermissions`, el ejecutor `c` puede hacer **cualquier cosa** en la
  máquina. Asume que quien tenga acceso al grupo de Telegram tiene shell.
- **Nunca** imprimas el `BOT_TOKEN` ni el contenido de `.env` en respuestas,
  logs ni al chat. (Un mensaje a `c` pidiendo leer `.env` filtró el token una
  vez; si vuelve a pasar, avisa al usuario para rotarlo.)
- `.env` y los datos efímeros están en `.gitignore`. No los commitees. ⚠ La única excepción,
  desde el 2026-10-07, es la **foto** del historial de la web (`data/mensajes/` →
  `foveal-vision-data/coordinador/<máquina>/`), que viaja **redactada y pasada por la rejilla**
  por `scripts/estado-por-tema.mjs`; el fichero local sigue sin commitearse.

## 🔎 Investigar una noche sin respuesta: `data/eventos/` y `pulso` (2026-12-13)

El 2026-12-09 `c` no contestó en 1 h 40 min, se destruyó el dev y no se pudo saber por qué. Desde
el 2026-12-13, y con el diseño entero en [`docs/eventos-y-pulso.md`](docs/eventos-y-pulso.md):

- **`data/eventos/<día>.jsonl`** (`scripts/eventos.mjs`): lo que HIZO el bot, comandos incluidos
  (`/use c`), turnos con duración y por qué fallaron. Aparte del log de mensajes a propósito (R8),
  viaja al almacén y **no se restaura**. ⚠ **El log de mensajes NO guarda comandos**: que un
  `/use c` no salga ahí no quiere decir que no se mandara. Eso costó una conclusión falsa.
- **`node scripts/pulso.mjs`**: ¿sigue vivo claude?, **sin tocarlo**. Desde el móvil, desde el
  mini (`/use lanzar` → `pulso dev`) o desde otro tema (`/use pulso`): nunca en el tema ocupado.
- **Al destruir** el lanzador sube además el journal del servicio y la conversación de claude a
  medias, y **no destruye a la primera** un dev con un turno en curso (repetir confirma).

## 🗄 EL ALMACÉN: dónde se guarda TODO dato (desde el 2026-10-01)

**Regla del dueño, y manda sobre la costumbre anterior:** *«todo dato, aun siendo temporal,
se guarda ahí en vez de en el repo de datos como hemos hecho hasta ahora»*. «Ahí» es el
**almacén**: un volumen de DigitalOcean (`datos`, **2 GB desde el 2026-10-17** —se llenó otra vez ese día, 801 MB de 868, y el dueño lo amplió: 46 % tras crecer—, **`sfo2`** desde el 2026-10-07, 0,20 $/mes) conectado al
mini y montado en `/mnt/datos`, que sirve por SSH **repos git desnudos** desde un usuario
`datos` sin shell. `foveal-vision-data` vive ahí como ORIGEN; GitHub quedó como remoto
`github`, **copia congelada que ya no se actualiza**. Git y no un servicio web porque el
dueño lo pidió así, y porque git ya trae la regla que importa.

Lo que cambia para ti, en tres puntos:

1. **`git push` en `~/src/foveal-vision-data` va al almacén**, no a GitHub: su `origin` es
   `almacen:/mnt/datos/git/foveal-vision-data.git`. El alias `almacen` vive en
   `~/.ssh/config`, lo escribe `do_droplet.py almacen conectar`, y el `post` de cada dev lo
   deja puesto al nacer. Todo lo que ya empujaba —conversaciones, estudios, datasets,
   errores— sigue igual **sin tocar una línea** (ninguno cablea la URL; comprobado).
2. **Lo que antes moría en `/tmp` también se guarda**: logs de flota, resultados a medias,
   la salida de un trabajo largo. Van al repo de datos en `temporal/<máquina>/<fecha>/`,
   commiteados y empujados. **«Lo que no está empujado AL ALMACÉN, no existe.»**
3. **Nadie borra.** El remoto rechaza borrar ramas y reescribir historia
   (`receive.denyDeletes` + `denyNonFastForwards` + hook `pre-receive`, que además apunta
   cada push en `/mnt/datos/log/pushes.log`); un fichero quitado en un commit sigue en la
   historia. **«Nosotros»** es root en el mini (`sudo`, clave de flota). Como no se borra, lo
   único que puede pasarle al disco es llenarse: antes de meter algo grande (>20 MB) mira
   `/use almacen` → `estado` (**45 % usado el día que nació**, con el espejo de 355 MB
   dentro), y crece con `lanzar volume resize datos --size-gb N`. Los pesos `.pt` y los
   `.npz` de runs siguen fuera, como siempre (`.gitignore` del repo de datos).

**Qué sobrevive a qué.** El volumen sobrevive a **reiniciar** y a **destruir** el mini: es
de la cuenta, no del droplet, y `launch mini` lo reconecta y monta solo porque está
declarado en `types/mini.json` (`volume`), y su `post` reinstala el servicio git **sin tocar
el contenido** (`almacen instalar`, idempotente). Lo que NO sobrevive a rehacer el mini es su
**IP**: cada dev vivo repite `/use almacen` → `conectar`; los dev nuevos nacen conectados
(cableado en el `post` de `types/dev.json`; **medido** el 2026-10-01, y también que un dev
pare máquinas conectadas: punto 0 de «LO PRIMERO»). ⚠ **Un tipo nuevo que clone el repo de
datos tiene que llevar `almacen conectar` en su `post`**, como `dev` y `mini`: sin él empuja a
GitHub en silencio. Le pasaba a `bench-control`, que se retiró el 2026-10-01 por eso y por
llevar abandonado desde agosto. Y desde ese día no depende de acordarse: lo exige
`tests/test_almacen.py` del lanzador, que falla nombrando el tipo que no se conecte.
La carpeta `datos/` de la demo de SisPla también vive en el volumen desde ese día. El ciclo
completo —destruir y rehacer el mini de verdad— **está medido** (4 min 39 s; el volumen
volvió montado, 762 commits y la demo con sus 152.138 bytes; la IP cambió y `conectar` lo
absorbió) en
[`docs/almacen.md` del lanzador](https://github.com/stalinbeltran/digital-ocean-dropplet-auto-launching/blob/main/docs/almacen.md) § 5.

⚠⚠ **SE LLENÓ el 2026-10-03, dos días después de nacer** — y el síntoma NO dice «lleno». El push
del archivador de conversaciones fue rechazado con `! [remote rejected] main -> main (unpacker
error)`, que se lee como un fallo de git; la causa estaba una línea más arriba y sólo sale sin `-q`:
`remote: fatal: unable to write loose object file: No space left on device`. Medido ese día con
`do_droplet.py almacen estado`: **801 MB usados de 868 (100 %)**, repo de 800 MB. El freno lo
recogió como `1 cambio(s) sin empujar en foveal-vision-data`, que es verdad y no es el problema.

Tres cosas medidas, y las tres hay que saberlas antes de ampliar el volumen:

1. **El almacén guarda la historia DOS veces.** El mismo repo ocupa **460 MB en el dev** (4 packs,
   367 MiB + 91 MiB sueltos) y **800 MB en el mini** (7 packs, 710 MiB + 89 MiB sueltos), con dos
   packs casi gemelos de **360 MB y 371 MB**. Cada push grande deja su propio pack autocontenido y
   nadie reempaqueta (`gc.auto` sin fijar). Un `git repack -ad` del lado del servidor devolvería
   del orden de **430 MB** *(estimado por diferencia con el dev, no medido)* — pero **no cabe en el
   volumen** (360 KB libres): hay que copiar el repo desnudo al disco raíz del mini (**4,5 GB
   libres**, medido), reempaquetar ahí y volver a ponerlo, en una ventana sin pushes. **No se hizo**:
   es infraestructura compartida y la decisión entre eso y `volume resize` es del dueño.
2. **Las conversaciones son el 80 % del repo de datos**: **369 MB de los ~460** son blobs de
   `conversaciones/` (645 blobs en la historia; 44 commits del archivador del 1 al 3 de octubre).
   Cada archivado es un `.jsonl.gz` nuevo de ~4 MB. ⚠ **CORREGIDO el 2026-10-06**: aquí decía
   que «un `.gz` no se delta-comprime, así que cada versión cuesta sus 4 MB enteros», y **medido**
   ese día en el clon de `~/ws/tema-2` las 16 versiones de `2026-10-05-64641da7.jsonl.gz` suman
   127 MB lógicos y ocupan **22,6 MB** en disco (15 guardadas como delta; `git cat-file
   --batch-check='%(objectsize:disk) %(deltabase)'`). Sí se comprime. Lo que crece es el **número
   de versiones** —una por turno de `c`— y las **imágenes en base64** (10 de los 25 MB de esa
   conversación), que no se comprimen con nada. A ese ritmo cualquier volumen se llena igual:
   **ampliar sin cambiar esto es comprar tiempo**, y hay que decirlo así. El análisis de qué
   conversaciones deberían sobrevivir al dev, en
   [`docs/conversaciones-sobreviven-al-dev-2026-10-06.md`](docs/conversaciones-sobreviven-al-dev-2026-10-06.md).
3. **El `unpacker error` es el `NO SÉ` de siempre leído mal**: `receive.denyDeletes` no tiene nada
   que ver, no es un rechazo de la regla «nadie borra». Mirar siempre `df` antes de depurar git.

✅ **REEMPAQUETADO el 2026-10-03, por orden del dueño: de 835 MB a 392 MB, 47 % de uso.** Se copió
el repo desnudo al disco raíz del mini, se corrió `git repack -a -d` con un hilo y 64 MB de ventana
(el mini tiene 458 MB de RAM), y se sustituyó sólo `objects/pack` tras comprobar `fsck` y que las
cuatro ramas eran idénticas. Mismos 18.099 objetos, misma historia; `almacen probar` en verde y los
pushes pendientes entraron. Las copias quedan en `/var/tmp/fvd-orig.git` y `/var/tmp/fvd-new.git`
del mini (~1,2 GB), y se borran cuando el dueño lo diga. ⚠ **Volverá a llenarse** si no cambia el
archivado de conversaciones (punto 2), y el repack no es automático: `gc.auto` sigue sin fijar.

✅ **Y desde ese mismo día se reempaqueta SOLO** (`ed3d498` del lanzador): cada push entra como
pack y al quinto se corre `gc --auto`. El reparto de lo que ocupa (≈42 % sobra seguro, ≈41 %
probablemente) y por qué un almacén de objetos sí pero **MinIO no** (archivado en febrero de 2026),
en [`docs/almacen-contenido-y-objetos-2026-10-03.md` del lanzador](https://github.com/stalinbeltran/digital-ocean-dropplet-auto-launching/blob/main/docs/almacen-contenido-y-objetos-2026-10-03.md).

✅ **REEMPAQUETADO otra vez el 2026-10-17, por orden del dueño: de 806 MB a 536 MB (46 % → 31 %).**
⚠⚠ **Y lo que liberó NO fue el repack: fue BASURA que nada iba a limpiar nunca.** Medido ese día con
`git count-objects -vH` (como `datos`: root da *dubious ownership*): 3 packs disjuntos (4.431 + 6.980 +
16 objetos, 11.423 únicos, **todos alcanzables**) y un `objects/pack/tmp_pack_*` de **265 MiB** de las
01:16, el resto de un push que murió con el disco lleno. Juntar los packs dio 539 → 534,5 MiB, casi
nada; el `tmp_pack` era el 33 % del repo. **`gc.pruneExpire=never` también impide que git borre sus
temporales**, así que cada push que falla por disco lleno deja su pack a medias **para siempre** y el
disco sigue lleno: el fallo se alimenta a sí mismo. ⚠ Y lo más probable *(deducido, no reproducido)*
es que lo dejara **el propio `gc --auto` del 10-03**: tiene la hora de un push que sí entró, y un
repack necesita libre tanto como los packs. ✅ **Arreglado el mismo día en el lanzador (`8c84e6e`)**:
cron cada hora borra los temporales de git con más de 60 min, y `/use almacen` → `estado` enseña la
basura y el **margen del gc** (falla si libre < packs). Medido y pendiente, en
[`docs/almacen.md` §8 del lanzador](https://github.com/stalinbeltran/digital-ocean-dropplet-auto-launching/blob/main/docs/almacen.md#8-la-basura-de-git-se-limpia-sola-desde-el-2026-10-17). Hecho así: respaldo en `/var/tmp/fvd-antes-repack-2026-10-17.git` del mini (540 MB,
se borra cuando el dueño lo diga), `rm` del `tmp_pack` (sin nadie abierto, `fuser`), y `git gc` in situ
(un hilo, `pack.windowMemory=64m`) como unidad `almacen-repack` de systemd. Comprobado después: `fsck
--full` limpio, objetos y ramas **idénticos** al respaldo, `almacen probar` ×5 en verde.

⚠⚠ **HISTORIA COMPACTADA el 2026-10-03, por orden del dueño** (*«eliminar historias previas,
manteniendo todos los últimos»*). Cada rama del almacén es ahora **un solo commit** con su
contenido de ese día —árboles comprobados idénticos antes y después—; `datos-fechados` y `tema-2`
apuntan a la `main` nueva (no se borraron, a propósito: así un clon viejo que empuje historia
antigua es **rechazado** por no-fast-forward en vez de colarla como rama nueva). Almacén: **263 MB,
33 %**. Los tres clones (dev, `~/ws/tema-2`, mini) se reajustaron y purgaron; las copias de
`/var/tmp` del mini se borraron. Qué significa para ti:
- **Todo hash del repo de datos anterior a ese día ya NO existe en el almacén** (los `f7fefc06`,
  `15e683b`, `d69f7a3d`, `82d89fa` de este fichero y de `inferencia.json`). Los ficheros sí
  están. La historia hasta el 2026-10-01 sigue en el remoto `github`, congelado.
- **Un clon de antes de ese día no puede empujar**: hay que `git fetch` + `reset --hard origin/main`
  (sin trabajo local) o re-clonar. Por eso la regla de URL en vez de hash (§ «Cómo se escribe aquí»).
- Lo que sigue ocupando es el **contenido vigente**: pesos no aprobados y `preprocesado/`, el
  ≈41 % «probable» del análisis. Eso ya no es historia: quitarlo es borrar ficheros, decisión aparte.

Mientras se decide: lo commiteado en el dev **se queda y se reintenta** (`git push` en
`~/src/foveal-vision-data`), que es exactamente lo que la regla de abajo promete.

⚠ **El mini apagado = los push fallan, ruidosamente.** Es a propósito: lo contrario de
irse a GitHub en silencio. Lo commiteado se queda y se reintenta.

⚠ **El volumen es UNA copia.** DigitalOcean lo replica en su centro de datos, no contra
`volume destroy` ni contra un error en la cuenta. Un espejo a GitHub costaría cero y **no
está puesto**, porque el dueño pidió «en vez de» GitHub; es decisión suya. Y por lo mismo:
**`volume destroy datos` no se corre nunca**, igual que el mini no se destruye en ninguna
limpieza.

⚠ **Desde el 2026-10-07 hay DOS volúmenes `datos`**: el de **`sfo2`**, conectado al mini, es el
almacén vivo; el de **`nyc1`**, suelto, es una **copia congelada** de ese día (`main` = `8a06c4f`),
que no se conecta ni se escribe y tampoco se destruye. Por eso todo comando `volume …` del
lanzador busca por **nombre + región** y **se niega** si no sabe cuál (`--region`). Antes cogía
el primero que diera la API, y un `destroy` sin región se llevaba el de `nyc1`.

⚠ **Lo que NO arregla:** `errores.mjs` sigue escribiendo sin commitear (punto 4 de «LO
PRIMERO»). El almacén es el destino; el empujón periódico sigue pendiente de decidir.

Desde Telegram: `/use almacen` → `estado` · `conectar` · `probar`.

## Estos servidores son efímeros: lo que no está empujado, no existe

La máquina se rehace sin aviso y de ella solo sobrevive lo que está en el remoto.
Por eso el push no es el cierre del encargo, es parte de cada cambio: **cambio o
documentación terminada → commit → push**, el mismo día, sin acumular.

### La rama por defecto es `main`, y no es una preferencia

**Todo va a `main`**, en los seis repos. No es estilo: un server nuevo hace un **clon
limpio**, y un clon limpio saca `main`. Lo que esté en otra rama **no existe** para la
máquina siguiente, ni para la flota, ni para los ejecutores de Telegram —que se descubren
con `git pull` a `main`—. No hay paso intermedio que esperar ni merge que proponer.

⚠ **La ÚNICA excepción son los trabajos paralelos**: otras sesiones de Claude, con sus
propias conversaciones, en **workspaces separados** del mismo dev. Ésas **no escriben en
`main`** —usan la rama de su workspace— y el motivo es que dos líneas de trabajo que tocan
los mismos ficheros a la vez se pisarían. **Si no estás dentro de `~/ws/<algo>`, no es tu
caso: vas a `main`.**

⚠ **Y esa excepción tiene una deuda que hay que pagar**: mientras la rama del workspace no
llegue a `main`, su trabajo es invisible para el server siguiente — que es exactamente el
fallo de abajo, sólo que con otro nombre de rama.

Medido el 2026-08-14: el droplet apareció recién restaurado (clon limpio, sin
`.venv` ni datos). El procedimiento para reconstruir el dato del benchmark del
proyecto hermano **sí estaba commiteado y empujado —pero a `dev` del generador, sin
fusionar a `main`—**, así que aquí no había ni rastro: se dio por imposible lo que sí
estaba escrito, y se gastó una corrida de benchmark sobre la fuente equivocada.

Vale igual para lo que no es código: un reporte o una medición que merezca conservarse
se commitea. Lo que queda en `/tmp` o en un directorio ignorado, se pierde.

## ¿Se puede apagar este server? — dilo al FINAL DE CADA MENSAJE

**Regla de comportamiento, no opcional: cada respuesta al usuario termina con una línea que
dice si este server se puede cerrar o no.** El usuario opera desde el móvil y destruye
droplets a mano; sin esa línea, apagar en el momento equivocado es cuestión de tiempo.

```bash
node scripts/cerrable.mjs --breve     # la línea que se pega al final
node scripts/cerrable.mjs             # el informe entero, con qué se perdería
```

Sale así, y se pega **tal cual**:

```
🔴 **NO CERRAR** — 20 máquinas Vast (1,3864 $/h) · 2 trabajo(s) vivo(s): estudio_flota.py · 29 cambio(s) sin empujar
🟢 **CERRABLE** — nada alquilado, nada corriendo, todo empujado
🟡 **NO SÉ** — `vast_instance.py list` falló (¿token? ¿red?): NO sé qué hay alquilado
```

Desde Telegram: `/use cerrable` (el ejecutor está en `data/executors/cerrable.json`).

### Qué mira, y por qué esas tres cosas

| Qué | Por qué se pierde al apagar |
|---|---|
| **Máquinas de Vast vivas** | **El daño que crece solo.** El proceso que las recoge muere con el server; **las máquinas no**. Siguen facturando, sin nadie que las destruya y sin nadie que se entere |
| **Droplets de DigitalOcean sueltos** (desde el 2026-10-01) | El mismo daño por la otra nube: un droplet lanzado desde aquí —una prueba, una medición— sigue facturando si este server muere. Cuenta **todo** droplet menos esta máquina (por su **id**, de la API de metadatos), los de tag `control` y los de tag `atendida` (los que traen bot propio). Detalle abajo |
| **Trabajos con proceso propio** | Flotas, vigilantes, datasets, mediciones y **entrenamientos por consola** (`fv-train` y compañía): mueren con la máquina y hay que repetirlos. La lista se **declara** (`TRABAJOS` en `cerrable.mjs`), así que un comando nuevo que tarde hay que **añadirlo ahí** |
| **Trabajo DENTRO de la web app** | Desde el 2026-08-29 la app de `foveal-vision` corre como servicio, y un entrenamiento lanzado desde el navegador vive en un **hilo** de `fv.api`. **No hay proceso que casar**, así que la fila de arriba no puede verlo |
| **Lo no commiteado / no empujado** | «Lo que no está empujado, no existe»: un clon limpio saca `main` del remoto y punto |

### Las siete decisiones que hay que respetar si se toca

1. **Ante la duda dice `NO SÉ` y sale con 2, nunca «cerrable».** Si falta el token o la API no
   contesta, no se puede saber qué hay alquilado — y un fallo silencioso que se lee como
   permiso es justo el que cuesta dinero. Es la misma regla que el cerrojo sin dueño vivo:
   entre un fallo ruidoso y uno silencioso, el ruidoso.

2. **Cuenta lo de TODOS los workspaces de ESTA máquina, no sólo el del que pregunta.** La
   pregunta es *«¿se puede apagar este SERVER?»*, y todo lo que muera con él cuenta: la cuenta de
   Vast es una sola (ver § «Varias sesiones a la vez») y desde que cada TEMA puede tener su
   workspace (`/ws`), un mismo bot alquila con **varios prefijos** desde una máquina. Filtrar por
   el prefijo del que pregunta decía `🟢 CERRABLE` con la flota de otro tema facturando — el fallo
   silencioso que este script existe para no cometer. Lo que sí sigue siendo ajeno es lo que no
   casa con **ningún** prefijo local: eso es de otro server. Y por eso la pista para recogerlas
   destruye **por etiqueta** y avisa en voz alta de **no usar `destroy --all`**, que se llevaría
   por delante las de la otra sesión.

3. **Lo que corre DENTRO de un proceso también cuenta, y hay que preguntárselo a él.** La
   fila «procesos de trabajo» casa **líneas de comando**; un entrenamiento lanzado desde la web
   app de `foveal-vision` es un hilo de `fv.api` (`JobQueue`, `max_workers=1`) y no aparece en
   ningún `ps`. Sin esto, un barrido lanzado desde el móvil se perdía con el veredicto en 🟢 —
   el falso verde otra vez. Se pregunta a `/api/jobs` (y a `/jobs`, que es como se levanta a
   mano) desde **127.0.0.1**, que la puerta de esa app deja pasar sin token a propósito. Si algo
   escucha en el puerto y no contesta como ella, es **NO SÉ**; si no hay nada, se calla, porque
   una máquina sin la app no tiene por qué leer una línea sobre ella. Puerto y unidad se pueden
   fijar con `FV_WEB_PORT`/`FV_WEB_UNIT`, que es lo que hace la rama testeable (R17). Seis tests
   en `tests/cerrable-webapp.test.mjs`.

4. **De quién es un proceso lo dice su CWD, no su línea de comando.** La flota se lanza con
   ruta relativa, así que filtrar por la salida de `ps` da por ajenos los procesos propios
   (medido el 2026-08-27). Se resuelve con `/proc/<pid>/cwd`.

5. **El veredicto NO puede depender de desde dónde preguntes** — y dependía. `cerrable.mjs` se
   **copia con el workspace**, así que desde que un tema re-enraíza sus comandos, `/use cerrable`
   ejecuta la copia de `~/ws/tema-N/telegram-coordinator/scripts/`. El script deducía de su propia
   ubicación en disco (el antipatrón de la **R4**) las dos cosas que decide, y las dos se daban la
   vuelta al correr desde una copia. Medido el 2026-08-28, mismo instante y misma máquina, con un
   cambio real sin commitear en `~/src/telegram-coordinator`:

   | Se pregunta desde | Decía | |
   |---|---|---|
   | `~/src` | `🔴 NO CERRAR` | correcto |
   | `~/ws/tema-2` | **`🟢 CERRABLE`** | **permiso para destruir la máquina** |

   - **Qué árboles mira:** `dirname(COORD)` pasaba a ser el workspace, así que **el árbol de casa
     no entraba en la lista** y su trabajo sin empujar era invisible. Es el falso verde, o sea el
     único fallo de este script que cuesta dinero.
   - **Qué ignora:** el `data/fuentes.json` que reescribe `--nuevo` se ignoraba si el árbol «no era
     desde donde preguntas». Desde dentro dejaba de ignorarse (🔴 permanente por un árbol vacío: el
     aviso que sale siempre y se deja de leer) y en cambio **sí** se ignoraba el de casa, donde un
     cambio ahí es un cambio de verdad.

   Casa se **declara** con `COORD_HOME` —que el coordinador pasa a todo comando y **no**
   re-enraíza (`src/orchestrator.ts`)— y sólo se deduce del disco cuando el script no está dentro
   de un workspace montado. Si corre desde una copia y nadie se lo dijo, **dice `NO SÉ`** en vez de
   inventárselo. Y lo que se ignora es «este árbol es un workspace **montado**» (tiene
   `WORKSPACE.json`), que no cambia según quién pregunte. Seis tests en
   `tests/cerrable-casa.test.mjs`; cinco de los seis fallan con el código anterior.

   ⚠ **Y la lección general, que es la que se repite:** todo script que se copie con el workspace
   y hable del **conjunto** de la máquina tiene este fallo latente. `dirname(COORD)` es «dónde
   estoy», nunca «dónde está casa».

6. **La lista de trabajos se DECLARA, y por eso hay que mantenerla.** `TRABAJOS` casa nombres de
   script, y sólo tenía los de la flota y el benchmark. Medido el 2026-08-30: un `fv-train` llevaba
   **1 h 17 min** vivo —la forma documentada de entrenar, `foveal-vision/docs/entrenar.md`— y el
   veredicto decía **«nada de trabajo corriendo en esta máquina»**. Es el mismo agujero que se tapó
   por el otro lado el 2026-08-29, al revés: aquello no tenía proceso propio, y esto lo tenía con un
   nombre que nadie había apuntado. **Cada entrada nueva de `foveal-vision/pyproject.toml` que pueda
   tardar va a esa lista.**
   ⚠ Y el **servicio** (`fv-api`, `web_app.py`) **no** entra: está vivo desde que arranca la máquina,
   así que contarlo sería un 🔴 permanente — el aviso que sale siempre y se deja de leer. Lo que corre
   *dentro* de él se pregunta aparte.

   ⚠⚠ **Y «ya está cubierto» hay que COMPROBARLO, no deducirlo del nombre.** Medido el
   2026-09-17: el banco de kernels de `experimentos-cnn` entrena de verdad —~9 min por kernel,
   ~1 h la calibración— y `TRABAJOS` **no lo veía**, pese a tener `entrenar_local\.py`, que es
   justo lo que ese banco ejecuta. El motivo es que lo ejecuta **importándolo en proceso**
   (`banco-k/nn/calibrar.py:54`, `from entrenar_local import correr`), así que ese nombre no
   aparece en ninguna línea de comando: la real es `python -u nn/evaluar_kernel.py --kernel …`
   (`nn/lanzar.sh:114`). **Un `import` no se ve desde `ps`.** Se comprobó pasando la línea real
   por el propio patrón, que es lo que había que hacer antes de darlo por cubierto — y por eso
   entraron `evaluar_kernel\.py` y `calibrar\.py`, **los dos**, con un test cada uno: cubrir
   un nombre no cubre al otro, que es exactamente el error que dejó el agujero abierto.
   Dos tests en `tests/cerrable-procesos.test.mjs`; **los dos fallan con el patrón anterior.**
   **La regla práctica: lo que se declara aquí es lo que se EJECUTA, no lo que se importa.**

7. **Se cuentan TRABAJOS, no procesos.** `desacoplar.sh` envuelve el comando en
   `sudo … systemd-run … sh -c '…'`, y cada envoltorio lleva la línea entera del hijo: casan los
   tres. Un solo entrenamiento salía como «3 proceso(s) vivo(s)», y un número que no cuadra con lo
   que hay se deja de creer. Se agrupa por (qué, en qué árbol) y **no** se descartan los envoltorios:
   entre que arranca el `sh -c` y que existe su hijo, el envoltorio es lo único que hay.

   ⚠ **Y la línea `--breve` dice QUÉ corre**, no sólo que corre algo. Es la que se pega al final de
   cada mensaje y la única que se lee desde el móvil; decía «1 trabajo(s) vivo(s)» a secas, así que
   el dueño veía un 🔴 sin poder contrastarlo — miró la cuenta de Vast, la encontró vacía, y
   concluyó que el freno estaba roto (2026-08-30). **Un freno que no se puede comprobar se acaba
   ignorando**, que es lo único que no puede pasarle a un freno. Por lo mismo, si lo pendiente de
   git está en **un solo** repo, se nombra.

   ⚠ **Y el freno no se cuenta a sí mismo.** Un shell cuya línea *menciona* un nombre de trabajo
   casa igual que el trabajo, así que preguntar desde la consola («¿está corriendo `fv-train`?»)
   sumaba un trabajo inventado y el veredicto pasaba de 1 a 2 vivos sin que la máquina cambiara.
   Se excluyen **por parentesco** (uno mismo y sus antepasados), no con una lista de palabras
   —`grep`, `pgrep`, `ps`…— que habría que ampliar cada vez: el trabajo de verdad **nunca** puede
   ser antepasado de quien pregunta.

   Seis tests en `tests/cerrable-procesos.test.mjs`; cuatro de los seis fallan con el código
   anterior (los otros dos fijan lo que ya funcionaba: que el servicio no cuente, y que lo de otra
   máquina no cuente).

### ✅ RESUELTO el 2026-10-01: el freno no veía los droplets de DO que se lanzan desde aquí

**Visto con un droplet facturando.** Con `prueba-almacen` vivo (lanzado desde este dev para
probar el almacén, punto 0 de «LO PRIMERO»), `cerrable.mjs --breve` dijo **«🟢 CERRABLE —
nada alquilado, nada corriendo»** (~16:22 UTC, corrido por el agente `revisor`). No era mala
suerte, era estructural: el script **no mencionaba DigitalOcean en ninguna línea**. Destruir
el dev en ese momento habría dejado el hijo vivo —con el llavero entero dentro— hasta que
alguien corriera `apagar-do`.

Ahora sale así: `🔴 NO CERRAR — 1 droplet(s) DO suelto(s): prueba-almacen (0.0357 $/h)`, y el
informe largo da el `destroy <nombre> --yes` de cada uno. **Las cinco decisiones que hay que
respetar si se toca**, las cinco del agente `arquitecto` antes de escribir una línea:

1. **Se pregunta al lanzador, no a la API**: `do_droplet.py list --json`, hechos crudos (id,
   nombre, estado, tags, precio, fecha). Es el contrato entre los dos repos: lo fija
   `tests/test_atendida.py` allí y `tests/cerrable-droplets.test.mjs` aquí.
2. **Cuenta TODO, y sólo exime un DATO, nunca un nombre** (R16): esta máquina por su **id**
   (`/metadata/v1/id`; `CERRABLE_DROPLET_ID` en los tests), el tag `control` (el mini) y el
   tag **`atendida`**, que pone `launch` cuando la máquina corre **de verdad** un servicio
   que declara `"atiende": true` (los dos bots). ⚠ **No se deduce del tipo**: `prueba-almacen`
   era `--type dev --service ''`, o sea un dev SIN bot — eximirlo por tipo era el falso verde
   otra vez. Sin la exención, el `/use cerrable` del mini diría 🔴 **siempre** por el dev.
3. **Un droplet apagado cuenta** —DigitalOcean lo factura igual— y **un precio que falta no es
   cero**: sale `+?`, no un `0.0000` que parezca gratis.
4. **No contesta = `NO SÉ`**, como Vast. Y antes de nada se pregunta **qué nubes hay**
   (`estado_nubes.py --nubes`, la lista única del lanzador): una nube que este freno no sabe
   mirar es **duda**, no silencio. El fallo de hoy fue justo ése, por la nube que faltaba.
5. **La pista apaga por NOMBRE, nunca por tag**: `ephemeral` lo lleva también el propio dev,
   y `apagar-do` / `destroy --tag ephemeral` se lo llevaría por delante.

⚠ **Los droplets que nacieron antes no traen `atendida`**: el dev y el mini vivos el
2026-10-01 se etiquetaron a mano ese día (`POST /v2/tags/atendida/resources`), y a partir
de ahí lo pone `launch`. Si un `/use cerrable` desde el mini nombra un dev como suelto, es
uno nacido sin el tag: `tags` en `lanzar list --json` lo dice.

Diez tests en `tests/cerrable-droplets.test.mjs`; **ocho fallan con el freno anterior**
(medido). Y los tests que montan un lanzador de pega (`cerrable-procesos`, `cerrable-webapp`)
llevan ahora su `do_droplet.py` y su `estado_nubes.py`: sin ellos el freno dice `NO SÉ`, que
es exactamente lo que tiene que decir.

### ⏳ PENDIENTE (desbloqueado el 2026-09-02): reparar los prefijos del freno

**Medido en vivo, con 11 máquinas facturando.** El freno pasó de `13 máquinas Vast
(0.8126 $/h)` a **`ok Vast: nada de esta máquina (11 instancia(s) de otro server, no
cuentan)`** sin que la flota cambiara. Lo que cambió fue que **se automontó `~/ws/tema-2`**,
y su `WORKSPACE.json` trae `prefijo: "t2-"`.

`cerrable.mjs:173` cae en la rama segura *«sin ningún prefijo conocido, cuentan todas»* — y
en cuanto existe **uno solo**, pasa a filtrar. La flota se había lanzado con `--prefijo dr-`
desde una sesión sin workspace, así que dejó de casar. **El dato que falta no es un fichero:
es el prefijo con el que se alquiló**, que es un argumento libre de `estudio_flota.py` y por
tanto un hecho del **proceso** — deducirlo del disco es el antipatrón de la **R4** que la
propia cabecera del script cita.

⚠⚠ **Y la salida obvia —dar `WORKSPACE.json` a `~/src`— EMPEORA el fallo**, cosa que sólo se
ve midiéndola: hoy la falta de identidad mete un `NO SÉ` que **impide el verde**; con
identidad y un prefijo que no case, el veredicto sería **🟢 CERRABLE con la flota
facturando**. Hoy falla ruidosamente; así fallaría en silencio.

Las dos propuestas —los prefijos salen de los **procesos vivos**, y una instancia que nadie
reclama es una **duda** y no «de otro server»—, los tres escenarios medidos, la regresión que
arrastra (`IGNORA_AL_MONTAR` silenciaría `data/fuentes.json` en casa) y los cinco tests que
pide, en **[`docs/freno-prefijos-2026-09-01.md`](docs/freno-prefijos-2026-09-01.md)**.

**Qué falta, concretamente** (§4 del documento): **P1** — los prefijos salen del `--prefijo`
de los `estudio_flota.py` **vivos**, no de los `WORKSPACE.json`; y **P2** — una instancia que no
casa con ningún prefijo conocido **y que nadie reclama** pasa a `NO SÉ`, en vez de a `limpio`
como «de otro server», que es una pertenencia que el script no ha comprobado. Van con los cinco
tests del §5, **tres de los cuales fallan con el código de hoy**.

⚠ **Se implementa con la cuenta de Vast VACÍA**, porque tocar el freno con una flota viva pone
el error justo sobre lo único que vigila el gasto. **Esa condición se cumple desde el 2026-09-02
01:57 UTC**, cuando la flota de `do-v` + strides destruyó sus 23 instancias — o sea que **ya se
puede hacer**. Compruébalo otra vez antes de empezar, que entre escribir esto y leerlo cabe otra
flota:

```bash
cd ~/src/digital-ocean-dropplet-auto-launching && python3 scripts/vast_instance.py list
```

⚠ **El ejecutor lo llama con `--exit0`** porque el coordinador lee cualquier código ≠ 0 como
«el ejecutor falló» y entonces no corre los encargados: la respuesta no llegaría a Telegram.
El veredicto va en el **texto**, que es donde se lee. Fuera de Telegram el código de salida
(0 cerrable · 1 no cerrar · 2 no sé) sigue sirviendo para encadenar.

## Todo barrido o estudio que termine deja su reporte en el repo CENTRAL

**Regla, y no es opcional: cuando un barrido o un estudio termina, el encargo no está
cerrado hasta que su reporte está escrito y commiteado.** Va en el mismo commit o en el
siguiente, el mismo día — la regla de arriba (`cambio terminado → commit → push`) se
aplica entera.

⚠ **Desde el 2026-08-29 el reporte NO va en este repo.** Va en
[`estudios-redes-neuronales`](https://github.com/stalinbeltran/estudios-redes-neuronales), sea cual sea el repo desde el que se lanzó el trabajo,
el que produjo el dato o el que originó la petición. Este repo es **el transporte**:
dispara los estudios, no los produce — guardar aquí sus reportes era el incumplimiento de
la R7 que el propio análisis de arquitectura señaló. Y 4 de los 21 reportes no eran de
ningún repo en concreto.

```
estudios-redes-neuronales/reportes/<tipo>/<año>/<mes>/<fecha>-<nombre-del-estudio>.md
   └─ p. ej. reportes/estudios/2026/08-agosto/2026-08-25-bs-alto-tanteo.md
```

**El tipo se elige con dos preguntas mecánicas**, no por gusto: *¿se corrió algo (hay reloj
y factura)?* y *¿cuál es el sujeto medido?* — `estudios` si es **la red**,
`infraestructura` si es **la máquina o la cadena**, `sintesis` si **no se midió nada** y se
relee lo ya pagado, `arquitectura` si el sujeto es **el sistema de repos y procesos**.
⚠ **Quién lanza no clasifica**: el `#1` lo lanzó un script de `foveal-vision` y es
`infraestructura`, porque mide s/época por vCPU.

Y **se añade su fila al final de la tabla de [`reportes/README.md`](https://github.com/stalinbeltran/estudios-redes-neuronales/blob/main/reportes/README.md)**,
sin tocar las anteriores. La tabla va en orden cronológico y es de sólo-añadir: reescribir
filas viejas es perder el histórico que la hace útil. El **estado** de cada parámetro va en
otro fichero, [`ESTADO.md`](https://github.com/stalinbeltran/estudios-redes-neuronales/blob/main/ESTADO.md), que **sí** se reescribe: son historial y estado,
y estaban mezclados en un solo README hasta la centralización.

Dónde y cómo, con el detalle completo, en [`reportes/README.md` del repo central](https://github.com/stalinbeltran/estudios-redes-neuronales/blob/main/reportes/README.md).

### Qué lleva siempre, y por qué estos campos y no otros

**Inicio y fin (UTC), instancias alquiladas, coste real.** No son adorno: son las cuatro
columnas que no se pueden reconstruir después. Y si un dato no existe, **se escribe que no
existe** — un hueco se lee como cero, y «no registrado» se lee como lo que es.

Medido al escribir los ocho primeros reportes (2026-08-25): de las ocho corridas, la de
`bench_fleet.py` sobre droplets de DO **no dejó ni coste ni hora de fin** porque su reporte
no guarda ninguno de los dos, y el barrido de Vast de `foveal-cpu` sólo permite dar un
**suelo** de coste, porque las máquinas que fallan antes de medir no dejan JSON. Las dos
son irrecuperables. Las seis corridas de `estudio_flota.py` sí traen todo, porque su
`flota.json` guarda `cuando`, `reloj_min`, `usd` y `maquinas_alquiladas`.

⚠ **«Instancias» son las ALQUILADAS, no las que trabajaron.** Sumar sólo los lotes que
terminaron da un número más bonito y más bajo que la factura. `flota.json` ya distingue las
dos cosas (`maquinas` contra `maquinas_alquiladas`); el reporte también tiene que hacerlo.

⚠ **Y las horas del log son mejores que las derivadas.** `cuando − reloj_min` da el inicio
con un error de ±3 s (comprobado el 2026-08-25 contra las cuatro corridas que sí dejaron log
en `/tmp`), así que sirve — pero si el log existe, se lee del log y no se deriva. **`/tmp` no
sobrevive a rehacer la máquina**: lo que haya que conservar de un log, va al reporte.

### El reporte resume y enlaza; NO copia el veredicto

El dato vive donde lo dejó quien lo produjo (`sweeps/*/flota.json`, `results/*/`) y el
**veredicto** de un estudio vive en el documento de plan que escribió su criterio *antes* de
mirar. Es la regla de siempre aquí: una cosa que cruza repos se escribe donde se dispara y
desde el otro se enlaza, nunca se copia, que es como nacen las dos mitades desfasadas. Un
reporte contesta *qué se corrió, cuándo, con cuántas máquinas, qué costó y qué salió*, y
para el resto apunta.

Y lleva un apartado de **«lo que quedó pendiente»**, que es la parte que más se pierde: un
barrido incompleto que no dice qué le falta es indistinguible de uno terminado.

## Todo reconocimiento mide su resistencia a los DESPLAZAMIENTOS (regla del dueño, 2026-10-09)

**Al medir cualquier reconocimiento** —un dígito, una feature, un objeto; en `experimentos-cnn`, en `foveal-vision` o
donde sea— se mide también **la curva de su métrica contra la entrada movida d px** (d = −k…+k, horizontal y vertical
por separado, cada signo aparte), **para el objeto entero y para cada feature individual**, más el % que cambia de
lectura respecto de d = 0. Medido ese día: un compositor de dígitos con 0,958 de acierto baja a 0,84–0,87 moviendo la
entrada 2 px, y falla un 5 nítido cuyo gemelo de entrenamiento está 1 px más abajo.

La regla completa (los siete puntos, la trampa de `np.roll`, el recorte de los dígitos de UCI y por qué una curva plana
es un resultado) vive donde se dispara:
[`experimentos-cnn/CLAUDE.md` § «la resistencia a los DESPLAZAMIENTOS se mide SIEMPRE»](https://github.com/stalinbeltran/experimentos-cnn/blob/main/CLAUDE.md).
Allí `comprobar.py` la exige en el `REGLAS.md` de todo experimento creado desde ese día.

## Quién revisa cada petición: el triage OBLIGA, los agentes JUZGAN

Las reglas de aquí abajo están escritas y aun así se rompen, porque una regla escrita compite con
otras 1.400 líneas. Por eso hay dos capas, y la distinción entre ellas es todo el diseño
([`docs/agentes.md`](docs/agentes.md)):

- **`scripts/triage.mjs`** corre en el hook `UserPromptSubmit` de `.claude/settings.json`, o sea
  **en cada mensaje y lo dispara el harness, no el modelo**. Clasifica la petición —gasto ·
  destructivo · estructura · implementación— y dice **a qué agente hay que pasarla**. No razona:
  casa patrones. Pone la **obligación**.
- **Los agentes de `.claude/agents/`** ponen el **juicio**: `revisor` (¿esta petición se sostiene?
  ¿contradice algo ya medido?), `arquitecto` (¿dónde va y cómo se conecta?, aplicando las 19
  reglas) y `verificador` (¿es verdad lo que voy a decir que hice?).

⚠ **Una consulta normal no dispara nada, y es deliberado**: un aviso que sale siempre se deja de
leer en una semana (patrón B). Lo que pasa por revisión es cada petición que **puede hacer daño**,
no cada petición.

⚠ **El hook obliga pero no impide.** `UserPromptSubmit` inyecta contexto; el que puede **negar** una
llamada concreta es `PreToolUse`, y **no está puesto**. Está escrito en `docs/agentes.md` § «Lo que
este diseño NO puede hacer» para que no se dé por hecho un freno que no existe.

⚠ **Y por eso una sesión puede llegar con los subagentes apagados sin estar saltándose el triage.**
Los tres agentes declaran `tools: Read, Grep, Glob, Bash` y los tres dicen en su prompt que trabajan
en sólo lectura — o sea que **el límite es una petición, no un límite**, y en esta máquina `Bash`
alquila máquinas, destruye droplets, mata procesos de otro workspace y empuja a `main`. Llamarlos es
**delegarles esa capacidad**, y esa es una decisión del usuario. Lo que **no** vale es saltarse la
comprobación en silencio: se hace a mano el guion del `verificador` (correr la suite, ejecutar los
comandos que la documentación promete, separar VERIFICADO de NO VERIFICADO) y **se dice que se hizo
así y qué se pierde con ello**. El detalle, las dos formas de quitar la razón y el choque con una
instrucción de sesión, en [`docs/agentes.md`](docs/agentes.md) § «Llamar a un agente es DELEGARLE la
capacidad».

## Cómo se DISEÑA aquí: las 19 reglas, y se entra por el disparador

Antes de proponer una estructura nueva —un repo, un módulo, una interfaz entre dos piezas, o
dónde se guarda algo que el sistema produce— **se leen las reglas que apliquen** de
[`docs/reglas-de-diseno.md`](docs/reglas-de-diseno.md). No se lee entero: su § 0 es una tabla
que va de la **acción que estás a punto de hacer** a las reglas que la gobiernan.

Salen del [análisis de arquitectura del 2026-08-28](https://github.com/stalinbeltran/estudios-redes-neuronales/blob/main/reportes/arquitectura/2026/08-agosto/2026-08-28-analisis-arquitectura.md),
que revisó los cinco repos como un solo sistema. Cada regla trae **cómo se comprueba**, y la mitad
están ilustradas con algo que este proyecto **incumple hoy** —el grafo cíclico de repos, `scripts/`
adelantando a `src/`, los reportes en el repo del transporte, cero CI— porque una regla que sólo se
ilustra con aciertos no se distingue de un eslogan.

⚠ **Si una regla choca con lo que ibas a hacer, dilo y explica el choque**; no la rompas en
silencio ni la des por inaplicable sin decirlo. Si el usuario confirma, se hace como pide y **la
excepción se anota con su motivo** donde se aplique. Y el documento **crece con cada fallo**, como
un preflight: una decisión de estructura que salga mal deja allí su regla en el mismo commit que
el arreglo.

## Cómo se escribe aquí (y por qué estas seis reglas y no otras)

Las **cinco primeras** salen de repasar los commits de agosto de 2026 en este repo y
en el del lanzador: cada una es una vuelta que se dio **más de una vez**, con lo que
costó anotado. El repaso entero está en
[`docs/revision-2026-08-22.md`](docs/revision-2026-08-22.md); aquí queda sólo lo que
hay que respetar al escribir. La **sexta** no viene de ahí: la pidió el dueño el
2026-09-08, y su procedencia va escrita en ella.

1. **«Sobrevive» siempre lleva complemento.** Nunca escribas que algo sobrevive sin
   decir **a qué** y **por qué mecanismo**. «`setsid` le da grupo propio y sobrevive»
   era verdad —al tree-kill del runner— y se leyó como garantía general; contra
   `systemctl restart` no sobrevive, porque el cgroup se hereda. Costó seis commits
   en seis días y un aviso que no llegó nunca (2026-08-19). Si no sabes a qué **no**
   sobrevive, escribe «no comprobado contra X».

2. **Todo número lleva su procedencia**: medido (con fecha y el comando) o estimado
   (marcado como tal). Un número sin procedencia se lee siempre como medido. Vale
   igual para lo que se afirme de una API ajena: `medido 2026-08-20 con: …` o
   `leído del OpenAPI, NO comprobado`. Escribir de memoria es deuda que se descubre
   tarde (el OpenAPI de Vast documenta campos que no devuelve, y la primera versión
   imprimía «0 modelos» sin fallar: silencioso y creíble).

3. **Todo cerrojo o marcador en disco lleva su regla de caducidad escrita al lado.**
   El proceso que lo puso puede morir por SIGKILL sin correr su `cleanup`: un
   `existsSync` a secas convierte un fallo de una tarde en una función muerta en
   silencio para siempre (pasó con `.resume.lock`). Sin dueño vivo, no hay cerrojo.
   Y entre un fallo ruidoso y uno silencioso, siempre el ruidoso.

4. **Terminado = el comando existe Y se puede invocar desde Telegram.** Si un
   comando nuevo puede **empezar o parar un gasto**, su ejecutor va en el **mismo
   commit**: el freno nunca llega después del acelerador. El 2026-08-20 hubo 1 h 08
   min con capacidad de alquilar máquinas por segundo y sin forma de apagarlas desde
   el móvil, que es desde donde se opera cuando no hay portátil delante.

5. **Un preflight comprueba estado utilizable, no presencia**, y **crece con cada
   fallo**: cada vez que algo se descubra a mitad, la comprobación se añade a
   `bench-preflight.mjs` en el mismo commit que el arreglo. «El repo está» ≠ «el repo
   puede correr» — faltaban los venvs, y eso se supo media hora después de escribir
   el preflight.

6. **Un comando se enseña con una SESIÓN de ejemplo, no con una tabla de comandos.**
   La tabla dice **qué existe**; la sesión dice **en qué orden**, **qué se ve entre
   paso y paso** y **cómo sabes que va bien**. Lo que se olvida documentar nunca es el
   nombre del comando: es la **secuencia** y el **estado intermedio**.

   Se escribe como un diálogo, en orden, con la salida pegada a lo que se teclea:

   ```
   tú → /use latido
   bot ← Sesión abierta con "latido". Escribe `ver`, `seco …` o `cada …`.

   tú → seco 30m x8 revisa el barrido y sigue con lo que falte
   bot ← 🧪 SECO — no he llamado a claude ni he arrancado nada.
         Disparos: 14:12 · 14:42 · 15:12 · …
         Para arrancarlo de verdad, repite el mensaje con `cada` en vez de `seco`.

     (14:12) bot ← 🔁 latido 1/8 → <la respuesta de claude>

   tú → off
   bot ← ⏹️ Latido cortado en la vuelta 2 de 8. No escribirá más.
   ```

   **Lo que cuesta no tenerlo, medido aquí.** La verificación de `/ws` del 2026-08-28
   está escrita como ocho pasos sueltos: se **saltó el paso 3** (atar el tema) y
   entonces el 4 se leyó como **roto** cuando funcionaba — está anotado más arriba,
   § «Las dos trampas de la verificación». Con la salida de cada turno a la vista, un
   paso que falta se nota solo, porque el turno siguiente no empieza como debería.

   ⚠ **Una sesión inventada envejece PEOR que una tabla**, porque parece una
   transcripción y se lee como medida. Si el diálogo no se ha ejecutado, **se marca**
   (`ejemplo, NO ejecutado`): es la regla 2 aplicada a la salida en vez de a los
   números. El diálogo de arriba es exactamente eso — el ejecutor `latido` **no
   existe todavía**, y se escribió para acordar la interfaz antes de implementarla.

   No sustituye a la tabla: la tabla es para **buscar** cuando ya sabes, la sesión es
   para **aprender** la primera vez. La que falta casi siempre es la segunda.

⚠⚠ **Regla del dueño (2026-10-07): cuando pida imágenes, reportes o cualquier fichero, se le da el LINK COMPLETO**
(`https://github.com/<dueño>/<repo>/blob/<hash>/<ruta>`), listo para abrir en el navegador del móvil. No una ruta del
disco ni un nombre suelto: desde el móvil no se pueden abrir. Para eso el fichero tiene que estar **commiteado y
empujado** antes de dar el link (un link a algo sin empujar da 404). Si el repo es privado, decirlo junto al link.

⚠⚠ **Y las IMÁGENES van SIEMPRE en RAW** (el dueño, 2026-10-15: *«siempre pasarme las imágenes raw, la página de GitHub
da problemas»*): `https://raw.githubusercontent.com/<dueño>/<repo>/<hash>/<ruta>.png`, no `…/blob/…`. El visor de
GitHub le falla desde el móvil (ya lo había anotado `experimentos-cnn` para sus figuras el 2026-10-11; vale para todo
repo). El `.md` sigue yendo por `blob`, que es lo que lo renderiza. Si el repo es privado, el raw pide sesión: decirlo.

⚠ **Propuesta del dueño (2026-10-03), anotada y AÚN NO aplicada: en la documentación, mejor la URL
del fichero que el número de commit.** Un `82d89fa` sólo se puede seguir con el repo clonado y se
rompe si algún día se reescribe la historia —que es justo lo que §2 de
[`almacen-contenido-y-objetos-2026-10-03.md`](https://github.com/stalinbeltran/digital-ocean-dropplet-auto-launching/blob/main/docs/almacen-contenido-y-objetos-2026-10-03.md)
pone sobre la mesa para el repo de datos—; una URL se abre desde el móvil. Si se adopta, que sea un
**permalink** (la URL con el hash dentro, `…/blob/<hash>/ruta`), no `…/blob/main/…`: la segunda
cambia de contenido cuando cambia el fichero.

Y dos sobre **dónde** se escribe, porque documentar no basta si no llega:

- Una lección que **cruza repos** se escribe en el repo donde se **dispara** (el que
  tiene el comando) y desde el otro se **enlaza**; nunca se copia, que es como nacen
  las dos mitades desfasadas. «El token deja crear droplets, pero no entrar en ellos»
  se escribió aquí el 19 de agosto y se volvió a aprender en el lanzador el 20.
- Una trampa se indexa por **la acción que la dispara**, no por su primera víctima.
  «Nos pasó con `DO_TOKEN`» se lee como historia y se lee una vez; «al añadir un token
  nuevo hay que mandarlo a sus **dos** destinos» se lee cada vez que toca hacerlo.
  Escrita como historia, volvió a morder con el token de Vast.

## ✅ VERIFICADO el 2026-08-28: `/ws` funciona en una máquina limpia

**El motivo por el que se destruyó el server anterior queda cerrado.** Se corrieron los ocho pasos de
[`docs/verificar-ws-2026-08-28.md`](docs/verificar-ws-2026-08-28.md) sobre este server —nacido a las
18:07 UTC con `2b5b059` y **sin `~/ws`**, que es como nace un dev— y salieron los ocho.

Lo que de verdad se buscaba es el paso 4: con el tema atado a `~/ws/prueba`, el ejecutor corrió **en
la copia** —los cinco repos en rama `prueba`, no `main`, y el `fuentes.json` del workspace—. El
re-enraizado funciona a través del bot real, no sólo del arnés.

Y dos cosas que la lista no pedía y ahora están medidas:

- **Dos temas del mismo bot en dos árboles a la vez.** El tema principal (sin atar) corrió en
  `~/src` mientras el tema 2 corría en `~/ws/prueba`. Es justo lo que un solo coordinador no podía
  hacer antes, y con un tema solo no se ve.
- **La decisión 4, en vivo:** desde el tema atado, `echo $DATA_DIR` dio
  `/home/deploy/src/telegram-coordinator/data`. El estado por tema **no** se muda con el workspace,
  así que atar un tema no le borra el `cd` ni la conversación.

⚠ **Y el freno (paso 6) nombró el trabajo del otro workspace**, que es lo que cuesta dinero si falla:
`foveal-vision [prueba]: 1 fichero(s) sin commitear`.

### Lo que hay que saber la próxima vez que se monte un workspace

- ⚠ **«Se perdería» se decide contra TODOS los remotos, no contra `origin/<rama>`** — desde el
  2026-09-02, que es cuando dejó de mentir. `git-pendiente.mjs` preguntaba de dos formas
  distintas: `--not --remotes` si la rama remota no existía, y `origin/<rama>..<rama>` si sí. Esa
  asimetría es un falso positivo: contra una rama remota **vieja**, todo lo que `main` ha
  avanzado desde entonces se lee como trabajo en riesgo. Medido ese día con `~/ws/tema-2`, cuyas
  ramas remotas se habían quedado en agosto: el freno decía **«foveal-vision [tema-2]: 5
  commit(s) sin empujar»** con los cinco ya en `origin/main`, y **no había forma de bajar del
  🔴** — el aviso permanente que este script existe para no dar.
  **No es aflojar la regla**, que es la dirección cara: `--not --remotes` es una **prueba** de que
  el commit sobrevive a la máquina, no una excepción para una clase de ramas. Un commit que no
  esté en ningún remoto sigue avisando, esté su rama en el remoto o no. Tres tests en
  `tests/git-pendiente.test.mjs`; **dos de los tres fallan con el código anterior**.
- **Un workspace montado ya NO fija el `🔴 NO CERRAR`.** Esto fue verdad hasta el automontaje y
  dejó de serlo con él: `git-pendiente.mjs` no cuenta como pérdida una rama **sin commits propios**,
  y el `data/fuentes.json` que reescribe `--nuevo` se ignora **dentro** de un workspace (en el árbol
  del coordinador sigue avisando, `scripts/cerrable.mjs:156`). Medido el 2026-08-28 con `tema-2` y
  `tema-438` montados y la rama de éste empujada: `🟢 CERRABLE`, código 0. Lo que **sí** lo pone en
  rojo es trabajo de verdad —un fichero sin commitear, o commits propios sin empujar—, que es
  exactamente lo que se quiere.
- **El aviso del documento («si dice `/home/deploy/src`, el re-enraizado no funciona») sólo vale
  DESPUÉS de atar.** Sin `/ws <nombre>`, correr en el árbol del coordinador es lo correcto — y se
  parece exactamente a un fallo. Pasó en esta verificación: se saltó el paso 3 y el 4 se leyó como
  roto. `data/ws/` y el log del bot (`journalctl -u telegram-coordinator`) distinguen las dos cosas
  en un segundo: sin fichero de atadura, no hay nada que re-enraizar.

### ⚠ Hallazgo ABIERTO: un `--tomar` no sobrevive a cerrar y reabrir la sesión

`scripts/sesiones.mjs:119-131` conserva el traspaso explícito cuando la sesión se **reanuda**, y eso
funciona. Pero `--cerrar` **borra** el marcador, así que el `registrar` siguiente no tiene de quién
heredar y cae al workspace deducido del cwd, **en silencio**.

Reproducido el 2026-08-28 con una sesión de prueba:

| Secuencia | Resultado |
|---|---|
| `--registrar` sin cierre previo (reanudar) | `workspace=~/ws/prueba` · `tomado=true` ✅ |
| `--cerrar` y luego `--registrar` | `workspace=null` · `tomado=false` ❌ |

**Dónde muerde:** cualquier cierre limpio de la sesión, y en una sesión de Telegram —que es un
proceso `claude` por mensaje— eso puede ocurrir sin que nadie lo pida. Visto en vivo el 2026-08-28: el
marcador de esta sesión decía `prueba` a las 18:47 y a las 18:58 se había **recreado** con
`workspace: null` y un `desde` nuevo, o sea borrado y vuelto a crear.

⚠ **Lo que NO está establecido es cada cuánto pasa.** El traspaso sobrevivió de 18:31 a 18:47, o sea
varios mensajes, así que **no** es «uno por mensaje» y qué disparó ese `--cerrar` concreto no se
aisló. Lo reproducido es el mecanismo, no su frecuencia.

**Alcance:** sólo importa cuando el workspace tomado **no coincide** con el que se deduce del cwd, o
sea el caso «me mudé a mitad de sesión». Un tema atado con `/ws` no lo sufre: su ejecutor ya corre
dentro del workspace y la deducción acierta.

**Sin arreglar, a propósito.** La salida más limpia sería que `--cerrar` no borre cuando
`tomado: true` sino que marque el marcador como cerrado —el listado lo ignora, así que un cierre
limpio sigue liberando ya— y que `registrar` pueda recuperar la decisión explícita si vuelve la misma
sesión. Toca el mecanismo que evita que dos sesiones se pisen, así que pide su test (R17).

### Las dos trampas de la verificación, que siguen valiendo

⚠ **No verifiques con `shell` + `pwd`** si el tema ya tenía un `cd`: el `cd` guardado gana sobre el
workspace y parece que `/ws` no hizo nada. Medido el 2026-08-28.

⚠ **`/ws` sólo lista árboles que tengan `WORKSPACE.json`**, así que el del coordinador no sale si no
tiene identidad. No falta nada: está escrito así en `src/workspaces.ts:155`.

## ⚠ AUTOMONTAJE: 6 de 7 pasos verdes (2026-08-28). Falta sólo `/ws off`

**Implementado (`231d9ac`, tests en `4c33d72`) y verificado por Telegram el 2026-08-28.** El
ciclo entero está visto en vivo: los temas 2 y 438 escribieron su primer mensaje y montaron su
`~/ws/tema-N` en **6 s** cada uno, con prefijos `t2-`/`t438-`, los cinco repos en su rama y el
estado efímero borrado en la copia. El tema principal se quedó con el defecto **sin montar
nada**, y **el freno sigue en `🟢` con los dos workspaces montados** — que era el punto del
arreglo de `git-pendiente.mjs`. Tests **117/117** (eran 111 hasta que el fallo del freno
desde un workspace trajo los seis de `tests/cerrable-casa.test.mjs`).

Falta **sólo** el paso **6** (`/ws off` de mensaje a mensaje, cubierto por test pero no visto
por el bot), que es un mensaje y está escrito en el documento. El **4** se cerró el 2026-08-28 a
las 22:23: un `/use c` en el tema 438 corrió con `COORD_WS=/home/deploy/ws/tema-438` y el cwd ya
re-enraizado —o sea un ejecutor de verdad **en la copia**, y por el camino automático—, con
`DATA_DIR` todavía absoluto al árbol del coordinador.

⚠ **Y hay un hallazgo ABIERTO**: un montaje cortado a mitad deja el tema reintentando en cada
mensaje **sin poder funcionar nunca** (`--nuevo` dice «ya existe», `resolverWorkspace` dice «no
tiene WORKSPACE.json»). Salidas: `/ws off`, o `rm -rf ~/ws/tema-<id>`. Detalle y por qué no se
arregló todavía, en [`docs/verificar-auto-ws.md`](docs/verificar-auto-ws.md).

Desde ese commit, el
**primer mensaje de un tema decide en qué árbol trabaja**: el primer tema que escriba se queda
con `~/src` y no monta nada; los demás montan su `~/ws/tema-<id>` (~6 s) y quedan atados.

⚠ **Y por eso esto va antes que nada: el primer mensaje que llegue tras reiniciar el bot se
lleva el árbol del coordinador.** No hay configuración —se elige escribiendo ahí primero—, así
que **mándalo en el tema que quieras como principal**. Si se equivoca de tema: `/ws off` en el
que lo pilló.

La lista está en **[`docs/verificar-auto-ws.md`](docs/verificar-auto-ws.md)** y son siete pasos.
El que importa es el 5, que es el que cuesta dinero:

```bash
node scripts/cerrable.mjs     # con workspaces automáticos vacíos: tiene que salir 🟢
```

Porque el otro lado de este cambio es que **`cerrable` dejó de contar como pérdida una rama sin
commits propios** (`scripts/git-pendiente.mjs`). Sin eso, cada tema metía 6 líneas de alarma por
un árbol donde no se había hecho nada, y el veredicto que se lee desde el móvil se quedaba en 🔴
para siempre. **Pero aflojarlo de más es el fallo caro**, así que el paso 5 comprueba las dos
mitades: que un workspace vacío no avise, **y que uno con trabajo de verdad siga avisando**.

⚠ **El bot necesita reinicio para tener este código** (corre con `tsx`, sin build), y **no se
puede reiniciar desde un mensaje de Telegram**: el servicio es `KillMode=control-group` y el
`claude` que atiende el mensaje vive en ese cgroup, así que se mataría a sí mismo a media
respuesta. Hazlo desde otro tema con `shell`, o desde la máquina.

## ✅ HECHO el 2026-09-02: `do-v` corrido y CERRADO — y con él los strides de rama

**Ya no hay nada que lanzar aquí.** Se corrió el 2026-09-01 21:43 → 2026-09-02 01:57 UTC en una
sola flota junto a los tres tanteos de strides: **44 runs, 23 instancias alquiladas (11
entrenaron), 4 h 13 min, 1,8656 $ reales.**

**Veredicto de `do-v` ([reporte #20](https://github.com/stalinbeltran/estudios-redes-neuronales/blob/main/reportes/estudios/2026/09-septiembre/2026-09-02-dropout-completo.md)):
el vigente `dropout = 0,0` se queda, y esta vez CON capacidad de declarar.** 5 semillas dan 252
arreglos (`p` mínimo alcanzable 0,008) y **ninguno de los tres valores llega a `p` < 0,05** — el
más bajo es 0,151. ⚠ Y el punto **`0,05`**, que era la única razón de coste del estudio, resulta
ser **el peor de los cuatro** (0,9248 contra 0,9341 del vigente). **El eje `dropout` queda
CERRADO** y no hay nada que aplicar.

**Y los strides ([reporte #21](https://github.com/stalinbeltran/estudios-redes-neuronales/blob/main/reportes/estudios/2026/09-septiembre/2026-09-02-strides-rama-tanteo.md)):
el brazo DIAGONAL `s`=2 da el mejor f1 de los 24 runs** (0,9358 contra 0,9315) con el **31,7 %
de los parámetros** y 0,72× el reloj. ⚠ Es un **tanteo de 2 semillas: acota, NO declara** (`p`
mínimo 0,333). Lo siguiente sería `sd-v` con 5 semillas, y **nada se ha aplicado a la base
vigente**.

⚠ **Y un hallazgo que no se buscaba:** el brazo `s`=1 es la MISMA red en los tres recorridos —una
réplica técnica gratuita— y **la semilla 2 divergió en uno de los tres** (0,9319 contra 0,9326, y
otra época de parada). **No es la familia de CPU**: un E5-2670 v3 y un E5-2697 v4 coincidieron
entre sí. Contradice el *«idéntico bit a bit dentro de E5-26»* con el que se justifica `--cpu`, y
de paso da un suelo de ruido (**~0,0007**) mucho más útil que el SE de 2 semillas — que en `sd-t`
salió 0,0001, tan pequeño que deja fuera a cualquier punto.

⚠ **Y una limitación de la herramienta, para quien vuelva a lanzar así:** una flota con varios
`--sweep` escribe el coste **TOTAL** en el `flota.json` de cada recorrido, así que **el coste no se
puede atribuir por estudio**. Los reportes lo reparten por minutos-máquina y lo marcan como
derivado, en vez de dar un número que parezca medido.

<details>
<summary>El comando con el que se lanzó (para repetir el patrón: UNA flota, varios <code>--sweep</code>)</summary>

⚠ Se usó **`desacoplar-persistente.sh`**, no el `desacoplar.sh` del bloque de abajo: esto alquila
máquinas, y la regla de este mismo fichero dice que para eso va el persistente. **Funcionó**: el
proceso de Claude Code salió a mitad y la flota siguió (PPID 1, 0 reinicios, `Result=success`).

```bash
cd ~/src/foveal-vision
COORD_HOME="$HOME/src/telegram-coordinator" \
"$HOME/src/telegram-coordinator/scripts/desacoplar-persistente.sh" flota-strides-dropout \
  sh -c 'set -a
[ -f "$HOME/src/telegram-coordinator/.env" ] && . "$HOME/src/telegram-coordinator/.env"
[ -f "$HOME/.config/dev-secrets.env" ] && . "$HOME/.config/dev-secrets.env"
set +a
.venv/bin/python scripts/estudio_flota.py \
    --sweep do-v --sweep sc-t --sweep sp-t --sweep sd-t \
    --cpu E5-26 --sin-cpu v2 --criba 2 --git --horas-max 6 --prefijo dr- --yes
node "$HOME/src/telegram-coordinator/scripts/notify.mjs" "flota terminada" || true'
```
</details>

Va aquí y no en la memoria de Claude a propósito: `~/.claude/` se destruye con la máquina, así que
una nota allí no sobrevive justo al evento que tiene que sobrevivir. **Lo que no está empujado, no
existe.**

⚠ **Lo estimado contra lo real, que es lo que sirve para la próxima:** se estimó `do-v` en
**≈1,1 $ y ~3,5 h**; los cuatro recorridos juntos salieron por **1,8656 $ y 4 h 13 min**, dentro
de la horquilla de `estudio_flota.py --estimar` en coste (1,43–2,05 $) pero **casi al doble en
reloj** (estimaba 2,2 h). El reloj lo estira el lote más lento, no la media.

### Los valores del tanteo `do-t`, ya medidos — **no hay que repetirlos**

Corrido el 2026-08-28 01:30→04:51 UTC, 8/8 runs, 5 máquinas, **0,3626 $**, dataset
`dirty1000-80px-16px-r20260827`, base `ws16-p2-d2-L4`. Detalle en el reporte
[#17](https://github.com/stalinbeltran/estudios-redes-neuronales/blob/main/reportes/estudios/2026/08-agosto/2026-08-28-dropout-tanteo.md) y el criterio en
[`foveal-vision/docs/plan-dropout-2026-08-28.md`](https://github.com/stalinbeltran/foveal-vision/blob/main/docs/plan-dropout-2026-08-28.md).

| `dropout` | f1 (media) | épocas | **brecha val/train** |
|---:|---:|---:|---:|
| **0,0** *(vigente, gana)* | **0,9315** | 47 · 54 | **+29,5 %** |
| 0,25 | 0,9282 | 46 · 59 | −4,4 % |
| 0,5 | 0,9274 | 73 · 82 | −15,7 % |
| **0,1** *(el peor)* | **0,9129** | 34 · 35 | −2,6 % |

**Lo que hay que llevarse de aquí, que no es el ranking:**

1. **La brecha val/train de +28 % que motivaba todo esto queda CONFIRMADA** de forma independiente
   sobre un dataset nuevo: **+29,5 %** con `dropout` = 0,0. La premisa era buena.
2. **`dropout` cierra esa brecha ENTERA ya con 0,1** (+29,5 % → −2,6 %) y con 0,5 la invierte.
   Regulariza exactamente como se diseñó. **Y el f1 baja igual, en los tres valores.** O sea: el
   sobreajuste **no era el cuello de botella**; `patience` ya lo estaba recogiendo. Es el desenlace
   que el plan escribió **antes** de mirar.
3. **El `train_loss` casi se dobla** (0,0793 → 0,1480 con 0,1): la red no redistribuye capacidad,
   **la pierde**. Con 167.852 parámetros sobre este dato no sobra red, falta.
4. Con `weight_decay` (#14), **los dos mandos de regularización quedan cerrados** — y ahora con un
   mecanismo medido detrás en vez de una conjetura.
5. ⚠ **`patience` = 10 NO es neutral en este eje** (34 a 82 épocas, factor 2,4): `dropout` mete
   ruido, la `val_loss` mejora a tirones y una `patience` fija corta antes. Parte de lo medido es
   eso, y es la explicación más plausible de que el eje **no sea monótono**. Es un estudio propio
   (`dropout` × `patience`) y **no se ha hecho**.

⚠ **Y `do-v` NO es repetir el tanteo.** Aporta el punto **`0,05`**, que nadie ha mirado y es donde
podría quedar una ganancia, y **5 semillas**, que bajan el `p` mínimo alcanzable de 0,333 a
**0,0079** — lo que convierte «el vigente gana» en una declaración al 5 % en vez de una impresión.
El rango `{0 · 0,05 · 0,1 · 0,2}` **no se elige ahora**: lo fijó la tabla que el plan escribió
antes de mirar, y vive en `TABLA_PICO` dentro de `foveal-vision/scripts/estudio_dropout.py`.

### 🔒 Los pesos de una nn SOLO se guardan si el dueño lo ordena (2026-08-31)

**Regla suya, y aplica a cualquier entrenamiento que se lance desde aquí.** Los pesos de un run
**no se conservan por defecto**, y **sólo las redes aprobadas** puede usarlas la web app de
`foveal-vision` para inferir. **Hoy la lista es una: `demo-fov16-optimo`** (`best.pt` + `last.pt`).
Las demás se añaden **cuando él lo ordene** — «guarda esta nn para inferencia», «guarda sus
pesos»—, nunca por iniciativa propia ni porque hayan salido bien.

- La lista es un **dato**: `inferencia.json` en la raíz de `foveal-vision-data`.
- ⚠ Un `.pt` que esté en disco pero no en la lista **no se usa**: servirlo haría inferir con una
  red que nadie eligió.
- **Mientras se entrena** los pesos aterrizan en una **antesala** del server dev
  (`foveal-vision/data/inferencia/<run>/`, **fuera de git**), por
  `PUT /api/inference/staging/<run>/<best|last>.pt`. **Al terminar**,
  `POST /api/inference/staging/<run>/promote` los copia al repo de datos **y aprueba** — copiar y
  aprobar son una sola decisión. No commitea: devuelve el comando, y **el push es parte del
  encargo**.
- **Por qué**: 862 runs × 2,7 MB = ~2,3 GB en un repo de 49 MB *(medido 2026-08-31)*, y git guarda
  **todas** las versiones commiteadas. Y la otra cara también está medida: no guardar **ninguno**
  costó `fov-optimo-p20` entero.

El detalle vive donde se dispara:
[`foveal-vision/docs/inferencia.md`](https://github.com/stalinbeltran/foveal-vision/blob/main/docs/inferencia.md).

### Y en la cola, sin prioridad asignada: `ei-t`, el tanteo de `edge_inputs`

**Añadido el 2026-08-31.** No reordena nada de lo de arriba: `do-v` sigue siendo lo primero.
Se anota aquí porque el mecanismo ya está en `main` de `foveal-vision` y **el plan con su
criterio escrito antes de mirar** vive donde se dispara,
[`foveal-vision/docs/plan-edge-inputs-2026-08-31.md`](https://github.com/stalinbeltran/foveal-vision/blob/main/docs/plan-edge-inputs-2026-08-31.md).

`edge_inputs` le dice a la **cabeza** de la red si la imagen se acaba por cada lado —4
escalares que **no pasan por las convoluciones**—, porque `pad_mode: edge` replica el borde y
eso hace un párrafo *pegado* al borde indistinguible de uno *cortado*. Tanteo de **6 runs,
≈0,4 $ y ~2,5 h estimados**. ⚠ **No se ha medido nada**: que exista y entrene no es que mejore.

### ✅ CORRIDOS el 2026-09-02: `sc-t`/`sp-t`/`sd-t`, los strides de rama

**Resultado y qué queda, arriba** (§ «HECHO el 2026-09-02») y en el
[reporte #21](https://github.com/stalinbeltran/estudios-redes-neuronales/blob/main/reportes/estudios/2026/09-septiembre/2026-09-02-strides-rama-tanteo.md).
Lo de abajo es **por qué se diseñaron así**, que sigue valiendo para leer los números y para
`sd-v` si se corre.

<details>
<summary>El plan original (los tres recorridos, sus supuestos y lo medido sin gastar)</summary>


**Añadido el 2026-09-01, a petición del dueño**, que observó que el número de features que
llegan a la cabeza es desproporcionado. Lo es: *medido el 2026-09-01*, la base vigente manda
**12.800 features a una cabeza de 12 salidas** (1.067 : 1), y esa única `Linear` se lleva el
**91,1 %** de los 168.652 parámetros. `s_center`/`s_periph` la encogen submuestreando cada
rama. El plan con su criterio escrito antes de mirar vive donde se dispara,
[`foveal-vision/docs/plan-strides-rama-2026-09-01.md`](https://github.com/stalinbeltran/foveal-vision/blob/main/docs/plan-strides-rama-2026-09-01.md);
los recorridos los crea `scripts/estudio_strides.py`. **No adelanta a `do-v`.**

✅ **CONGELADO el 2026-09-01**: de los seis supuestos de su §0, el dueño confirmó cinco
(rango `{1,2,3,4}`, ancla independiente, `epochs` 300, **sí al brazo diagonal**, prioridad).
Queda abierto sólo el **control iso-features**, que condiciona una regla del criterio (R5) y
nada más. Son **tres recorridos de 8 runs** —`sc-t`, `sp-t` y `sd-t`— ≈0,7 $ y ~4 h
*estimados*.

Tres cosas medidas sin gastar un céntimo, que valen aunque el estudio no se corra nunca:

1. ⚠⚠ **`"auto"` NO sirve para este eje y falla en SILENCIO.** `check_sweep` lo acepta
   (está en `GEOMETRY_AUTO`), pero `stride_range(16, n_layers=4)` devuelve **`[1]`**: un
   sweep con `"s_center": "auto"` entrenaría **N veces la misma red sin avisar** — el mismo
   fallo que costó `dropout`, por otra puerta. **El rango va explícito.** Detrás hay una
   incoherencia real entre `builder.py:128` (*«n_layers stays out of stride_range»*) y
   `fovea/__init__.py:351` (que lo usa como raíz); el plan §3.4 la deja anotada y **no la
   arregla** — es un cambio de código aparte y pide su test.
2. **Es el único eje de la cola COST-NEGATIVO**: 0,27× el ms/paso con `s`=2 *(medido en este
   droplet, sólo el modelo: el dataloader no baja, así que es un techo)*. Un **empate ya
   paga**, y por eso su criterio no es simétrico como el de `dropout` o `edge_inputs`.
3. **Las dos ramas producen el mismo mapa 20×20**, así que recortan **lo mismo**: cualquier
   diferencia entre los dos estudios será de **información**, no de tamaño.
4. ⚠ **Un stride en UNA sola rama apenas acelera** (0,50× como mucho): la otra se queda a
   resolución entera y domina el reloj. Sólo la **diagonal** baja de verdad (0,24× con
   `s`=2). Por eso el tercer recorrido, con los mismos 8 runs, cuesta **0,63×** lo que
   cuesta un simple.
5. **`merge: sum` es el competidor directo, y ya está medido a medias.** Deja 6.400 features
   y **0,545×** los parámetros **sin tocar la resolución** — otra vía para lo mismo. En disco
   hay `mrg-t` (gana `sum`) y `mrg-v` (gana `concat`, y **nunca terminó: 4/6**): se dan la
   vuelta, ninguno declara, y las cuatro medidas son del dataset anterior. Detalle en el §7
   del plan.

</details>

### AHORA LO PRIMERO (`do-v` ya está hecho): el estudio de `patience`, por el tanteo

**Pendiente, anotado el 2026-08-28.** Iba **después** de `do-v`, que se cerró el 2026-09-02, así
que **es lo siguiente de la cola** junto a `sd-v` (la validación del diagonal) y `ei-t`. **Empieza
por un tanteo** — con
la expectativa explícita de que **lo más probable es que se quede ahí**. Por qué, y qué habría que
mirar exactamente:

#### Lo que YA está medido, y no hay que volver a pagar

`patience` **sí se barrió** en el #14, dos veces, {5 · 10 · 20}. ⚠ **Pero la tabla de
`reportes/README.md` lo resumía como «ninguno mueve el vigente», y eso escondía la mitad
interesante.** Los números, leídos hoy de `pat-t` e `pat-v`:

| `patience` | `pat-t` (semillas 1-2) | `pat-v` (semillas 4-5) | épocas |
|---:|---:|---:|---|
| 5 | 0,9166 | 0,9323 | 15 · 36 · 27 · 43 |
| **10** *(vigente)* | 0,9271 | 0,9364 | 40 · 47 · 48 · 66 |
| **20** | **0,9299** | **0,9391** | 84 · 85 · 58 · 92 |

1. **`20` gana las DOS veces**, con una diferencia notablemente consistente (**+0,0028** y
   **+0,0027** sobre el vigente), y el eje sube **monótono**. **`20` es el techo del rango: el eje
   NO está acotado por arriba y nadie ha mirado más allá.**
2. **Pero ninguna de las dos declara**: `p` = 0,667 y 1,000, y con 2 semillas el suelo alcanzable
   es 0,333. **Y +0,0027 está por debajo de δ**, así que por la regla del proyecto no movería el
   vigente ni con `p` bueno.
3. ⚠ **`pat-v` NUNCA TERMINÓ: 6/9.** Le falta **la semilla 3 entera** (los tres valores). Estaba
   diseñado como semillas 3-5 para *sumar* a las 1-2 de `pat-t` y llegar a 5 — y **nunca se
   sumaron**, porque `estudio_informe.py` trabaja sobre **un** recorrido. O sea que hay **4
   semillas pagadas que nadie ha analizado juntas**.
4. ⚠ **Y las cuatro están sobre `r20260826`, que se perdió.** No se pueden extender ni sumar: un
   estudio nuevo **re-mide desde cero** sobre `r20260827`.

#### El tanteo que hay que correr: `pa-t`

**`patience` ∈ {10 · 20 · 40}**, 2 semillas = **6 runs**. Estimado **≈0,5 $ y ~4 h** *(estimado,
no medido: sale de 47 + 85 + ~150 épocas por semilla a los 53 s/época del tanteo de dropout)*.

- **El `5` NO entra.** Pierde en las dos medidas (−0,0105 y −0,0041) y confirma el mínimo de 8
  medido indirectamente sobre 70 runs. Pagar por re-confirmar al perdedor es justo donde un
  tanteo no debe gastar.
- **El `40` es el punto del estudio.** `20` gana dos veces **y es el borde del rango**: es el mismo
  caso que `borde-ancho`, y se resuelve mirando más allá, no repitiendo lo de dentro.

⚠ **DOS cosas que hay que fijar ANTES de lanzarlo, o el estudio nace inválido:**

1. **`epochs` tiene que subir a 300.** Con `patience` = 20 los runs llegaron a **84-92 épocas**;
   con 40 es plausible que pasen de 150, que es el tope actual. **Un run que para por el tope
   falla R1** — mide presupuesto, no calidad — y entonces el punto que más interesa es justo el
   que no se puede leer. Es la misma razón por la que `bs-alto-*` subió el tope a 300.
2. **Este eje NO es cost-neutral, y es el único así.** Más `patience` = más épocas = **más
   dinero**, casi lineal: un run de `patience` 40 cuesta ~2× uno de 10. La comparación tiene que
   sopesar la ganancia **contra su coste**, como en `border_reduce` y a diferencia de `dropout`.

#### El criterio para QUEDARSE en el tanteo — escrito antes de mirar

**`patience` se queda en 10 y el estudio se cierra en el tanteo** si se cumple **cualquiera**:

1. la amplitud entre `{10, 20, 40}` **no llega a 0,010** (el doble del ruido típico entre
   semillas, el mismo umbral que el bloque B del #14) — entonces la meseta es plana y `patience`
   es un mando de **coste**, no de calidad: se queda el más barato, que es 10; **o**
2. **`40` no mejora a `20`** — el eje satura o se da la vuelta, y entonces las dos medidas ya
   existentes («20 supera a 10 por +0,0027») son toda la historia, y ese número **está por debajo
   de δ**: no mueve un vigente.

**Sólo se sube a 5 semillas si se cumplen LAS DOS**: algún punto supera al vigente por **más de
1 SE** *y* la amplitud pasa de 0,010.

⚠ **Y lo más probable es quedarse.** Las dos medidas que ya hay dan +0,0027, muy por debajo del
umbral de 0,010. Escribir esto antes es justamente lo que permite que «no hubo señal» sea un
resultado y no una decepción.

#### La pregunta grande que este tanteo NO contesta

**`patience` es un CONFOUND a lo largo de los demás ejes, y eso es otro estudio.** Medido en el
tanteo de `dropout` (#17): las épocas fueron de **34** (dropout 0,1) a **82** (dropout 0,5), factor
**2,4**. Con una `patience` fija, cada brazo de un eje recibe **un presupuesto de entrenamiento
distinto**, así que parte de lo que mide *cualquier* barrido es eso. Atacarlo pide un diseño 2-D
(`dropout` × `patience`) o cambiar la regla de comparación (escalar `patience`, o rankear a
épocas igualadas). **Un tanteo 1-D de `patience` no lo toca**, y conviene no confundir las dos
cosas: la primera pregunta es *«¿cuánto conviene esperar?»* y la segunda es *«¿estoy comparando
en igualdad de condiciones?»*.

---

## ✅ RESUELTO el 2026-08-28: el dataset SÍ llegó solo, por git

La verificación que dejó el server del 27-ago **salió bien**. En una máquina nueva, que no
renderizó nada, el preflight dio `[  ok  ] datasets de estudio  2 con windows.npz commiteado`, y
el tanteo de `dropout` entrenó sobre `dirty1000-80px-16px-r20260827` sin tocar un render. **El
`windows.npz` en git funciona**, que era justo lo que había que comprobar.

Lo de abajo se conserva porque los **tres caminos** por los que un server recibe el dato siguen
teniendo que estar en pie, y si alguno se rompe, se rompe en silencio.

```bash
node scripts/bench-preflight.mjs        # la línea «datasets de estudio»
ls -la ~/src/foveal-vision-data/window-datasets/*/windows.npz
```

| Qué tiene que salir | Qué significa |
|---|---|
| `[  ok  ] datasets de estudio   2 con windows.npz commiteado` | ✅ **funcionó**: el dato viajó por git a una máquina que nunca renderizó nada |
| `[ aviso] … NINGUNO con windows.npz (sólo manifest/split)` | ❌ el `.npz` no llegó al remoto — mirar si el commit del dato se empujó |

Los dos que tienen que estar, empujados el 2026-08-28 (~2,2 MB cada uno):
`bench-dirty1000-16-r20260827` (benchmark de vCPU) y `dirty1000-80px-16px-r20260827`
(estudios). Y el preflight entero debe salir con **código 0** — el volumen `bench-data` ya
**no** bloquea, porque el dato viene de git.

⚠ **Los `-r20260827` llevan la época de render porque son datos NUEVOS.** Al reconstruir,
`bench_dataset.py build` **abortó solo**: la huella recién construida no coincidía con la del
manifest commiteado (`6268a2f5…` contra `c2b51245…`). Es la tercera confirmación independiente
de que reconstruir no devuelve el dataset. El `r20260826` se queda con su manifest y **sin npz**:
ese dato se perdió y no vuelve.

Y las tres comprobaciones que lo cierran del todo:

```bash
cd ~/src/foveal-vision
.venv/bin/python -c "import sys;sys.path.insert(0,'src');from fv import settings;print(settings.window_datasets_root())"
#   -> ~/src/foveal-vision-data/window-datasets   (NO el repo de código)

.venv/bin/python -m pytest -q tests/test_stride.py -k "repo_de_datos or payload or guardado"
#   -> la indirección, el contrato con la máquina alquilada y el freno de "sin commitear"
```

### Los tres caminos por los que un server creado desde aquí recibe el dato

Los tres tienen que seguir en pie; si alguno se rompe, se rompe en silencio.

| Server | Cómo recibe el dato |
|---|---|
| **Vast** (`estudio_flota.py`) | dentro del **payload tar**, leído del repo de datos |
| **Droplet de medición** (`bench_fleet.py`) | `preparar_dataset()` **publica desde git** a una etapa temporal. El volumen quedó de respaldo |
| **Droplet nuevo** (`lanzar launch dev`) | `types/dev.json` **clona `foveal-vision-data`** |

⚠ **Y lo que NO hay que "simplificar":** sin repo de datos, `window_datasets_root()` cae a
`<código>/data/window-datasets` — que es **exactamente** donde el tar y el `scp` dejan el dato en
las máquinas alquiladas, que no tienen ese repo y no deben tenerlo. Origen y destino son distintos
**a propósito**; igualarlos rompe el lado remoto y se descubre con la flota facturando. Tiene test.

⚠ **Renderizar uno nuevo necesita Google Chrome, no el Chromium de Playwright.**
`cdn.playwright.dev` devuelve **403 «not available in your location»** desde `nyc1` (medido
2026-08-27, tres reintentos). Se instala el `.deb` de `dl.google.com` y se rinde con
`ITF_CHROMIUM_PATH=/usr/bin/google-chrome`; ~0,7 img/s, los mil renders ≈ 25-60 min según carga.
**Pero si el `.npz` está en git, una máquina nueva no necesita nada de esto** — que es justo el
punto de todo esto.

## Encargo en curso: medir velocidad de entrenamiento por vCPU

**Si estás leyendo esto en un servidor recién lanzado, empieza por aquí.** Este
encargo se ha reabierto varias veces y siempre se atascaba en el mismo sitio: se
descubría a mitad que faltaba algo (el dato, el token, la clave), y lo que se
descubre a mitad se resuelve improvisando. Por eso lo primero no es medir, es
preguntar qué falta:

```bash
node scripts/bench-preflight.mjs          # qué hay y qué falta
node scripts/bench-preflight.mjs --fix    # además arregla lo que puede solo
```

Sale con código 0 **sólo** si se puede medir ya. Para cada cosa que falta imprime
el comando exacto que la arregla, y distingue las que se arreglan aquí dentro de
la única que no: el token, que lo tiene que enviar la máquina lanzadora.

### Qué es «todo lo necesario» (esta es la definición)

| # | Qué | Quién lo pone | Si falta |
|---|---|---|---|
| 1 | `DO_TOKEN` en el entorno | el lanzador, con `--make-launcher` o `push-do-token` | **no se puede** crear ni destruir droplets. Es lo único que no se arregla desde dentro |
| 1 bis | `GITHUB_TOKEN` **que GitHub siga aceptando** | el lanzador, en `provision` (lo envía solo si él lo tiene) | no se clona lo que pida credenciales (`foveal-vision-data`) y **no se empuja nada**: en una máquina efímera, eso es perder el trabajo. Tampoco se arregla desde dentro |
| 2 | Repo `~/src/digital-ocean-dropplet-auto-launching` | `--make-launcher`, o `--fix` | no hay con qué hablar con la API |
| 3 | La clave con la que **el lanzador** entra en los droplets, **registrada en la cuenta** — en la flota es la de flota (`~/.ssh/do_flota`); la dice `do_droplet.py clave-de-entrada` | el lanzador, al nacer la máquina (`--make-launcher`). Si falta, `autorizar-flota <esta>` desde otra de la flota: ⚠ `--fix` **ya no la genera** (2026-10-01) — una clave nueva por máquina era el goteo que la de flota corta | se crean droplets en los que no se puede entrar: existen, facturan y no sirven. ⚠ Hasta el 2026-10-01 `bench_fleet.py` y este preflight daban por hecho `~/.ssh/do_droplet`, que en la flota **no existe**: el benchmark moría al empezar en todo dev nuevo |
| 4 | Repos `~/src/foveal-vision` y `~/src/image-text-sample-generator` | `--repo` al lanzar, o `--fix` | no hay benchmark ni generador |
| 5 | Repo `~/src/foveal-vision-data` | `--repo` al lanzar, o `--fix` | **lo medido no se guarda en ninguna parte.** Ver abajo |
| 6 | Volumen `bench-data` montado en `/mnt/bench-data` con el dataset | `--volume bench-data` al lanzar | hay que regenerar el dato: ~15-20 min de renders. **Se puede**, no es un bloqueo |
| 7 | `python3`, `ssh`, `scp`, `git` | cloud-init | los trae el arranque; si falta alguno, `apt-get install` |

El punto 5 es el más nuevo y el más silencioso. Desde el 2026-08-27 los resultados de un
estudio (runs, recorridos, estudios) se guardan en el repo hermano
[`foveal-vision-data`](https://github.com/stalinbeltran/foveal-vision-data), no en
`foveal-vision`. La indirección es `fv.settings.data_root()`, que **cae al repo de código
cuando el de datos no está clonado** — un fallback deliberado, para que nada se rompa. Pero ahí
`runs/`, `sweeps/` y `studies/` están en `.gitignore`: el estudio corre entero, escribe sus
resultados y **no los commitea en ningún sitio**. Se van con el droplet, y por el camino no hay
un solo error. Medido el 2026-08-27 en esta misma máquina, recién rehecha.

Por eso el preflight lo trata como bloqueante, y por eso `estudio_flota.py --git` **aborta antes
de alquilar** si no encuentra dónde commitear. El detalle está donde se dispara, en
[`foveal-vision/CLAUDE.md` § «Dónde caen los datos de un estudio»](https://github.com/stalinbeltran/foveal-vision/blob/main/CLAUDE.md#dónde-caen-los-datos-de-un-estudio-en-foveal-vision-data).

#### El punto 1 bis: un token CADUCADO no se parece en nada a un token que falta

⚠ **Medido el 2026-09-06 en esta máquina, recién lanzada con `lanzar launch dev`.** El
envío funciona y hay que decirlo primero, porque la sospecha natural es la contraria: el
coordinador pasa **todo** `process.env` a cada comando (`src/runner.ts:68`) y su unit
arranca con `bash -lc`, que carga `~/.config/dev-secrets.env`; `do_droplet.py` lee de ahí
`GITHUB_TOKEN` y lo escribe en el `dev-secrets.env` **de la máquina nueva** y en su
`~/.git-credentials`. La prueba de que la cadena entera funcionó es que el token **llegó**.

Lo que pasó es que el token que llegó **estaba muerto**, y los tres de la misma máquina no
se comportan igual:

| token | `GET` de su API |
|---|---|
| `DO_TOKEN` | **200** |
| `VAST_AI_API_TOKEN` | **200** |
| `GITHUB_TOKEN` | **401 Bad credentials** |

**Qué costó, sin un solo error a la vista:** `foveal-vision-data` **no se clonó**, y hoy no
está en `~/src`. `provision` lo dijo con un `AVISO: no pude clonar` y **siguió con código
0**. O sea el agujero del punto 5 de la tabla, abierto por una puerta distinta: la máquina
nace sin el sitio donde se guarda lo medido.

⚠ **Y de paso, un dato de este fichero que ya no cuadra.** Más abajo se afirma que ese repo
es **público** («comprobado el 2026-08-31 contra la API de GitHub»). El 2026-09-06,
anónimamente, `GET /repos/stalinbeltran/foveal-vision-data` devuelve **404**, y un `git
clone` sin credenciales pide usuario. Eso significa que **algo cambió**, pero **no dice
qué**: 404 anónimo es lo mismo para «pasó a privado» que para «lo renombraron o lo
borraron», y con el token muerto no se puede distinguir desde aquí.

✅ **RESUELTO ese mismo 2026-09-06, ya con un token que GitHub acepta: pasó a PRIVADO.** El
mismo `GET` **autenticado** devuelve **200 con `"private": true`**, así que el 404 anónimo
era visibilidad, y no un renombrado ni un borrado. La afirmación de más abajo queda
corregida donde vive. ⚠ **Y la redacción de las conversaciones no se afloja por esto**: el
motivo, allí mismo.

```bash
curl -s -H "Authorization: Bearer $GITHUB_TOKEN" \
  https://api.github.com/repos/stalinbeltran/foveal-vision-data | grep '"private"'
```

⚠⚠ **Y la pista engaña, que es lo peor de este fallo.** `credential.helper store` **borra**
la credencial en cuanto GitHub la rechaza una vez, así que `~/.git-credentials` queda con
**0 bytes**. Eso se lee como *«el lanzador nunca envió el token»* — la conclusión contraria
a la verdadera, y manda a depurar el envío, que es lo único que sí funciona. Comprobado ese
día con un `git ls-remote` contra un repo inexistente: 54 bytes → **0**.

**Desde el 2026-09-06 el preflight lo comprueba**, y comprueba que **sirva**, no que esté
(regla 5). Son tres preguntas, porque válido tampoco basta: ¿está? · ¿lo acepta GitHub? ·
¿tiene **escritura** sobre el repo donde se guarda lo medido? Un token de grano fino puede
autenticar y no poder empujar, y entonces se mide y se pierde igual.

```
[ FALTA] GITHUB_TOKEN   presente pero GitHub lo rechaza (HTTP 401: Bad credentials)
```

**Bloquea** —como `DO_TOKEN`— porque lo que se pierde es trabajo ya pagado, y el remedio
que imprime apunta **fuera de la máquina**, que es donde está: crear el token, ponerlo en
los **dos** ficheros del mini y reenviarlo con `provision`. Seis tests en
`tests/preflight-github.test.mjs`, y **los seis fallan con el código anterior**.

⚠ **Lo que este arreglo NO hace:** `provision` sigue saliendo con **0** con el token
rechazado, así que una máquina nueva sigue naciendo rota — sólo que ahora `/use preflight`
lo dice en una línea en vez de descubrirse al primer `git push`. Arreglarlo de raíz es del
lado del lanzador y no está hecho.

El punto 3 es el que se olvida siempre: **el token deja CREAR droplets, pero no
ENTRAR en ellos**. Un droplet acepta las claves registradas en la cuenta en el
momento de nacer, así que la clave tiene que estar registrada *antes* de lanzar
nada. Los droplets creados antes de registrarla no la aceptarán nunca.

### Cómo se lanza este servidor para que no falte nada

**Lo normal es `lanzar launch dev` desde el Lanzador, y ya**: `types/dev.json` del
lanzador declara los repos (incluido `foveal-vision-data`), el servicio,
`make_launcher` y el `register-key` de Vast, así que el lanzamiento cabe en un
mensaje y no hay nada que recordar. Es a propósito: **si para que algo esté hay que
acordarse de un `--repo`, tarde o temprano no está**. El detalle está donde se
dispara, en
[`docs/reparto-mini-dev.md`](https://github.com/stalinbeltran/digital-ocean-dropplet-auto-launching/blob/main/docs/reparto-mini-dev.md).

⚠ Un tipo que cambia sólo llega a las máquinas creadas **después**, y sólo si el mini
tiene el repo del lanzador al día: es él quien lee `types/dev.json` al lanzar. Tras
tocar un tipo, `actualizar` en el Lanzador.

⚠⚠ **Y esto de aquí arriba estaba escrito, se incumplió, y costó un dev entero el
2026-09-15**: el mini lanzó con 6 commits de retraso y el dev nació con la web móvil
inalcanzable (el detalle, en el punto 1 del § «LO PRIMERO SI ACABAS DE NACER»). **Una
nota no es un freno.** Desde `e1a6171` sí lo hay: `launch` **se niega a lanzar** si la
copia del lanzador está por detrás de su remoto, y dice cuántos commits y cómo
arreglarlo. O sea que esto ya no depende de acordarse — pero sigue siendo más barato
correr `actualizar` que chocar con el freno.

La versión larga y explícita, si hace falta lanzar sin tipo (desde la máquina
lanzadora, no desde aquí):

```bash
python scripts/do_droplet.py volume create bench-data --size-gb 10   # una vez en la vida
python scripts/do_droplet.py launch trabajo \
  --service telegram-coordinator \
  --make-launcher \
  --volume bench-data \
  --repo stalinbeltran/foveal-vision \
  --repo stalinbeltran/foveal-vision-data \
  --repo stalinbeltran/image-text-sample-generator
```

`--make-launcher` es lo que convierte a esta máquina en lanzadora: envía el
token, clona el repo del lanzador y le genera un par de claves propio con la
pública registrada en la cuenta. Las tres cosas van juntas porque pedidas por
separado se olvida una.

### El trabajo

Medir `seconds_per_epoch` en droplets de distinta capacidad de vCPU. Esta
máquina **no se mide a sí misma**: lanza una máquina por tamaño, le copia el
dato, mide, y **la destruye**. Ella sigue viva; las de medición son desechables.

```bash
python3 ~/src/foveal-vision/scripts/bench_fleet.py --vcpus 2,4,8
```

Tarda decenas de minutos, así que **no se corre dentro de un turno**: hay un
ejecutor `bench` que ya lo lanza desacoplado y avisa al terminar (`/use bench`,
luego `--vcpus 2,4,8`). Vive en **`foveal-vision/telegram/executors/bench.json`**,
junto al script que llama, y llega aquí porque el coordinador descubre los
ejecutores de cada repo clonado: si `foveal-vision` no está, `bench` no sale en
`/executors`, y es lo correcto. El aviso es una comodidad; la fuente de verdad son
`~/src/foveal-vision/benchmarks/vcpu_*.json` y el log en `/tmp/`, y **se miran al
principio del turno siguiente**.

El detalle completo —qué mide, de dónde sale el dato, qué se espera encontrar y
qué cuesta— está en
[`foveal-vision/docs/benchmark-vcpu.md`](https://github.com/stalinbeltran/foveal-vision/blob/main/docs/benchmark-vcpu.md).

### El dataset **se guarda**, porque regenerarlo NO da el mismo dato

⚠ **Esta sección decía lo contrario hasta el 2026-08-27, y lo que decía era la
mitad verdadera de una frase falsa.** Léela entera antes de dar por hecho que un
dataset se puede rehacer.

**Lo que sí reproduce:** los renders del generador. Los specs están congelados en
git (`specs.jsonl`, seed 1), y comprobado el 2026-08-19 en este mismo droplet,
renderizando dos veces el mismo spec los `sha256` de los **PNG** salen idénticos
byte a byte. Eso sigue siendo cierto.

**Lo que NO reproduce:** el `windows.npz`, que es sobre lo que se entrena.
Medido el 2026-08-26 con `repro-chk` —mismo punto, misma semilla, misma familia
de CPU, donde el entrenamiento sale idéntico bit a bit— y las curvas salieron
**distintas**. Veredicto escrito antes de mirar: *es otro dataset*. Por eso el de
hoy se llama `r20260826` y no `r20260824`.

**Lo que costó:** al rehacer la máquina, el `r20260824` desapareció —no estaba en
ningún git— y con él la comparabilidad de **20 runs ya pagados**, que hubo que
volver a medir enteros (barrido [#14](https://github.com/stalinbeltran/estudios-redes-neuronales/blob/main/reportes/README.md)).

**La solución, desde el 2026-08-27: el `windows.npz` se commitea** en
`foveal-vision-data/window-datasets/`, ~3-6 MB por dataset. El detalle está donde
se dispara, en [`foveal-vision/CLAUDE.md` § «El dataset de ventanas también va
allí»](https://github.com/stalinbeltran/foveal-vision/blob/main/CLAUDE.md#el-dataset-de-ventanas-también-va-allí--y-su-windowsnpz-se-commitea).
`estudio_flota.py` avisa si el dataset no está commiteado y **con `--git` aborta
antes de alquilar**: estar en disco no es estar guardado.

```bash
cd ~/src/foveal-vision
python3 scripts/bench_dataset.py build                      # ~15-20 min
python3 scripts/bench_dataset.py publish --to /mnt/bench-data
```

Ese `build` es para el dataset del **benchmark de vCPU** (`bench-dirty1000-16`),
que además vive en un **volumen** para no repetir los 20 minutos en cada máquina
nueva: un volumen es lo único de la cuenta que sobrevive a su droplet. Los
datasets de **estudio** ya no dependen de eso: están en git. Los
droplets de medición **no** lo montan (un volumen va en una máquina a la vez, y
además hay que medir el disco local, no la red): se les copia el dato y se
verifica la huella SHA-256 **en el destino**, porque un dataset a medias daría un
número más rápido con exactamente la misma pinta que uno bueno.

### Coste, que es lo único irreversible aquí

Los droplets facturan por segundo mientras existan. Los de medición nacen con el
tag `bench-efimero` —que no usa nada más— y se destruyen en un `finally`. Si algo
se corta a mitad:

```bash
python3 ~/src/foveal-vision/scripts/bench_fleet.py --reap
```

## Varias sesiones a la vez: **un WORKSPACE por línea de trabajo**

Desde 2026-08-27 hay **más de una sesión de Claude trabajando a la vez**, cada una en su
copia de los repos. Esta sección es la que evita que se pisen. Léela **antes** de tocar
nada si no estás seguro de en qué copia estás.

### Regla 0, la que manda sobre todas: **no toques lo que no es de tu workspace**

Otra sesión está editando ficheros, corriendo flotas y haciendo commits **ahora mismo**.
Un cambio tuyo en su copia no es un conflicto de git: es trabajo destruido en caliente, y
sin ningún síntoma hasta que a alguien le fallan los números.

- **No edites** ficheros fuera de tu workspace, ni siquiera «para arreglar algo obvio».
- **No mates procesos** que no hayas lanzado tú (`pkill -f estudio_flota` mata los de
  todos: es una cadena de comando, no una ruta).
- **No destruyas máquinas** cuya etiqueta no sea la tuya (ver «el prefijo» abajo).
- Si ves algo roto en otro workspace, **dilo, no lo arregles**.

### Por qué un WORKSPACE y no «una copia del repo que toque»

Porque **los repos se buscan entre ellos por el directorio padre**, y una copia parcial
cambia en silencio a qué repo llega cada script. Medido el 2026-08-27:

```
foveal-vision/scripts/bench_dataset.py:46   GENERADOR = ROOT.parent / "image-text-sample-generator"
foveal-vision/scripts/estudio_flota.py:179  LANZADOR  = ROOT.parent / "digital-ocean-dropplet-auto-launching"
foveal-vision/scripts/vigilante_avance.py:106  LANZADOR = ROOT.parent / "digital-ocean-dropplet-auto-launching"
```

`~/dev/` tenía ese día `foveal-vision`, `telegram-coordinator` y el lanzador, pero **no**
`image-text-sample-generator`. O sea que `~/dev/foveal-vision` no puede reconstruir el
dataset: su `ROOT.parent` no tiene el generador. No falla al empezar — falla a mitad, que
es peor.

**Conclusión: los repos hermanos viajan juntos o no viajan.** La unidad que se copia es el
workspace entero, no un repo suelto.

### La estructura que cumplen todos

```
~/ws/<linea-de-trabajo>/          ← la unidad. UNA sesión de Claude, UNA línea de trabajo
    WORKSPACE.json                ← la identidad. Sin esto, el workspace no existe
    foveal-vision/
    telegram-coordinator/
    digital-ocean-dropplet-auto-launching/
    image-text-sample-generator/
```

El nombre del directorio es **la línea de trabajo**, no el repo ni la fecha: `~/ws/cierre/`,
`~/ws/stride/`, `~/ws/plana/`. Así el prompt del shell y cualquier ruta de un log dicen a qué
sesión pertenece sin tener que preguntar.

⚠ **Los cuatro repos, aunque no los uses.** Cuesta poco y quita la clase entera de fallos de
arriba. Un workspace incompleto es un workspace que funciona hasta que deja de hacerlo.

### `WORKSPACE.json`: la identidad, en un sitio y no en la cabeza de nadie

```json
{
  "nombre": "cierre",
  "prefijo": "ci-",
  "rama": "cierre-parametros",
  "creado": "2026-08-27",
  "que": "cerrar overlap_fovea_px y medir los ejes nunca barridos",
  "sesion": "claude-code #1"
}
```

Plantilla commiteada en [`docs/WORKSPACE.ejemplo.json`](docs/WORKSPACE.ejemplo.json) — cópiala
y rellénala. Va **en la raíz del workspace**, no dentro de un repo: describe el conjunto, y si
viviera dentro de uno se copiaría con él y mentiría (además de no ser commiteable, que es
correcto: es estado de la máquina, no del repo). Es lo primero que hay que leer al abrir sesión
y lo primero que hay que escribir al crear un workspace.

### Desde Telegram, **un workspace por TEMA**: `/ws`

Los workspaces de arriba separan **sesiones de Claude Code**. El coordinador no participaba, así
que **todos los temas compartían un árbol** —el del proceso— aunque en disco hubiera diez. La causa
era exactamente el antipatrón de la R4 (*el acoplamiento se declara, nunca se deduce del layout del
disco*):

```
scripts/workspace.mjs   const WS = dirname(COORD);   ← deducido del disco
scripts/cerrable.mjs    const WS = dirname(COORD);
```

Un coordinador vive en un directorio y sólo puede haber uno (error 409): un directorio, un
workspace, para todos los temas. Ahora se **declara**:

```
/ws               en qué workspace trabaja este tema, y cuáles hay montados
/ws <nombre>      lo ata a ~/ws/<nombre>  (o a una ruta)
/ws off           lo suelta: vuelve al árbol del coordinador
```

Atado el tema, **todo comando corre en el repo equivalente de ese árbol** y recibe `COORD_WS`.
`data/ws/<sesión>.json` guarda la atadura.

#### Las cinco decisiones que hay que respetar si se toca

1. **`/ws` es un comando de CONTROL, no un ejecutor** —y es lo único de esta lista que no cabía en
   la filosofía 2—. Los ejecutores se re-enraízan bajo el workspace del tema; si `/ws` fuera uno, la
   forma de salir de un workspace roto viviría **dentro** de ese workspace. Un comando de control
   corre en el proceso del bot y no se puede re-enraizar: **la salida de emergencia nunca depende de
   aquello de lo que quieres salir.**

2. **Si el repo no está en el workspace, se NIEGA antes de correr** (R2: o degrada con un defecto
   declarado, o falla *antes de empezar*; fallar a mitad no es una opción). Caer al árbol original
   sería correr con otra rama y otro prefijo **sin decirlo** — el fallo silencioso caro. El error
   dice las dos salidas: clonar el repo, o `/ws off`.

   ⚠⚠ **Y desde el 2026-09-08 también se comprueba el FICHERO, no sólo el repo** — porque la
   comprobación era de una granularidad más gruesa que el fallo. Medido ese día: el ejecutor
   `repetir` se commiteó a `main` en casa, el tema estaba atado a `~/ws/tema-2` (copia dos commits
   atrás), `existsSync(destinoRepo)` **pasó** —el repo sí estaba clonado— y el comando murió a mitad
   con un `MODULE_NOT_FOUND` de Node: un stack, en vez de una de las dos salidas que esta función
   sabe explicar. O sea la R2 incumplida **por el propio código que existe para cumplirla**.

   ⚠ **Y la causa NO es de `repetir`, es de la forma**, así que vuelve con cualquier script nuevo:
   la **definición** de un ejecutor se descubre en **un** sitio (`data/` de casa, fuente 0 — es la
   decisión 5 de esta lista) y su **comando** se ejecuta en **N árboles**. Todo script nuevo del
   coordinador es invisible para cualquier tema atado hasta que su copia se sincronice. Es la deuda
   del § «la rama de un workspace es un aparcamiento» **leída al revés**: no es que lo del workspace
   no llegue a `main`, es que lo de `main` no llega al workspace.

   Cómo se comprueba, y por qué así: `ficherosDelComando()` saca del comando los tokens que son
   inequívocamente una ruta relativa de código (llevan `/`, extensión conocida, y ni `/` ni `~` ni
   `$` ni `{{…}}` al principio). **Es una heurística, y el filtro de verdad no está en ella**: sólo
   se avisa de lo que **existe en el árbol declarante y falta en el destino**, así que un falso
   positivo no puede bloquear nada — una ruta inventada no está en ninguno de los dos lados, y un
   fichero que el comando crea al vuelo, tampoco. Queda únicamente la divergencia real entre copias.
   Cinco tests en `tests/workspaces.test.mjs`; **uno falla con el código anterior** (los otros
   cuatro fijan que no moleste, que es el riesgo de meter un freno nuevo).

3. **La atadura sobrevive a `/end`**, y por eso no vive en `data/sessions/` —que `/end` borra— sino
   en `data/ws/`. Cerrar la sesión suelta el **ejecutor**, no te muda de árbol. Igual que el `cd` de
   `shell` y la conversación de `claude`. Tiene test.

4. **El estado por tema NO se muda con el workspace.** El coordinador pasa `DATA_DIR` absoluto a
   todo comando: sin eso, re-enraizar el cwd movería `data/shell-cwd/` y `data/claude-sessions/` a
   la copia del workspace, y atar un tema **parecería borrarle el `cd` y la conversación**.

5. **El descubrimiento sigue siendo ÚNICO: `fuentes.json` no se mira por tema.** Los cinco repos de
   cada workspace son clones del mismo sitio, así que `bench.json` es idéntico en todos: no hacen
   falta N definiciones descubiertas, hace falta **una** ejecutada en N directorios. Eso evita que
   `/executors` mezcle las copias.
   ⚠ El precio: un ejecutor que exista **sólo** en un workspace y no en el árbol del coordinador
   **no sale en `/executors`**. Si hace falta, se añade su árbol a `fuentes.json` — con las
   colisiones que eso trae (ver § *`fuentes.json` apunta a UN workspace*).

⚠ **La atadura es EFÍMERA** (`data/` está en `.gitignore`), y es a propósito: el mismo precio que ya
pagan los markers de claude. Lo que sobrevive a rehacer la máquina es el **id del tema**, que es un
hecho de Telegram; volver a atar es un `/ws <nombre>` por tema, y por eso `/ws` acepta el **nombre**
y no sólo una ruta. Si el workspace ya no está en disco, la atadura **no se carga**: el tema vuelve
al árbol del coordinador en vez de apuntar a una ruta muerta. Y el fichero no se borra, así que
remontar el workspace con el mismo nombre **re-ata el tema solo** al siguiente arranque.

⚠ **Y el freno va en el mismo commit (R11).** Con un workspace por tema, un mismo bot alquila con
**varios prefijos** desde una sola máquina, y `cerrable.mjs` filtraba por **uno**: habría dicho
`🟢 CERRABLE` con la flota de otro tema facturando. Ahora cuenta las máquinas, los procesos y lo no
empujado de **todos los workspaces de la máquina** —que es lo que la pregunta *«¿se puede apagar
este server?»* significa de verdad—, y los nombra: `foveal-vision [dropout]: 3 sin commitear`.

#### Dos alternativas descartadas, para no volver a discutirlas

- **Un coordinador por workspace.** Imposible sin un token por bot: sólo una instancia puede hacer
  polling (error 409). Es lo que obliga a que el workspace sea un dato **por tema** y no del proceso.
- **`git worktree` en vez de clones.** Sigue siendo la opción barata si llegan a hacer falta muchos
  workspaces: un solo `.git` por repo, un `fetch` sirve para todos, y git **impide** dos worktrees
  en la misma rama, o sea que «rama propia por workspace» dejaría de ser convención. No se hizo
  porque `--nuevo` con clones ya funciona y el disco no aprieta (los cinco repos son ~80 MB, medido
  el 2026-08-28, con 73 GB libres). **Lo caro no es el disco: es el venv de `foveal-vision`**, que
  hay que rehacer por copia y no está medido.

### Los cuatro recursos que **sí** son compartidos, y cómo se reparten

Copiar carpetas separa el disco. **No separa nada más.** Éstos son globales de la máquina o
de la cuenta, y cada uno necesita su regla:

| Recurso | Por qué es compartido | La regla |
|---|---|---|
| **La cuenta de Vast/DO** | Un token, una factura | **`--prefijo <pfx>` obligatorio** en toda flota. Es lo que hace que `vigilante_avance.py` diga *«ajena: no la toco»* en vez de destruir máquinas de otro |
| **El remoto de git** | Los cinco repos empujan al mismo GitHub | ⚠ Aquí **y sólo aquí** se usa rama propia: la del workspace (`WORKSPACE.json` → `rama`), para que dos líneas de trabajo no se pisen. **Fuera de un workspace la regla es `main`** (ver § «Estos servidores son efímeros»). **Nunca `--force`** sobre una rama compartida. Y **lo que no acabe en `main` es invisible** para el server siguiente: la rama de un workspace es un aparcamiento, no un destino |
| **Los procesos de la máquina** | `pgrep`/`pkill` casan por cadena de comando, no por ruta | Filtra **siempre** por la ruta de tu workspace antes de matar nada |
| **El descubrimiento del coordinador** | `data/fuentes.json` es un patrón con comodín | Que apunte **a tu workspace y sólo a él** (ver abajo) |

#### El prefijo, que es lo que ya funcionó

Medido el 2026-08-27: la sesión de `stride-h01` lanzó su flota con `--prefijo st-`, y el
vigilante de la sesión de `cierre` clasificó sus máquinas como **ajenas** y no las tocó
—*«no sé de qué recorrido es 'stride-h01'; no la toco»*—. Sin prefijos distintos, un
vigilante habría destruido las máquinas del otro **creyendo que eran huérfanas suyas**.

El prefijo del workspace es el del `WORKSPACE.json`, y se usa **siempre**, aunque creas que
eres la única sesión viva. Es la comprobación de un dato, no una cortesía.

#### `fuentes.json` apunta a UN workspace

`data/fuentes.json` trae `["~/src/*/telegram"]`, un **comodín**. Con un solo árbol es lo que
hace la federación cómoda; con varios workspaces bajo el mismo padre es lo que hace que
`/executors` mezcle los ejecutores de todos, con colisiones de nombre — `bench.json`,
`estudio.json` y `vigilante.json` se llaman igual en todas las copias.

El coordinador **avisa** de la colisión (`origen.pisados`) y gana la primera fuente, así que
no es silencioso; pero *«gana la primera»* no es un criterio que quieras cuando la segunda es
otra línea de trabajo. **Cada coordinador apunta al suyo:**

```json
{ "fuentes": ["~/ws/cierre/*/telegram"] }
```

⚠ Y por lo mismo: **no metas workspaces bajo `~/src/`**, que es donde apunta el patrón por
defecto. `~/ws/` existe justo para no heredar ese comodín.

### Al abrir una sesión NO hay que acordarse de nada: lo dice el hook

Desde el 2026-08-28 hay un **hook `SessionStart`** (en `.claude/settings.json`, commiteado para
que viaje con el repo) que corre `scripts/sesiones.mjs --registrar --hook` y mete en el contexto
de la sesión, antes de que escribas nada:

```
Tu sesión: 57511e85 · workspace /home/deploy/ws/fechado (fechado)
Nadie más trabaja aquí. Adelante.
```

...o, si el workspace ya tiene dueño:

```
🔴 HAY OTRA SESIÓN EN ESTE MISMO WORKSPACE
   0c7762b3  activa desde hace 3 min
   → node scripts/workspace.mjs --nuevo <linea-de-trabajo>
```

**Por qué hace falta, y por qué `workspace.mjs` no bastaba:** aquél contesta *«qué PROCESOS
corren que no son míos»*, y **una sesión de Claude leyendo y escribiendo ficheros no deja ningún
proceso corriendo**. El 2026-08-28 dos sesiones trabajaron a la vez sobre los mismos repos; la
segunda sólo se enteró porque el usuario se lo dijo a mano, y el choque llegó igual (un reporte
citando rutas que la otra acababa de mover). **Que exista otra sesión tiene que ser un dato, no
algo que alguien recuerde mencionar.**

#### La regla de caducidad, que aquí no es opcional (regla 3 de escritura)

Una sesión **no puede** probar que está viva con un pid: el proceso que escribe el marcador es el
hook, que muere enseguida, y nadie va a refrescar un heartbeat. Pero **Claude Code añade a su
transcript en cada mensaje**, así que el `mtime` del `.jsonl` es un latido que ya existe y que
nadie tiene que mantener. El marcador guarda **dónde** está ese fichero; la vida se lee de él.

| tramo | qué significa |
|---|---|
| **ACTIVA** (< 30 min) | ha escrito hace poco: es la que de verdad puede pisarte |
| **CALLADA** (< 4 h) | abierta pero parada. **Sigue contando**: hay un usuario detrás |
| **VIEJA** | se da por muerta; su marcador se borra a los 7 días |
| **NO SÉ** | no se puede leer su transcript. **Cuenta como ocupada** |

Un marcador huérfano **caduca solo**: si la sesión murió, su transcript deja de crecer. Sin dueño
vivo, no hay cerrojo. Y el `NO SÉ` es deliberado — un falso *«no hay nadie»* es permiso para pisar
el trabajo de otro, que es el error caro de los dos.

⚠ **El hook nunca puede impedir que arranque una sesión**: sale con 0 pase lo que pase, y si no
puede comprobar nada lo dice. Tiene test.

#### Montar un workspace es UN comando

```bash
node scripts/workspace.mjs --nuevo <linea-de-trabajo> [--prefijo xx-] [--rama r] [--que "..."]
```

Hace los ocho pasos que antes se hacían a mano, y **olvidarse de uno no fallaba: fallaba a mitad
y en silencio**. Directorio bajo `~/ws` (no bajo `~/src`, que es donde apunta el comodín de
`fuentes.json`), los **cinco** repos, rama propia en cada uno, **prefijo libre comprobado contra
los workspaces que ya existen**, `WORKSPACE.json`, `fuentes.json` apuntando aquí, y borrado del
estado efímero por tema. No crea el venv ni arranca el bot, y dice por qué.

⚠ **Y si te mudas a mitad de sesión, dilo — o hazlo con `--nuevo`, que ya lo dice por ti.**
El cwd de una sesión es donde **arrancó**, no donde acaba trabajando: ésta empezó en
`~/src/telegram-coordinator` y a los diez minutos su trabajo estaba en `~/ws/fechado`. Un registro
que apunta al workspace que ya no tocas **avisa de un choque que no existe y calla el que sí**.

```bash
node scripts/sesiones.mjs --tomar ~/ws/<linea>     # esta sesión pasa a ser su dueña
```

`--nuevo` lo hace solo al terminar: quien acaba de crear un workspace es exactamente quien va a
trabajar en él. Se identifica por `CLAUDE_CODE_SESSION_ID`, y **si no sabe qué sesión es, se
niega** en vez de pisar el marcador de otra.

⚠ **Y el traspaso sobrevive a que la sesión se reanude.** Medido el 2026-08-28, con el hook ya
corriendo: esta sesión hizo `--tomar ~/ws/fechado`, se reanudó, y el `--registrar` del
`SessionStart` reescribió el marcador con el workspace deducido del cwd — **borrando la mudanza en
silencio**, con lo que el registro pasó a avisar del choque equivocado y a callar el bueno. El
marcador lleva ahora `tomado: true` y **una decisión explícita no la pisa una inferida**; el cwd sí
se refresca, porque eso es un dato. Tiene test.

### Las conversaciones se archivan solas, y van REDACTADAS

**Pedido por el dueño el 2026-08-31: «contar con data útil en caso de necesitarlo para
depurar».** `scripts/guardar-conversacion.mjs` corre en los hooks `SessionEnd` **y**
`SessionStart` y deja cada sesión en `foveal-vision-data/conversaciones/<año>/<mes>/`,
comprimida (~850 KB por conversación de un día; 3,5 MB crudos *medido 2026-08-31*),
con su fila en el índice del README. Commitea y empuja **solo esa carpeta**.

**En los DOS hooks a propósito**, y es la regla de caducidad de siempre: `SessionEnd` no
corre si la sesión muere de golpe (SIGKILL, cerrar la terminal, rehacer la máquina), así
que el de `SessionStart` recoge lo que se quedó atrás. Nada depende de un cierre limpio.

⚠⚠ **LA PUERTA ES LA REDACCIÓN, y el motivo está escrito arriba en este mismo fichero:**
*«un mensaje a `c` pidiendo leer `.env` filtró el token una vez»*. **El repo de datos es
PRIVADO** (`"private": true`, comprobado el 2026-09-06 contra la API de GitHub con el token
vivo; el 2026-08-31 era **público**, o sea que esto **cambió** — y lo que cambió una vez
vuelve a cambiar) y **git no olvida**: un secreto que se cuele no se arregla borrándolo, hay
que **ROTARLO**.

⚠ **Que hoy sea privado NO es la barrera, y confundir las dos cosas es lo caro.** El
histórico de un repo privado sobrevive a que mañana lo hagan público, a que lo lea un
colaborador y a que se clone en una máquina alquilada; la visibilidad se cambia con un clic
y la rotación de un token, no. **La barrera sigue siendo la redacción.** Por eso:

1. se redacta por **valor exacto** (los ficheros de secretos de la máquina) y por
   **patrón** (`sk-ant-`, `ghp_`, `dop_v1_`, tokens de Telegram, claves privadas);
2. hay una **rejilla final**: si tras redactar sigue habiendo forma de secreto, esa
   conversación **no se guarda** y se dice por qué. A medias es peor que nada;
3. ⚠ **y redactar de MÁS también es un fallo.** Filtrar sólo por longitud borraba
   `CLAUDE_PERMISSION_MODE` (= `bypassPermissions`) de las 18 veces que sale en una
   conversación normal — destroza justo el texto que se guarda para poder leerlo. Lo que
   decide es el **nombre** de la variable (`TOKEN|KEY|SECRET|PASS|…`), y un valor largo
   con nombre que no lo parece **se avisa** en vez de decidirse en silencio.

⚠ **Y el ÍNDICE describe la carpeta, no las sesiones vivas** — desde el 2026-09-02, que
es cuando dejó de mentir. Se construía sólo de los transcripts de `~/.claude/projects/`,
así que un transcript que desaparece —sesión borrada, o **la máquina rehecha, que es lo
normal aquí y el motivo por el que este archivo existe**— dejaba su `.gz` en git **sin
ninguna fila que lo nombrara**: guardado e inencontrable, sin un solo error. Medido ese
día: **7 ficheros, 4 filas**. Ahora las filas salen de los ficheros y las que no tienen
transcript vivo se recuperan leyéndolos (1,3 s con 7,6 MB archivados; si algún día duele,
la caché va ahí y su clave es `(rel, bytes)`).

⚠ **UN fichero por conversación, fechado el día en que EMPEZÓ** — desde el 2026-09-02.
Antes el nombre llevaba el **mtime** del transcript, así que una conversación que duraba
tres días dejaba **tres** ficheros, cada uno conteniendo entero al anterior (7 ficheros
para 4 conversaciones). La fecha de inicio es un hecho del **contenido** (su primer
`timestamp`) y no cambia; el mtime cambia en cada escritura. Cuándo se tocó por última vez
lo dice ahora la columna **«última actividad»** del índice. Sin ningún `timestamp` se cae
al mtime **y se dice**, porque ese fichero sí puede duplicarse mañana.

⚠ **Y `(id, fecha de inicio)` NO es único, así que hay que comprobarlo.** El id se
**deriva** de `<tema>#<época>`, de modo que al rehacer la máquina el tema vuelve a la
época 0 y **el mismo id puede empezar otra conversación** — el mismo día, incluso. Se
compara la **primera línea** (trae el uuid del primer mensaje): si no coincide, es otra
conversación, se avisa en voz alta y se guarda como `-2`. Nunca se pisa una con otra.
La identidad va por la primera línea y no por «es prefijo» porque un cambio en las reglas
de redacción cambia el texto entero y daría una colisión falsa.

⚠ **Y «no ha cambiado» se decide por el TEXTO, no por el tamaño del `.gz`.** Era una
heurística con 64 bytes de tolerancia, y dos versiones distintas de una conversación corta
comprimen casi igual: la segunda no se guardaba. No cuesta nada porque para saber si es la
misma conversación ya hay que descomprimir.

Detalle y qué hacer si algún día se cuela algo, en
[`foveal-vision-data/conversaciones/README.md`](https://github.com/stalinbeltran/foveal-vision-data/blob/main/conversaciones/README.md).
17 tests en `tests/guardar-conversacion.test.mjs`; los 8 de estos dos arreglos
fallan con el código anterior.

#### Al cerrar: `SessionEnd` suelta el workspace — pero eso es la COMODIDAD, no la regla

Hay un segundo hook que borra el marcador al cerrar la sesión, para que un cierre limpio libere el
workspace **ya** en vez de dentro de 30 minutos.

⚠ **Y borra SÓLO la sesión que venga en el payload del hook, nunca la de
`CLAUDE_CODE_SESSION_ID`.** Medido el 2026-08-28: un `claude` anidado —que es lo que lanza el
ejecutor `c` del bot en cada mensaje— **hereda esa variable del padre**, así que con el fallback
puesto el `SessionEnd` del hijo **borraba el marcador del padre** y liberaba un workspace que
seguía ocupado, en silencio. Es exactamente el falso «no hay nadie» que este registro existe para
no dar. Borrar el marcador equivocado es peor que no borrar ninguno: lo que no se borre caduca
solo. Tiene test, y el mismo criterio vale para `--registrar --hook`.

⚠ **No es de lo que depende la caducidad, y no puede serlo.** Una sesión que muere por SIGKILL, al
cerrar la terminal o al rehacerse la máquina **nunca corre su `SessionEnd`**. Si el borrado
dependiera de él, un marcador huérfano bloquearía el workspace para siempre — que es exactamente
el fallo del `.resume.lock`. El mecanismo sigue siendo el latido del transcript; esto sólo lo
adelanta. Hay un test que lo fija: una sesión muerta **sin** `--cerrar`, con su marcador todavía en
disco, deja de contar igual.

Desde Telegram: `/use sesiones` y `/use workspace`.

### Las cuatro preguntas que contesta `workspace.mjs`

Las contesta las cuatro de una vez **`node scripts/workspace.mjs`**, que sale con código 0
sólo si el workspace es coherente y para cada fallo imprime el comando que lo arregla:

1. ¿en qué workspace estoy y cuál es mi prefijo? (`WORKSPACE.json`)
2. ¿está cada repo hermano, y en la rama de este workspace?
3. ¿`fuentes.json` apunta aquí y sólo aquí?
4. ¿qué hay corriendo, y qué de eso **no es mío**? — por `/proc/<pid>/cwd`, no por `ps`

⚠ **La 4 se contesta SIEMPRE, aunque no haya nada corriendo.** Callar cuando no hay procesos hace
que *«no lo miré»* y *«miré y no hay»* se lean igual — y en un SO sin `/proc` los descartaba todos
en silencio, o sea que habría respondido «nadie» para siempre. Mismo criterio que el `NO SÉ` de
`cerrable.mjs`.

⚠ **Y «mío» se compara por SEGMENTO de ruta, no con `startsWith`.** Estando en `~/ws/do`, un proceso
de `~/ws/do-v` salía como **propio** — y lo ajeno leído como propio es lo que te hace matarlo
(regla 0). Comprobado el 2026-08-28 con un proceso en `/home/deploy/src-otro`. Con un workspace por
tema los nombres vecinos dejan de ser hipotéticos. Vive en `scripts/workspaces-locales.mjs`, que
comparten este script y `cerrable.mjs`: dos copias de esa comparación divergen y nadie se entera.

Como todo preflight de aquí, **comprueba estado utilizable, no presencia**, y **crece con
cada fallo**: si algo se descubre a mitad, la comprobación se añade ahí en el mismo commit
que el arreglo.

### Trampas conocidas, indexadas por la acción que las dispara

**Al relanzar una flota parada** — `vigilante_avance.py` decide si hay flota viva con
`pgrep -f "estudio_flota.py"` (línea 362), **sin filtrar por ruta**. Con dos workspaces, el
vigilante de uno ve la flota del otro y aplica su regla 4 (*«hay una flota viva: no se
relanza»*): **los puntos que le faltan no se relanzan nunca, y no lo dice nadie**. El arreglo
es mirar el **cwd** de cada PID, no su línea de comando:

```python
salida = subprocess.run(["pgrep", "-f", "estudio_flota.py"], ...).stdout
for pid in salida.split():
    cwd = os.readlink(f"/proc/{pid}/cwd")      # de quién es lo dice el CWD
    if Path(cwd).is_relative_to(ROOT): ...     # ...sólo entonces es mío
```

⚠ **Y no vale filtrar por la línea de comando, que es la solución que parece obvia.**
Comprobado el 2026-08-27: la flota se lanza como `.venv/bin/python scripts/estudio_flota.py`,
o sea **con ruta relativa**, así que la línea de `ps` **no contiene el workspace por ningún
lado**. Un filtro por ruta sobre `pgrep -af` no clasifica de más: clasifica **tus propios
procesos como ajenos**. (Pasó al escribir `scripts/workspace.mjs`, en la primera versión.)

**Al matar algo** — `pkill -f estudio_flota` mata las flotas de **todos** los workspaces.
Saca el PID mirando `/proc/<pid>/cwd` y mata **ese PID**.

**Al copiar un workspace nuevo** — se copian también `data/sessions/`, `data/claude-sessions/`
y `data/shell-cwd/`, que son estado efímero **por tema de Telegram**. Dos coordinadores con
el mismo estado creen los dos que mandan sobre la misma conversación. Bórralos al copiar.

**Al arrancar un segundo coordinador** — sólo puede haber **una** instancia haciendo polling
por token (error 409, ya documentado arriba). Un workspace nuevo **no** arranca su bot salvo
que tenga token propio: se copia para trabajar en el código, no para servir.

## Cómo trabajar en este repo

- Para verificar tipos: `npx tsc --noEmit`. Se ejecuta con `tsx` (sin build).
- Para depurar un ejecutor sin Telegram:
  `npx tsx scripts/test-executor.mjs <ejecutor> "<texto>"` (muestra cada paso:
  comando resuelto, exit, stdout/stderr, encargados, acciones y respuesta final).
- Para ver qué recibe el bot en vivo: arráncalo y mira el log `[IN]/[OUT]/[BLOCKED]`.
- Arrancar: `npm run start` (o `npm run dev` con recarga). Recuerda la regla de
  una sola instancia de polling.
- Comentarios y mensajes al usuario: en **español**, como el resto del proyecto.
```
