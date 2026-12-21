# Sincronización entre dispositivos: casos límite

Cómo decide Kaniyomi qué versión conservar cuando dos dispositivos no coinciden, y cuándo pregunta al usuario.

| Pieza | Archivo |
| --- | --- |
| Reglas (funciones puras) y almacenamiento local | `src/lib/syncResolver.ts` |
| Popup de intervención (M3) y su store | `src/components/SyncInterventionModal.tsx` |
| HTTP y snapshot | `src/lib/socialClient.ts` |

Principio general: **nunca perder avance ni biblioteca en silencio, y preguntar solo si ninguna regla puede decidir.**

## Resumen

| # | Caso | Resolución automática | ¿Popup? |
| --- | --- | --- | --- |
| 1 | Reloj desajustado y retroceso de avance | Gana lo más reciente; lo terminado sigue terminado | Solo si otro dispositivo iba mucho más adelante |
| 2 | Obras borradas que reaparecen, bases perdidas y copias restauradas | Tombstones; volver a añadir o restaurar gana; una pérdida nunca borra | No |
| 3 | Fuente de otro dispositivo | APK ↔ Suwayomi ↔ puente de Anime ↔ nativa | Si no hay equivalente instalado |
| 4 | Categorías distintas | Cambio en un solo lado, o `Default` frente a una con nombre | Si hay dos categorías propias cambiadas a la vez |
| 5 | Misma obra desde dos fuentes | Se conservan ambas hasta que el usuario elija | Sí, una vez |
| 6 | Sin conexión o envío a medias | Cola idempotente | No |
| 7 | Reconciliación | `reconcileSyncState` reúne todo lo anterior | — |
| 8 | La base local cambia las fechas al guardar | Registro de fechas originales | No |
| 9 | Migrar una obra a otra fuente | Avisos `library-carried`, `progress-carried` y `progress-moved` | No |

## 1. Reloj y avance

- Las fechas se comparan en hora del servidor (`serverTime`). Con menos de 2 minutos de diferencia no se corrige nada.
- Un reloj **atrasado** se compensa. Uno **adelantado** solo se limita a la hora actual: restarle la diferencia podría dejar el último avance por detrás de lo que el mismo dispositivo ya subió.
- Para el mismo `(mediaId, itemUrl)`:
  1. Si el usuario lo marcó como no leído (`resetAt`), se descarta todo lo anterior a ese momento, salvo lo que una migración trajo después (caso 9).
  2. Si un lado está terminado, queda `completed = true` con la mayor `position`.
  3. Si no, gana el `updatedAt` más reciente. En un empate, la posición más avanzada.
- «Marcar como no leído» borra la fila local, así que hay que encolar `progress-reset`. `resetAt` viaja en el propio avance: el servidor conserva los campos que no conoce.
- **Popup:** solo si otro dispositivo (`deviceId` distinto) iba más de un 25 % por delante y ambos avanzaron desde la última sincronización. Mientras tanto vale lo más reciente.

## 2. Borrados

- Cada borrado se guarda en `kaniyomi:sync.tombstones` como `{ mediaId, deletedAt }`.
- `addedAt > deletedAt`: se volvió a añadir y se conserva. En otro caso sigue borrada, aunque se haya leído después en otro dispositivo. El historial no se borra.
- El servidor compara con `lastUpdatedAt`, que también cambia al leer. Por eso el tombstone se envía con una fecha que no sea anterior a esa.

«Borrar historial» encola un solo aviso, `progress-cleared`, con el tipo y la fecha: es un «no leído» para todas las filas de ese tipo hasta entonces, aquí y en la nube. El historial y las marcas de leído son **las mismas filas** en la base local, así que los capítulos también quedan sin leer, y así lo dice el diálogo. Lo que se lea después, en cualquier dispositivo, se conserva. Sin sesión solo afecta a este dispositivo.

Protección contra vaciados:

- La **primera sincronización** de una cuenta (sin `lastSyncAt`) solo añade: no envía ningún borrado.
- Una obra que falta respecto al baseline **sin tombstone** se perdió aquí (una base dañada, una copia antigua restaurada) y se recupera de la nube, aunque queden otras. Todo lo que quita obras a petición del usuario deja un tombstone, así que el baseline nunca provoca borrados.

Restaurar una copia de seguridad (`noteRestore`):

- Las filas vuelven con sus fechas antiguas, así que un borrado o un «no leído» posterior las desharía. Se encola un aviso `restored` con todas las obras que recuperaron algo: para el servidor vuelven a añadirse en `at` y su avance lleva `carriedAt = at` (caso 9).
- Lo que se leyó, se marcó o se quitó **después** de restaurar, aquí o en otro dispositivo, sigue ganando. Un avance más reciente o ya terminado también.
- Es un solo aviso agrupado por fuente (6.000 obras ocupan unos 300 KB), sirve sin sesión y se confirma como el resto de la cola. Si una mitad está desactivada, espera a que se active.
- Si la biblioteca estaba vacía, se descarta el baseline: lo acordado con el servidor no dice nada de una copia antigua.

## 3. Fuentes

`resolveCrossDeviceSource` prueba en este orden:

1. La misma fuente instalada → `ready`.
2. El mismo id numérico como APK, en Suwayomi (manga) o en el puente de Anime → `auto-mapped`.
3. La fuente nativa del mismo sitio **y el mismo idioma** → `auto-mapped`. Una fuente de MangaDex en francés no se convierte en `mangadex-en`.
   Una fuente `backup:<n>` (restaurada de una copia de Mihon o Aniyomi sin su extensión) se busca por ese mismo número. Si faltan varias, sale **un solo aviso** por tipo, con los nombres que traía la copia (`context.backupNames`).
4. Suwayomi o Anime Bridge no responden → `deferred`. Sus fuentes desaparecen de la lista, pero eso no significa que falten. Sin sesión en Comunidad no se les pregunta, y el resultado lleva `login: true` para ofrecer «Iniciar sesión».
5. Nada de lo anterior → `missing`, con las opciones posibles en este dispositivo.

| Dispositivo | Manga | Anime |
| --- | --- | --- |
| Android | Instalar APK · Suwayomi (si está activo) · Migrar | Instalar APK · Migrar |
| PC | Suwayomi (si está activo) · Migrar | Puente de Anime (si está activo) · Migrar |

Detalles a tener en cuenta:

- El núcleo Rust usa `suwayomi:<id>`, con **un** solo `:`. Se aceptan `suwayomi:` y `suwayomi::`, y se devuelve siempre el id instalado.
- `lookup` indica cómo abrir la obra. Con `url` sirve la URL guardada. Con `title` hay que buscarla por título, porque Suwayomi usa números internos y las fuentes nativas otras rutas.
- Los ids guardados **no se reescriben**: cada dispositivo aplica su propio `sourceMappings`. Si no, dos dispositivos se corregirían el uno al otro sin fin.
- Un id de Suwayomi no contiene el paquete. Para ofrecer la instalación hace falta pasar `context.catalog`.

## 4. Categorías

Cada obra tiene una sola categoría. Se compara con el baseline (`kaniyomi:sync.baseline`) porque cambiar de categoría no modifica `lastUpdatedAt` en la base local.

1. Iguales sin contar mayúsculas (`''`, `Por defecto` y `Default` son la misma) → nada que hacer.
2. Según el baseline solo cambió un lado → gana ese cambio. Así se puede sacar una obra de su categoría a propósito.
3. `Default` frente a una con nombre → gana la que tiene nombre.
4. Dos categorías propias, cambiadas en ambos lados desde la última sincronización → **popup**.
5. Sin datos para saberlo (primera sincronización) → la más reciente.

Mientras el conflicto sigue abierto, la obra conserva su categoría local, no se sube y mantiene su baseline anterior. No se ofrece «Combinar» porque una obra no puede estar en dos categorías.

## 5. Obras duplicadas

- Se detectan por tipo y título normalizado (sin mayúsculas, tildes ni signos) cuando llega de la nube una obra que aquí ya existe con otra fuente. Dos copias que ya estaban en el dispositivo se respetan.
- **Combinar** conserva la de este dispositivo y mueve el avance por número de capítulo. Lo que no tenga equivalente se queda en el historial. Si la fuente no responde, no se toca nada.
- **Conservar ambas** no cambia nada.

## 6. Sin conexión

- `kaniyomi:sync.pendingOps` guarda `library-upsert`, `library-delete`, `category-set`, `progress`, `progress-reset` y los tres avisos de una migración (caso 9).
- Solo queda el último cambio de cada elemento, y aplicar la cola dos veces da el mismo resultado. Los avisos de una migración son la excepción: cada uno se conserva, porque cada migración mueve capítulos distintos.
- Para varios cambios a la vez, `queuePendingOps` escribe la cola una sola vez. Devuelve `false` si no cupo en `localStorage`.
- Se confirma **después** de que el servidor acepte el envío (`confirmPendingOps`). Lo que cambió mientras se enviaba sigue en la cola.
- Sin `localStorage` (bloqueado o lleno), la cola dura lo que dure la sesión.

- Si la sincronización automática falla, el siguiente intento espera el doble que el anterior (1, 2, 4… hasta 30 minutos). Se reintenta enseguida al recuperar la conexión, al volver a la app o con «Sincronizar ahora».

## 7. Orden de una sincronización

```ts
const remote = await fetchSnapshot();               // 1. leer antes de enviar
const { library, progress, categories } = await collectLocalSyncData();
const ops = readPendingOps(account);                // después de la base: así no falta el aviso de nada de lo leído
const result = reconcileSyncState(
  { library, progress, categories, tombstones: readTombstones(account) },
  remote,
  { lastSyncAt, baseline, applied: readAppliedLedger(), pendingOps: ops, deviceId: getDeviceId(),
    installedExtensions, context, snoozed: readSnoozedInterventions() },
);
// 2. escribir result.plan.local con rawApi() y anotar las fechas originales (caso 8)
await pushSnapshot({ ...result.plan.push, deviceId: getDeviceId() });   // 3. enviar
confirmPendingOps(ops);                             // 4. confirmar
saveTombstones(result.tombstones, account);
// baseline: buildSyncBaseline(await rawApi().getLibrary(), result.unsettledMediaIds, baseline)
publishSyncInterventions(result.interventions);     // 5. preguntar lo que quede
```

- El antiguo `syncNow()` (ya eliminado) enviaba antes de leer. Con ese orden, el servidor aplicaba su «gana el último» y estas reglas llegaban tarde; por eso todo pasa por `runFullSync`.
- El baseline se crea con lo que hay **de verdad** en la base tras escribir, no con `mergedLibrary`. Una obra que la base rechazó parecería borrada en la siguiente sincronización.
- `lastSyncAt` y el baseline deben ser **de la cuenta actual**. El `syncMeta` de `socialClient` no distingue cuentas.
- `autoResolved` trae los mensajes para el registro de Ajustes → Sincronización.

## 8. Fechas que cambia la base local

`addToLibrary` guarda la hora actual. Sin corregirlo, recibir una obra parecería añadirla (y anularía un borrado anterior). `saveProgress` conserva la fecha recibida, salvo que la fila guardada sea más nueva.

Tras cada escritura hay que llamar a `recordAppliedLibrary` o `recordAppliedProgress` y guardar el resultado con `saveAppliedLedger` (`kaniyomi:sync.applied`). La fecha original se usa mientras la fila no vuelva a cambiar.

`localStorage` tiene unos 5 MB, así que solo se anota lo imprescindible: del avance, las filas que no conservaron su fecha y, con el reloj atrasado, todas (si no, la corrección del caso 1 las adelantaría). `pruneAppliedLedger` quita en cada sincronización las notas que ya no dicen nada.

## 9. Migrar a otra fuente

Lo migrado conserva sus fechas originales (`addedAt`, `updatedAt`), que son las que ve el usuario. Pueden ser anteriores a un borrado o a un «marcar como no leído» del título nuevo, así que por sí solas perderían. Por eso `applyMigration` encola avisos, uno por obra y de unos bytes por capítulo:

| Aviso | Qué dice | Efecto |
| --- | --- | --- |
| `library-carried` | La obra entró en la biblioteca en `at` | Se sube con `addedAt` no anterior a `at` y anula un borrado previo. Si ya no está aquí, no hace nada: nunca devuelve una obra quitada después |
| `progress-carried` | El avance de la obra se trajo en `at` | Sus filas llevan `carriedAt` / `keptAt`, y un «no leído» o una migración decididos antes no las borran |
| `progress-moved` | Estas filas salieron del título anterior | Se borran solo hasta la fecha y el punto que se llevaron (`moved`). Si otro dispositivo leyó más, lo suyo se conserva |

- `carriedAt`, `keptAt` y `moved` viajan en el avance, como `resetAt`. Una versión anterior de la app los ignora sin perder nada.
- Los avisos se encolan **antes** de escribir y otra vez al terminar: si la app se cierra a medias no falta ninguno, y una sincronización en curso no los confirma antes de tiempo.
- Una fila que no se pudo leer (`unreadable` en `getProgressPage`) no cuenta como borrada, y el `progress-carried` de su obra no se confirma hasta que se lea.
- Sin sesión también se encolan los dos primeros, sin cuenta, y valen para la primera que inicie sesión. `progress-moved` no: la primera sincronización de una cuenta solo añade.
- Si la cola no cabe en `localStorage`, la migración avisa de que hay que sincronizar antes de cerrar la app.

Límites conocidos:

- Lo que otro dispositivo leyó en el título anterior después de migrar se queda en su historial; no pasa solo al título nuevo.
- Migrar sin sesión no limpia en la nube el avance del título anterior, que vuelve al historial al iniciar sesión.
- Si dos dispositivos sin conexión migran la misma obra a fuentes distintas, quedan las dos.

## Popup de intervención

- Hoja inferior en móvil y diálogo desde 640 px.
- Se abre solo cuando una sincronización encuentra algo **nuevo**. También se puede abrir desde el detalle de una obra (`requestSyncIntervention`) o desde Ajustes (`openSyncInterventions`).
- Instalar muestra el progreso en la propia fila y termina con una marca de verificación. Si falla, explica el motivo y permite reintentar. La instalación continúa aunque se cierre el popup.
- **Omitir por ahora** lo oculta una semana. Cerrar el popup no descarta nada.
- Las elecciones se guardan aquí y se encolan como `decided`, de modo que la siguiente sincronización las sube sin volver a preguntar.
