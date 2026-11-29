# The Internet Bell

One brass bell on a page, shared by everyone looking at it, with a counter of every time it has been rung.

## Language

**Ring**:
One strike of the bell by a visitor, which adds one to the Count once the Room accepts it.
_Avoid_: Click, tap, press (those are the gestures that cause a Ring)

**Room**:
The single shared place every visitor is in, which accepts or rejects Rings and tells everyone the Count.
_Avoid_: Server, session, channel

**Visitor**:
One person's open page, as the Room knows it.
_Avoid_: User, client

**Count**:
The total number of Rings the Room has accepted. A visitor's counter shows the Count as last heard plus their own Pending rings.
_Avoid_: Score, total

**Pending ring**:
A visitor's own Ring that the Room has not yet accepted or rejected.
_Avoid_: Optimistic ring, local ring

**Remote ring**:
Another visitor's Ring, heard as a distant ding.
_Avoid_: External ring, broadcast
