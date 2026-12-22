# GeoWars

A two-player online geography duel. Each player hides a country, you take turns asking questions, and the first to name the other's country wins.

## Try it on your own computer

1. Install Node.js (LTS) from https://nodejs.org
2. Double-click `start-windows.bat` (or `start-mac.command`). Anywhere else, run `node server/index.js`.
3. The game opens at http://localhost:3000. Open a second window to play both sides.

Someone on the same Wi-Fi can join with the invite link from the room. Windows may ask you to allow Node.js through the firewall.

## Put it online

The game needs a host that can run a Node.js server. Static hosts such as GitHub Pages will not work.

**Render, free plan**

1. Create a GitHub repository and upload everything in this folder except `node_modules`.
2. At https://render.com choose New, then Blueprint, and select the repository. `render.yaml` holds the settings.
3. When it is live, open the address Render gives you. Invite links use that address automatically.

A free service sleeps after 15 minutes without players, so the first visit after that takes about a minute. It stays awake during a match.

**Anywhere else**: use the `Dockerfile`, or run `npm install --omit=dev && npm start`. The port comes from the `PORT` variable. The host must support WebSockets. Run one instance only, because rooms live in memory. Restarting the server ends the matches in progress.

**For a single evening**: with the game running on your computer, `npx cloudflared tunnel --url http://localhost:3000` prints a temporary public address. Open that address yourself before creating the room.

## Rules the server enforces

- A turn is one question or one guess. A wrong guess ends your turn.
- Out of time to ask or guess: the turn passes. Out of time to answer: the asker gets another turn.
- Three timeouts in a row lose the match.
- If a player disconnects, the clock pauses. Each player has 90 seconds away per match.
- Your country is sent to your opponent only when the match is over.
- The server cannot check that an answer is true. Both countries and all answers are shown at the end.

## Maps

| Mode | Borders as of |
| --- | --- |
| Classic | Today, 193 UN members plus Kosovo, Palestine, Taiwan and Vatican City |
| Pre-World War II | 1 July 1935 |
| World War I | 1 August 1914 |
| After World War II | 31 December 1949 |

Russia (in every era) and Turkey (including the Ottoman Empire) count as both Europe and Asia. Central America and the Caribbean count as North America.

Historical borders come from CShapes 2.0, with additions and corrections made for this game from Natural Earth shapes and approximate hand-drawn lines: Manchukuo, Kwantung, Tannu Tuva, the Italian-Yugoslav border, Alexandretta, Memelland, Nejd, the Saar, Trieste, microstates and small colonies. They are good for a game, not for survey work.

## Tests

`npm test`

## Credits and licences

- CShapes 2.0: Schvitz, Girardin, Rüegger, Weidmann, Cederman, Gleditsch, "Mapping the International System, 1886-2019", Journal of Conflict Resolution. Taken from the `cshapes` R package (GPL 2 or later). Check the terms with the authors before any commercial use.
- Natural Earth and world-atlas (public domain data, ISC), world-countries (ODbL)
- d3-geo, topojson-client (ISC), ws (MIT), Sofia Sans (SIL Open Font License)

`tools/` holds the scripts that built the map files. The game does not need them.
