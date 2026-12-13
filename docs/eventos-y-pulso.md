# Investigar una noche sin respuesta: el registro de eventos y el pulso (2026-12-13)

## Por qué existe

El 2026-12-09 a las 01:05 UTC el dueño escribió a `c` en un dev recién rehecho. No hubo
respuesta en 1 h 40 min, y destruyó el dev. Al día siguiente no se pudo saber qué había
pasado, por tres agujeros:

1. **El log de mensajes no guarda comandos.** Tenía el párrafo, pero no el `/use c`. Por eso
   se concluyó que la sesión no se había abierto, y **era falso**: el dueño lo había mandado y
   el bot le había contestado.
2. **El journal del bot muere con la máquina**, y era lo único que decía si el turno había
   empezado, cuándo y cómo acabó.
3. **La conversación de claude a medias no se archiva**: sólo se sube al almacén al empezar o
   al terminar una conversación, y aquélla no terminó nunca.

Y una cuarta cosa, que no es de investigar sino de evitarlo: **no había forma de saber, sin
interrumpirlo, si claude seguía trabajando**. El 2026-12-06 ya habían pasado casi dos horas
preguntando «¿terminaste?».

Pedido por el dueño con estas palabras: *«me gustaría que todo se guarde (incluyendo el "/use
c") … que tengas las herramientas para investigar cuando pasen estas cosas. Y si hay forma de
saber si aún funciona (que no se ha caído claude) sin detener su trabajo, sería bueno»*.

## Las cinco piezas

| | qué | dónde |
|---|---|---|
| A2 | **registro de eventos**: lo que HIZO el bot, comandos incluidos | `scripts/eventos.mjs` → `data/eventos/<día>.jsonl` |
| A3 | **el journal** del servicio, subido al almacén al destruir | `estado-por-tema.mjs --foto --con-journal` |
| B1 | **la conversación de claude a medias**, archivada al destruir | `pre_destroy` del lanzador corre `guardar-conversacion.mjs` |
| C1 | **el pulso**: ¿sigue vivo claude?, sin tocarlo | `scripts/pulso.mjs`, ejecutor `pulso`, `do_droplet.py pulso <máquina>` |
| D1 | **no destruir un dev a mitad de un turno** sin avisar | `do_droplet.py destroy` + `pulso.mjs --ocupado` |

A3, B1 y D1 los dispara el lanzador
([`digital-ocean-dropplet-auto-launching`](https://github.com/stalinbeltran/digital-ocean-dropplet-auto-launching)),
porque es quien destruye. Aquí sólo está el **cómo**: el lanzador sólo sabe correr lo que declara
`services/telegram-coordinator.json` (R7).

## El registro de eventos

Una línea por evento, en `data/eventos/<YYYY-MM-DD>.jsonl`, escrita **según ocurre** (R12):

| `tipo` | cuándo | lo que lleva |
|---|---|---|
| `arranque` | el bot arranca | `pid`, `commit` que corre |
| `entra` | llega un mensaje (Telegram o web) | `sesion`, `origen`, `comando`, `texto` (con `/use c` incluido) |
| `bloqueado` | escribe alguien fuera de la allowlist | su id; **nunca** el texto |
| `sale` | el bot manda algo | `sesion`, `chars`, `texto` (recortado a 2.000) |
| `sesion` | `/use` o `/end` | `accion` (`abre`/`cierra`), `ejecutor` |
| `turno` | empieza / acaba un ejecutor | `fase`, `ejecutor`, `ms`, `ok`, `motivo` si falló |

- **Es aparte del log de mensajes a propósito** (R8). Aquél es la conversación que enseña la
  web; meterle comandos la volvería inconsistente. Éste es «qué pasó».
- **Un turno que empieza y no acaba** deja un `turno empieza` sin su `acaba`, que es justo la
  pista que faltó el 2026-12-09.
- Se **redacta** al escribir y **viaja** en la foto, pasado otra vez por la rejilla. **No se
  restaura** en el dev siguiente: es la vida de UNA máquina (`SOLO_FOTO` en
  `estado-por-tema.mjs`). En el almacén queda en `coordinador/do-<id>/eventos/`.
- Se purga a los 30 días (`COORD_EVENTOS_DIAS`).

## El pulso

```
node scripts/pulso.mjs              el informe
node scripts/pulso.mjs --ocupado    exit 10 si hay trabajo en curso; 0 si no; otro = no sé
```

**Sólo lee.** Junta el latido (`data/coordinador.json`, con su caducidad: un bot muerto no
tiene turnos), los procesos de `/proc` (la CPU del árbol de claude, medida dos veces con 2 s
entre medias), el transcript que claude escribe según trabaja (sus últimos pasos) y el
registro de eventos (los últimos turnos terminados).

⚠ **La lectura es una estimación, y lo dice.** Claude pensando con esfuerzo `max` puede pasar
minutos sin CPU ni pasos, esperando a la API, y por fuera eso es idéntico a estar colgado. Por
eso son tres palabras: **trabajando** (CPU o un paso en los últimos 2 min), **esperando** (sin
nada hasta 20 min) y **sin señales** (más de 20 min). Los dos umbrales son **estimados, no
medidos**: corrígelos aquí cuando haya un caso real.

### Cómo se pide desde el móvil — sesión de ejemplo, **NO ejecutada** todavía

La sesión ocupada no se toca: `/use` en ese tema cambiaría su ejecutor. Se pide desde el
**mini**, o desde otro tema:

```
tú (bot Lanzador) → /use lanzar
bot ← ✅ Sesión abierta con "lanzar". …

tú → pulso dev
bot ← 🫀 Pulso · 2026-12-13 20:40 UTC
      Bot: vivo (latido hace 4 s, arrancado 20:01:12 UTC)

      • Tema principal · c · desde 20:05:11 UTC (35 min)
        claude vivo (pid 41213, conversación continúa) · CPU 63 % ahora mismo
        procesos hijos: bash «bash -c ./gradlew assembleDebug» · java «java -Xmx2g …»
        último paso escrito hace 12 s:
          20:39:51 🔧 Bash: ./gradlew assembleDebug
        → ✅ TRABAJANDO: hay CPU o pasos recientes
```

## D1: no destruir un dev con claude a mitad, y «repetir confirma»

Decidido por el dueño el 2026-12-13. `destroy <nombre> --yes` pregunta antes a cada servicio
que declare `ocupado` (aquí, `pulso.mjs --ocupado`). Si hay trabajo en curso, **la primera vez
no destruye**: dice qué hay en curso y desde cuándo. **Repetir el mismo comando en los 10 min
siguientes destruye.** Sin flags nuevos: el `--yes` de siempre, dos veces.

- `destroy --tag …` (el freno `apagar-do`) **avisa pero no se para**: un freno que se puede
  bloquear no es un freno (R11).
- Si no se puede preguntar (sin SSH, el comando falla) **se avisa y se sigue**: no saber no es
  saber que hay algo en curso.
