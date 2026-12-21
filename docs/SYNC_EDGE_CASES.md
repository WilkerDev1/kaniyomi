# Sincronización entre dispositivos: casos límite

Cómo decide Kaniyomi qué versión conservar cuando dos dispositivos no coinciden, y cuándo pregunta al usuario.

| Pieza | Archivo |
| --- | --- |
| Reglas (funciones puras) y almacenamiento local | `src/lib/syncResolver.ts` |
| Popup de intervención (M3) y su store | `src/components/SyncInterventionModal.tsx` |
| HTTP y snapshot | `src/lib/socialClient.ts` |
| Subida por partes | `src/lib/syncUpload.ts` |
| Filas dañadas | `src/lib/syncRows.ts` |
| Lo personal de cada cuenta en un mismo dispositivo | `src/lib/keeper.ts`, `src/lib/syncOwner.ts` |
| Registros de migración: reglas y mudanza | `src/lib/migrationRecords.ts`, `src/lib/migrationFollow.ts` |

Principio general: **nunca perder avance ni biblioteca en silencio, y preguntar solo si ninguna regla puede decidir.**

## Resumen

| # | Caso | Resolución automática | ¿Popup? |
| --- | --- | --- | --- |
| 1 | Reloj desajustado y retroceso de avance | Gana lo más reciente; lo terminado sigue terminado | Solo si otro dispositivo iba mucho más adelante |
| 2 | Obras borradas que reaparecen, bases perdidas y copias restauradas | Tombstones; volver a añadir o restaurar gana; una pérdida nunca borra | No |
| 3 | Fuente de otro dispositivo | APK ↔ Suwayomi ↔ puente de Anime ↔ nativa | Si no hay equivalente instalado |
| 4 | Categorías distintas | Cambio en un solo lado, o `Default` frente a una con nombre | Si hay dos categorías propias cambiadas a la vez |
| 5 | Misma obra desde dos fuentes | Se conservan ambas hasta que el usuario elija | Sí, una vez |
| 6 | Sin conexión, envío a medias o biblioteca enorme | Cola idempotente y subida por partes | No |
| 7 | Reconciliación | `reconcileSyncState` reúne todo lo anterior | — |
| 8 | La base local cambia las fechas al guardar | Registro de fechas originales | No |
| 9 | Migrar una obra a otra fuente | Registros de migración, iguales en todos los dispositivos | No |
| 10 | App demasiado antigua para el servidor | Pausa sin perder nada | Un aviso con «Actualizar» |
| 11 | Cambiar de cuenta, migrar o leer durante una sincronización | Se detiene o empieza de nuevo; nada se mezcla ni se pierde | No |
| 12 | Otra cuenta entra en un dispositivo que ya tiene la biblioteca de alguien | No se sincroniza nada hasta que el usuario elija | Siempre |
| 13 | Una fila dañada | Se repara o se deja fuera, y el resto se sincroniza | No |

## 1. Reloj y avance

- Las fechas se comparan en hora del servidor (`serverTime`). Con menos de 2 minutos de diferencia no se corrige nada.
- Un reloj **atrasado** se compensa. Uno **adelantado** solo se limita a la hora actual: restarle la diferencia podría dejar el último avance por detrás de lo que el mismo dispositivo ya subió.
- Para el mismo `(mediaId, itemUrl)`:
  1. Si el usuario lo marcó como no leído (`resetAt`), se descarta todo lo anterior a ese momento, salvo lo que una migración trajo después (caso 9).
  2. Si un lado está terminado, queda `completed = true` con la mayor `position`.
  3. Si no, gana el `updatedAt` más reciente que tenga posición. En un empate, la más avanzada.
- Los puntos 2 y 3 son la misma regla con la que se restaura una copia (`src/lib/joinProgress.ts`), con los mismos casos de prueba.
- «Marcar como no leído» borra la fila local, así que hay que encolar `progress-reset`. `resetAt` viaja en el propio avance: el servidor conserva los campos que no conoce.
- **Popup:** solo si otro dispositivo (`deviceId` distinto) iba más de un 25 % por delante y ambos avanzaron desde la última sincronización. Mientras tanto vale lo más reciente.

## 2. Borrados

- Cada borrado se guarda en `kaniyomi:sync.tombstones` como `{ mediaId, deletedAt }`.
- `addedAt > deletedAt`: se volvió a añadir y se conserva. En otro caso sigue borrada, aunque se haya leído después en otro dispositivo. El historial no se borra.
- El servidor compara con `lastUpdatedAt`, que también cambia al leer. Por eso el tombstone se envía con una fecha que no sea anterior a esa, y con la verdadera aparte (`removedAt`): si no, volver a añadir la obra justo después parecería anterior a quitarla.

«Borrar historial» encola un solo aviso, `progress-cleared`, con el tipo y la fecha: es un «no leído» para todas las filas de ese tipo hasta entonces, aquí y en la nube. El historial y las marcas de leído son **las mismas filas** en la base local, así que los capítulos también quedan sin leer, y así lo dice el diálogo. Lo que se lea después, en cualquier dispositivo, se conserva. Sin sesión solo afecta a este dispositivo.

Protección contra vaciados:

- La **primera sincronización** de una cuenta (sin `lastSyncAt`) solo añade: no envía ningún borrado.
- Una obra que falta respecto al baseline **sin tombstone** se perdió aquí (una base dañada, una copia antigua restaurada) y se recupera de la nube, aunque queden otras. Todo lo que quita obras a petición del usuario deja un tombstone, así que el baseline nunca provoca borrados.

Restaurar una copia de seguridad (`noteRestore`, que llaman `restoreTachibk` y `restoreBackupFile`):

- Las filas vuelven con sus fechas antiguas, así que un borrado o un «no leído» posterior las desharía. Se encola un aviso `restored` con todas las obras que recuperaron algo: para el servidor vuelven a añadirse en `at` y su avance lleva `carriedAt = at` (caso 9).
- Lo que se leyó, se marcó o se quitó **después** de restaurar, aquí o en otro dispositivo, sigue ganando. Un avance más reciente o ya terminado también.
- Es un solo aviso agrupado por fuente (6.000 obras ocupan unos 300 KB), sirve sin sesión y se confirma como el resto de la cola. Si una mitad está desactivada, espera a que se active.
- Se anota **antes** de escribir la primera fila de un `.json`, con todas las obras de la copia, y al terminar o al detenerse, con las que se restauraron: si la app se cierra a medias, lo escrito también cuenta.
- Mientras se restaura, la sincronización espera (`restoreTurn`). Si ya había leído la base, empieza de nuevo.
- Solo se anota si se eligió restaurar los títulos: unos ajustes, categorías o repositorios sueltos no cambian nada de esto. Sin el progreso de la copia, el aviso lleva `half: 'library'`: la obra vuelve, y su avance se resuelve como siempre.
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
- **Combinar** conserva la de este dispositivo, deja un registro de migración (si en otro se eligió lo contrario, se queda una de las dos) y mueve el avance por número de capítulo. Lo que no tenga equivalente se queda en el historial. Si la fuente no responde, no se toca nada.
- **Conservar ambas** no cambia nada.

## 6. Sin conexión

- `kaniyomi:sync.pendingOps` guarda `library-upsert`, `library-delete`, `category-set`, `progress`, `progress-reset`, `progress-cleared`, `restored`, `joined` (caso 11) y los tres avisos de una migración (caso 9).
- Solo queda el último cambio de cada elemento, y aplicar la cola dos veces da el mismo resultado. Los avisos de una migración son la excepción: cada uno se conserva, porque cada migración mueve capítulos distintos.
- Para varios cambios a la vez, `queuePendingOps` escribe la cola una sola vez. Devuelve `false` si no cupo en `localStorage`.
- Se confirma **después** de que el servidor acepte el envío (`confirmPendingOps`). Lo que cambió mientras se enviaba sigue en la cola.
- Sin `localStorage` (bloqueado o lleno), la cola dura lo que dure la sesión.
- La subida va en partes de hasta 1 MB o 2.500 filas (`uploadPlan`): primero lo que se añade, después las migraciones y al final lo que desaparece, así que un corte en cualquier punto deja un estado válido. No se guarda por dónde iba: la siguiente vez se compara con el servidor y solo se envía lo que falta.
- Si una parte resulta demasiado grande (`413`) o lenta, se divide en dos. A un servidor anterior, que contesta a cada parte con todo lo que tiene, se le envían partes de 8 MB.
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
    installedExtensions, context, snoozed: readSnoozedInterventions(), migrations: unsentMigrations(account) },
);
// 2. escribir result.plan.local con rawApi() y anotar las fechas originales (caso 8)
await uploadPlan(peer, result.plan.push, externalRepos, getDeviceId()); // 3. enviar, por partes
confirmPendingOps(ops);                             // 4. confirmar
saveTombstones(result.tombstones, account);
// baseline: buildSyncBaseline(await rawApi().getLibrary(), result.unsettledMediaIds, baseline)
publishSyncInterventions(result.interventions);     // 5. preguntar lo que quede
await followMigrations({ follow: result.follow, … });  // 6. mudar lo leído en obras migradas; si hubo algo, otra vuelta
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

Cada migración deja un **registro** («esta obra ahora es aquella») en `kaniyomi:sync.migrations`, también sin sesión. Viaja al servidor, que solo lo guarda y lo reparte, y cada dispositivo saca de todos ellos la misma conclusión (`src/lib/migrationRecords.ts`):

| Campo | Para qué |
| --- | --- |
| `id`, `from`, `to`, `at`, `device` | Qué obra pasó a ser cuál y cuándo. El primero que llega con un `id` no cambia nunca |
| `after` | Registros que ese dispositivo ya conocía de esas obras: este se decidió después, diga lo que diga el reloj |
| `category`, `leave` | La categoría que tenía, y lo que el usuario eligió no llevarse |
| `entry` | Datos de la obra nueva, por si hay que crearla donde no se ha recibido |

`resolveMigrations` los repasa por orden de fecha (y siempre después de los que cada uno conocía). El resultado no depende del orden de llegada ni de cuántas veces lleguen:

| Caso | Resultado |
| --- | --- |
| A→B y luego B→C, aunque sea en dos dispositivos | Todo en C |
| A→B y A→C sin conexión, sin saber el uno del otro | Gana la última, y lo de la otra va detrás |
| A→B aquí y B→A allí | Gana la última; la otra desaparece y nunca se pierden las dos |
| B→A después de A→B | A vuelve a ser una obra normal |
| A vuelve a añadirse a propósito | Se conservan las dos |
| B se quita después | No vuelven ni A ni B |
| «Copiar» | No es una migración: no deja registro |
| «Combinar» dos obras repetidas (caso 5) | Deja el mismo registro que una migración |

Con eso, cada sincronización:

1. Quita de la biblioteca lo que ya es otra obra, y añade la nueva si aquí faltaba.
2. Lleva a la obra nueva lo que quede en la anterior (`src/lib/migrationFollow.ts`): capítulos leídos después en otro dispositivo, posiciones, marcadores, categoría y seguimiento. Se empareja por número de capítulo, como en «Migrar», y nunca retrocede lo que la nueva ya tenga.
3. Si algo se movió, sincroniza otra vez para que llegue al resto.

Lo que no se puede emparejar **sigue visible en la obra anterior** y se vuelve a intentar: si la fuente no responde, entre 5 minutos y 6 horas después; si no tiene ese capítulo, entre 12 horas y 14 días después. «Sincronizar ahora» lo intenta enseguida.

El servidor guarda 5.000 registros (o 4 MB) por usuario y quita los más antiguos. Es seguro: el tombstone de la obra anterior sigue ahí, y solo dejaría de mudarse lo que leyera en ella un dispositivo desconectado desde entonces. Aquí se conservan 2.000 ya enviados por cuenta. Los que se hicieron sin sesión pasan a la primera cuenta que sincronice, y solo a esa.

### Fechas

Lo migrado conserva sus fechas originales (`addedAt`, `updatedAt`), que son las que ve el usuario. Pueden ser anteriores a un borrado o a un «marcar como no leído» del título nuevo, así que por sí solas perderían. Por eso `applyMigration` encola además unos avisos, de unos bytes por capítulo:

| Aviso | Qué dice | Efecto |
| --- | --- | --- |
| `library-carried` | La obra entró en la biblioteca en `at` | Se sube con `addedAt` no anterior a `at` y anula un borrado previo. Si ya no está aquí, no hace nada: nunca devuelve una obra quitada después |
| `progress-carried` | El avance de la obra se trajo en `at` | Sus filas llevan `carriedAt` / `keptAt`, y un «no leído» o una migración decididos antes no las borran |
| `progress-moved` | Estas filas salieron del título anterior | Se borran solo hasta la fecha y el punto que se llevaron (`moved`). Si otro dispositivo leyó más, lo suyo se conserva y pasa a la obra nueva |

- `carriedAt`, `keptAt` y `moved` viajan en el avance, como `resetAt`. Una versión anterior de la app los ignora sin perder nada.
- Los avisos se encolan **antes** de escribir y otra vez al terminar: si la app se cierra a medias no falta ninguno, y una sincronización en curso no los confirma antes de tiempo.
- Una fila que no se pudo leer (`unreadable` en `getProgressPage`) no cuenta como borrada, y el `progress-carried` de su obra no se confirma hasta que se lea.
- Si la cola no cabe en `localStorage`, la migración avisa de que hay que sincronizar antes de cerrar la app.
- `quietMediaIds` dice al servidor qué obras de la subida no son novedad (migradas, restauradas o unidas), para que los amigos no las vean como recién añadidas. Los capítulos traídos se reconocen por `carriedAt`.

### Límites conocidos

- Marcadores y seguimiento solo están en cada dispositivo: cada uno muda los suyos.
- Un capítulo a medias en A, más adelantado pero más antiguo que el de B, se queda en A.
- Con un servidor anterior a los registros todo funciona como en la 0.4.2: lo que otro dispositivo lea después en A se queda en A. Los registros esperan y se envían cuando el servidor los admite.
- Si la base del servidor se restaura de una copia antigua, los registros posteriores a ella no se vuelven a enviar.
- Una fila restaurada que en la nube estaba borrada se sube con una fecha posterior a ese borrado: en el Historial de los **otros** dispositivos aparece con esa fecha.

## 10. Versión del protocolo

Cada petición lleva `?protocol=<n>` (`SYNC_PROTOCOL` en `socialClient.ts` y en `sync-server/src/api.rs`). Va en la dirección y no en una cabecera porque el CORS de los servidores anteriores solo deja pasar tres. Hasta la 0.4.2 no se enviaba: cuenta como 1.

Si el servidor exige una más alta (`KANIYOMI_MIN_SYNC_PROTOCOL`), responde `426` antes de leer o guardar nada:

- La app muestra **un** aviso por sesión, «Actualiza Kaniyomi para seguir sincronizando», con el botón «Actualizar». Nunca durante un capítulo o un episodio.
- La sincronización queda en pausa: lo intenta cada hora, al volver a la app (como mucho una vez por minuto) y con «Sincronizar ahora».
- Todo lo demás funciona igual y los cambios se quedan en la cola. No se cierra la sesión.
- La 0.4.2 recibe el mismo texto como error, no pierde nada y al actualizar sube todo lo pendiente, también sus migraciones (`tests/sync-server.test.mts`).

## 11. Lo que pasa durante una sincronización

**Otra cuenta.** Una ronda es de la cuenta con la que empezó (`SyncPeer`: cuenta, servidor y token, leídos una sola vez). Se comprueba antes de cada parte de la subida y de cada escritura, también al migrar, al mudar capítulos y al responder al popup. Si cambió:

- La ronda se detiene (`AccountChangedError`). La cuenta nueva no recibe ni guarda nada de la anterior, y tiene su propia sincronización.
- La cola, los tombstones y los registros de migración esperan a que vuelva su dueña.
- Una respuesta que llega tarde (`/me`, un `401`) no cambia la sesión nueva ni la cierra.
- Al cerrar sesión, el servidor olvida la clave de este dispositivo y solo esa (`POST /api/auth/logout`). Nadie espera por ello: sin conexión, o con un servidor anterior, la sesión se cierra igual aquí y la clave sigue siendo válida allí.

**La biblioteca del dispositivo es de otra cuenta** (`syncOwner.ts`, `mustOwnLibrary`). La primera ronda de una cuenta se queda con la biblioteca que encuentra y lo anota en `kaniyomi:sync.owner`; con una versión anterior, la dueña es la última cuenta que sincronizó. Si entra otra, ninguna ronda llega a preguntar al servidor: la automática abre la pregunta una vez y «Sincronizar ahora» siempre. La misma persona desde otra dirección del servidor no cuenta como otra.

- **Usar solo lo de esta cuenta**: comprueba que la nube responde, guarda una copia «Al cambiar de cuenta» (aparte de las automáticas, que no la desplazan) y vacía biblioteca, historial y categorías. Antes de quitar la primera obra olvida baseline, fechas, tombstones, cola y migraciones de todas las cuentas: el dispositivo queda como recién instalado, y si la app se cierra a medias nada de lo que falta parece quitado por el usuario.
- **Unir las dos bibliotecas**: como una primera sincronización. Lo que se quitó sin sesión iniciada, o el historial borrado mientras esperaba la pregunta, no se quita de la cuenta. Un aviso `joined` en la cola hace que lo que ya estaba aquí suba sin ser novedad para los amigos (`quietMediaIds` y `carriedAt`, como en una migración); no cambia quién gana y dura hasta que han subido las dos mitades.
- Sin biblioteca ni historial no hay nada que mezclar, y no pregunta.
- La biblioteca, el historial y las categorías se quitan en una sola transacción (`clear_library`): o todo o nada.

**Lo que llega se escribe por lotes** de 200 filas (`save_progress_rows`, `add_library_rows`): en Android, una llamada por fila tardaba minutos con miles de títulos. Una fila rechazada no detiene las demás. Si cambia la cuenta o alguien espera su turno, termina el lote que ya iba y no empieza otro. Los títulos guardan la fecha en que se añadieron a la cuenta, no la de llegada.

**Categorías.** El servidor solo conoce la de cada obra, no su orden, ni las ocultas, ni las vacías. Antes de quitarlas se anotan para su cuenta (`kaniyomi:sync.categories`) y, cuando vuelve, se crean en el mismo orden antes de recibir sus obras. Entre dispositivos distintos el orden sigue sin viajar.

**Seguimientos y marcadores** (`keeper.ts`). Solo están en este dispositivo y son de una persona, así que van con la biblioteca:

- Con «Usar solo lo de esta cuenta», o si la anterior no dejó nada, sus sesiones de AniList y MyAnimeList, los vínculos de las obras y los marcadores se apartan a su nombre y los de la cuenta que entra se ponen en uso. Al volver, cada una encuentra los suyos. Con «Unir» se quedan, y se les suma lo que esa cuenta tuviera apartado. Si las dos tenían sesión en el mismo seguimiento, se usa la de la cuenta que entra y la otra se aparta para su dueña: nunca se escribe en la lista de otra persona.
- Lo que está en uso, de quién es y lo apartado comparten la misma clave de `localStorage`: el cambio es **una sola escritura**, antes de quitar la primera obra. Cerrar la app en cualquier punto nunca deja las sesiones de una cuenta en manos de otra, ni las pierde. Si no cabe, no se quita nada.
- Una actualización que estaba en camino no envía ninguna petición más. Si MyAnimeList renovó la sesión mientras tanto, la nueva se guarda con la cuenta a la que pertenece.
- La copia de seguridad y las pantallas solo ven lo que está en uso.
- Mientras la pregunta sigue sin contestar, la biblioteca es de la primera cuenta y sus seguimientos siguen en uso. Hasta entonces no se puede conectar AniList ni MyAnimeList, ni restaurar inicios de sesión de una copia (`loginsMustWait`): irían a nombre de la otra.

**Una migración o una restauración.** Las que escriben en la base se turnan (`databaseTurn`, `changeTurn`):

- Si algo cambió desde que la ronda leyó la base, no escribe: empieza de nuevo. La segunda vez lee y escribe dentro de su turno y sin usar la red.
- Mientras la ronda escribe cede el paso, entre una fila y otra, a la migración o restauración que espere: una primera descarga de 27.000 capítulos tarda medio minuto. Lo escrito vale, como en un corte (§7), y la ronda vuelve a leer la base antes de seguir. La segunda vez cede solo cuando ha escrito al menos 200 filas y tanto tiempo como tardó en leer, y sigue con la misma respuesta del servidor: así una migración masiva no la hace repetirse ni descargar sin fin.
- Lo que un intento decidió o tuvo que preguntar se muestra al terminar, aunque el siguiente ya no lo encuentre porque la fila está escrita.
- Una migración que tiene que esperar muestra «Esperando a que se guarden otros cambios…».

**Leer un capítulo.** No espera a nadie. Las filas que hay que borrar se borran solo si siguen como se leyeron (`deleteProgressRows`, de 1.000 en 1.000), de modo que lo leído mientras tanto se queda.

**Quitar una obra.** Si la ronda ya lo tuvo en cuenta, el tombstone queda con la fecha acordada con el servidor. Con la de un reloj adelantado ganaría a lo que otro dispositivo hiciera después.

## 12. Filas dañadas

El servidor rechaza la parte entera (`400` o `422`) si una sola fila tiene un tipo que no espera. Para que una no detenga a las demás:

1. Al leer la base se arregla lo que tiene arreglo (`syncRows.ts`): una fecha o un número que no lo son, un estado desconocido, medio emoji al final de un título. Sin identificador o sin tipo no hay nada que sincronizar, y se deja fuera.
2. Si aun así el servidor rechaza una parte, se divide hasta dar con la fila, que se deja fuera hasta que cambie o se reinicie la app. Con 25 rechazos seguidos y nada aceptado, el problema no son las filas y la sincronización falla.

Lo que se deja fuera sigue en el dispositivo. El registro lo dice una vez (`sync.row_left_out`) y Ajustes muestra «N elementos dañados sin sincronizar».

## Popup de intervención

- Hoja inferior en móvil y diálogo desde 640 px.
- Se abre solo cuando una sincronización encuentra algo **nuevo**. También se puede abrir desde el detalle de una obra (`requestSyncIntervention`) o desde Ajustes (`openSyncInterventions`).
- Instalar muestra el progreso en la propia fila y termina con una marca de verificación. Si falla, explica el motivo y permite reintentar. La instalación continúa aunque se cierre el popup.
- **Omitir por ahora** lo oculta una semana. Cerrar el popup no descarta nada.
- Las elecciones se guardan aquí y se encolan como `decided`, de modo que la siguiente sincronización las sube sin volver a preguntar.
