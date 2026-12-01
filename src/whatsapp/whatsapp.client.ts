import makeWASocket, {
    type AnyMessageContent,
    type BaileysEventMap,
    type Contact,
    DisconnectReason,
    fetchLatestBaileysVersion,
    fetchLatestWaWebVersion,
    jidNormalizedUser,
    type LIDMapping,
    proto,
    useMultiFileAuthState,
    type WACallEvent,
    type WAMessage,
    type WASocket,
} from '@whiskeysockets/baileys';
import { readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import pino from 'pino';
import { TypedEventEmitter } from '../events/typed-emitter.js';
import type { CreateMessageInput, MessageStatus } from '../types/message.types.js';
import { CallRejectionHandler } from './call-rejection.handler.js';
import { DecryptionFailureHandler } from './decryption-failure.handler.js';
import { resolveSenderIds } from './jid.utils.js';
import { isWithinRetentionWindow } from './message-freshness.js';
import { MessageParser, type DecryptionFailureEvent, type UnsupportedTypeEvent } from './message.parser.js';
import { ReconnectScheduler } from './reconnect-scheduler.js';

type ParsedIncoming = CreateMessageInput | UnsupportedTypeEvent | DecryptionFailureEvent;

function isUnsupportedTypeEvent(value: ParsedIncoming): value is UnsupportedTypeEvent {
    return (value as UnsupportedTypeEvent).kind === 'unsupported';
}

function isDecryptionFailureEvent(value: ParsedIncoming): value is DecryptionFailureEvent {
    return (value as DecryptionFailureEvent).kind === 'decryption-failure';
}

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

const baileysLogger = pino({ level: process.env.BAILEYS_LOG_LEVEL ?? 'warn' });

const COMPOSING_DELAY_MS = 1_200;
/** Baileys envía un ping al servidor cada `keepAliveIntervalMs` para mantener la conexión activa; si no hay respuesta en ese intervalo + 5s, fuerza una reconexión (manejada en `onConnectionUpdate`). */
const KEEP_ALIVE_INTERVAL_MS = 30_000;
/** Mínimo tiempo entre dos inicios de socket sin sesión abierta (cada uno puede disparar un QR nuevo); evita spamear al servidor de pedidos de QR y arriesgar un ban. */
const MIN_QR_REQUEST_INTERVAL_MS = 30_000;
/** Máximo que espera `forceLogout` a que el socket confirme el cierre; menor al timeout de 10s de core. */
const LOGOUT_TIMEOUT_MS = 5_000;

/** Mapea el ack numérico de WhatsApp a los estados que modelamos (sin `read`/`played`). */
const ACK_STATUS_MAP: Partial<Record<proto.WebMessageInfo.Status, MessageStatus>> = {
    [proto.WebMessageInfo.Status.SERVER_ACK]: 'acked',
    [proto.WebMessageInfo.Status.DELIVERY_ACK]: 'acked',
};

/**
 * Envuelve la conexión Baileys y emite eventos tipados (patrón Observer)
 * sobre el ciclo de vida de la conexión, mensajes, llamadas y contactos. No
 * conoce persistencia, reglas de negocio de contactos, ni nada por fuera del
 * transporte con WhatsApp; eso vive en observers separados (ver `observers/`).
 */
export class WhatsAppClient extends TypedEventEmitter<WhatsAppClientEvents> {
    private readonly authDir: string;
    private readonly browserName: string;
    private readonly parser = new MessageParser();
    private readonly reconnectScheduler = new ReconnectScheduler();
    private readonly callRejectionHandler: CallRejectionHandler;
    private readonly decryptionFailureHandler = new DecryptionFailureHandler({
        sendText: (jid, text) => this.sendText(jid, text),
    });

    private socket: WASocket | null = null;
    private status: ConnectionStatus = ConnectionStatus.IDLE;
    private lastQr: string | null = null;
    private lastQrRequestAt: number | null = null;
    /** Se incrementa en cada inicio o desconexión; descarta los inicios de socket que quedaron viejos mientras esperaban. */
    private socketGeneration = 0;

    constructor(options: WhatsAppClientOptions = {}) {
        super();
        this.authDir = options.authDir ?? 'auth_info_baileys';
        this.browserName = options.browserName ?? 'WhatsAppProxy';
        this.callRejectionHandler = new CallRejectionHandler({
            getSocket: () => this.socket,
            sendTextDirect: (jid, text) => this.sendTextDirect(jid, text),
            rejectionMessage: options.callRejectionMessage ?? 'Esta línea es solo para mensajes y no admite llamadas.',
            onIncomingCall: (call) => this.emit('call.incoming', call),
        });
    }

    getStatus(): ConnectionStatus {
        return this.status;
    }

    /** Último QR emitido mientras se espera un escaneo; `null` si ya hay una sesión abierta. */
    getLastQr(): string | null {
        return this.lastQr;
    }

    async connect(): Promise<void> {
        if (this.status === ConnectionStatus.OPEN) return;
        this.setStatus(ConnectionStatus.CONNECTING);
        await this.initSocket();
    }

    async disconnect(): Promise<void> {
        this.socketGeneration++;
        this.reconnectScheduler.reset();
        this.closeSocket();
        this.callRejectionHandler.clear();
        this.setStatus(ConnectionStatus.IDLE);
    }

    /** Cierra la sesión activa en WhatsApp. Dispara el mismo camino de limpieza que un logout forzado por el servidor (borra `authDir` y reconecta pidiendo un QR nuevo). */
    async forceLogout(): Promise<void> {
        const socket = this.socket;
        if (!socket || this.status !== ConnectionStatus.OPEN) {
            throw new Error(`No se pudo cerrar la sesión: no conectado a WhatsApp (estado: ${this.status})`);
        }

        let onStatus: (status: ConnectionStatus) => void = () => undefined;
        let timer: NodeJS.Timeout | undefined;
        const loggedOut = new Promise<void>((resolve, reject) => {
            onStatus = (status) => {
                if (status === ConnectionStatus.LOGGED_OUT) resolve();
            };
            this.on('connection.update', onStatus);
            timer = setTimeout(() => reject(new Error('Timeout esperando el cierre de sesión de WhatsApp')), LOGOUT_TIMEOUT_MS);
        });

        try {
            await Promise.all([socket.logout(), loggedOut]);
        } finally {
            clearTimeout(timer);
            this.off('connection.update', onStatus);
        }
    }

    /** Cancela el backoff de reconexión pendiente y reinicia el socket para forzar un QR nuevo (sujeto al throttle de `MIN_QR_REQUEST_INTERVAL_MS`, ver `waitForQrThrottle`). No hace nada si ya hay una sesión abierta. */
    async requestFreshQr(): Promise<void> {
        if (this.status === ConnectionStatus.OPEN) return;
        this.reconnectScheduler.reset();
        this.lastQr = null;
        this.setStatus(ConnectionStatus.CONNECTING);
        // Sin await: el throttle puede demorar hasta 30s y core corta la request a los 10s.
        this.startSocket();
    }

    /**
     * Envía un mensaje de texto, simulando que se está tipeando antes de
     * mandarlo. `messageId` permite forzar el `key.id` para que coincida con
     * el id usado al persistir el mensaje saliente. Devuelve el `WAMessage`
     * completo (mismo shape que se guarda como `rawPayload` en entrantes).
     */
    async sendText(jid: string, text: string, messageId?: string): Promise<WAMessage | null> {
        if (!this.socket || this.status !== ConnectionStatus.OPEN) {
            throw new Error(`No conectado a WhatsApp (estado: ${this.status})`);
        }

        await this.simulateTyping(jid);

        const content: AnyMessageContent = { text };
        const sent = await this.socket.sendMessage(jid, content, messageId ? { messageId } : undefined);
        return sent ?? null;
    }

    /**
     * Consulta activamente al servidor de WhatsApp si un número existe, devolviendo su
     * jid (lid) si tiene cuenta. A diferencia de `lid-mapping.update` (pasivo, requiere
     * intercambio de mensajes previo), esto resuelve el lid de un contacto nuevo al instante.
     */
    async checkOnWhatsApp(phoneJid: string): Promise<string | null> {
        if (!this.socket || this.status !== ConnectionStatus.OPEN) {
            throw new Error(`No conectado a WhatsApp (estado: ${this.status})`);
        }
        const results = await this.socket.onWhatsApp(phoneJid);
        const match = results?.find((r) => r.exists);
        return match ? jidNormalizedUser(match.jid) : null;
    }

    /** Igual que sendText pero sin simular typing — para respuestas automáticas urgentes como el aviso post-rechazo de llamada. */
    private async sendTextDirect(jid: string, text: string): Promise<WAMessage | null> {
        if (!this.socket || this.status !== ConnectionStatus.OPEN) {
            throw new Error(`No conectado a WhatsApp (estado: ${this.status})`);
        }
        const content: AnyMessageContent = { text };
        const sent = await this.socket.sendMessage(jid, content);
        return sent ?? null;
    }

    private async simulateTyping(jid: string): Promise<void> {
        if (!this.socket) return;
        await this.socket.presenceSubscribe(jid).catch(() => undefined);
        await this.socket.sendPresenceUpdate('composing', jid);
        await new Promise((resolve) => setTimeout(resolve, COMPOSING_DELAY_MS));
        await this.socket.sendPresenceUpdate('paused', jid);
    }

    private static readonly LISTENED_EVENTS = [
        'creds.update',
        'connection.update',
        'messages.upsert',
        'messages.update',
        'messaging-history.set',
        'call',
        'lid-mapping.update',
    ] as const;

    private detachListeners(): void {
        for (const event of WhatsAppClient.LISTENED_EVENTS) {
            this.socket?.ev.removeAllListeners(event);
        }
    }

    /** Cierra el socket actual sin que su evento `close` dispare una reconexión. */
    private closeSocket(): void {
        const socket = this.socket;
        if (!socket) return;
        this.detachListeners();
        this.socket = null;
        void socket.end(undefined)?.catch((error: unknown) => console.warn('[WhatsAppClient] Error cerrando el socket anterior:', error));
    }

    /** Inicia un socket en segundo plano; si falla, reintenta con backoff. */
    private startSocket(): void {
        void this.initSocket().catch((error: unknown) => {
            console.error('[WhatsAppClient] Error iniciando el socket:', error);
            this.setStatus(ConnectionStatus.RECONNECTING);
            this.reconnectScheduler.schedule(() => this.startSocket());
        });
    }

    /** Borra las credenciales sin borrar `authDir`, que puede ser un volumen montado (borrar el punto de montaje falla). */
    private async clearCredentials(): Promise<void> {
        const entries = await readdir(this.authDir);
        await Promise.all(entries.map((entry) => rm(join(this.authDir, entry), { recursive: true, force: true })));
    }

    private async restartAfterLogout(): Promise<void> {
        await this.clearCredentials().catch((error: unknown) => console.error('[WhatsAppClient] Error borrando las credenciales:', error));
        this.setStatus(ConnectionStatus.CONNECTING);
        this.startSocket();
    }

    /** Si el último intento de conexión pidió un QR, espera lo que falte hasta completar `MIN_QR_REQUEST_INTERVAL_MS` antes de abrir un socket nuevo (que podría disparar otro QR). */
    private async waitForQrThrottle(): Promise<void> {
        if (this.lastQrRequestAt == null) return;

        const elapsed = Date.now() - this.lastQrRequestAt;
        const remaining = MIN_QR_REQUEST_INTERVAL_MS - elapsed;
        if (remaining <= 0) return;

        console.log(`[WhatsAppClient] Throttle de QR: esperando ${remaining}ms antes de pedir un QR nuevo.`);
        await new Promise((resolve) => setTimeout(resolve, remaining));
    }

    private async initSocket(): Promise<void> {
        const generation = ++this.socketGeneration;
        this.closeSocket();
        await this.waitForQrThrottle();

        const { state, saveCreds } = await useMultiFileAuthState(this.authDir);
        const version = await this.resolveWaVersion();
        // Mientras esperaba, otro pedido (refresh, reconexión, desconexión) dejó viejo a este.
        if (generation !== this.socketGeneration) return;

        this.socket = makeWASocket({
            auth: state,
            version,
            browser: [this.browserName, 'Chrome', '1.0.0'],
            syncFullHistory: false,
            keepAliveIntervalMs: KEEP_ALIVE_INTERVAL_MS,
            logger: baileysLogger,
        });

        this.socket.ev.on('creds.update', saveCreds);
        this.socket.ev.on('connection.update', (update) => this.onConnectionUpdate(update));
        this.socket.ev.on('messages.upsert', (upsert) => this.onMessagesUpsert(upsert));
        this.socket.ev.on('messages.update', (updates) => this.onMessagesUpdate(updates));
        this.socket.ev.on('messaging-history.set', (history) => this.onHistorySync(history));
        this.socket.ev.on('call', (calls) => this.callRejectionHandler.handle(calls));
        this.socket.ev.on('lid-mapping.update', (mapping) =>
            this.emit('contact.lid-resolved', { pn: jidNormalizedUser(mapping.pn), lid: jidNormalizedUser(mapping.lid) })
        );
    }

    /** Usa la versión vigente publicada por web.whatsapp.com; si no se puede consultar, cae a la publicada por Baileys. Una versión vieja es rechazada con 405 antes de emitir el QR. */
    private async resolveWaVersion() {
        const live = await fetchLatestWaWebVersion();
        const { version } = live.isLatest ? live : await fetchLatestBaileysVersion();
        console.log(`[WhatsAppClient] Versión de WA Web: ${version.join('.')} (origen: ${live.isLatest ? 'web.whatsapp.com' : 'Baileys (fallback)'})`);
        return version;
    }

    private onConnectionUpdate(update: BaileysEventMap['connection.update']): void {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
            this.lastQr = qr;
            this.lastQrRequestAt = Date.now();
            this.emit('qr', qr);
        }

        if (connection === 'close') {
            const errorWithOutput = lastDisconnect?.error as { output?: { statusCode?: number } } | undefined;
            const statusCode = errorWithOutput?.output?.statusCode;

            if (statusCode === DisconnectReason.loggedOut) {
                // Antes de borrar, para que un `creds.update` tardío no vuelva a escribir las credenciales.
                this.detachListeners();
                this.socket = null;
                this.lastQr = null;
                this.lastQrRequestAt = null;
                this.reconnectScheduler.reset();
                this.setStatus(ConnectionStatus.LOGGED_OUT);
                void this.restartAfterLogout();
                return;
            }

            console.warn(`[WhatsAppClient] Conexión cerrada (statusCode=${statusCode ?? 'desconocido'}).`);
            this.lastQr = null;
            this.setStatus(ConnectionStatus.RECONNECTING);
            // Tras escanear el QR, WhatsApp pide reiniciar el socket de inmediato: no aplica el throttle.
            if (statusCode === DisconnectReason.restartRequired) this.lastQrRequestAt = null;
            this.reconnectScheduler.schedule(() => this.startSocket());
            return;
        }

        if (connection === 'open') {
            this.lastQr = null;
            this.lastQrRequestAt = null;
            this.reconnectScheduler.reset();
            this.setStatus(ConnectionStatus.OPEN);
        }
    }

    private onMessagesUpsert({ messages, type }: BaileysEventMap['messages.upsert']): void {
        if (type !== 'notify' && type !== 'append') return;

        for (const waMessage of messages) {
            this.processIncomingMessage(waMessage, { enforceRetentionWindow: true, notifyUnsupported: true });
        }
    }

    /** Ack de envío/entrega de mensajes salientes (status: SERVER_ACK, DELIVERY_ACK, ...). */
    private onMessagesUpdate(updates: BaileysEventMap['messages.update']): void {
        for (const entry of updates) {
            const { key, update } = entry;
            if (!key.id || update.status == null) continue;

            console.log(`[WhatsAppClient] ACK recibido: key.id=${key.id} status=${update.status}`);

            const mappedStatus = ACK_STATUS_MAP[update.status];
            if (mappedStatus) {
                this.emit('message.status-changed', key.id, mappedStatus, resolveSenderIds(key), entry);
            } else {
                console.log(`[WhatsAppClient] ACK con status=${update.status} no mapeado, se ignora (key.id=${key.id}).`);
            }
        }
    }

    private onHistorySync({ messages, contacts }: BaileysEventMap['messaging-history.set']): void {
        for (const waMessage of messages) {
            this.processIncomingMessage(waMessage, { enforceRetentionWindow: true, notifyUnsupported: false });
        }

        for (const contact of contacts) {
            this.emitContactSeen(contact);
        }
    }

    /** Procesa un WAMessage proveniente de `messages.upsert` o de history sync. */
    private processIncomingMessage(
        waMessage: BaileysEventMap['messages.upsert']['messages'][number],
        options: { enforceRetentionWindow: boolean; notifyUnsupported: boolean }
    ): void {
        const protocolEvent = this.parser.parseProtocolEvent(waMessage);
        if (protocolEvent) {
            if (protocolEvent.kind === 'delete') {
                this.emit('message.deleted', protocolEvent.targetId);
            } else {
                this.emit('message.edited', protocolEvent.targetId, protocolEvent.newText);
            }
            return;
        }

        const parsed = waMessage.message ? this.parser.parseWithUnsupported(waMessage) : this.parser.parseStub(waMessage);
        if (!parsed) return;

        if (isDecryptionFailureEvent(parsed)) {
            if (options.notifyUnsupported) {
                void this.decryptionFailureHandler.notify(parsed.senderJid);
            }
            return;
        }

        if (isUnsupportedTypeEvent(parsed)) {
            if (options.notifyUnsupported) {
                this.emit('message.unsupported', parsed.remoteJid);
            }
            return;
        }

        if (options.enforceRetentionWindow && !isWithinRetentionWindow(parsed.messageTimestamp)) {
            return;
        }

        this.emit('message.received', parsed);

        const sender = resolveSenderIds(waMessage.key);
        if (sender.jid || sender.lid) {
            this.emit('contact.seen', { jid: sender.jid, lid: sender.lid, pushName: parsed.pushName ?? null });
        }
    }

    private emitContactSeen(contact: Contact): void {
        const jid = contact.phoneNumber ?? contact.id;
        if (!jid) return;
        this.emit('contact.seen', {
            jid: jidNormalizedUser(jid),
            lid: contact.lid ? jidNormalizedUser(contact.lid) : null,
            pushName: contact.notify ?? contact.name ?? null,
        });
    }

    private setStatus(next: ConnectionStatus): void {
        if (this.status === next) return;
        this.status = next;
        this.emit('connection.update', next);
    }
}
