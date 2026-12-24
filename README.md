# Manga Translator

A Node server with no dependencies, plus the web page it serves.

## Deploy on Render
1. Create a private GitHub repository and upload the contents of this folder (keep the `public` folder).
2. In Render choose New > Blueprint and select the repository.
3. Enter `AI_API_KEY` (your OpenRouter key) and `APP_PASSWORD` (any long password you choose).
4. Open the onrender.com address and enter the password.

Without a Blueprint: New > Web Service, build `npm install`, start `npm start`, then add the variables from `.env.example`.

## Settings
| Variable | Meaning |
|---|---|
| `AI_API_KEY` | Provider key. Stays on the server. |
| `APP_PASSWORD` | Needed to use the site. |
| `AI_BASE_URL` | Any OpenAI-compatible API. |
| `AI_MODEL` | A model that reads images. |
| `AI_FALLBACK_MODEL` | Optional second model if the first fails. |
| `MAX_CONCURRENCY` | Simultaneous AI requests (default 3). |
| `PAGES_PER_HOUR` | Limit per visitor (default 200). |

## Run on your computer
Node 20.6 or newer: copy `.env.example` to `.env`, fill it in, then `node --env-file=.env server.js`.

The translation cache and limits are held in memory and reset when the server restarts.
