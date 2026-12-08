# Arquitectura y Mapa Completo de Fōji (`FORGE/SH`)

Este documento explica **parte por parte** cómo está construido **Fōji**, cómo fluye una petición desde el navegador hasta la base de datos y GitHub, y cómo se organiza cada carpeta y módulo del repositorio.

Los diagramas fuente en formato Mermaid puro también están guardados de forma independiente en:
- [docs/arquitectura-flujo.mermaid](arquitectura-flujo.mermaid)
- [docs/estructura-tree.mermaid](estructura-tree.mermaid)

---

## 1. Diagrama de Flujo Completo (End-to-End)

Este diagrama muestra el recorrido real de datos y control: entrada por Cloudflare Workers, bifurcación entre WebSockets y HTTP/Next.js, autenticación con GitHub OAuth, operación de los módulos del panel de socios, sincronización bidireccional con GitHub (API + Webhooks), portal del cliente y chat en tiempo real.

```mermaid
flowchart TD
    %% --- ACTORES EXTERNOS ---
    SOCIO(["Socio FORGE/SH - Navegador"])
    CLIENTE(["Cliente Externo - Navegador"])
    GITHUB(["GitHub API y Webhooks"])
    TELEGRAM(["Telegram Bot API"])

    %% --- BORDE CLOUDFLARE ---
    subgraph EDGE["1. Cloudflare Workers Edge - worker.ts"]
        ENTRY["worker.ts fetch() - Punto de entrada único"]
        IS_WS{"¿Ruta /api/chat con Upgrade: websocket?"}
        WS_AUTH["handleChatUpgrade() - Valida ?token= cliente o cookie foji_session socio"]
        OPENNEXT["OpenNext Handler (.open-next/worker.js) - Next.js App Router"]
    end

    %% --- AUTENTICACIÓN Y SESIÓN ---
    subgraph AUTH["2. Autenticación OAuth y Sesiones"]
        LOGIN_PAGE["/login - Botón Entrar con GitHub"]
        AUTH_START["GET /api/auth/github o /api/github/connect - Firma state HMAC anti-CSRF"]
        AUTH_CB["GET /api/github/callback - Valida state, canjea code por token, valida GITHUB_ALLOWED_LOGINS"]
        USER_UPSERT["findOrCreateUser() + saveGithubAccount() - Cifra tokens AES-256-GCM en D1"]
        COOKIE["Cookie foji_session - HMAC-SHA256 HttpOnly"]
        GUARD["requireSession() en src/lib/auth.ts - Protege /admin/* y Server Actions"]
        LOGOUT["POST /api/auth/logout - Limpia cookie de sesión"]
    end

    %% --- PANEL ADMIN ---
    subgraph ADMIN["3. Panel de Socios - /admin/*"]
        LAYOUT["src/app/admin/layout.tsx - Header FORGE/SH + Estado @github + Logout"]
        DASH["/admin - Resumen métricas + Bandeja de mensajes sin leer"]
        KANBAN["/admin/kanban - Tablero Drag & Drop ideas/proyectos + Comentarios"]
        PROJ["/admin/proyectos/[id] - Expediente: Etapas, Progreso, Portal, Clientes, Chat"]
        SPRINT["SprintBoard - Sprints, Backlog, Tareas Drag & Drop + Pool Issues GitHub"]
        BUGS["/admin/bugs - Bug Tracker global por prioridad y estado"]
        CRM["/admin/clientes y [id] - Mini-CRM N:N clientes y proyectos"]
        PROFILE["/admin/profile - Identidad socio + Conectar/Reconectar/Desconectar GitHub"]
    end

    %% --- PORTAL PÚBLICO ---
    subgraph PORTAL["4. Portal Público del Cliente - /p/[token]"]
        PUB_PAGE["/p/[token] - Verifica proyecto activo + Rate Limit IP"]
        PUB_VIEW["Vista solo lectura: Etapa actual, % Progreso, Bitácora Roadmap"]
        PUB_CHAT["PublicChat - Hook useChat() con reconexión exponencial"]
    end

    %% --- CAPA SERVIDOR (BACKEND) ---
    subgraph BACKEND["5. Backend - Server Actions, Services y Models"]
        ACTIONS["Server Actions - src/app/admin/actions/* y sprint-actions.ts"]
        SERVICES["Services - src/server/services/* (project, sprint, bug, client, stage, profile, public-project)"]
        MODELS["Models - src/server/models/* (consultas Drizzle ORM)"]
        GH_LIB["src/lib/github-oauth.ts y github-app.ts - REST API, tokens cifrados, progreso, webhooks"]
        WEBHOOK["POST /api/webhooks/github - Verifica firma X-Hub-Signature-256"]
    end

    %% --- REALTIME Y NOTIFICACIONES ---
    subgraph REALTIME["6. Tiempo Real y Alertas"]
        DO_CHAT["Durable Object ChatRoom - src/durable-objects/chat-room.ts (WebSockets con hibernación)"]
        NOTIFY["src/lib/notifications.ts - notifyPartners()"]
    end

    %% --- PERSISTENCIA D1 ---
    subgraph DB["7. Cloudflare D1 (SQLite + Drizzle ORM) - src/db/schema.ts"]
        T_AUTH[("usuarios / github_cuentas")]
        T_PROJ[("proyectos / etapas / ideas_comentarios / eventos_progreso")]
        T_WORK[("sprints / tareas / bugs")]
        T_CRM[("clientes / proyecto_clientes")]
        T_CHAT[("mensajes_chat")]
    end

    %% === CONEXIONES DE ENTRADA ===
    SOCIO --> ENTRY
    CLIENTE --> ENTRY
    GITHUB -- "Webhook POST issues / push / milestone" --> ENTRY

    ENTRY --> IS_WS
    IS_WS -- "Sí (WebSocket)" --> WS_AUTH
    IS_WS -- "No (HTTP)" --> OPENNEXT

    %% === FLUJO DE CHAT EN TIEMPO REAL ===
    WS_AUTH -- "Autorizado: inyecta headers X-Chat-*" --> DO_CHAT
    WS_AUTH -. "Valida tokenPublico o sesión" .-> T_PROJ
    DO_CHAT -- "Persiste mensaje" --> T_CHAT
    DO_CHAT -- "Broadcast WS a socios y cliente" --> SOCIO
    DO_CHAT -- "Broadcast WS" --> CLIENTE
    DO_CHAT -- "Si escribe el cliente: ctx.waitUntil()" --> NOTIFY
    NOTIFY --> TELEGRAM

    %% === FLUJO DE LOGIN OAUTH ===
    OPENNEXT --> LOGIN_PAGE
    LOGIN_PAGE --> AUTH_START
    AUTH_START -- "Redirige a github.com/login/oauth/authorize" --> GITHUB
    GITHUB -- "Redirige con ?code y ?state" --> AUTH_CB
    AUTH_CB -- "Canjea code y consulta GET /user" --> GITHUB
    AUTH_CB --> USER_UPSERT
    USER_UPSERT --> T_AUTH
    AUTH_CB --> COOKIE
    COOKIE --> GUARD

    %% === FLUJO PANEL ADMIN ===
    OPENNEXT --> GUARD
    GUARD -- "Sin sesión válida" --> LOGIN_PAGE
    GUARD -- "Sesión válida" --> LAYOUT
    LAYOUT --> DASH
    LAYOUT --> KANBAN
    LAYOUT --> PROJ
    LAYOUT --> BUGS
    LAYOUT --> CRM
    LAYOUT --> PROFILE
    LAYOUT --> LOGOUT

    PROJ --> SPRINT
    PROFILE -- "Conectar / Reconectar" --> AUTH_START

    %% === FLUJO PORTAL PÚBLICO ===
    OPENNEXT --> PUB_PAGE
    PUB_PAGE --> SERVICES
    PUB_PAGE --> PUB_VIEW
    PUB_PAGE --> PUB_CHAT
    PUB_CHAT -- "WebSocket /api/chat?token=..." --> ENTRY

    %% === FLUJO BACKEND Y SINCRONIZACIÓN GITHUB ===
    DASH --> SERVICES
    KANBAN --> ACTIONS
    PROJ --> ACTIONS
    SPRINT --> ACTIONS
    BUGS --> ACTIONS
    CRM --> ACTIONS
    PROFILE --> ACTIONS

    ACTIONS --> GUARD
    ACTIONS --> SERVICES
    SERVICES --> MODELS
    SERVICES --> GH_LIB

    GH_LIB -- "Crear repo / listar repos / crear-cerrar issues / registrar webhook / leer comentarios" --> GITHUB
    GH_LIB -. "Lee y refresca token cifrado" .-> T_AUTH

    %% === FLUJO WEBHOOKS ENTRANTES ===
    OPENNEXT --> WEBHOOK
    WEBHOOK -- "Recalcula progreso y sincroniza tareas/bugs" --> GH_LIB
    WEBHOOK --> T_PROJ
    WEBHOOK --> T_WORK

    %% === PERSISTENCIA DESDE MODELS ===
    MODELS --> T_AUTH
    MODELS --> T_PROJ
    MODELS --> T_WORK
    MODELS --> T_CRM
    MODELS --> T_CHAT
```

---

## 2. Diagrama en Árbol (Tree de Estructura del Repositorio)

Este árbol organiza todo el proyecto en sus 7 bloques estructurales (mezcla de **App Router de Next.js**, **capa de servidor por modelos/servicios** y **Feature-Sliced Design** en frontend).

```mermaid
flowchart LR
    ROOT["Foji/ - Raíz del proyecto"]

    %% --- RAMA 1: CONFIGURACIÓN E INFRAESTRUCTURA ---
    ROOT --> INFRA["Configuración e Infraestructura"]
    INFRA --> F_WRANGLER["wrangler.jsonc - Worker, dominio foji.forge-sh.dev, D1 y Durable Object"]
    INFRA --> F_WORKER["worker.ts - Custom Worker: intercepta WS /api/chat y delega HTTP a OpenNext"]
    INFRA --> F_NEXT["next.config.mjs y open-next.config.ts - Adaptador OpenNext Cloudflare"]
    INFRA --> F_ENV["env.d.ts y .dev.vars.example - Tipado CloudflareEnv y variables locales"]
    INFRA --> F_CI[".github/workflows/deploy.yml - CI/CD migraciones D1 y deploy automático"]
    INFRA --> F_STYLES["tailwind.config.ts y postcss.config.mjs - Paleta FORGE/SH"]

    %% --- RAMA 2: BASE DE DATOS Y SCRIPTS ---
    ROOT --> DATA["Base de Datos y Seed"]
    DATA --> D_DRIZZLE["drizzle.config.ts y drizzle/migrations/* - Migraciones SQL versionadas"]
    DATA --> D_SEED["scripts/seed.ts - Siembra socios y etapas iniciales en D1"]
    DATA --> D_DB["src/db/ - index.ts (conexión D1) y schema.ts (12 tablas Drizzle)"]

    %% --- RAMA 3: ROUTER NEXT.JS (APP) ---
    ROOT --> APP["src/app/ - App Router: Páginas, Layouts, API y Server Actions"]
    APP --> A_ROOT["layout.tsx (LetterGlitch + fuentes) / globals.css / page.tsx (redirect)"]
    APP --> A_LOGIN["login/page.tsx - Acceso socios con GitHub OAuth"]
    APP --> A_PUBLIC["p/[token]/ - Portal público cliente (page.tsx + public-chat.tsx)"]
    APP --> A_API["api/ - Endpoints HTTP"]
    A_API --> A_API_AUTH["auth/ - github (inicia OAuth), login (email/pass), logout"]
    A_API --> A_API_GH["github/ - connect (vincular desde perfil), callback (canjea token)"]
    A_API --> A_API_WH["webhooks/github/route.ts - Recibe issues, push y milestones"]
    APP --> A_ADMIN["admin/ - Panel protegido por requireSession()"]
    A_ADMIN --> A_ADM_PAGES["Páginas: layout, page (dashboard), kanban, bugs, clientes/[id], profile, proyectos/[id]"]
    A_ADMIN --> A_ADM_ACT["actions/ - Server Actions (bugs, clientes, github, profile, proyectos, stages) + sprint-actions"]

    %% --- RAMA 4: DURABLE OBJECTS ---
    ROOT --> DO["src/durable-objects/"]
    DO --> DO_ROOM["chat-room.ts - Clase ChatRoom: WebSockets con hibernación, D1 y alertas Telegram"]

    %% --- RAMA 5: BACKEND SERVER (MODELOS Y SERVICIOS) ---
    ROOT --> SRV["src/server/ - Lógica de negocio y acceso a datos"]
    SRV --> SRV_MOD["models/ - Queries Drizzle: bug, client, github-account, project, sprint, stage"]
    SRV --> SRV_SVC["services/ - Casos de uso: bug, client, profile, project, public-project, sprint, stage"]

    %% --- RAMA 6: LIBRERÍAS CORE ---
    ROOT --> LIB["src/lib/ - Seguridad, Crypto, GitHub y Notificaciones"]
    LIB --> L_AUTH["auth.ts / session.ts / password.ts / oauth-state.ts - Sesiones HMAC y PBKDF2"]
    LIB --> L_CRYPTO["crypto.ts y ids.ts - Cifrado AES-256-GCM para tokens y generador UUID/tokens"]
    LIB --> L_GH["github-oauth.ts y github-app.ts - OAuth, REST API, JWT RS256 y firmas webhook"]
    LIB --> L_NOTIF["notifications.ts - Capa pluggable de alertas (Telegram)"]

    %% --- RAMA 7: ARQUITECTURA FRONTEND FSD ---
    ROOT --> FSD["Capa Frontend (Feature-Sliced Design)"]
    FSD --> W_DIR["src/widgets/ - Bloques compuestos: kanban-board, sprint-board, bugs-list"]
    FSD --> F_DIR["src/features/ - Acciones UI: repos GitHub, issues, sprints, tareas, bugs, clientes, etapas, link público"]
    FSD --> E_DIR["src/entities/ - Tipos y UI base: project, task, sprint, bug, client, stage, chat, github-account"]
    FSD --> C_DIR["src/components/ - UI transversal: chat-box, use-chat, modal, logout-button, LetterGlitch"]
    FSD --> S_DIR["src/shared/lib/date.ts y public/ - Utilidades de fecha y logos SVG FORGE/SH"]
```

---

## 3. Narración Parte por Parte de la Estructura

### Parte 1 — Infraestructura, Edge y Punto de Entrada (`worker.ts`, `wrangler.jsonc`, `.github/`)
Es el caparazón que permite que Next.js corra en **Cloudflare Workers** sin perder soporte para WebSockets:
- **`wrangler.jsonc`**: declara el Worker `foji`, el dominio personalizado `foji.forge-sh.dev`, el binding de base de datos D1 (`DB` → `foji-db`), el Durable Object `ChatRoom` (`CHAT_ROOM`) y los assets estáticos compilados por OpenNext.
- **`worker.ts`**: es el `main` real del Worker. Next.js/OpenNext no maneja upgrades WebSocket directamente, así que `worker.ts`:
  1. Re-exporta la clase `ChatRoom`.
  2. Intercepta `GET /api/chat` con cabecera `Upgrade: websocket`, autentica al usuario (por `?token=` si es cliente o por cookie firmada `foji_session` si es socio), inyecta cabeceras de identidad (`X-Chat-*`) y delega la conexión al Durable Object del proyecto (`env.CHAT_ROOM.idFromName(projectId)`).
  3. Envía cualquier otra petición HTTP normal al handler generado por OpenNext (`.open-next/worker.js`).
- **`next.config.mjs` y `open-next.config.ts`**: conectan Next.js con `@opennextjs/cloudflare` e inicializan bindings locales en desarrollo (`initOpenNextCloudflareForDev()`).
- **`.github/workflows/deploy.yml`**: al hacer push a `main`, instala dependencias, aplica migraciones D1 en remoto y ejecuta `pnpm cf:deploy`.

---

### Parte 2 — Base de Datos y Esquema (`src/db/`, `drizzle/`, `scripts/`)
Toda la persistencia vive en **Cloudflare D1 (SQLite)** modelada con **Drizzle ORM**:
- **`src/db/index.ts`**: expone `getDb()` (lee `env.DB` desde el contexto de OpenNext) y `dbFromEnv(env)` (para contextos fuera de Next como Durable Objects o rutas que ya tienen `env`).
- **`src/db/schema.ts`**: define las **12 tablas** del sistema:
  - **Identidad y OAuth**: `usuarios`, `github_cuentas` (guarda `accessTokenEnc` y `refreshTokenEnc` cifrados con AES-256-GCM).
  - **Proyectos y Flujo**: `proyectos` (columna Kanban, repo GitHub, etapa actual, porcentaje de progreso, `tokenPublico` para el cliente y bandera `activo`), `etapas`, `ideas_comentarios`, `eventos_progreso`.
  - **Ejecución técnica**: `sprints`, `tareas` (vinculables bidireccionalmente a issues de GitHub), `bugs` (prioridad, estado y vínculo opcional a proyecto e issue de GitHub).
  - **Clientes y Comunicación**: `clientes`, `proyecto_clientes` (pivote N:N), `mensajes_chat` (historial persistente del chat).
- **`drizzle/migrations/*`**: historial SQL generado con `drizzle-kit`.
- **`scripts/seed.ts`**: siembra usuarios socios (con contraseñas hasheadas vía WebCrypto PBKDF2) y las etapas iniciales (`Planeación`, `Diseño`, `Desarrollo`, `Pruebas`, `Entrega`).

---

### Parte 3 — Librerías Core (`src/lib/`)
Son utilidades sin estado y nativas de **WebCrypto** (compatibles con el runtime de Cloudflare Workers sin dependencias pesadas de Node):
- **`session.ts`**: firma y verifica la cookie `foji_session` usando **HMAC-SHA256** (`base64url(payload).base64url(sig)`).
- **`auth.ts`**: expone `getSession()` y `requireSession()`, que leen la cookie y redirigen a `/login` si no hay sesión válida.
- **`oauth-state.ts`**: genera y verifica el parámetro `state` anti-CSRF de 10 minutos para OAuth (lleva el `uid` si es reconexión desde Perfil).
- **`crypto.ts`**: cifra y descifra los tokens OAuth de GitHub en reposo en D1 con **AES-256-GCM** usando una clave derivada de `SESSION_SECRET`.
- **`password.ts` e `ids.ts`**: hashing PBKDF2-SHA256 para login clásico/seed y generadores de UUIDs y tokens públicos seguros.
- **`github-oauth.ts`**: corazón de la integración con GitHub por socio:
  - Flujo OAuth (`authorizeUrl`, `exchangeCode`, `refreshToken`, `fetchGithubUser`).
  - Lista blanca de socios (`isAllowed` con `GITHUB_ALLOWED_LOGINS`) y resolución segura de usuarios (`findOrCreateUser`).
  - Resolución multi-socio de tokens (`resolveGithubToken`, `resolveAnyGithubToken`) para operar repos incluso entre ambos socios o desde webhooks.
  - Operaciones REST: `createRepo`, `listUserRepos`, `getRepo`, `createIssue`, `updateIssueState`, `listIssues` (paginado), `getIssueDetail`, `listIssueComments`, `ensureWebhook` y `progressWithToken`.
- **`github-app.ts`**: soporte para GitHub App clásica (JWT RS256, `getInstallationToken`, `computeProgress` por milestone) y verificación HMAC de webhooks (`verifyWebhookSignature`).
- **`notifications.ts`**: arquitectura extensible por canales (`NotificationChannel`); actualmente incluye el canal de **Telegram** que avisa a los socios cuando un cliente envía un mensaje.

---

### Parte 4 — Rutas, API y Server Actions (`src/app/`)
Es el punto de entrada de las vistas y endpoints de Next.js App Router:
- **Raíz y estética global**: `layout.tsx` carga las fuentes `Inter` y `JetBrains Mono` más el fondo animado `LetterGlitch`; `globals.css` define el sistema Bento de `FORGE/SH`; `page.tsx` redirige a `/admin` o `/login` según sesión.
- **Autenticación (`/login` y `/api/auth/*`, `/api/github/*`)**:
  - `GET /api/auth/github` inicia el login OAuth.
  - `GET /api/github/connect` reconecta/vincula GitHub desde `/admin/profile`.
  - `GET /api/github/callback` valida el `state`, canjea el `code`, aplica la lista blanca `GITHUB_ALLOWED_LOGINS`, guarda los tokens cifrados y emite la cookie `foji_session`.
  - `POST /api/auth/logout` cierra la sesión.
- **Webhooks (`/api/webhooks/github`)**: recibe eventos `issues`, `milestone` y `push` desde GitHub, valida la firma `X-Hub-Signature-256`, recalcula el porcentaje de progreso, registra un evento amigable en `eventos_progreso` y sincroniza el estado de `tareas` y `bugs` vinculados.
- **Panel de Socios (`/admin/*`)**: protegido por `admin/layout.tsx` (`requireSession()`):
  - `/admin`: dashboard de KPIs y bandeja de mensajes de clientes sin leer.
  - `/admin/kanban`: tablero global de ideas y proyectos.
  - `/admin/proyectos/[id]`: expediente completo del proyecto (progreso, etapas, tablero de sprints, panel de GitHub, link público, clientes, auditoría y chat en vivo).
  - `/admin/bugs`: triage global de errores sincronizable con issues de GitHub.
  - `/admin/clientes` y `/admin/clientes/[id]`: directorio CRM y detalle de cliente con sus proyectos asociados.
  - `/admin/profile`: perfil del socio y gestión de su conexión OAuth con GitHub.
- **Server Actions (`src/app/admin/actions/*` y `sprint-actions.ts`)**: capa delgada que siempre ejecuta `requireSession()`, llama al servicio correspondiente y revalida rutas con `revalidatePath()`.
- **Portal Público (`/p/[token]`)**: vista de solo lectura para el cliente con rate limiting por IP (si está enlazado), etapa actual, barra de progreso, bitácora sin jerga técnica y chat en tiempo real.

---

### Parte 5 — Capa de Servidor: Models y Services (`src/server/`)
Separa claramente las consultas SQL de las reglas de negocio:
- **`src/server/models/*`** (`project`, `sprint`, `bug`, `client`, `stage`, `github-account`): ejecutan las consultas Drizzle contra D1 y traducen los nombres de columnas en español de SQLite al modelo tipado en inglés que consume el resto de la app.
- **`src/server/services/*`**: orquestan casos de uso completos:
  - `project.service.ts`: ciclo de vida de proyectos, comentarios, etapas, cálculo de progreso con GitHub y dashboard.
  - `sprint.service.ts`: gestión de sprints/tareas, creación automática de issues en GitHub al crear tareas, cierre/reapertura al mover hacia/desde `hecho`, importación del pool de issues y lectura de detalle/comentarios.
  - `bug.service.ts`: gestión de bugs y creación/cierre automático de issues `[Bug]` cuando el proyecto tiene repo.
  - `client.service.ts`, `stage.service.ts`, `profile.service.ts`, `public-project.service.ts`: operaciones de CRM, etapas configurables, cuenta GitHub y armado de datos del portal público.

---

### Parte 6 — Chat en Tiempo Real (`src/durable-objects/chat-room.ts`)
- Existe **una instancia de `ChatRoom` por proyecto** (`idFromName(projectId)`).
- Usa la **WebSocket Hibernation API** de Cloudflare (`ctx.acceptWebSocket` + `serializeAttachment`) para mantener conexiones abiertas a costo mínimo.
- Cada mensaje recibido se guarda en D1 (`mensajes_chat`), se retransmite (`broadcast`) a todos los sockets conectados en esa sala y, si lo escribió el cliente, dispara en segundo plano (`ctx.waitUntil`) una notificación vía `notifyPartners()` hacia Telegram.

---

### Parte 7 — Frontend con Feature-Sliced Design (`src/widgets/`, `src/features/`, `src/entities/`, `src/components/`, `src/shared/`)
Organizado de mayor a menor nivel de composición:
- **`src/widgets/`**: bloques complejos que combinan varias features:
  - `kanban-board/`: tablero principal de proyectos con Drag & Drop nativo HTML5.
  - `sprint-board/`: tablero de tareas por sprint/backlog + pool arrastrable de issues de GitHub.
  - `bugs-list/`: vista filtrable y ordenable de bugs.
- **`src/features/`**: interacciones puntuales del usuario (13 carpetas): crear ideas, clientes, tareas y bugs; editar etapas y clientes; vincular/crear repos en `GithubPanel`; explorar/ver detalle de issues de GitHub (`GithubIssuesPool`, `IssueDetailModal`); compartir link público; activar/desactivar portal; gestionar sprints y desconectar cuenta GitHub.
- **`src/entities/`**: contratos de tipos TypeScript (`model/types.ts`) y componentes de presentación puros (`ProjectCardFace`, `TaskCardFace`, `AuthorChip`, `GithubAccountCard`).
- **`src/components/`**: piezas reutilizables transversales (`use-chat.ts` con reconexión exponencial, `chat-box.tsx`, `modal.tsx`, `logout-button.tsx`, `LetterGlitch.tsx`).
- **`src/shared/` y `public/`**: formateadores de fechas en español (`es-MX`) y recursos SVG oficiales de `FORGE/SH`.
