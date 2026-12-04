# Cubers server

Relay server for the Cubers hangout game (one public room).

## Run locally
    npm install
    npm start        # ws://localhost:8080

## Deploy on Render
1. Push this folder's contents to a public GitHub repo.
2. Render -> New -> Web Service -> pick the repo.
3. Build command: `npm install`   Start command: `npm start`   Plan: Free.
4. Copy the service URL (e.g. `https://cubers-server.onrender.com`) and set
   `SERVER_URL` at the top of the game's HTML to `wss://cubers-server.onrender.com`.

Free Render services sleep when idle; the first connection can take up to a minute.

## Auto-updating game
`game.html` is the game itself and is served at `/game`. Players open a tiny loader HTML that fetches it
from here each time, so pushing a new `game.html` to this repo updates everyone (Render redeploys automatically).
