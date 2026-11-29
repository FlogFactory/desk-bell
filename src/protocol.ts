/** What travels between a visitor and the Room. Imported by both sides. */

/** visitor -> Room over the WebSocket: one ring */
export const RING = 'r';

/** `from` on the broadcast of a ring that arrived over HTTP, which has no session id */
export const FROM_HTTP = 'http';

/**
 * Room -> visitor over the WebSocket. `c` is the count. Exactly one of these shapes:
 * - `{ c, id }`: welcome, carrying this socket's session id
 * - `{ c, from }`: a ring was accepted (also sent back to whoever rang)
 * - `{ c }`: this socket's ring was rejected
 */
export type RoomMessage = { c: number; id?: string; from?: string };
