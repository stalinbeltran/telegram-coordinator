---
name: nivelador-clave-firma
description: la clave de firma de la app Android nivelador-volumen-android se perdió con el dev anterior (2026-12-13); publicar una release nueva obliga a desinstalar
metadata:
  type: project
---
La app `nivelador-volumen-android` (Redmi 12 del dueño) firmaba sus releases v0.1.1–v0.3.5 con
`~/.config/nivelador/nivelador.jks` de un dev ya destruido. El 2026-12-13 no estaba en el dev nuevo,
ni en el almacén, ni en el llavero; los secretos de Actions dan 403 con el token de Claude, y el
README dice que nunca se llegaron a cargar.

**Why:** una APK con otra clave no se instala encima: desinstalar borra ajustes, calibración y el
historial de ajustes (que sirve para diagnosticar).

**How to apply:** antes de publicar una release, preguntar si recuperó la clave; si se genera una
nueva, respaldarla en el almacén (no sólo en `~/.config` del dev) y pedir que comparta el historial
desde la app antes de desinstalar. Ver [[revisor-en-vivo-en-el-dev]] para el patrón de apps del dueño.
