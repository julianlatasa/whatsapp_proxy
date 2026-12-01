# whatsapp_proxy — Especificación para regenerar el proyecto con Claude

> **Cómo usar este archivo:** pasale este documento completo a Claude con la instrucción
> *"Generá el proyecto completo descrito en esta especificación, archivo por archivo, respetando
> exactamente los nombres de archivos, clases, funciones, firmas, constantes y textos indicados."*
>
> Las secciones marcadas **[VERBATIM]** deben reproducirse exactamente igual (son contratos:
> configuración, esquema de base de datos, tipos y protocolo). El resto describe el comportamiento
> con precisión suficiente para reimplementarlo de forma equivalente: firmas exactas, orden de
> operaciones, constantes, mensajes de log y casos borde.

---

## 0. Instrucciones para Claude (leer primero)

1. Lenguaje: **TypeScript estricto**, ESM (`"type": "module"`), `module/moduleResolution: NodeNext`.
   **Todos los imports relativos llevan extensión `.js`** (ej. `import { X } from './x.js'`).
2. Indentación de 4 espacios, comillas simples, punto y coma, ancho ~140 columnas.
3. Comentarios y mensajes de log **en español rioplatense** (voseo: "escaneá", "podés"). Cada clase
   tiene un JSDoc que nombra el patrón de diseño que implementa cuando corresponde
   (ej. `/** Patrón Repository: ... */`).
4. Prefijos de log por componente: `[index]`, `[app]`, `[database]`, `[ConsoleLogger]`,
   `[WhatsAppClient]`, `[CallRejectionHandler]`, `[DecryptionFailureHandler]`,
   `[UnsupportedTypeNotifierObserver]`, `[MessageRepository]`, `[ws.server]`, `[CONTACT][proxy]`.
5. Tipos de dominio **derivados de las entidades TypeORM** (las entidades son la fuente de verdad).
6. Sin `any` salvo en `EventMap`. Usar `type` imports (`import type`) cuando solo se usan tipos.
7. Generar en el orden de la sección 3. No agregar archivos, dependencias ni funcionalidades
   que no estén descritas aquí.

---

## 1. Qué es el proyecto

Un **proxy de WhatsApp** que corre como proceso Node.js. Se conecta a WhatsApp Web usando
**Baileys** (`@whiskeysockets/baileys` v7), persiste mensajes/contactos en **SQLite** (TypeORM +
better-sqlite3) y expone un **servidor WebSocket** para que un único orquestador externo (llamado
"core") reciba los mensajes entrantes y pueda enviar mensajes salientes.

Reglas de negocio principales:

- Solo se persisten mensajes entrantes **de chats 1-a-1** y **de tipo texto** (`conversation`,
  `extendedTextMessage`). Los salientes (`fromMe`) se guardan siempre.
- Si un contacto manda otro tipo de contenido (imagen, audio, etc.), se le responde
  automáticamente un aviso amable pidiendo que escriba en texto.
- Si un mensaje no se pudo descifrar (stub `CIPHERTEXT`), se le pide al remitente que lo reenvíe.
- **Las llamadas se rechazan** automáticamente a los 2 s y se envía un mensaje explicativo.
- Mensajes con más de 24 h de antigüedad (history sync / reconexión) se ignoran.
- Contactos bloqueados (por `jid` y/o `lid`): sus mensajes entrantes se descartan.
- Entrega **at-least-once** de entrantes al cliente WS: se reenvían con backoff (2 s, 4 s, 8 s)
  hasta recibir `message.ack`; tope persistente de 10 intentos → `undeliverable`.
- Reconciliación de identidades de WhatsApp: número de teléfono (`numero@s.whatsapp.net`, "pn"/"jid")
  ↔ identificador estable (`xxxx@lid`, "lid"). Los ids "por dispositivo" (contienen `:`) se descartan.
- Throttle de pedidos de QR (mínimo 30 s entre sockets nuevos sin sesión) y reconexión con backoff
  exponencial (2 s → 60 s).

### Patrones de diseño (declarados en `package.json` y en JSDoc)

| Patrón | Dónde |
|---|---|
| **Singleton** | `DatabaseConnection` (una conexión `DataSource` por proceso) |
| **Repository** | `MessageRepository`, `ContactRepository`, `BlockedContactRepository` |
| **Strategy** | `CONTENT_STRATEGIES` (extracción de contenido por tipo de mensaje Baileys) |
| **Observer** | `TypedEventEmitter` + `WhatsAppClient` (emisor) + `observers/*` (suscriptores) |
| **Factory** | `MessageFactory.createOutboundText` |
| **Facade** | `WhatsAppProxyApp` (API simple start/stop/sendMessage/...) |
| (extra) Dependency injection por objetos `*Deps` | handlers de WS, `CallRejectionHandler`, `DecryptionFailureHandler` |

---

## 2. Estructura de archivos

```
whatsapp_proxy/
├── .env.example
├── .gitignore
├── package.json
├── tsconfig.json
├── scripts/
│   ├── backup.mjs
│   └── dedupe-contacts.mjs
└── src/
    ├── index.ts                         # entrypoint (top-level await, señales)
    ├── config.ts                        # AppConfig desde .env
    ├── app.ts                           # WhatsAppProxyApp (Facade)
    ├── events/
    │   └── typed-emitter.ts             # TypedEventEmitter<TEvents>
    ├── types/
    │   ├── message.types.ts
    │   ├── contact.types.ts
    │   └── blocked-contact.types.ts
    ├── patterns/
    │   └── message.factory.ts           # MessageFactory (Factory)
    ├── storage/
    │   ├── database.ts                  # DatabaseConnection (Singleton)
    │   ├── message.repository.ts
    │   ├── contact.repository.ts
    │   ├── blocked-contact.repository.ts
    │   └── entities/
    │       ├── message.entity.ts
    │       ├── contact.entity.ts
    │       └── blocked-contact.entity.ts
    ├── whatsapp/
    │   ├── whatsapp.client.ts           # WhatsAppClient (emisor Observer)
    │   ├── message.parser.ts            # MessageParser
    │   ├── content-strategies.ts        # Strategy
    │   ├── jid.utils.ts
    │   ├── message-freshness.ts
    │   ├── reconnect-scheduler.ts
    │   ├── call-rejection.handler.ts
    │   └── decryption-failure.handler.ts
    ├── observers/
    │   ├── console-logger.observer.ts
    │   ├── persistence.observer.ts
    │   ├── contact.observer.ts
    │   └── unsupported-type-notifier.observer.ts
    └── ws/
        ├── protocol.ts                  # contrato de frames WS
        ├── ack-tracker.ts
        ├── ws.server.ts                 # WsServer
        └── handlers/
            ├── message.handlers.ts
            ├── connection.handlers.ts
            ├── contact.handlers.ts
            └── blocked-contact.handlers.ts
```

Directorios generados en runtime (en `.gitignore`): `dist/`, `data/` (SQLite + backups),
`auth_info_baileys/` (credenciales de sesión de Baileys), `node_modules/`.

---

## 3. Orden de generación sugerido

1. Configuración: `package.json`, `tsconfig.json`, `.env.example`, `.gitignore`
2. `src/events/typed-emitter.ts`
3. Entidades → tipos: `storage/entities/*`, `types/*`
4. `storage/database.ts` y repositorios
5. `patterns/message.factory.ts`
6. Utilidades de `whatsapp/`: `jid.utils`, `message-freshness`, `reconnect-scheduler`,
   `content-strategies`, `message.parser`, `call-rejection.handler`, `decryption-failure.handler`
7. `whatsapp/whatsapp.client.ts`
8. `observers/*`
9. `ws/protocol.ts`, `ws/ack-tracker.ts`, `ws/handlers/*`, `ws/ws.server.ts`
10. `config.ts`, `app.ts`, `index.ts`
11. `scripts/*.mjs`

---

## 4. Archivos de configuración [VERBATIM]

### `package.json`

```json
{
  "name": "whatsapp_proxy",
  "version": "1.0.0",
  "description": "Proxy de WhatsApp sobre Baileys, escrito en TypeScript con EventEmitter tipado y patrones de diseño (Singleton, Repository, Strategy, Observer, Factory, Facade).",
  "license": "ISC",
  "author": "",
  "type": "module",
  "main": "dist/index.js",
  "scripts": {
    "build": "tsc",
    "start": "node dist/index.js",
    "dev": "tsx watch src/index.ts",
    "db:backup": "node scripts/backup.mjs",
    "db:dedupe-contacts": "node scripts/dedupe-contacts.mjs"
  },
  "dependencies": {
    "@whiskeysockets/baileys": "^7.0.0-rc13",
    "better-sqlite3": "^12.10.0",
    "dotenv": "^16.4.7",
    "qrcode-terminal": "^0.12.0",
    "reflect-metadata": "^0.2.2",
    "typeorm": "^1.0.0",
    "ws": "^8.21.0"
  },
  "devDependencies": {
    "@types/better-sqlite3": "^7.6.13",
    "@types/node": "^22.10.0",
    "@types/qrcode-terminal": "^0.12.2",
    "@types/ws": "^8.18.1",
    "tsx": "^4.19.2",
    "typescript": "^5.7.2"
  }
}
```

> Nota: `pino` se importa en `whatsapp.client.ts` pero no figura en `dependencies`; llega como
> dependencia transitiva de Baileys. Mantenerlo así para fidelidad (o agregarlo explícitamente
> si se prefiere robustez).

### `tsconfig.json`

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "lib": ["ES2022"],
    "outDir": "dist",
    "rootDir": "src",
    "strict": true,
    "esModuleInterop": true,
    "experimentalDecorators": true,
    "emitDecoratorMetadata": true,
    "skipLibCheck": true,
    "forceConsistentCasingInFileNames": true,
    "declaration": true,
    "sourceMap": true,
    "resolveJsonModule": true,
    "noUncheckedIndexedAccess": true
  },
  "include": ["src/**/*.ts"]
}
```

### `.env.example`

```
DB_PATH=./data/messages.db
AUTH_DIR=./auth_info_baileys
BROWSER_NAME=WhatsAppProxy
WS_PORT=8081
BAILEYS_LOG_LEVEL=warn
CALL_REJECTION_MESSAGE=Esta línea es solo para mensajes y no admite llamadas.
```

### `.gitignore`

```
node_modules/
dist/
data/
auth_info_baileys/
.env
*.log
```

---

## 5. Núcleo de eventos

### `src/events/typed-emitter.ts` [VERBATIM]

```ts
import { EventEmitter } from 'node:events';

export type EventMap = Record<string, (...args: any[]) => void>;

type EventArgs<TEvents extends EventMap> = {
    [K in keyof TEvents]: Parameters<TEvents[K]>;
};

/**
 * EventEmitter con eventos y payloads tipados según `TEvents`.
 * Base del patrón Observer usado por WhatsAppClient: los suscriptores
 * solo conocen el contrato de eventos, nunca al emisor concreto.
 */
export class TypedEventEmitter<TEvents extends EventMap> extends EventEmitter<EventArgs<TEvents>> {}
```

---

## 6. Persistencia

Todas las entidades usan la constante local (repetida en cada archivo de entidad):

```ts
const EPOCH_MS_DEFAULT = "(unixepoch('now','subsec') * 1000)";
```

Timestamps en **milisegundos epoch** (`integer`). Nombres de columna en `snake_case` vía `name:`.

### `src/storage/entities/message.entity.ts` [VERBATIM]

```ts
import { Column, Entity, Index, PrimaryColumn } from 'typeorm';

/** Fuente de verdad de los literales de `messageType`/`status` — `message.types.ts` los deriva de acá. */
export const MESSAGE_TYPES = [
    'conversation',
    'extendedTextMessage',
    'imageMessage',
    'videoMessage',
    'audioMessage',
    'documentMessage',
    'locationMessage',
    'liveLocationMessage',
    'contactCardMessage',
    'contactsArrayMessage',
    'stickerMessage',
    'reactionMessage',
    'buttonsResponseMessage',
    'listResponseMessage',
    'contactMessage',
    'pollCreationMessage',
    'pollUpdateMessage',
    'eventMessage',
    'groupStub',
    'unknown',
] as const;

export const MESSAGE_STATUSES = ['pending', 'sent', 'received', 'pushed', 'acked', 'undeliverable'] as const;

/** Tope de reenvíos de un mensaje entrante sin ack antes de marcarlo `undeliverable` y dejar de reintentarlo. */
export const MAX_PUSH_ATTEMPTS = 10;

const EPOCH_MS_DEFAULT = "(unixepoch('now','subsec') * 1000)";

@Entity('messages')
export class MessageEntity {
    @PrimaryColumn({ type: 'text' })
    id!: string;

    @Index('idx_messages_remote_jid')
    @Column({ name: 'remote_jid', type: 'text' })
    remoteJid!: string;

    /** Formato alternativo de `remoteJid` (lid <-> s.whatsapp.net) cuando Baileys lo expone en `key.remoteJidAlt`. */
    @Column({ name: 'remote_jid_alt', type: 'text', nullable: true })
    remoteJidAlt!: string | null;

    @Index('idx_messages_from_me')
    @Column({ name: 'from_me', type: 'boolean', default: false })
    fromMe!: boolean;

    @Column({ type: 'text', nullable: true })
    participant!: string | null;

    @Column({ name: 'push_name', type: 'text', nullable: true })
    pushName!: string | null;

    @Column({ name: 'message_timestamp', type: 'integer' })
    messageTimestamp!: number;

    @Column({ name: 'message_type', type: 'text', enum: MESSAGE_TYPES })
    messageType!: (typeof MESSAGE_TYPES)[number];

    @Column({ name: 'text_content', type: 'text', nullable: true })
    textContent!: string | null;

    @Column({ name: 'media_mimetype', type: 'text', nullable: true })
    mediaMimetype!: string | null;

    @Column({ name: 'media_url', type: 'text', nullable: true })
    mediaUrl!: string | null;

    @Column({ name: 'quoted_message_id', type: 'text', nullable: true })
    quotedMessageId!: string | null;

    @Column({ name: 'raw_payload', type: 'simple-json', nullable: true })
    rawPayload!: unknown;

    /** Raw de `{key, update}` del evento `messages.update` cuando `update.status === SERVER_ACK`. */
    @Column({ name: 'json_ack', type: 'simple-json', nullable: true })
    jsonAck!: unknown;

    @Column({ name: 'is_deleted', type: 'boolean', default: false })
    isDeleted!: boolean;

    @Column({ name: 'is_edited', type: 'boolean', default: false })
    isEdited!: boolean;

    @Column({ type: 'text', enum: MESSAGE_STATUSES, default: 'received' })
    status!: (typeof MESSAGE_STATUSES)[number];

    @Column({ name: 'status_timestamp', type: 'integer', default: () => EPOCH_MS_DEFAULT })
    statusTimestamp!: number;

    /** Cantidad de veces que se empujó este mensaje entrante al WS sin recibir ack. Ver `MAX_PUSH_ATTEMPTS`. */
    @Column({ name: 'push_attempts', type: 'integer', default: 0 })
    pushAttempts!: number;

    @Column({ name: 'created_at', type: 'integer', default: () => EPOCH_MS_DEFAULT })
    createdAt!: number;
}
```

### `src/storage/entities/contact.entity.ts` [VERBATIM]

```ts
import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

const EPOCH_MS_DEFAULT = "(unixepoch('now','subsec') * 1000)";

@Entity('contacts')
export class ContactEntity {
    @PrimaryGeneratedColumn()
    id!: number;

    @Index('idx_contacts_jid')
    @Column({ type: 'text', nullable: true })
    jid!: string | null;

    @Index('idx_contacts_lid')
    @Column({ type: 'text', nullable: true })
    lid!: string | null;

    @Column({ name: 'push_name', type: 'text', nullable: true })
    pushName!: string | null;

    @Column({ name: 'first_seen_at', type: 'integer', default: () => EPOCH_MS_DEFAULT })
    firstSeenAt!: number;
}
```

### `src/storage/entities/blocked-contact.entity.ts` [VERBATIM]

```ts
import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

const EPOCH_MS_DEFAULT = "(unixepoch('now','subsec') * 1000)";

/** Contactos bloqueados: el remitente puede identificarse por `jid` (s.whatsapp.net) y/o `lid`. */
@Entity('blocked_contacts')
export class BlockedContactEntity {
    @PrimaryGeneratedColumn()
    id!: number;

    @Index('idx_blocked_contacts_jid')
    @Column({ type: 'text', nullable: true })
    jid!: string | null;

    @Index('idx_blocked_contacts_lid')
    @Column({ type: 'text', nullable: true })
    lid!: string | null;

    @Column({ name: 'blocked_at', type: 'integer', default: () => EPOCH_MS_DEFAULT })
    blockedAt!: number;
}
```

### Tipos de dominio [VERBATIM]

`src/types/message.types.ts`

```ts
import { MESSAGE_STATUSES, MESSAGE_TYPES, MessageEntity } from '../storage/entities/message.entity.js';

export type MessageType = (typeof MESSAGE_TYPES)[number];

export interface MessageKey {
    id: string;
    remoteJid: string;
    fromMe: boolean;
    participant: string | null;
}

/**
 * Estado del mensaje. Entrantes progresan `received` -> `pushed` -> `acked`
 * (confirmados por el cliente WS). Salientes progresan `pending` -> `sent`
 * (confirmado el envío a Baileys) -> `acked` (WhatsApp respondió
 * SERVER_ACK o DELIVERY_ACK); WhatsApp también distingue `read`/`played`,
 * pero no se modelan por ahora.
 */
export type MessageStatus = (typeof MESSAGE_STATUSES)[number];

/** Derivado 1:1 de las columnas de `messages` (ver `storage/entities/message.entity.ts`). */
export type StoredMessage = MessageEntity;

export type CreateMessageInput = Omit<MessageEntity, 'createdAt' | 'remoteJidAlt' | 'jsonAck' | 'pushAttempts'> &
    Partial<Pick<MessageEntity, 'remoteJidAlt' | 'jsonAck' | 'pushAttempts'>>;

export interface ListMessagesOptions {
    remoteJid?: string;
    limit?: number;
}
```

`src/types/contact.types.ts`

```ts
import type { ContactEntity } from '../storage/entities/contact.entity.js';

/** Derivado 1:1 de las columnas de `contacts` (ver `storage/entities/contact.entity.ts`). */
export type StoredContact = ContactEntity;

export type RegisterContactInput = Omit<ContactEntity, 'id' | 'firstSeenAt'>;
```

`src/types/blocked-contact.types.ts`

```ts
import type { BlockedContactEntity } from '../storage/entities/blocked-contact.entity.js';

/** Derivado 1:1 de las columnas de `blocked_contacts` (ver `storage/entities/blocked-contact.entity.ts`). */
export type StoredBlockedContact = BlockedContactEntity;

export type BlockContactInput = Omit<BlockedContactEntity, 'id' | 'blockedAt'>;
```

### `src/storage/database.ts` — `DatabaseConnection` (Singleton)

```ts
export type AppDatabase = DataSource;
const ENTITIES = [MessageEntity, ContactEntity, BlockedContactEntity];

export class DatabaseConnection {
    private static instance: DataSource | null = null;
    private constructor() {}
    static async getInstance(dbPath: string): Promise<DataSource>;
    static async close(): Promise<void>;
    private static async applyManualMigrations(db: DataSource): Promise<void>;
}
```

- Importa `'reflect-metadata'` al principio del archivo.
- JSDoc de clase: Singleton; sin migraciones; `synchronize` **solo la primera vez** (DB vacía) para
  que un volumen nuevo (p. ej. en Northflank) quede con tablas sin pasos manuales; si las tablas ya
  existen no se toca el esquema para no arriesgar datos.
- `getInstance(dbPath)`, si no hay instancia:
  1. `mkdirSync(dirname(dbPath), { recursive: true })`.
  2. Abre un `DataSource` "probe" (`type: 'better-sqlite3'`, `database: dbPath`, `entities: ENTITIES`),
     lo inicializa, ejecuta
     `SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'messages'` → `hasTables`, y lo destruye.
  3. Crea el `DataSource` definitivo con `synchronize: !hasTables`, lo inicializa y ejecuta
     `PRAGMA journal_mode = WAL` y `PRAGMA wal_autocheckpoint = 100`.
  4. Si `!hasTables`: log `[database] Base de datos vacía: esquema sincronizado desde las entidades.`;
     si no, `applyManualMigrations`.
  5. Guarda y devuelve la instancia.
- `close()`: `destroy()` de la instancia (si existe) y la pone en `null`.
- `applyManualMigrations(db)`: `PRAGMA table_info(messages)`; si no existe la columna `push_attempts`,
  log `[database] Migrando: agregando columna messages.push_attempts` y
  `ALTER TABLE messages ADD COLUMN push_attempts INTEGER NOT NULL DEFAULT 0`. Idempotente.

### `src/storage/message.repository.ts` — `MessageRepository` (Repository)

Constructor `(db: DataSource)` → `this.repo = db.getRepository(MessageEntity)` (campo
`private readonly repo: Repository<MessageEntity>`). Imports: `In, Not, type DataSource, type Repository`
de `typeorm`; `QueryDeepPartialEntity` de `'typeorm/query-builder/QueryPartialEntity.js'`.

| Método | Comportamiento |
|---|---|
| `save(input: CreateMessageInput): Promise<StoredMessage \| null>` | Idempotente: si `findById(input.id)` existe lo devuelve; si no, `insert(input as QueryDeepPartialEntity<MessageEntity>)` y devuelve `findById`. |
| `markDeleted(id: string): Promise<void>` | `update(id, { isDeleted: true })` |
| `markEdited(id: string, newText: string \| null): Promise<void>` | `update(id, { textContent: newText, isEdited: true })` |
| `updateStatus(id, status: MessageStatus, statusTimestamp = Date.now()): Promise<void>` | `update(id, { status, statusTimestamp })`. Si `!affected`: `console.warn('[MessageRepository] updateStatus no encontró mensaje con id=${id} (status=${status})')`; si no, `console.log('[MessageRepository] Mensaje id=${id} actualizado a status=${status}.')` |
| `ackOutbound(id, jsonAck: unknown, remoteJidAlt: string \| null, remoteJidFallback: string \| null, statusTimestamp = Date.now()): Promise<void>` | Un solo UPDATE con `createQueryBuilder().update(MessageEntity).set({ status: 'acked', statusTimestamp, jsonAck, remoteJidAlt: () => 'COALESCE(remote_jid_alt, :remoteJidAlt)' }).where('id = :id', { id }).setParameter('remoteJidAlt', remoteJidAlt ?? remoteJidFallback).execute()`. Logs: warn `ackOutbound no encontró mensaje con id=...` / log `Mensaje id=... actualizado a status=acked (con ack guardado).` |
| `markSent(draftId, finalId, rawPayload: unknown): Promise<void>` | `update(draftId, { id: finalId, rawPayload, status: 'sent', statusTimestamp: Date.now() })` (cast a `QueryDeepPartialEntity`). Cambia el PK si Baileys asignó otro id. |
| `listUnacked(): Promise<StoredMessage[]>` | `find({ where: { fromMe: false, status: Not(In(['acked', 'undeliverable'])) }, order: { messageTimestamp: 'ASC' } })` |
| `markPushed(id)` | `updateStatus(id, 'pushed')` |
| `incrementAndCheckPushAttempts(id): Promise<boolean>` | UPDATE `pushAttempts: () => 'push_attempts + 1'`. Si `!affected` → `false`. Relee el mensaje; si `pushAttempts >= MAX_PUSH_ATTEMPTS` → `updateStatus(id, 'undeliverable')`, warn `Mensaje id=${id} alcanzó MAX_PUSH_ATTEMPTS=${MAX_PUSH_ATTEMPTS}, marcado undeliverable.`, devuelve `false`. Si no, `true`. |
| `markAcked(id)` | `updateStatus(id, 'acked')` |
| `markPending(id)` | `updateStatus(id, 'received')` (vuelve a pendiente de reenvío) |
| `findById(id): Promise<StoredMessage \| null>` | `findOne({ where: { id } })` |
| `list(options: ListMessagesOptions = {}): Promise<StoredMessage[]>` | `limit` default 100; `where: remoteJid ? { remoteJid } : {}`, `order: { messageTimestamp: 'DESC' }`, `take: limit` |

### `src/storage/contact.repository.ts` — `ContactRepository` (Repository)

```ts
export class ContactRepository {
    private readonly repo: Repository<ContactEntity>;
    private writeQueue: Promise<unknown> = Promise.resolve();
    constructor(db: DataSource);
    async upsert(input: RegisterContactInput): Promise<StoredContact | null>;
    async upsertLid(jid: string, lid: string): Promise<boolean>;
    async findByJid(jid: string): Promise<StoredContact | null>;
    async findByLid(lid: string): Promise<StoredContact | null>;
    private async doUpsert(jid: string | null, lid: string | null, pushName: string | null): Promise<StoredContact | null>;
    private async findByJidOrLid(jid: string | null, lid: string | null): Promise<StoredContact | null>;
    private enqueue<T>(fn: () => Promise<T>): Promise<T>;
}
```

- **`writeQueue` serializa todas las escrituras** (upsert/upsertLid son lectura-luego-escritura;
  eventos casi simultáneos del mismo contacto insertaban duplicados). `enqueue`:
  `const run = this.writeQueue.then(fn); this.writeQueue = run.catch(() => {}); return run;`
- `upsert(input)`: si no hay ni jid ni lid → `null`; si no, `enqueue(() => doUpsert(jid, lid, input.pushName))`.
- `doUpsert`: busca por jid o lid; si no existe, inserta `{ jid, lid, pushName }` y devuelve la fila.
  Si existe, arma `changes` solo con: jid si faltaba, lid si faltaba, pushName si vino y es distinto.
  Si hay cambios, `update(existing.id, changes)` y relee; si no, devuelve `existing`.
- `upsertLid(jid, lid)` (encolado): si no existe → inserta `{ jid, lid, pushName: null }` y `true`.
  Si existe y le falta lid y/o jid, completa solo lo faltante (nunca sobreescribe) y `true`; si no, `false`.
- `findByJidOrLid`: arma condiciones OR `[{ jid }, { lid }]` solo con los valores no nulos
  (filtro con type guard `(c): c is NonNullable<typeof c> => c !== undefined`); sin condiciones → `null`;
  `findOne({ where: conditions })`.

### `src/storage/blocked-contact.repository.ts` — `BlockedContactRepository` (Repository)

- `block(input: BlockContactInput): Promise<StoredBlockedContact | null>` — si no hay jid ni lid → `null`;
  si `isBlocked(jid, lid)` → `null` (no-op); si no, `insert({ jid, lid })`, toma
  `Number(inserted.identifiers[0]?.id)` y devuelve `findOne({ where: { id } })`.
- `unblock(jid: string | null, lid: string | null): Promise<void>` — `delete(conditions)` con condiciones OR
  (mismo patrón de filtro); sin condiciones → return.
- `isBlocked(jid, lid): Promise<boolean>` — `findOne({ where: conditions }) != null`; sin condiciones → `false`.
- `list(): Promise<StoredBlockedContact[]>` — `find()`.

---

## 7. Factory

### `src/patterns/message.factory.ts`

```ts
export class MessageFactory {
    static createOutboundText(remoteJid: string, text: string, id: string = generateMessageID()): CreateMessageInput;
}
```

`generateMessageID` viene de Baileys. Devuelve: `id, remoteJid, fromMe: true, participant: null,
pushName: null, messageTimestamp: now, messageType: 'conversation', textContent: text,
mediaMimetype: null, mediaUrl: null, quotedMessageId: null, rawPayload: null, isDeleted: false,
isEdited: false, status: 'pending', statusTimestamp: now` (con `now = Date.now()`).
JSDoc: "Patrón Factory: centraliza la construcción de `CreateMessageInput` para mensajes salientes…".

---

## 8. Capa WhatsApp (`src/whatsapp/`)

### `jid.utils.ts`

```ts
export interface ResolvedIds { jid: string | null; lid: string | null; }
type MessageKey = BaileysEventMap['messages.upsert']['messages'][number]['key'];
type AckKey = { participantAlt?: string | null; remoteJidAlt?: string | null };

export function resolveSenderIds(key: MessageKey): ResolvedIds;
export function isDeviceSpecificJid(jid: string): boolean;          // jid.includes(':')
export function extractValidJidAlt(key: AckKey, onDiscarded?: (rawJidAlt: string) => void): string | null;
```

- `resolveSenderIds`: `primary = key.participant ?? key.remoteJid`, `alt = key.participantAlt ?? key.remoteJidAlt`.
  De los candidatos no vacíos: `jid` = el primero con `isPnUser`; `lid` = el primero con `isLidUser` y
  **no** device-specific. Ambos pasan por `jidNormalizedUser`.
- `extractValidJidAlt`: `raw = key.participantAlt ?? key.remoteJidAlt ?? null`; si es device-specific,
  llama `onDiscarded(raw)` y devuelve `null`.

### `message-freshness.ts`

```ts
export const DEFAULT_RETENTION_WINDOW_MS = 24 * 60 * 60 * 1000;
export function isWithinRetentionWindow(messageTimestampMs: number, windowMs = DEFAULT_RETENTION_WINDOW_MS): boolean;
// Date.now() - messageTimestampMs <= windowMs
```

### `reconnect-scheduler.ts` — `ReconnectScheduler`

Constantes `RECONNECT_BASE_MS = 2_000`, `RECONNECT_MAX_MS = 60_000`. Estado `delayMs = 0`,
`timer: NodeJS.Timeout | null`.
- `schedule(reconnect: () => void)`: `delayMs = delayMs ? min(delayMs * 2, MAX) : BASE`; `setTimeout`
  que pone `timer = null` y llama `reconnect()`.
- `reset()`: cancela timer pendiente y `delayMs = 0`.

### `content-strategies.ts` (Strategy)

```ts
export interface ExtractedContent { messageType: MessageType; textContent: string | null; mediaMimetype: string | null; mediaUrl: string | null; }
export type ContentStrategy = (message: proto.IMessage) => ExtractedContent | null;
export const CONTENT_STRATEGIES: readonly ContentStrategy[];
export function unwrapMessage(message: proto.IMessage): proto.IMessage;
export function findQuotedMessageId(message: proto.IMessage): string | null;
```

Estrategias, **en este orden** (la primera que devuelve no-null gana):

| # | Condición | messageType | textContent | mimetype / url |
|---|---|---|---|---|
| 1 | `message.conversation != null` | `conversation` | `conversation` | null / null |
| 2 | `extendedTextMessage` | `extendedTextMessage` | `.text ?? null` | null / null |
| 3 | `imageMessage` | `imageMessage` | `.caption` | `.mimetype` / `.url` |
| 4 | `videoMessage` | `videoMessage` | `.caption` | `.mimetype` / `.url` |
| 5 | `audioMessage` | `audioMessage` | null | `.mimetype` / `.url` |
| 6 | `documentMessage` | `documentMessage` | `.caption` | `.mimetype` / `.url` |
| 7 | `stickerMessage` | `stickerMessage` | null | `.mimetype` / `.url` |
| 8 | `reactionMessage` | `reactionMessage` | `.text` | null / null |
| 9 | `buttonsResponseMessage` | `buttonsResponseMessage` | `selectedDisplayText ?? selectedButtonId` | null / null |
| 10 | `listResponseMessage` | `listResponseMessage` | `title ?? singleSelectReply?.selectedRowId` | null / null |
| 11 | `contactMessage` | `contactMessage` | `.displayName` | null / null |
| 12 | `pollCreationMessage` | `pollCreationMessage` | `formatPoll(...)` | null / null |

(Todos los campos opcionales con `?? null`.)

- `formatPoll(poll: proto.Message.IPollCreationMessage): string | null` (privada): sin `name` → null;
  opciones = `optionName` no vacíos; si hay → `` `${name} [${opciones.join(', ')}]` `` si no `name`.
- `unwrapMessage`: recursivo sobre `ephemeralMessage?.message ?? viewOnceMessage?.message ?? viewOnceMessageV2?.message`.
- `QUOTED_ID_LOOKUPS` (privada, readonly array de lambdas) en orden: `contextInfo?.stanzaId` de
  extendedText, image, video, audio, document, buttonsResponse, listResponse; y por último
  `reactionMessage?.key?.id`. `findQuotedMessageId` devuelve el primero truthy o `null`.

### `message.parser.ts` — `MessageParser`

```ts
const ALLOWED_INBOUND_TYPES: ReadonlySet<MessageType> = new Set(['conversation', 'extendedTextMessage' /*, 'imageMessage', 'audioMessage' (comentados) */]);

export interface DeleteEvent { kind: 'delete'; targetId: string; }
export interface EditEvent { kind: 'edit'; targetId: string; newText: string | null; }
export type ProtocolEvent = DeleteEvent | EditEvent;
export interface UnsupportedTypeEvent { kind: 'unsupported'; remoteJid: string; }
export interface DecryptionFailureEvent { kind: 'decryption-failure'; senderJid: string; }

function isUnsupportedTypeEvent(value: CreateMessageInput | UnsupportedTypeEvent): value is UnsupportedTypeEvent; // privada

const STUB_TYPE_LABELS: Partial<Record<proto.WebMessageInfo.StubType, string>>;

export class MessageParser {
    parse(waMessage: WAMessage): CreateMessageInput | null;
    parseWithUnsupported(waMessage: WAMessage): CreateMessageInput | UnsupportedTypeEvent | null;
    private parseInternal(waMessage: WAMessage): CreateMessageInput | UnsupportedTypeEvent | null;
    parseProtocolEvent(waMessage: WAMessage): ProtocolEvent | null;
    parseStub(waMessage: WAMessage): CreateMessageInput | DecryptionFailureEvent | null;
    private extractContent(message: proto.IMessage): ExtractedContent | null;
}
```

`STUB_TYPE_LABELS` (claves de `proto.WebMessageInfo.StubType`):
`GROUP_CREATE` 'Grupo creado', `GROUP_CHANGE_SUBJECT` 'Nombre del grupo cambiado',
`GROUP_CHANGE_ICON` 'Foto del grupo cambiada', `GROUP_CHANGE_DESCRIPTION` 'Descripción del grupo cambiada',
`GROUP_PARTICIPANT_ADD` 'Participante agregado al grupo', `GROUP_PARTICIPANT_REMOVE` 'Participante eliminado del grupo',
`GROUP_PARTICIPANT_LEAVE` 'Participante salió del grupo', `GROUP_PARTICIPANT_PROMOTE` 'Participante promovido a admin',
`GROUP_PARTICIPANT_DEMOTE` 'Participante degradado de admin'.

- `parse` = `parseInternal` pero convierte `UnsupportedTypeEvent` en `null`.
- `parseInternal`:
  1. Sin `message`, `key.remoteJid` o `key.id` → null. Si `message.protocolMessage` → null.
  2. `unwrapped = unwrapMessage(message)`; `extracted = extractContent(unwrapped)`; si null → null.
  3. `fromMe = key.fromMe ?? false`. Si **no** es fromMe: grupo (`isJidGroup`) → null; tipo no incluido en
     `ALLOWED_INBOUND_TYPES` → `{ kind: 'unsupported', remoteJid }`.
  4. `timestamp = messageTimestamp ? Number(messageTimestamp) * 1_000 : Date.now()`.
  5. Devuelve `CreateMessageInput` con `participant: key.participant ?? null`, `pushName ?? null`,
     `quotedMessageId: findQuotedMessageId(unwrapped)`, `rawPayload: waMessage`, `isDeleted/isEdited: false`,
     `status: fromMe ? 'sent' : 'received'`, `statusTimestamp: timestamp`.
- `parseProtocolEvent`: requiere `message.protocolMessage` y `protocolMessage.key.id` (targetId).
  `Type.REVOKE` → `{ kind: 'delete', targetId }`; `Type.MESSAGE_EDIT` → `{ kind: 'edit', targetId, newText }`
  donde `newText` = `extractContent(unwrapMessage(editedMessage))?.textContent ?? null`. Otro → null.
- `parseStub`: solo si **no** hay `message`, hay `messageStubType`, `remoteJid` e `id`.
  `StubType.CIPHERTEXT` → `{ kind: 'decryption-failure', senderJid: key.participant ?? key.remoteJid }`.
  Si hay label: `textContent = params.length ? `${label}: ${params.join(', ')}` : label`, `messageType: 'groupStub'`,
  `status: 'received'`, resto análogo a `parseInternal` (sin quoted). Sin label → null.

### `call-rejection.handler.ts` — `CallRejectionHandler`

```ts
const CALL_REJECT_DELAY_MS = 2_000;
const TERMINAL_STATUSES = new Set<WACallUpdateType>(['reject', 'accept', 'terminate', 'timeout']);

export interface CallRejectionDeps {
    getSocket: () => WASocket | null;
    /** Envía texto plano sin simular typing, para que el rechazo sea inmediato. */
    sendTextDirect: (jid: string, text: string) => Promise<unknown>;
    rejectionMessage: string;
    onIncomingCall?: (call: WACallEvent) => void;
}

export class CallRejectionHandler {
    private readonly pendingRejections = new Map<string, NodeJS.Timeout>();
    constructor(private readonly deps: CallRejectionDeps);
    handle(calls: WACallEvent[]): void;
    clear(): void;
    private async reject(call: WACallEvent): Promise<void>;
}
```

- `handle`: por cada llamada loguea `[CallRejectionHandler] Evento de llamada: id=… from=… status=… isVideo=…`.
  Si `status === 'offer'`: llama `onIncomingCall?.(call)` y agenda `reject` a los 2 s (guardando el timer
  por `call.id`, que se borra al disparar). Si el status es terminal y hay timer pendiente: lo cancela y
  loguea `Llamada id=… terminó con status=… antes del rechazo — timer cancelado.` Estados intermedios
  (ringing, preaccept, transport, relaylatency) se ignoran.
- `clear`: cancela todos los timers.
- `reject`: sin socket → warn `No hay socket activo; no se puede rechazar la llamada de …`.
  Si hay: `socket.rejectCall(call.id, call.from)`, log, `sendTextDirect(call.from, rejectionMessage)`, log
  `Aviso enviado a …: "…"`; errores → `console.error`.

### `decryption-failure.handler.ts` — `DecryptionFailureHandler`

```ts
const DECRYPTION_FAILURE_NOTICE = 'No pudimos leer tu último mensaje. ¿Podés reenviarlo?';
export interface DecryptionFailureDeps { sendText: (jid: string, text: string) => Promise<unknown>; }
export class DecryptionFailureHandler {
    constructor(private readonly deps: DecryptionFailureDeps);
    async notify(senderJid: string): Promise<void>; // try sendText + log; catch → console.error
}
```

### `whatsapp.client.ts` — `WhatsAppClient` (emisor Observer)

Imports de Baileys: `makeWASocket` (default), `type AnyMessageContent, type BaileysEventMap, type Contact,
DisconnectReason, fetchLatestBaileysVersion, jidNormalizedUser, type LIDMapping, proto,
useMultiFileAuthState, type WACallEvent, type WAMessage, type WASocket`. Además `rm` de
`node:fs/promises` y `pino`.

Contratos exportados [VERBATIM]:

```ts
export const ConnectionStatus = {
    IDLE: 'idle',
    CONNECTING: 'connecting',
    OPEN: 'open',
    RECONNECTING: 'reconnecting',
    LOGGED_OUT: 'logged_out',
} as const;

export type ConnectionStatus = (typeof ConnectionStatus)[keyof typeof ConnectionStatus];

export interface WhatsAppClientOptions {
    authDir?: string;
    browserName?: string;
    callRejectionMessage?: string;
}

export interface SeenContact {
    jid: string | null;
    lid: string | null;
    pushName: string | null;
}

export interface RecipientIds {
    jid: string | null;
    lid: string | null;
}

export type WhatsAppClientEvents = {
    qr: (qr: string) => void;
    'connection.update': (status: ConnectionStatus) => void;
    'message.received': (message: CreateMessageInput) => void;
    'message.unsupported': (remoteJid: string) => void;
    'message.deleted': (targetId: string) => void;
    'message.edited': (targetId: string, newText: string | null) => void;
    'message.status-changed': (targetId: string, status: MessageStatus, recipient: RecipientIds, rawAck: BaileysEventMap['messages.update'][number]) => void;
    'call.incoming': (call: WACallEvent) => void;
    'contact.seen': (contact: SeenContact) => void;
    'contact.lid-resolved': (mapping: LIDMapping) => void;
};
```

Constantes de módulo:

```ts
type ParsedIncoming = CreateMessageInput | UnsupportedTypeEvent | DecryptionFailureEvent;
function isUnsupportedTypeEvent(value: ParsedIncoming): value is UnsupportedTypeEvent;
function isDecryptionFailureEvent(value: ParsedIncoming): value is DecryptionFailureEvent;

const baileysLogger = pino({ level: process.env.BAILEYS_LOG_LEVEL ?? 'warn' });
const COMPOSING_DELAY_MS = 1_200;
const KEEP_ALIVE_INTERVAL_MS = 30_000;       // ping de Baileys; sin respuesta en +5s fuerza reconexión
const MIN_QR_REQUEST_INTERVAL_MS = 30_000;   // throttle de QR para evitar ban
const ACK_STATUS_MAP: Partial<Record<proto.WebMessageInfo.Status, MessageStatus>> = {
    [proto.WebMessageInfo.Status.SERVER_ACK]: 'acked',
    [proto.WebMessageInfo.Status.DELIVERY_ACK]: 'acked',
};
```

Clase:

```ts
export class WhatsAppClient extends TypedEventEmitter<WhatsAppClientEvents> {
    private readonly authDir: string;                 // default 'auth_info_baileys'
    private readonly browserName: string;             // default 'WhatsAppProxy'
    private readonly parser = new MessageParser();
    private readonly reconnectScheduler = new ReconnectScheduler();
    private readonly callRejectionHandler: CallRejectionHandler;
    private readonly decryptionFailureHandler = new DecryptionFailureHandler({ sendText: (jid, text) => this.sendText(jid, text) });
    private socket: WASocket | null = null;
    private status: ConnectionStatus = ConnectionStatus.IDLE;
    private lastQr: string | null = null;
    private lastQrRequestAt: number | null = null;
    private static readonly LISTENED_EVENTS = ['creds.update', 'connection.update', 'messages.upsert', 'messages.update', 'messaging-history.set', 'call', 'lid-mapping.update'] as const;

    constructor(options: WhatsAppClientOptions = {});
    getStatus(): ConnectionStatus;
    getLastQr(): string | null;
    async connect(): Promise<void>;
    async disconnect(): Promise<void>;
    async forceLogout(): Promise<void>;
    async requestFreshQr(): Promise<void>;
    async sendText(jid: string, text: string, messageId?: string): Promise<WAMessage | null>;
    async checkOnWhatsApp(phoneJid: string): Promise<string | null>;
    private async sendTextDirect(jid: string, text: string): Promise<WAMessage | null>;
    private async simulateTyping(jid: string): Promise<void>;
    private detachListeners(): void;
    private async waitForQrThrottle(): Promise<void>;
    private async initSocket(): Promise<void>;
    private onConnectionUpdate(update: BaileysEventMap['connection.update']): void;
    private onMessagesUpsert({ messages, type }: BaileysEventMap['messages.upsert']): void;
    private onMessagesUpdate(updates: BaileysEventMap['messages.update']): void;
    private onHistorySync({ messages, contacts }: BaileysEventMap['messaging-history.set']): void;
    private processIncomingMessage(waMessage, options: { enforceRetentionWindow: boolean; notifyUnsupported: boolean }): void;
    private emitContactSeen(contact: Contact): void;
    private setStatus(next: ConnectionStatus): void;
}
```

JSDoc de clase: envuelve Baileys y emite eventos tipados (Observer); **no conoce persistencia ni reglas
de negocio de contactos** — eso vive en `observers/`.

Comportamiento:

- **constructor**: crea `CallRejectionHandler` con `getSocket: () => this.socket`,
  `sendTextDirect: (jid, text) => this.sendTextDirect(jid, text)`, `rejectionMessage` (default
  `'Esta línea es solo para mensajes y no admite llamadas.'`), `onIncomingCall: (call) => this.emit('call.incoming', call)`.
- **connect**: si ya está `OPEN` return; `setStatus(CONNECTING)`; `initSocket()`.
- **disconnect**: `socket?.end(undefined)`, `socket = null`, `callRejectionHandler.clear()`, `setStatus(IDLE)`.
- **forceLogout**: si hay socket, `socket.logout().catch(() => undefined)` (dispara el camino de loggedOut).
- **requestFreshQr**: si `OPEN` return; `reconnectScheduler.reset()`, `lastQr = null`, `setStatus(CONNECTING)`, `initSocket()`.
- **sendText**: si no hay socket o status ≠ OPEN → `throw new Error(`No conectado a WhatsApp (estado: ${this.status})`)`.
  `simulateTyping(jid)`; `socket.sendMessage(jid, { text }, messageId ? { messageId } : undefined)`; devuelve `sent ?? null`.
- **checkOnWhatsApp**: misma guarda; `socket.onWhatsApp(phoneJid)`, toma el primero con `exists` y devuelve
  `jidNormalizedUser(match.jid)` o null.
- **sendTextDirect**: igual que sendText pero sin typing ni messageId.
- **simulateTyping**: `presenceSubscribe(jid).catch(() => undefined)`, `sendPresenceUpdate('composing', jid)`,
  espera `COMPOSING_DELAY_MS`, `sendPresenceUpdate('paused', jid)`.
- **detachListeners**: `socket?.ev.removeAllListeners(event)` para cada `LISTENED_EVENTS`.
- **waitForQrThrottle**: si `lastQrRequestAt` no es null y faltan ms para cumplir 30 s, loguea
  `[WhatsAppClient] Throttle de QR: esperando ${remaining}ms antes de pedir un QR nuevo.` y espera.
- **initSocket**: `detachListeners()`, `waitForQrThrottle()`, `useMultiFileAuthState(authDir)`,
  `fetchLatestBaileysVersion()`, `makeWASocket({ auth: state, version, browser: [browserName, 'Chrome', '1.0.0'],
  syncFullHistory: false, keepAliveIntervalMs: KEEP_ALIVE_INTERVAL_MS, logger: baileysLogger })`. Suscripciones:
  `creds.update → saveCreds`; `connection.update → onConnectionUpdate`; `messages.upsert → onMessagesUpsert`;
  `messages.update → onMessagesUpdate`; `messaging-history.set → onHistorySync`; `call → callRejectionHandler.handle`;
  `lid-mapping.update → emit('contact.lid-resolved', { pn: jidNormalizedUser(mapping.pn), lid: jidNormalizedUser(mapping.lid) })`.
- **onConnectionUpdate**:
  - Si viene `qr`: `lastQr = qr`, `lastQrRequestAt = Date.now()`, `emit('qr', qr)`.
  - `connection === 'close'`: `statusCode = lastDisconnect.error.output.statusCode`. Si es
    `DisconnectReason.loggedOut`: `setStatus(LOGGED_OUT)`, `rm(authDir, { recursive: true, force: true })`
    y luego `reconnectScheduler.reset()`, `setStatus(CONNECTING)`, `initSocket()` (pide QR nuevo); return.
    Cualquier otro cierre: `lastQr = null`, `setStatus(RECONNECTING)`, `reconnectScheduler.schedule(() => void this.initSocket())`.
  - `connection === 'open'`: `lastQr = null`, `lastQrRequestAt = null`, `reconnectScheduler.reset()`, `setStatus(OPEN)`.
- **onMessagesUpsert**: solo `type` `'notify'` o `'append'`; cada mensaje →
  `processIncomingMessage(m, { enforceRetentionWindow: true, notifyUnsupported: true })`.
- **onMessagesUpdate**: por cada `{ key, update }` con `key.id` y `update.status != null`: log
  `[WhatsAppClient] ACK recibido: key.id=… status=…`; si `ACK_STATUS_MAP` lo mapea →
  `emit('message.status-changed', key.id, mapped, resolveSenderIds(key), entry)`; si no, log
  `ACK con status=… no mapeado, se ignora (key.id=…).`
- **onHistorySync**: mensajes → `processIncomingMessage(m, { enforceRetentionWindow: true, notifyUnsupported: false })`;
  contactos → `emitContactSeen`.
- **processIncomingMessage**:
  1. `parseProtocolEvent` → emite `message.deleted` o `message.edited` y return.
  2. `parsed = waMessage.message ? parser.parseWithUnsupported(m) : parser.parseStub(m)`; null → return.
  3. Decryption failure → si `notifyUnsupported`, `void decryptionFailureHandler.notify(senderJid)`; return.
  4. Unsupported → si `notifyUnsupported`, `emit('message.unsupported', remoteJid)`; return.
  5. Si `enforceRetentionWindow` y no está dentro de 24 h → return.
  6. `emit('message.received', parsed)`; luego `sender = resolveSenderIds(key)`; si hay jid o lid →
     `emit('contact.seen', { jid, lid, pushName: parsed.pushName ?? null })`.
- **emitContactSeen(contact)**: `jid = contact.phoneNumber ?? contact.id` (si no hay, return); emite
  `contact.seen` con `jidNormalizedUser(jid)`, `lid` normalizado o null, `pushName: contact.notify ?? contact.name ?? null`.
- **setStatus**: si cambia, actualiza y emite `connection.update`.

---

## 9. Observers (`src/observers/`)

Todos reciben el `WhatsAppClient` en el constructor y se suscriben ahí; el cliente no los conoce.

### `console-logger.observer.ts` — `ConsoleLoggerObserver`
`constructor(client: WhatsAppClient)`. JSDoc: "Observer de ejemplo… plantilla para sumar más observadores
(notificaciones, métricas, webhooks) sin tocar el cliente."
- `connection.update` → `[ConsoleLogger] Estado de conexión: ${status}`
- `qr` → `[ConsoleLogger] Nuevo QR disponible, escaneá desde WhatsApp > Dispositivos vinculados:` +
  `qrcodeTerminal.generate(qr, { small: true })` (import default de `qrcode-terminal`).
- `message.received` → `[ConsoleLogger] ${pushName ?? remoteJid}: ${textContent ?? `[${messageType}]`}`

### `persistence.observer.ts` — `PersistenceObserver extends TypedEventEmitter<PersistenceObserverEvents>`

```ts
function isFromBlockedContact(blockedContacts: BlockedContactRepository, jid: string, participant?: string | null): Promise<boolean>;
// senderId = participant ?? jid; return blockedContacts.isBlocked(senderId, senderId)  (compara contra ambas columnas)

export type PersistenceObserverEvents = { 'message.persisted': (message: StoredMessage) => void; };

export class PersistenceObserver extends TypedEventEmitter<PersistenceObserverEvents> {
    constructor(client: WhatsAppClient, private readonly repository: MessageRepository, private readonly blockedContacts: BlockedContactRepository);
}
```
- `message.received` (async): si no es fromMe y el remitente está bloqueado → descarta. `saved = repository.save(message)`;
  si `saved && !saved.fromMe` → `this.emit('message.persisted', saved)`.
- `message.deleted` → `markDeleted`; `message.edited` → `markEdited`.
- `message.status-changed`: si `status === 'acked'` return (lo persiste `WsServer` vía `ackOutbound` en un solo
  UPDATE); si no, `updateStatus(targetId, status)`.

### `contact.observer.ts` — `ContactObserver`

`constructor(client: WhatsAppClient, private readonly repo: ContactRepository, private readonly messages: MessageRepository)`.
- `contact.seen` → `void repo.upsert(contact)`.
- `contact.lid-resolved` (`{ pn, lid }`) → `void repo.upsertLid(pn, lid)`.
- `message.status-changed` `(targetId, status, recipient, rawAck)`:
  1. Solo `acked`; ignora grupos (`isJidGroup(rawAck.key.remoteJid)`).
  2. `jidAlt = extractValidJidAlt(rawAck.key, raw => log '[CONTACT][proxy] jidAlt de device específico descartado (contiene ':'): ${raw}')`.
  3. `lidFromAck = (jidAlt si isLidUser) ?? (remoteJid si isLidUser y no device-specific) ?? null`.
  4. Log `[CONTACT][proxy] ACK procesado — messageId=… remoteJid=… jidAlt=… lidFromAck=… recipient.jid=… recipient.lid=…`.
  5. Si hay `lidFromAck`: busca el mensaje `messages.findById(targetId)`; si no existe, log
     `Mensaje id=… no encontrado en repo — no se puede reconciliar jid/lid`; si existe, candidatos =
     `[msg.remoteJid, msg.remoteJidAlt]` filtrados por `isPnUser`; log `Reconciliando lid=… con pn candidates=[…]`;
     para cada pn `repo.upsertLid(pn, lidFromAck)` y log `upsertLid(pn=…, lid=…) → updated=…`.
     Si no hay lid: log `ACK sin lid — no se puede reconciliar (messageId=…)`.
  6. Siempre: `repo.upsert({ jid: recipient.jid ?? null, lid: recipient.lid ?? lidFromAck ?? null, pushName: rawAck.update.pushName ?? null })`.

### `unsupported-type-notifier.observer.ts` — `UnsupportedTypeNotifierObserver`

Constante [VERBATIM]:

```ts
const UNSUPPORTED_TYPE_NOTICE =
    '¡Hola! 😊 Recibí tu mensaje, pero todavía no puedo procesar ese tipo de contenido ' +
    '(imagenes, audios, video, sticker, contacto, encuesta, documento, etc.). ' +
    'Por ahora solo puedo leer *texto*. ' +
    '¿Podrías reescribirlo de esa forma? ¡Gracias por tu paciencia! 🙏';
```

`message.unsupported` → `void client.sendText(remoteJid, UNSUPPORTED_TYPE_NOTICE).catch(err => console.error('[UnsupportedTypeNotifierObserver] No se pudo avisar tipo de mensaje no soportado a ${remoteJid}:', err))`.

---

## 10. Servidor WebSocket (`src/ws/`)

### `protocol.ts` [VERBATIM]

```ts
import type { StoredBlockedContact } from '../types/blocked-contact.types.js';
import type { StoredContact } from '../types/contact.types.js';
import type { MessageStatus, StoredMessage } from '../types/message.types.js';
import type { ConnectionStatus } from '../whatsapp/whatsapp.client.js';

/** Frame único del protocolo WS: `{ type, id, payload }`. `id` correlaciona requests con su respuesta. */
export interface WsFrame<TPayload = unknown> {
    type: string;
    id: string;
    payload: TPayload;
}

export interface LidResolvedPayload {
    /** Telefono real, formato "numero@s.whatsapp.net". */
    jid: string;
    /** Identificador estable (lid) que WhatsApp asocia a ese telefono. */
    lid: string;
}

export interface MessageStatusChangedPayload {
    id: string;
    status: MessageStatus;
    /** Destinatario del mensaje saliente, formato "numero@s.whatsapp.net"; `null` si no se pudo resolver. */
    jid: string | null;
    /** Identificador estable (lid) del destinatario; `null` si no se pudo resolver. */
    lid: string | null;
    /** Formato alternativo de `remoteJid` (`key.remoteJidAlt`/`participantAlt`) reportado en el ack; `null` si no vino. */
    jidAlt: string | null;
    /** Nombre de perfil del destinatario reportado en el ack (`update.pushName`); `null` si no vino. */
    senderName: string | null;
}

/** Frames que el servidor empuja sin que el cliente los haya pedido. */
export type ServerPushFrame =
    | WsFrame<StoredMessage> // type: 'message.received' — entrante recién pusheado, esperando 'message.ack'
    | WsFrame<MessageStatusChangedPayload> // type: 'message.status-changed' — saliente, informativo
    | WsFrame<{ status: ConnectionStatus }> // type: 'connection.status'
    | WsFrame<{ qr: string }> // type: 'qr.code'
    | WsFrame<LidResolvedPayload>; // type: 'contact.lid-resolved' — WhatsApp resolvió el lid de un numero

export interface BlockContactPayload {
    jid: string | null;
    lid: string | null;
}

export interface SendMessagePayload {
    jid: string;
    text: string;
}

/** Tipos de request soportados, cliente -> servidor. El servidor responde con `${type}.ok` o `${type}.error`. */
export const CLIENT_REQUEST_TYPES = [
    'message.ack',
    'send.message',
    'connection.status.get',
    'qr.get',
    'qr.refresh',
    'session.logout',
    'blocked.add',
    'blocked.remove',
    'blocked.list',
    'contact.lookup-by-jid',
    'contact.lookup-by-lid',
] as const;

export type ClientRequestType = (typeof CLIENT_REQUEST_TYPES)[number];

export interface ClientRequestPayloads {
    'message.ack': { id: string };
    'send.message': SendMessagePayload;
    'connection.status.get': undefined;
    'qr.get': undefined;
    'qr.refresh': undefined;
    'session.logout': undefined;
    'blocked.add': BlockContactPayload;
    'blocked.remove': BlockContactPayload;
    'blocked.list': undefined;
    'contact.lookup-by-jid': { jid: string };
    'contact.lookup-by-lid': { lid: string };
}

export interface ClientResponsePayloads {
    'message.ack': { ok: true };
    'send.message': StoredMessage;
    'connection.status.get': { status: ConnectionStatus };
    'qr.get': { qr: string | null };
    'qr.refresh': { ok: true };
    'session.logout': { ok: true };
    'blocked.add': StoredBlockedContact | null;
    'blocked.remove': { ok: true };
    'blocked.list': StoredBlockedContact[];
    'contact.lookup-by-jid': StoredContact | null;
    'contact.lookup-by-lid': StoredContact | null;
}

export function isClientRequestType(type: string): type is ClientRequestType {
    return (CLIENT_REQUEST_TYPES as readonly string[]).includes(type);
}
```

Además del protocolo tipado, el servidor responde `{ type: 'ping', id }` con `{ type: 'pong', id, payload: null }`.

### `ack-tracker.ts` — `AckTracker`

```ts
const RETRY_DELAYS_MS = [2_000, 4_000, 8_000];
interface TrackedSend { attempts: number; timer: NodeJS.Timeout; }

export class AckTracker {
    private readonly pending = new Map<string, TrackedSend>();
    constructor(private readonly onGiveUp: (id: string) => void);
    track(id: string, send: () => void): void;   // cancel(id); send(); scheduleRetry(id, send, 0)
    ack(id: string): void;                       // cancel(id)
    cancelAll(): string[];                       // cancela todo SIN onGiveUp, devuelve los ids
    private scheduleRetry(id: string, send: () => void, attempt: number): void;
    private cancel(id: string): void;
}
```

`scheduleRetry`: `delay = RETRY_DELAYS_MS[attempt]`; si `undefined` → borra de `pending` y `onGiveUp(id)`;
si no, timer que llama `send()` y `scheduleRetry(id, send, attempt + 1)`; guarda `{ attempts: attempt + 1, timer }`.

### `handlers/*.ts` — funciones puras con objeto de dependencias

```ts
// message.handlers.ts
export interface MessageHandlerDeps { client: WhatsAppClient; messageRepository: MessageRepository; ackTracker: AckTracker; }
export async function handleMessageAck(deps, payload: { id: string }): Promise<ClientResponsePayloads['message.ack']>;
//   ackTracker.ack(id); messageRepository.markAcked(id); return { ok: true }
export async function handleSendMessage(deps, requestId: string, payload: { jid: string; text: string }): Promise<ClientResponsePayloads['send.message']>;
//   draft = MessageFactory.createOutboundText(jid, text, requestId)   ← el id del frame WS es el id del mensaje
//   save(draft); sent = client.sendText(jid, text, draft.id); finalId = sent?.key?.id ?? draft.id
//   log '[ws.server] Mensaje enviado: draft.id=… sent.key.id=…|(sin respuesta) -> finalId=…'
//   si finalId !== draft.id → warn '[ws.server] WhatsApp devolvió un id distinto al forzado: draft=… final=…'
//   markSent(draft.id, finalId, sent ?? null); log '[ws.server] Mensaje persistido en DB con id=… (status=sent).'
//   saved = findById(finalId); si no → throw Error('No se pudo persistir el mensaje enviado: ${draft.id}'); return saved

// connection.handlers.ts
export interface ConnectionHandlerDeps { client: WhatsAppClient; logout: () => Promise<void>; }
export function handleConnectionStatusGet(deps): ClientResponsePayloads['connection.status.get'];   // { status: client.getStatus() }
export function handleQrGet(deps): ClientResponsePayloads['qr.get'];                                // { qr: client.getLastQr() }
export async function handleQrRefresh(deps): Promise<ClientResponsePayloads['qr.refresh']>;         // client.requestFreshQr(); { ok: true }
export async function handleSessionLogout(deps): Promise<ClientResponsePayloads['session.logout']>; // deps.logout(); { ok: true }

// contact.handlers.ts
export interface ContactHandlerDeps { contactRepository: ContactRepository; client: WhatsAppClient; }
export async function handleContactLookupByJid(deps, payload: { jid: string }): Promise<ClientResponsePayloads['contact.lookup-by-jid']>;
//   stored = findByJid(jid); si stored?.lid → stored
//   si no: lid = client.checkOnWhatsApp(jid).catch(() => null)  (consulta activa en vez de esperar lid-mapping.update)
//   sin lid → stored; con lid → upsertLid(jid, lid) y return findByJid(jid)
export async function handleContactLookupByLid(deps, payload: { lid: string }): Promise<ClientResponsePayloads['contact.lookup-by-lid']>; // findByLid

// blocked-contact.handlers.ts
export interface BlockedContactHandlerDeps { blockedContactRepository: BlockedContactRepository; }
export async function handleBlockedAdd(deps, payload: BlockContactPayload): Promise<ClientResponsePayloads['blocked.add']>;     // block({ jid, lid })
export async function handleBlockedRemove(deps, payload: BlockContactPayload): Promise<ClientResponsePayloads['blocked.remove']>; // unblock; { ok: true }
export async function handleBlockedList(deps): Promise<ClientResponsePayloads['blocked.list']>;                                // list()
```

### `ws.server.ts` — `WsServer`

```ts
export interface WsServerOptions {
    port: number;
    client: WhatsAppClient;
    messageRepository: MessageRepository;
    contactRepository: ContactRepository;
    blockedContactRepository: BlockedContactRepository;
    persistenceObserver: PersistenceObserver;
    logout: () => Promise<void>;
}

const REPLACED_CONNECTION_CODE = 4000;

export class WsServer {
    private readonly wss: WebSocketServer;
    private readonly ackTracker = new AckTracker((id) => this.handlePushGiveUp(id));
    private activeSocket: WebSocket | null = null;
    private readonly messageHandlerDeps: MessageHandlerDeps;

    constructor(private readonly options: WsServerOptions);
    close(): void;
    private onConnection(socket: WebSocket): void;
    private onClose(socket: WebSocket, code: number, reason: string): void;
    private releaseInFlightMessages(): void;
    private async sendInitialState(socket: WebSocket): Promise<void>;
    private pushIncomingMessage(message: StoredMessage): void;
    private async pushAttempt(message: StoredMessage): Promise<void>;
    private handlePushGiveUp(messageId: string): void;
    private pushToActive(frame: ServerPushFrame): void;
    private send(socket: WebSocket, frame: WsFrame): void;
    private onMessage(socket: WebSocket, data: import('ws').RawData): void;
    private async handleRequest<T extends ClientRequestType>(socket: WebSocket, type: T, id: string, payload: ClientRequestPayloads[T]): Promise<void>;
    private async dispatch<T extends ClientRequestType>(type: T, id: string, payload: ClientRequestPayloads[T]): Promise<ClientResponsePayloads[T]>;
}
```

JSDoc: "Único punto de entrada externo al proceso. Acepta un solo cliente WS a la vez (un orquestador
externo); si se conecta uno nuevo, reemplaza al anterior. Es una capa de transporte pura… no contiene
lógica de negocio propia."

- **constructor**: arma `messageHandlerDeps = { client, messageRepository, ackTracker }`; crea
  `new WebSocketServer({ port })` y escucha `connection`. Suscripciones (cada push con `id: randomUUID()`):
  - `client 'connection.update'` → push `connection.status` `{ status }`.
  - `client 'qr'` → push `qr.code` `{ qr }`.
  - `client 'message.status-changed'` → si `acked`: `jidAlt = extractValidJidAlt(rawAck.key)`,
    `senderName = rawAck.update.pushName ?? null`, log
    `[CONTACT][proxy] ✅ WhatsApp ACK recibido — messageId=… jid=… lid=… jidAlt=… pushName=…` y
    `messageRepository.ackOutbound(targetId, rawAck, jidAlt, rawAck.key.remoteJid ?? null)`; (si no es acked,
    jidAlt/senderName = null). Push `message.status-changed` `{ id, status, jid: recipient.jid, lid: recipient.lid, jidAlt, senderName }`.
  - `persistenceObserver 'message.persisted'` → `pushIncomingMessage(message)`.
  - `client 'contact.lid-resolved'` → log `[CONTACT][proxy] 🔗 contact.lid-resolved — pn=… lid=… — enviando push a core`
    y push `contact.lid-resolved` `{ jid: mapping.pn, lid: mapping.lid }`.
- **onConnection**: log `[ws.server] Cliente conectado.`; si hay un socket activo abierto, warn
  `Ya había un cliente activo, se cierra la conexión anterior (replaced).` y `close(4000, 'replaced by a new connection')`;
  `releaseInFlightMessages()`; asigna activo; escucha `message` y `close`; `void sendInitialState(socket)`.
- **onClose**: ignora si no es el activo; warn `Cliente desconectado: code=… reason=…|n/a`; `activeSocket = null`;
  `releaseInFlightMessages()`.
- **releaseInFlightMessages**: `ackTracker.cancelAll()` y `markPending(id)` de cada uno.
- **sendInitialState**: envía `connection.status`; si no está `OPEN` y hay `getLastQr()`, envía `qr.code`;
  luego `pushIncomingMessage` de cada `listUnacked()`.
- **pushIncomingMessage**: `ackTracker.track(message.id, () => void this.pushAttempt(message))`.
- **pushAttempt**: `incrementAndCheckPushAttempts(id)`; si `false` → `ackTracker.ack(id)` y return; si no,
  `markPushed(id)` y push `{ type: 'message.received', id: message.id, payload: message }` (el id del frame es el id del mensaje).
- **handlePushGiveUp**: `markPending(messageId)`.
- **pushToActive**: solo si hay activo con `readyState === WebSocket.OPEN`.
- **send**: `socket.send(JSON.stringify(frame))`.
- **onMessage**: JSON inválido → ignora. `ping` → `pong`. Tipo desconocido → ignora. Para
  `contact.lookup-by-jid`, `contact.lookup-by-lid`, `send.message` loguea
  `[CONTACT][proxy] ← Frame recibido de core — type=… id=… payload=…`. Ejecuta `handleRequest(...)`; en error
  (y loguea `❌ Error procesando …` para esos mismos tipos) responde `{ type: `${type}.error`, id, payload: { message } }`.
- **handleRequest**: `result = await dispatch(...)`; para los mismos 3 tipos log
  `[CONTACT][proxy] → Respondiendo ${type}.ok — id=… payload=…`; responde `{ type: `${type}.ok`, id, payload: result }`.
- **dispatch**: `switch` exhaustivo sobre los 11 tipos delegando a los handlers (pasando `this.options` como
  deps, que satisface estructuralmente las interfaces `*HandlerDeps`; para mensajes `this.messageHandlerDeps`;
  `send.message` recibe también el `id` del frame). `default`: `throw new Error(`Tipo de request no soportado: ${type satisfies never}`)`.
  Casts `as ClientResponsePayloads[T]` / `as Promise<ClientResponsePayloads[T]>` y
  `payload as ClientRequestPayloads['…']` en cada rama.

---

## 11. Composición: config, Facade y entrypoint

### `src/config.ts`

```ts
import 'dotenv/config';
export interface AppConfig { dbPath: string; authDir: string; browserName: string; wsPort: number; callRejectionMessage: string; }
function loadConfig(): AppConfig; // defaults: './data/messages.db', './auth_info_baileys', 'WhatsAppProxy', Number(WS_PORT ?? 8081), mensaje de rechazo por defecto
export const config: AppConfig = loadConfig();
```

### `src/app.ts` — `WhatsAppProxyApp` (Facade)

```ts
export interface WhatsAppProxyAppOptions { dbPath: string; authDir: string; browserName?: string; wsPort: number; callRejectionMessage?: string; }

export class WhatsAppProxyApp {
    readonly client: WhatsAppClient;
    private readonly repository: MessageRepository;
    private readonly blockedContacts: BlockedContactRepository;
    private readonly wsServer: WsServer;

    private constructor(client, repository, blockedContacts, contactRepository: ContactRepository, wsPort: number);
    static async create(options: WhatsAppProxyAppOptions): Promise<WhatsAppProxyApp>;
    async start(): Promise<void>;     // client.connect()
    async stop(): Promise<void>;      // wsServer.close(); client.disconnect(); DatabaseConnection.close()
    async logout(): Promise<void>;    // client.forceLogout()
    async sendMessage(jid: string, text: string): Promise<StoredMessage>;
    async getMessages(options: ListMessagesOptions = {}): Promise<StoredMessage[]>;   // repository.list
    async blockContact(jid: string | null, lid: string | null): Promise<StoredBlockedContact | null>;
    async unblockContact(jid: string | null, lid: string | null): Promise<void>;
    async getBlockedContacts(): Promise<StoredBlockedContact[]>;
}

export { ConnectionStatus };
```

- **constructor privado** (orden importa): asigna campos; registra observers
  `new ConsoleLoggerObserver(client)`, `new UnsupportedTypeNotifierObserver(client)`,
  `const persistenceObserver = new PersistenceObserver(client, repository, blockedContacts)`,
  `new ContactObserver(client, contactRepository, repository)`; luego crea `WsServer` con
  `{ port: wsPort, client, messageRepository, contactRepository, blockedContactRepository, persistenceObserver, logout: () => this.logout() }`.
- **create**: `db = await DatabaseConnection.getInstance(dbPath)`; instancia los 3 repositorios y
  `new WhatsAppClient({ authDir, browserName, callRejectionMessage })`; devuelve `new WhatsAppProxyApp(...)`.
- **sendMessage**: mismo flujo que `handleSendMessage` pero con id generado por la factory y logs con prefijo `[app]`.

### `src/index.ts` [VERBATIM]

```ts
import 'reflect-metadata';
import { WhatsAppProxyApp } from './app.js';
import { config } from './config.js';

const app = await WhatsAppProxyApp.create(config);

await app.start();

const shutdown = async (signal: string): Promise<void> => {
    console.log(`\n[index] ${signal} recibido. Apagando...`);
    await app.stop();
    process.exit(0);
};

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
```

---

## 12. Scripts de mantenimiento (`scripts/`, JavaScript ESM plano con better-sqlite3)

### `backup.mjs`
`DB_PATH` (default `./data/messages.db`), `BACKUP_DIR` (default `./data/backups`). Timestamp
`new Date().toISOString().replace(/[:.]/g, '-')` → `messages-${timestamp}.db`. Crea el dir, abre la DB,
`pragma('wal_checkpoint(TRUNCATE)')`, cierra, `copyFileSync` y log `Backup creado en ${backupPath}`.

### `dedupe-contacts.mjs`
Fusiona duplicados de `contacts` generados por la antigua carrera en `ContactRepository.upsert`.
Flag `--dry-run`. `pragma('journal_mode = WAL')`. Función `mergeGroups(column)`:
- Selecciona `id, jid, lid, push_name, first_seen_at` donde `column IS NOT NULL`, ordenado por
  `column, first_seen_at ASC, id ASC`; agrupa por valor.
- Para grupos de ≥2: si la *otra* columna (`lid`↔`jid`) tiene más de un valor no nulo distinto → warn
  `[dedupe-contacts] ${column}=${key}: ids … comparten ${column} pero tienen ${other} distintos (…) — conflicto real, no se fusiona` y saltea.
- Conserva el primero (más antiguo); completa `jid`/`lid`/`push_name` faltantes desde los duplicados;
  log `[dedupe-contacts] ${column}=${key}: conservo id=…, elimino id=…` (+ ` (completo {...})`).
- Si no es dry-run: `UPDATE contacts SET col = @col … WHERE id = @id` y `DELETE … WHERE id IN (?, …)`.
- Devuelve cantidad fusionada. Se ejecuta primero por `lid`, luego por `jid`; log final
  `[dedupe-contacts] (dry-run) filas fusionadas por lid: N, por jid: M`. Cierra la DB.
JSDoc aclara que no hay FKs a `contacts.id` (messages guarda remoteJid como texto).

---

## 13. Flujos de punta a punta (para validar la regeneración)

**Mensaje entrante de texto**
Baileys `messages.upsert` → `WhatsAppClient.processIncomingMessage` → `MessageParser.parseWithUnsupported`
(Strategy) → filtro 24 h → `emit('message.received')` + `emit('contact.seen')` →
`PersistenceObserver` (filtra bloqueados, `save`) → `emit('message.persisted')` → `WsServer.pushIncomingMessage`
→ `AckTracker.track` → `pushAttempt` (`incrementAndCheckPushAttempts`, `markPushed`, frame `message.received`)
→ cliente responde `message.ack` → `handleMessageAck` (`ackTracker.ack`, `markAcked`).
Sin ack: reintentos a 2/4/8 s → `markPending` (`received`); se reenvía al reconectar el WS
(`listUnacked`); a los 10 intentos persistidos → `undeliverable`.

**Mensaje saliente**
Frame `send.message` (id = id del mensaje) → `handleSendMessage` → `MessageFactory` (`pending`) → `save` →
`client.sendText` (typing 1,2 s) → `markSent` (`sent`) → respuesta `send.message.ok` con el `StoredMessage`.
Luego Baileys `messages.update` SERVER_ACK/DELIVERY_ACK → `message.status-changed('acked')` →
`WsServer` (`ackOutbound` + push `message.status-changed`) y `ContactObserver` (reconciliación jid/lid).

**Mensaje no soportado** → `message.unsupported` → `UnsupportedTypeNotifierObserver` responde aviso.
**Stub CIPHERTEXT** → `DecryptionFailureHandler.notify` pide reenvío.
**Llamada** → `CallRejectionHandler` rechaza a los 2 s + mensaje (`sendTextDirect`, sin typing).
**Logout** (`session.logout` o servidor) → borra `authDir` → nuevo socket → nuevo QR (throttle 30 s).

---

## 14. Criterios de aceptación

- `npm install && npm run build` compila sin errores con `strict` + `noUncheckedIndexedAccess`.
- Existen exactamente los archivos de la sección 2, con las clases/funciones/firmas exportadas descritas.
- Las secciones [VERBATIM] coinciden carácter por carácter.
- `npm run dev` muestra el QR en consola y levanta el WS en `WS_PORT`; un cliente WS que envía
  `{"type":"connection.status.get","id":"1"}` recibe `{"type":"connection.status.get.ok","id":"1","payload":{"status":"..."}}`.
- La primera ejecución contra una DB vacía crea las tablas `messages`, `contacts`, `blocked_contacts`.
