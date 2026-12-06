# Sponsor server

Follows podcast feeds, keeps its own copy of each new episode, transcribes it and asks an LLM where
the sponsor reads are. The app downloads audio from here, so the file it plays is the one that was
analysed (dynamic ad insertion can't shift the times), and gets a chapter list with ads flagged.

Node 26 runs the TypeScript directly; there's no build step. ffmpeg and ffprobe must be on the path.

## Running

On the homelab (DanielPower/homelab), this goes in `podcast-server/compose.yml` beside the other
stacks. It joins the `proxy` network, which is where Traefik and llama-swap already are, so it
reaches the models at `http://llama-swap:8080/v1` without going through `llm.bit.vet`. The models
are the ones `llama-swap/config.yaml` keeps loaded: `qwen4-35b-a3b` for chat and `whisper-v3-large`
(whisper.cpp's server, which returns `verbose_json` segments) for transcription.

```yaml
services:
    podcast-server:
        image: ghcr.io/danielpower/podcast-server:main
        container_name: podcast-server
        restart: unless-stopped
        environment:
            CHAT_URL: http://llama-swap:8080/v1
            CHAT_MODEL: qwen4-35b-a3b
            TRANSCRIBE_URL: http://llama-swap:8080/v1
            TRANSCRIBE_MODEL: whisper-v3-large
        volumes:
            - ./data:/data
        labels:
            - "traefik.enable=true"
            - "traefik.http.routers.podcast-server.rule=Host(`podcast.danielpower.ca`)"
            - "traefik.http.routers.podcast-server.entrypoints=websecure"
            - "traefik.http.routers.podcast-server.tls.certresolver=cloudflare"
            - "traefik.http.services.podcast-server.loadbalancer.server.port=8080"
        networks:
            - proxy
networks:
    proxy:
        external: true
```

The app talks to it from anywhere, so it goes on a public domain (the `cloudflare` resolver, no
`private-only`), like libby.bot. No compression middleware: the audio is already compressed and is
served with Range requests. Then:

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
| `DATABASE_PATH`, `MEDIA_DIR` | `/data/server.db`, `/data/media` | Where state and audio live |
| `POLL_MINUTES` | 30 | How often followed feeds are checked |
| `AUDIO_RETENTION_DAYS` | 30 | Audio not downloaded by anyone for this long is deleted |
| `DOWNLOAD_CONCURRENCY`, `ANALYSIS_CONCURRENCY` | 2, 1 | Parallel downloads and analyses |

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
npm test
npm run typecheck
```
