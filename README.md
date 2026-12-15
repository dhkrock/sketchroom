# sketchroom

A shared whiteboard. Open a room, send someone the link, and you both draw on the same board in real time,
with each other's cursors and names showing as you go.

**Try it:** https://dhkrock.github.io/sketchroom/ (see the note about the hosted copy below)

![Two people sketching a diagram in the same room](docs/screenshot.png)

- pen, highlighter and eraser, six inks, three nib sizes
- live cursors with names, and a list of who's in the room
- infinite board: scroll to zoom, space-drag / right-drag / two fingers to pan
- undo and redo for your own strokes, export the board as a PNG
- keeps working if your connection drops, and syncs up when it comes back

## The interesting part: keeping everyone's board the same

The hard problem in a shared whiteboard isn't drawing, it's making sure that two people drawing and erasing
at the same time end up looking at the same picture, without a server that has to decide who went first.

The board (`shared/board.ts`) is built so that **the order operations arrive in doesn't matter**:

- Every stroke gets a globally unique id when it's started, prefixed with its author's id.
  Nobody else can add to it (the server checks the prefix).
- A stroke's points are sent in numbered chunks while you draw, so other people see it as it happens.
  Chunks are reassembled by number, and a gap is never drawn across while a chunk is still in flight.
- Erasing is a tombstone: once an id is erased it stays erased, even if the stroke itself turns up later.
  Undo is an erase; redo makes a fresh copy under a new id.
- Applying the same operation twice changes nothing.

Together those make the board a small operation-based CRDT. Any two copies that have seen the same set of
operations, in any order, draw the same thing. The tests check exactly that by replaying a mix of strokes
and erases in 200 different shuffled orders and comparing the results.

It also makes reconnecting simple: when a client comes back after losing its connection, it merges the
server's copy into its own and re-sends everything it drew. Anything the server already had is a no-op.

## Architecture

```
client/  React for the tool tray and people list; the board itself is a plain <canvas>
         redrawn only when something changed, with off-screen strokes culled
shared/  the board and the message protocol, used by both client and server
server/  Node + ws. Rooms live in memory, validate every message, rate-limit each
         connection, and get cleaned up after six idle hours. Also serves the client.
```

The server never trusts the client: every message is parsed and checked (shape, sizes, ids, finite
numbers) before it touches a room, payloads are capped at 64 KB, rooms are capped in size, and each
connection has a token-bucket rate limit.

## Running it

```sh
npm install
npm run dev      # client on http://localhost:5173, sync server on :8787
npm test         # board convergence, protocol validation, real server with real sockets
npm run build && npm start   # production: one process serves the app and the socket on :8787
```

Open the same room link in two browser windows to see it sync.

## About the hosted copy

GitHub Pages only serves static files, so the copy linked above has no sync server behind it. When the app
can't reach one, it falls back to syncing between tabs in the same browser (with `BroadcastChannel`), and
says so on screen. To draw across devices, deploy the server: it's a single Docker image
(`Dockerfile`, and a `render.yaml` for Render's free tier), and you can point the Pages copy at it by setting
a `VITE_WS_URL` repository variable, or by adding `?server=wss://your-host/ws` to the URL.

A free Render server sleeps after 15 minutes with no traffic and takes about a minute to wake. The client
plans for that:

- If the server doesn't answer within 2.5 seconds, tabs start syncing with each other and the client keeps
  knocking in the background (backing off to every 10 seconds). When the server comes up, the board goes
  live and everything drawn in the meantime is sent.
- A tab nobody has touched for 10 minutes, or one in the background, stops reconnecting until someone comes
  back, so a forgotten tab doesn't keep the server awake and use up the free hours.
- Boards live in the server's memory. Each server run has a boot id; a client that sees a new one after a
  restart says how many strokes, by people who aren't connected, are now only on its screen.
- What's going on is shown at the bottom of the board: waking up, connection lost, paused while you're
  away, server not answering, server full. Each can be closed.

MIT licensed.
