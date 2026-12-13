---
name: nivelador-clave-firma
description: clave de firma de la app Android nivelador: la vieja se perdió (2026-12-13); la NUEVA está en el almacén, foveal-vision-data/claves/nivelador/
metadata:
  type: project
---
La app `nivelador-volumen-android` (Redmi 12 del dueño) firmaba sus releases v0.1.1–v0.3.5 con
`~/.config/nivelador/nivelador.jks` de un dev ya destruido. El 2026-12-13 no estaba en el dev nuevo,
ni en el almacén, ni en el llavero; los secretos de Actions dan 403 con el token de Claude, y el
README dice que nunca se llegaron a cargar.

El dueño eligió clave nueva (es nuevo en Android, no sabía que existía). Desde v0.4.6 se firma con
una clave nueva respaldada en `foveal-vision-data/claves/nivelador/` (jks + contraseña + README con
cómo usarla). En un dev nuevo, copiarla a `~/.config/nivelador/` antes de `assembleRelease`.

**Why:** una APK con otra clave no se instala encima; perderla otra vez obliga a desinstalar.

**How to apply:** nunca generar otra clave; restaurar la del almacén. Releases: versionCode > 6.
