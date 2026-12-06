# Sponsor server

Follows podcast feeds, keeps its own copy of each new episode, transcribes it and asks an LLM where
the sponsor reads are. The app downloads audio from here, so the file it plays is the one that was
analysed (dynamic ad insertion can't shift the times), and gets a chapter list with ads flagged.

Node 26 runs the TypeScript directly; there's no build step. ffmpeg and ffprobe must be on the path.

## Running

It runs on the homelab as `podcast-server/` in DanielPower/homelab: Postgres for state (the shared
instance, `DATABASE_URL`), episode audio in `/data/media`, and llama-swap's `qwen4-35b-a3b` and
`whisper-v3-large` over the `proxy` network, at `podcast.danielpower.ca`.

```sh
docker exec podcast-server node src/admin.ts user:create daniel   # prints the API token once
```

The app's builds get the public URL from the `SPONSOR_SERVER_URL` Actions variable; the token is
entered in the app's Settings.

Sampling (temperature and so on) is left to llama-swap's model settings. Each episode goes to the model in
one request (about 15k tokens an hour); only episodes over 4 hours are split.

| Variable | Default | |
| --- | --- | --- |
| `CHAT_URL`, `CHAT_MODEL` | required | OpenAI-compatible chat endpoint (base URL ending in `/v1`) and model |
| `TRANSCRIBE_URL`, `TRANSCRIBE_MODEL` | `CHAT_URL`, `whisper` | OpenAI-compatible `/audio/transcriptions` endpoint and model; should return `verbose_json` segments |
| `MODEL_API_KEY` | none | Bearer key for the model endpoints, if they need one |
| `DATABASE_URL` | required | Postgres connection string; the schema is created and migrated on start |
| `MEDIA_DIR` | `/data/media` | Where episode audio lives |
| `POLL_MINUTES` | 30 | How often followed feeds are checked |
| `AUDIO_RETENTION_DAYS` | 30 | Audio not downloaded by anyone for this long is deleted |
| `DOWNLOAD_CONCURRENCY`, `ANALYSIS_CONCURRENCY` | 2, 1 | Parallel downloads and analyses |
| `STATUS_PORT` | 8081 | Port of the status pages; `0` turns them off |

## Status pages

The status pages are on their own port (`STATUS_PORT`, 8081). They have no login, so only route that
port from your home network. The overview shows what's running, waiting, finished and failed, the
models' health and every feed. Each feed's page lists its episodes, with Try again for failures and
Process for older episodes nobody has asked for.

## Admin

```sh
node src/admin.ts user:create <name>         # new user + token
node src/admin.ts token:create <name> [label]
node src/admin.ts token:revoke <tokenId>
node src/admin.ts user:list
node src/admin.ts episode:find <title text>
node src/admin.ts episode:analyse <id>       # re-run detection on one episode and print the ads (for prompt tuning)
```

## API

Every call except `/v1/health` needs `Authorization: Bearer <token>`.

| Call | |
| --- | --- |
| `GET /v1/me` | `{name, subscriptions}`; used to check a token |
| `PUT /v1/subscriptions` | `{feeds: [{url}]}`, the user's whole list; the server adds and removes to match |
| `POST /v1/episodes/request` | `{feedUrl, guid}`: download and analyse this episode (fetches the feed first if the GUID is new) |
| `POST /v1/episodes/lookup` | `{items: [{feedUrl, guid}]}` (up to 200): status, audio and chapters of each |
| `GET /v1/episodes/{id}/audio` | The audio, with Range support |
| `GET /v1/episodes/{id}/chapters` | Podcasting 2.0 chapters JSON, with `"ad": true` on sponsor chapters |

Episode status is one of `unknown`, `not_requested`, `downloading`, `failed`, `analysing` (audio
can be downloaded), `ready` (chapters too) or `analysis_failed` (audio only).

## How ads become chapters

1. A chapter titled like an ad ("Sponsor", "Ad break") is marked as one.
2. A chapter with at least 70% of its length inside detected ads is marked, keeping its own edges.
3. Ad time left over (10 s or more) becomes a "Sponsor: Name" chapter, splitting the chapter around it.
4. Leftover slivers under 5 s join a neighbouring chapter.

Episodes without chapters get untitled filler chapters around the ads.

## Development

```sh
npm install
TEST_DATABASE_URL=postgresql://postgres@localhost/podcast_test npm test   # API tests need a Postgres
npm run typecheck
```
