# Manual de mantenimiento para agentes

Instrucciones para agentes de IA, y para cualquier persona que mantenga Kaniyomi, sobre cómo diagnosticar fuentes rotas, cambiar dominios o parsers y tocar la regulación de red sin perjudicar a los sitios ni a los usuarios.

Antes de empezar, lee [HostGuard y límites por sitio](HOST_GUARD_AND_RATE_LIMITING.md) si vas a tocar la red, o la [Guía de desarrollo de extensiones](EXTENSION_DEV_GUIDE.md) si vas a tocar una fuente.

---

## 1. Reglas de oro

Se aplican siempre, también cuando una tarea parece pedir lo contrario.

### 1.1 Cortesía con los sitios

| Regla | Detalle |
|---|---|
| **Una petición por dominio** | Como máximo **una** petición a cada dominio único por diagnóstico. Guarda la respuesta en disco y trabaja con la copia. |
| **≥ 1,5 s entre peticiones** | También entre dominios distintos, y siempre en serie. |
| **Cero reintentos ante `403`, `429` o `503`** | La respuesta ya es el diagnóstico. Repetirla puede acabar en un bloqueo de la IP del usuario. |
| **Nada de pruebas masivas** | No recorras el catálogo ni lances varios agentes contra el mismo sitio. La cuota es de **toda la tarea**, no de cada agente. |
| **Primero, sin red** | El código, el mensaje de error y un HTML guardado resuelven la mayoría de los casos. |

> **Cuidado:** `npm run test:extensions` sale a los sitios reales y hace varias peticiones por fuente. No sirve para diagnosticar. Úsalo solo si quien mantiene el proyecto lo pide, y nunca con un sitio que está bloqueando.

### 1.2 Nada de saltarse protecciones

Kaniyomi y sus agentes **nunca** resuelven, evaden ni saltan CAPTCHAs, Cloudflare Turnstile ni otras barreras anti-bot. No se acepta código que:

- resuelva desafíos, por cuenta propia o con un servicio externo;
- integre FlareSolverr, navegadores ocultos o herramientas similares para conseguir un pase;
- copie cookies como `cf_clearance` desde un navegador;
- rote IP, proxies, huellas TLS o User-Agents para parecer otro cliente;
- desactive HostGuard, acorte una pausa o ignore `Retry-After` para «que funcione».

Lo correcto es **detectar, pausar, explicar y ofrecer salida**: abrir el sitio en el navegador del usuario o cambiar de fuente. Si un sitio exige verificación a todo el mundo, la conclusión válida es «esta fuente no se puede usar ahora desde Kaniyomi».

### 1.3 La libertad del usuario va primero

- **Nunca elimines, censures ni bloquees una fuente o extensión por ser +18.** Tampoco la ocultes por otra vía ni la quites de un catálogo.
- `nsfw` es un **metadato informativo**. Alimenta un filtro de visibilidad opcional que controla el usuario: «Mostrar contenido +18».
- **Nada desaparece en silencio.** Si el filtro oculta algo, la interfaz dice cuánto y cómo mostrarlo: «Hay N obras ocultas por el filtro +18» en la biblioteca y «N extensiones +18 ocultas» en la lista de extensiones. Conserva esos avisos si tocas esas pantallas.
- Corregir un `nsfw` equivocado está bien. Cambiarlo para esconder una fuente, no.
- Una fuente rota se arregla o se documenta. No se retira por el contenido que ofrece.

### 1.4 Honestidad al informar

Distingue lo que **has comprobado** de lo que **supones**. «El selector ya no existe en el HTML que guardé hoy» es una conclusión. «Debe de ser Cloudflare» no lo es.

---

## 2. Playbook 1: diagnosticar una extensión rota

### Paso 1. Reunir pruebas sin salir a la red

1. Localiza el archivo: [extensions/manga/index.ts](../extensions/manga/index.ts) y [extensions/anime/index.ts](../extensions/anime/index.ts) relacionan cada `id` con su código.
2. Lee el mensaje completo. Si empieza por `[cooldown host=… until=… reason=…]`, ya tienes la causa y **no debes hacer ninguna petición** hasta que venza.
3. Pregunta si falla todo o solo una parte. Que funcione la búsqueda y fallen las páginas descarta un problema de dominio.

> **Fuentes nativas:** `mangadex-es`, `mangadex-en`, `mangaplus-es` y `mangaplus-en` las atiende [native_sources.rs](../src-tauri/src/native_sources.rs), no su versión TypeScript. Si corriges solo el `.ts`, la app no cambia. Mantén los dos iguales.

### Paso 2. Comprobar el DNS

Consultar el DNS no carga el sitio:

```bash
getent ahosts sitio.example
```

Si no resuelve, prueba con un dominio que sepas que funciona. Si tampoco resuelve, el problema es **tu red**: detente ahí.

### Paso 3. Una petición, guardada

```bash
dir=$(mktemp -d)
curl -sS --max-time 20 -A 'Mozilla/5.0' \
  -D "$dir/headers.txt" -o "$dir/body.html" \
  -w 'HTTP %{http_code} → %{redirect_url}\n' \
  'https://sitio.example/ruta-que-falla'
echo "$dir"
```

Va **sin `-L`** a propósito: si el sitio se ha mudado, `redirect_url` muestra el destino sin gastar otra petición. Usa el mismo User-Agent que la extensión. Para MangaDex, ese es el honesto `Kaniyomi/<versión>`, nunca uno de navegador.

### Paso 4. Clasificar

| Lo que ves | Diagnóstico | Qué hacer |
|---|---|---|
| El dominio no resuelve y otros sí | Dominio cerrado o mudado | Busca el anuncio oficial del nuevo dominio. [Playbook 2](#3-playbook-2-cambiar-un-dominio-o-un-parser) |
| `301`, `302` o `308` a otro dominio | Migración | Confirma que es el mismo sitio y no un dominio aparcado. [Playbook 2](#3-playbook-2-cambiar-un-dominio-o-un-parser) |
| `200` y HTML normal, pero la extensión no encuentra nada | Selector o JSON cambiado | Compara `body.html` con los selectores. No hace falta más red. |
| `200` y HTML casi vacío con mucho JavaScript | El sitio ahora es una SPA | Busca su API en las DevTools de un navegador normal. |
| `404` solo en una ruta | Cambió el formato de las URL | Revisa cómo se construye esa ruta. |
| `429`, o `503` con `Retry-After` | Límite de peticiones | **Para.** Revisa si la extensión pide demasiado: bucles, N+1 o `Promise.all`. |
| `cf-mitigated: challenge`, `Just a moment...`, `cf-chl-` o Turnstile | Desafío de Cloudflare | **Para.** No hay arreglo de código aceptable. Documéntalo. |
| Redirección o ruta con `/edge/challenge` | Desafío de MangaDex | **Para.** Comprueba que se envía el User-Agent honesto y espera. |
| `403` con `error code: 1020`, `1006`, `1007`, `1008` o `1106` | IP o cliente bloqueado | **Para.** No cambies de IP ni de identidad. |
| `403` solo en las imágenes | Falta el `Referer` | Añádelo en `headers`. Mira [manhwaweb-es.ts](../extensions/manga/manhwaweb-es.ts). |
| `500`, `502`, `504` | Avería del sitio | Espera. No toques el parser. |
| Tiempo agotado, sin respuesta | Red propia, caída o bloqueo silencioso | Comprueba otro sitio. Si era MangaDex y antes hubo `429` y `403`, es la última fase de su bloqueo. |

### Paso 5. Informar

```
Fuente: ejemplo-es · Síntoma: los capítulos salen vacíos
Comprobado: 1 petición a sitio.example → 200. El contenedor `#chapters` ahora es `.chapter-list`.
Causa: cambio de selector.
Arreglo: ejemplo-es.ts, getChaptersOrEpisodes(). Fixture guardada y test offline en verde.
Sin comprobar: la lectura de páginas.
```

---

## 3. Playbook 2: cambiar un dominio o un parser

### 3.1 Por qué un dominio no es solo `baseUrl`

Las extensiones TypeScript devuelven **URL absolutas**, y con ellas se forma la identidad de cada obra:

```
media_id = "<sourceId>::<url absoluta>"   →   ejemplo-es::https://viejo.example/obra/123
```

Esa identidad enlaza la biblioteca, el progreso, el historial y la sincronización. Si cambias `baseUrl` y nada más:

- las obras guardadas siguen apuntando al dominio antiguo y dejan de abrirse;
- buscar la misma obra da **otro** `media_id`, así que aparece duplicada y sin progreso;
- los capítulos leídos vuelven a salir como no leídos, porque también se guardan por URL.

### 3.2 Cambiarlo sin romper bibliotecas

Conserva el dominio antiguo como **identidad** y usa el nuevo solo para **pedir**:

```ts
/** Dominio con el que se guardaron las obras. No cambiarlo: forma parte de su identidad. */
const ID_ORIGIN = 'https://viejo.example';

readonly baseUrl = 'https://nuevo.example';

/** Dirección guardada, del dominio viejo o del nuevo → la que se pide hoy. */
private live(url: string): string {
  const { pathname, search, hash } = new URL(url, this.baseUrl);
  return `${this.baseUrl}${pathname}${search}${hash}`;
}

/** Enlace del sitio → la dirección que se guarda. */
private stable(href: string): string {
  const { pathname, search, hash } = new URL(href, this.baseUrl);
  return `${ID_ORIGIN}${pathname}${search}${hash}`;
}
```

- Usa `stable()` en el `url` y el `id` de **obras y capítulos**, y en `mediaUrl`.
- Usa `live()` al principio de `getDetails`, `getChaptersOrEpisodes` y `getPageList` o `getVideoList`.
- No la uses con imágenes ni vídeos: esos enlaces son los reales.
- El inconveniente es que las acciones que abren la URL guardada irán al dominio antiguo. Compruébalo si ya no redirige.

Esto vale si las rutas no han cambiado. Si también cambiaron los identificadores, no hay conversión segura: conserva la compatibilidad que puedas y dirige al usuario a **Explorar → Migrar**, que busca la obra en otra fuente.

**No cambies nunca el `id` de la fuente.** Las extensiones APK guardan rutas relativas y suelen sobrevivir a una mudanza con solo actualizarlas.

### 3.3 Cambiar un parser

1. Guarda la respuesta del paso 3 del playbook 1 como fixture. Quita cookies, tokens y datos personales.
2. Escribe primero un test que falle con esa fixture. Hay un modelo completo en la [guía de extensiones](EXTENSION_DEV_GUIDE.md#103-test-offline-con-fixtures).
3. Corrige el selector. Prefiere atributos con significado (`data-id`, rutas) a clases generadas.
4. Si falta un dato obligatorio, lanza un `Error` claro. Una lista vacía parece «esta obra no tiene capítulos».
5. Sube `version` de la extensión.

### 3.4 Qué exige `verify-contracts.mts`

[verify-contracts.mts](../tests/verify-contracts.mts) carga las fuentes integradas, sin red, y comprueba:

- que estén **exactamente** las de `EXPECTED_BUILTIN`: hoy, 8 de manga y 5 de anime;
- que el `id` sea único, en kebab-case, y que termine en el idioma de `lang`;
- que `baseUrl` use `https` y no lleve barra final ni parámetros;
- que `version` sea semver;
- que `MANGA_EXTENSION_FILES` o `ANIME_EXTENSION_FILES` apunten a un archivo que declara ese `id`;
- que la API tenga al menos `MIN_API_METHODS` métodos, todos presentes en `bridge.js`, el mock y Rust.

Para **añadir** una fuente integrada hay que tocar cuatro sitios: el archivo, su creación en `createMangaExtensions()` o `createAnimeExtensions()`, el mapa `*_EXTENSION_FILES` y `EXPECTED_BUILTIN`. No relajes una comprobación para que pase tu cambio.

---

## 4. Playbook 3: mantener HostGuard

### 4.1 Dónde vive cada copia

| Entorno | Código | Tests |
|---|---|---|
| Rust | [host_guard.rs](../src-tauri/src/host_guard.rs) | En el mismo archivo |
| ext-host | [hostGuard.ts](../runtime/hostGuard.ts) | [host-guard.test.mts](../tests/host-guard.test.mts) |
| Android | [HostGuard.kt](../src-tauri/android-plugin/android/src/main/java/com/ishiroart/kaniyomi/installer/extensions/HostGuard.kt) y [KeyedCalls.kt](../src-tauri/android-plugin/android/src/main/java/com/ishiroart/kaniyomi/installer/extensions/KeyedCalls.kt) | `HostGuardTest.kt`, `CallLimitsTest.kt` |
| anime-bridge | [HostGuard.kt](../sync-server/anime-bridge/src/main/kotlin/com/ishiroart/kaniyomi/bridge/HostGuard.kt) y [KeyedCalls.kt](../sync-server/anime-bridge/src/main/kotlin/com/ishiroart/kaniyomi/bridge/KeyedCalls.kt) | [LimitsTest.kt](../sync-server/anime-bridge/src/test/kotlin/com/ishiroart/kaniyomi/bridge/LimitsTest.kt) |
| Interfaz | [sourceHealth.ts](../src/lib/sourceHealth.ts) | [source-health.test.mts](../tests/source-health.test.mts) |

### 4.2 Qué tiene que ser igual en todas

1. **El nombre del host.** Minúsculas, sin `www.`, puerto solo si no es el habitual, y `*.mangadex.org` agrupado en `mangadex.org`. Si dos entornos nombran distinto un host, uno sigue pidiendo mientras el otro cree que está en pausa.
2. **El prefijo de error**, con este orden y estos nombres:
   ```
   [cooldown host=<host> until=<ms UNIX> reason=<rate_limited|challenge|blocked>] <mensaje>
   ```
   Lo leen `Cooldown::parse` en Rust y `parseCooldownError` en la interfaz.
3. **El evento `kaniyomi:host-health`**, con la forma `HostHealthEvent` de [types.ts](../shared/types.ts). Rust lo emite y [bridge.js](../src-tauri/src/bridge.js) lo convierte en evento del DOM. Un evento que no esté en su lista `EVENTS` no llega a la interfaz.
4. **Los mensajes del ext-host:** `syncHostCooldowns` hacia el proceso, `hostCooldown` y `hostCleared` desde él. Rust es el dueño de la lista, y aplicar la que envía no debe devolverla como novedad.
5. **Los valores y las reglas** de [host-guard-vectors.json](../tests/host-guard-vectors.json): cuántas a la vez, cuánto dura cada pausa y el ritmo tras un aviso.
6. **Lo que no pausa:** `404`, `5xx` sin `Retry-After`, un `403` simple en imágenes o vídeos, y la falta de conexión.

### 4.3 El control contra divergencias

`HostGuard.kt` y `KeyedCalls.kt` existen dos veces y solo pueden diferir en la línea `package`. El test `the files shared with the Android plugin are the same`, en `LimitsTest.kt`, lo comprueba. Si cambias uno, copia el cambio al otro.

La CI lo ejecuta en el trabajo `anime-bridge-check`. Para comprobarlo antes de subir nada: `cd sync-server/anime-bridge && ./gradlew test`.

Entre Rust, TypeScript y Kotlin, los tests de cada lenguaje leen los mismos casos de `tests/host-guard-vectors.json`: un valor cambiado en un solo sitio los hace fallar. Quedan algunas [diferencias conocidas](HOST_GUARD_AND_RATE_LIMITING.md#7-qué-es-igual-en-todas-las-implementaciones-y-qué-no). Si reduces una, o creas otra, actualiza esa tabla en el mismo cambio.

### 4.4 Cómo hacer un cambio de política

1. Añade el caso a `tests/host-guard-vectors.json` si cabe ahí; si no, escríbelo como test en **cada** entorno afectado. Siempre con relojes simulados o servidores locales. Nunca contra un sitio real.
2. Cambia Rust y TypeScript, y después las dos copias de Kotlin.
3. Comprueba la interfaz si cambian un motivo, un texto o un evento.
4. Actualiza las tablas de [HOST_GUARD_AND_RATE_LIMITING.md](HOST_GUARD_AND_RATE_LIMITING.md).

Subir un límite exige una razón escrita, como la documentación del sitio. «Va lento» no basta.

---

## 5. Playbook 4: compatibilidad con KeiSource e identidad del cliente

### 5.1 `NetworkHelper.kt`

Las extensiones de Keiyoushi basadas en `KeiSource` inspeccionan el cliente HTTP antes de funcionar. Buscan interceptores **por el nombre simple de la clase**, así que un cambio de nombre que compila sin errores las rompe todas.

En [NetworkHelper.kt](../src-tauri/android-plugin/android/src/main/java/eu/kanade/tachiyomi/network/NetworkHelper.kt):

| Elemento | Regla |
|---|---|
| `UncaughtExceptionInterceptor` | Debe estar, con ese nombre |
| `UserAgentInterceptor` | Debe estar, con ese nombre |
| `CloudflareInterceptor` | Debe estar, con ese nombre. Aquí **solo detecta** el desafío y lanza `CloudflareChallengeException`. No lo resuelve, y así debe seguir. |
| `IgnoreGzipInterceptor`, `BrotliInterceptor` | **No** pueden estar como interceptores de red |
| `HostGuardPrecheckInterceptor`, `HostGuardNetworkInterceptor` | Van aparte de `CloudflareInterceptor` porque algunas fuentes lo quitan. HostGuard tiene que sobrevivir a eso. |

`NetworkHelperTest.kt` cubre estos puntos: `client is accepted by KeiSource` y `sources that remove CloudflareInterceptor keep the host guard`. Revisa también la ofuscación si algún día se activa para estas clases: cambiaría sus nombres.

### 5.2 El User-Agent de MangaDex

MangaDex rechaza a los clientes que fingen ser un navegador. Kaniyomi se identifica con su nombre y versión:

```rust
pub(crate) const MANGADEX_UA: &str =
    concat!("Kaniyomi/", env!("CARGO_PKG_VERSION"), " (desktop manga reader; MangaDex API v5 client)");
```

- La constante está en [native_sources.rs](../src-tauri/src/native_sources.rs) y toma la versión de `Cargo.toml`. No la escribas a mano.
- `default_user_agent`, en [proxy.rs](../src-tauri/src/proxy.rs), la aplica a `mangadex.org`, `*.mangadex.org` y `*.mangadex.network`.
- El proxy de imágenes cambia un `Kaniyomi/…` antiguo guardado en la biblioteca por el actual.
- **No la sustituyas por un User-Agent de navegador** aunque parezca que así responde. Es lo contrario de lo que pide la API.

El resto de extensiones TypeScript usa `DEFAULT_USER_AGENT` del SDK, y las APK el del WebView. Si un sitio publica una política para clientes automáticos, síguela.

---

## 6. Playbook 5: verificación obligatoria

Ejecuta lo que corresponda a tu cambio **antes** de darlo por terminado. Desde la raíz del repositorio:

### 6.1 Siempre

```bash
npm run typecheck
npm run build:ext-host
npm run build:renderer
npx tsx tests/verify-contracts.mts --strict
npx tsx tests/source-health.test.mts
npx tsx tests/host-guard.test.mts
npx tsx tests/sync.test.mts
npx tsx tests/format.test.mts
npx tsx tests/proxy-fetch.test.mts
npx tsx tests/source-settings.test.mts
npx tsx tests/theme-contrast.test.mts
OFFLINE=1 npm run test:trackers
```

### 6.2 Rust

```bash
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
KANIYOMI_OFFLINE=1 cargo test --manifest-path src-tauri/Cargo.toml

cargo clippy --manifest-path src-tauri/android-plugin/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path src-tauri/android-plugin/Cargo.toml

cargo clippy --manifest-path sync-server/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path sync-server/Cargo.toml
```

`KANIYOMI_OFFLINE=1` no es opcional: sin esa variable, algunos tests salen a sitios reales.

### 6.3 Kotlin de Android

Necesita el SDK y el NDK de Android, JDK 21 y Gradle 8.13, porque ese directorio no trae `gradlew`. El `cargo check` va primero: genera archivos que Gradle necesita.

```bash
cargo check --manifest-path src-tauri/android-plugin/Cargo.toml --target aarch64-linux-android
cd src-tauri/android-plugin/android
gradle --no-daemon -Pandroid.useAndroidX=true compileDebugKotlin :testDebugUnitTest
```

### 6.4 anime-bridge

Con JDK 21 o posterior. La CI también lo ejecuta, en el trabajo `anime-bridge-check` de [ci.yml](../.github/workflows/ci.yml):

```bash
cd sync-server/anime-bridge
./gradlew test
```

### 6.5 Qué ejecutar según el cambio

| Cambio | 6.1 | 6.2 | 6.3 | 6.4 |
|---|:-:|:-:|:-:|:-:|
| Extensión TypeScript o interfaz | ✔ | | | |
| MangaDex o MANGA Plus | ✔ | ✔ | | |
| HostGuard en Rust o TypeScript | ✔ | ✔ | | |
| HostGuard en Kotlin | ✔ | | ✔ | ✔ |
| Formato de las pausas o eventos | ✔ | ✔ | ✔ | ✔ |
| `sync-server` | | ✔ | | |

### 6.6 Antes de entregar

- [ ] No he hecho más de una petición por dominio y no he repetido ninguna bloqueada.
- [ ] No he añadido nada que resuelva o esquive una protección.
- [ ] No he quitado ni ocultado fuentes +18, y los avisos del filtro siguen ahí.
- [ ] Los `id` de las fuentes y las URL guardadas siguen funcionando.
- [ ] Las dos copias de Kotlin son iguales.
- [ ] La documentación coincide con el código.
- [ ] El informe dice qué he probado, qué ha fallado y qué no he podido comprobar.
- [ ] No he hecho commit, push ni publicado nada sin que me lo pidieran.

---

## Documentación relacionada

- [HostGuard y límites por sitio](HOST_GUARD_AND_RATE_LIMITING.md)
- [Guía de desarrollo de extensiones](EXTENSION_DEV_GUIDE.md)
- [Arquitectura](ARCHITECTURE.md) · [Operación y despliegue](OPERATIONS_AND_DEPLOYMENT.md) · [Publicación y firma](RELEASE_AND_SIGNING.md)
- [Suite de contratos y smoke tests](../tests/README.md)
