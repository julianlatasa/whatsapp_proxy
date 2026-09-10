import type { WhatsAppClient } from '../../whatsapp/whatsapp.client.js';
import type { ContactRepository } from '../../storage/contact.repository.js';
import type { ClientResponsePayloads } from '../protocol.js';

export interface ContactHandlerDeps {
    contactRepository: ContactRepository;
    client: WhatsAppClient;
}

export async function handleContactLookupByJid(deps: ContactHandlerDeps, payload: { jid: string }): Promise<ClientResponsePayloads['contact.lookup-by-jid']> {
    const stored = await deps.contactRepository.findByJid(payload.jid);
    if (stored?.lid) return stored;

    // Contacto sin lid conocido localmente: preguntamos activamente a WhatsApp
    // en vez de esperar pasivamente a que Baileys dispare lid-mapping.update.
    const lid = await deps.client.checkOnWhatsApp(payload.jid).catch(() => null);
    if (!lid) return stored;

    await deps.contactRepository.upsertLid(payload.jid, lid);
    return deps.contactRepository.findByJid(payload.jid);
}

export async function handleContactLookupByLid(deps: ContactHandlerDeps, payload: { lid: string }): Promise<ClientResponsePayloads['contact.lookup-by-lid']> {
    return deps.contactRepository.findByLid(payload.lid);
}
