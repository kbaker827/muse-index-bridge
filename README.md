# wally-index-bridge

A small standalone Node service that receives recordings from the **Pebble
Index 01 ring** (through the Pebble phone app's webhook). It sends the
transcript to Wally and returns Wally's reply. It uses the same Anthropic model
and Wally system prompt as
[wally-glasses-bridge](https://github.com/kbaker827/wally-glasses-bridge), so
replies sound the same. It has no dependencies and needs Node 18+.

## Endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/` | Health/status JSON (`ok`, whether the LLM key and signing are configured, uptime) |
| `POST` | `/index-webhook` | Pebble Index 01 webhook. Returns `{ "reply": "...", "transcript": "..." }` |

`POST /index-webhook` follows Pebble's webhook protocol v1
(<https://developer.repebble.com/index-01/webhooks/>):

- The body is `multipart/form-data` with a `transcription` field. A JSON body
  with `transcription`, `transcript`, `text` or `input` also works, for manual
  testing.
- Signing uses HMAC-SHA256 in `X-Index-Signature` (hex). The signature covers
  `"v1\n{X-Index-Timestamp}\n{X-Index-Delivery}\n{X-Index-Trigger}\n{0|1 test}\n"`
  followed by the raw body. It is checked against `INDEX_WEBHOOK_SECRET`.

| Case | Response |
| --- | --- |
| Transcript present | `200 {"reply": "...", "transcript": "..."}` |
| Audio only (payload "Recording only") | `200 {"reply": "Got audio but no transcript.", "received": "audio-only"}` |
| App's "Send test event" | `200` with a fixed confirmation reply. The LLM is not called. |
| Secret set, signature missing/invalid, or timestamp more than 5 min off | `401` |
| Same `X-Index-Delivery` retried within 10 min | Cached response returned again with `"duplicate": true`. The LLM is not called again. |
| `WALLY_LLM_API_KEY` not set | `200` with a "language model isn't configured" reply |
| LLM call fails | `200` with a short "couldn't reach the language model" reply. It never returns a 5xx for a model error, because a 5xx makes the app retry up to 10 times. |

Logs record only payload field names, the trigger, and the transcript length.
They never record transcript text, audio, or secrets.

## Configuration

| Env var | Required | Meaning |
| --- | --- | --- |
| `INDEX_WEBHOOK_SECRET` | yes (production) | Shared signing secret. Use the same value in the Pebble app. If it is unset, unsigned requests are accepted (dev mode) and a warning is logged on each one. |
| `WALLY_LLM_API_KEY` | yes | Anthropic API key used for replies |
| `WALLY_LLM_MODEL` | no | Model id (default `claude-haiku-4-5`) |
| `PORT` | no | Listen port (Render sets this automatically; default 8787) |
| `WALLY_LLM_STUB` | **local tests only** | When set to `1`, returns a canned `[stub reply]` and makes no model call. Never set this on Render. |

Never commit secrets. `.env` is git-ignored.

## Deploy on Render

1. In Render, choose **New → Web Service** and connect this repo
   (`kbaker827/wally-index-bridge`), branch `main`.
2. Runtime: **Node**. Build command: `npm install` (there are no
   dependencies, so it finishes immediately). Start command: `npm start`.
3. Under **Environment**, add:
   - `INDEX_WEBHOOK_SECRET`: a new random secret, for example from
     `openssl rand -hex 32`.
   - `WALLY_LLM_API_KEY`: the Anthropic API key.
4. Deploy. Then open `https://<service-name>.onrender.com/`. It should return
   `{"ok":true,"service":"wally-index-bridge",...}` with `"llm":true` and
   `"signing":true`.

Note: on an instance type that sleeps when idle, the first request after a
nap can take about 30–60 s and may time out. The Pebble app retries it
automatically.

## Configure the Pebble app (Index 01 webhook)

1. In the Pebble phone app, open the Index 01 settings and go to the webhook
   settings. Pick a gesture, such as hold & talk. Labels may differ by app
   version.
2. Set **URL** to `https://<service-name>.onrender.com/index-webhook`.
3. Turn **request signing on**, and paste the **same** secret as
   `INDEX_WEBHOOK_SECRET`.
4. Set **Payload** to **"Transcription only"** or **"Both"**. With "Recording
   only", every recording gets the "no transcript" reply.
5. Tap **Send test event**. You should get the confirmation reply: "Wally
   bridge received the Index test event." Then save.

## Local test

```sh
INDEX_WEBHOOK_SECRET=dummy-secret WALLY_LLM_API_KEY=dummy WALLY_LLM_STUB=1 PORT=8799 node server.js
```

Then POST a signed multipart body to `http://localhost:8799/index-webhook`.
The signing format is described above.
