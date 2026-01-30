import { Message, Conversation, SendMessageArgs, ReadMessagesArgs, GetConversationsArgs } from './types.js';
import { IMessageSDK, asRecipient, type Recipient } from '@photon-ai/imessage-kit';
import { Database } from 'bun:sqlite';
import { homedir } from 'os';
import { join } from 'path';

const CHAT_DB_PATH = join(homedir(), 'Library', 'Messages', 'chat.db');

/**
 * Parse NSAttributedString blob (attributedBody) to extract plain text.
 * The blob is NSKeyedArchiver-encoded. The plain text is typically stored
 * as a length-prefixed UTF-8 string early in the blob.
 */
function parseAttributedBody(blob: Buffer): string | null {
    if (!blob || blob.length === 0) return null;

    // Format: "NSString" marker + 4 metadata bytes + [length_byte] + [UTF-8 text] + 0x86 0x84
    const DELIM = Buffer.from([0x86, 0x84]);
    const MARKER = Buffer.from('NSString');

    const markerIdx = blob.indexOf(MARKER);
    if (markerIdx === -1) return null;

    const markerEnd = markerIdx + MARKER.length;

    const delimIdx = blob.indexOf(DELIM, markerEnd);
    if (delimIdx === -1) return null;

    // Scan from after the marker for the length byte whose value equals
    // the remaining distance to the delimiter
    const searchStart = markerEnd;
    const searchEnd = Math.min(markerEnd + 20, delimIdx); // metadata region is small

    for (let i = searchStart; i < searchEnd; i++) {
        const byteVal = blob[i];
        const distToDelim = delimIdx - (i + 1);
        if (byteVal > 0 && byteVal === distToDelim) {
            const text = blob.subarray(i + 1, delimIdx).toString('utf-8');
            if (text.length > 0 && isPrintable(text, 0.9)) {
                return text;
            }
        }
    }

    // Fallback for long messages (>255 bytes) where a single-byte length can't encode the distance.
    // Extract everything between metadata skip and delimiter, trim leading non-printable bytes.
    const METADATA_SKIP = 4;
    if (markerEnd + METADATA_SKIP < delimIdx) {
        let start = markerEnd + METADATA_SKIP;
        // Skip leading non-printable bytes
        while (start < delimIdx && !isPrintableChar(blob[start])) {
            start++;
        }
        if (start < delimIdx) {
            const text = blob.subarray(start, delimIdx).toString('utf-8');
            if (text.length > 0 && isPrintable(text, 0.9)) {
                return text;
            }
        }
    }

    return null;
}

function isPrintableChar(code: number): boolean {
    return code >= 0x20 || code === 0x0a || code === 0x0d || code === 0x09;
}

function isPrintable(text: string, threshold: number): boolean {
    let count = 0;
    for (let i = 0; i < text.length; i++) {
        if (isPrintableChar(text.charCodeAt(i))) count++;
    }
    return count / text.length >= threshold;
}

/**
 * Enrich messages that have null/empty text by reading attributedBody from chat.db.
 * Messages are matched by ROWID (msg.id) or guid.
 */
function enrichMessagesWithText(messages: any[]): any[] {
    const needsEnrichment = messages.filter(m => !m.text);
    if (needsEnrichment.length === 0) return messages;

    let db: InstanceType<typeof Database>;
    try {
        db = new Database(CHAT_DB_PATH, { readonly: true });
    } catch {
        // Can't open DB — return messages as-is
        return messages;
    }

    try {
        // Build a lookup by ROWID. The SDK typically exposes ROWID as `id` or `rowid`.
        const rowids = needsEnrichment
            .map(m => m.id ?? m.rowid ?? m.ROWID)
            .filter((id): id is number => typeof id === 'number');

        if (rowids.length > 0) {
            const placeholders = rowids.map(() => '?').join(',');
            const stmt = db.prepare(
                `SELECT ROWID, attributedBody FROM message WHERE ROWID IN (${placeholders}) AND attributedBody IS NOT NULL`
            );
            const rows = stmt.all(...rowids) as Array<{ ROWID: number; attributedBody: Buffer }>;

            const bodyMap = new Map<number, Buffer>();
            for (const row of rows) {
                bodyMap.set(row.ROWID, row.attributedBody);
            }

            for (const msg of needsEnrichment) {
                const rid = msg.id ?? msg.rowid ?? msg.ROWID;
                const body = bodyMap.get(rid);
                if (body) {
                    const parsed = parseAttributedBody(Buffer.from(body));
                    if (parsed) msg.text = parsed;
                }
            }
        }

        // Fallback: try matching by guid if ROWID matching didn't cover everything
        const stillMissing = needsEnrichment.filter(m => !m.text && m.guid);
        if (stillMissing.length > 0) {
            const placeholders = stillMissing.map(() => '?').join(',');
            const guids = stillMissing.map(m => m.guid);
            const stmt = db.prepare(
                `SELECT guid, attributedBody FROM message WHERE guid IN (${placeholders}) AND attributedBody IS NOT NULL`
            );
            const rows = stmt.all(...guids) as Array<{ guid: string; attributedBody: Buffer }>;

            const bodyMap = new Map<string, Buffer>();
            for (const row of rows) {
                bodyMap.set(row.guid, row.attributedBody);
            }

            for (const msg of stillMissing) {
                const body = bodyMap.get(msg.guid);
                if (body) {
                    const parsed = parseAttributedBody(Buffer.from(body));
                    if (parsed) msg.text = parsed;
                }
            }
        }
    } finally {
        db.close();
    }

    return messages;
}

/**
 * Client for interacting with the iMessage Kit SDK
 * @class IMsgClient
 */
export class IMsgClient {
    private sdk: IMessageSDK;

    /**
     * Creates a new IMsgClient instance
     * Initializes the iMessage Kit SDK
     */
    constructor() {
        try {
            // Suppress SDK console output in STDIO mode to avoid interfering with MCP protocol
            const originalConsoleLog = console.log;
            const originalConsoleInfo = console.info;

            // Temporarily suppress console output during SDK initialization
            console.log = () => {};
            console.info = () => {};

            // Initialize iMessage Kit SDK with optional configuration
            this.sdk = new IMessageSDK({
                debug: false, // Disable SDK debug output in STDIO mode
                maxConcurrent: 5
            });

            // Restore console output
            console.log = originalConsoleLog;
            console.info = originalConsoleInfo;
        } catch (error) {
            throw new Error(`Failed to initialize iMessage Kit SDK: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    /**
     * Closes the SDK and releases resources
     * Should be called when done using the client
     */
    async close(): Promise<void> {
        await this.sdk.close();
    }

    /**
     * Sends an iMessage
     * @param {SendMessageArgs} args - Message arguments
     * @returns {Promise<string>} Success message
     */
    async sendMessage(args: SendMessageArgs): Promise<string> {
        try {
            const { recipient, text } = args;

            if (!recipient || !text) {
                throw new Error('Recipient and text are required');
            }

            // Validate recipient format (phone number or email)
            let validatedRecipient: Recipient;
            try {
                validatedRecipient = asRecipient(recipient);
            } catch (error) {
                throw new Error(`Invalid recipient format: ${recipient}. Expected phone number (e.g., +1234567890) or email address.`);
            }

            // Use iMessage Kit SDK unified send API
            await this.sdk.send(validatedRecipient, text);

            return `Message sent successfully to ${recipient}`;
        } catch (error) {
            throw new Error(`Failed to send message: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    /**
     * Reads messages from a conversation
     * @param {ReadMessagesArgs} args - Read arguments
     * @returns {Promise<string>} Formatted message list
     */
    async readMessages(args: ReadMessagesArgs): Promise<string> {
        try {
            const { recipient, limit = 50, unreadOnly } = args;

            // Build filter object for iMessage Kit SDK
            const filter: any = {
                excludeOwnMessages: false, // Include all messages
            };

            if (recipient) {
                // Validate recipient format if provided
                try {
                    const validatedRecipient = asRecipient(recipient);
                    filter.sender = validatedRecipient;
                } catch (error) {
                    throw new Error(`Invalid recipient format: ${recipient}. Expected phone number (e.g., +1234567890) or email address.`);
                }
            }

            if (unreadOnly) {
                filter.unreadOnly = true;
            }

            if (limit) {
                filter.limit = limit;
            }

            // Get messages using iMessage Kit SDK
            const result = await this.sdk.getMessages(filter);

            // Handle MessageQueryResult - it might be an array or have a messages property
            const messages = Array.isArray(result) ? result : (result as any).messages || [];

            if (!messages || messages.length === 0) {
                return 'No messages found';
            }

            // Enrich messages that have null text by reading attributedBody from chat.db
            enrichMessagesWithText(messages);

            return messages.map((msg: any) => {
                const date = msg.date ? new Date(msg.date).toLocaleString() : 'Unknown date';
                const sender = msg.isFromMe ? 'You' : (msg.sender || 'Unknown');
                const text = msg.text || '(no text)';
                const service = msg.service || 'iMessage';
                return `[${date}] ${sender} (${service}): ${text}`;
            }).join('\n\n');
        } catch (error) {
            throw new Error(`Failed to read messages: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    /**
     * Gets list of conversations by extracting unique chat IDs from messages
     * @param {GetConversationsArgs} args - Get conversations arguments
     * @returns {Promise<string>} Formatted conversation list
     */
    async getConversations(args: GetConversationsArgs): Promise<string> {
        try {
            const { limit = 50 } = args;

            // Get recent messages to extract conversations
            const result = await this.sdk.getMessages({
                limit: limit * 10, // Get more messages to find unique conversations
                excludeOwnMessages: false
            });

            // Handle MessageQueryResult - it might be an array or have a messages property
            const messages = Array.isArray(result) ? result : (result as any).messages || [];

            if (!messages || messages.length === 0) {
                return 'No conversations found';
            }

            // Enrich messages that have null text by reading attributedBody from chat.db
            enrichMessagesWithText(messages);

            // Group messages by chatId
            const conversationMap = new Map<string, {
                chatId: string;
                lastMessage: string;
                lastDate: Date;
                participants: Set<string>;
                unreadCount: number;
            }>();

            for (const msg of messages) {
                const chatId = msg.chatId;
                if (!conversationMap.has(chatId)) {
                    conversationMap.set(chatId, {
                        chatId,
                        lastMessage: msg.text || '(no text)',
                        lastDate: msg.date,
                        participants: new Set(),
                        unreadCount: 0
                    });
                }

                const conv = conversationMap.get(chatId)!;
                if (msg.date > conv.lastDate) {
                    conv.lastMessage = msg.text || '(no text)';
                    conv.lastDate = msg.date;
                }
                if (!msg.isFromMe) {
                    conv.participants.add(msg.sender);
                    if (!msg.isRead) {
                        conv.unreadCount++;
                    }
                }
            }

            // Convert to array and sort by last message date
            const conversations = Array.from(conversationMap.values())
                .sort((a, b) => b.lastDate.getTime() - a.lastDate.getTime())
                .slice(0, limit);

            return conversations.map((conv) => {
                const participants = Array.from(conv.participants).join(', ') || 'Unknown';
                const unread = conv.unreadCount > 0 ? ` (${conv.unreadCount} unread)` : '';
                return `Chat ID: ${conv.chatId}\nParticipants: ${participants}\nLast Message: ${conv.lastMessage}${unread}`;
            }).join('\n\n---\n\n');
        } catch (error) {
            throw new Error(`Failed to get conversations: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    /**
     * Gets conversation details by ID
     * @param {string} chatId - Chat/conversation ID
     * @returns {Promise<string>} Formatted conversation details
     */
    async getConversationDetails(chatId: string): Promise<string> {
        try {
            if (!chatId) {
                throw new Error('Chat ID is required');
            }

            // Get messages for this specific chat
            const result = await this.sdk.getMessages({
                limit: 100,
                excludeOwnMessages: false
            });

            // Handle MessageQueryResult - it might be an array or have a messages property
            const allMessages = Array.isArray(result) ? result : (result as any).messages || [];

            // Enrich messages that have null text by reading attributedBody from chat.db
            enrichMessagesWithText(allMessages);

            // Filter messages by chatId
            const chatMessages = allMessages.filter((msg: any) => msg.chatId === chatId);

            if (chatMessages.length === 0) {
                return `No messages found for chat ID: ${chatId}`;
            }

            // Extract conversation details from messages
            const participants = new Set<string>();
            let lastMessage = 'No messages';
            let lastDate: Date | null = null;
            let unreadCount = 0;
            let isGroupChat = false;

            for (const msg of chatMessages) {
                if (!msg.isFromMe) {
                    participants.add(msg.sender);
                    if (!msg.isRead) {
                        unreadCount++;
                    }
                }
                if (!lastDate || msg.date > lastDate) {
                    lastMessage = msg.text || '(no text)';
                    lastDate = msg.date;
                }
                if (msg.isGroupChat) {
                    isGroupChat = true;
                }
            }

            const participantsList = Array.from(participants).join(', ') || 'Unknown';
            const lastDateStr = lastDate ? new Date(lastDate).toLocaleString() : 'Unknown';

            return `Chat ID: ${chatId}\n` +
                   `Type: ${isGroupChat ? 'Group Chat' : '1-on-1'}\n` +
                   `Participants: ${participantsList}\n` +
                   `Last Message: ${lastMessage}\n` +
                   `Last Message Date: ${lastDateStr}\n` +
                   `Unread Count: ${unreadCount}\n` +
                   `Total Messages: ${chatMessages.length}`;
        } catch (error) {
            throw new Error(`Failed to get conversation details: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
}
