# GameZone camera service

The Camera Service runs locally on the client Windows PC. The Camera Agent
opens an authenticated secure WebSocket to the Render backend and forwards
camera commands to the local service. The frontend never calls the Camera
Service directly.

## Camera and FFmpeg setup

Install FFmpeg on the camera-service host and make `ffmpeg` available on
`PATH`, or set `FFMPEG_PATH` to the full executable path.

Copy `.env.example` to `.env` on the camera-service host and set the upload
secret, a new random `CAMERA_SERVICE_LOCAL_TOKEN`, and camera credentials
there. The example includes the temporary
192.168.1.101-108 test addresses and the RTSP path supplied for testing; confirm
each IP/channel mapping with the camera installer. These private addresses are
reachable only from the camera LAN (or an authorized VPN), not from an ordinary
home internet connection.

Use a restricted RTSP account rather than an administrator account. URL-encode
reserved characters in its password. Never commit `.env` or send camera
credentials in chat. The service redacts RTSP URL credentials from its logs.

The exact CP Plus RTSP path can vary by firmware. Test each URL with `ffprobe`
or FFmpeg from a computer connected to the camera LAN before starting the
application. The service listens only on `127.0.0.1:6100`. Its camera
endpoints require `CAMERA_SERVICE_LOCAL_TOKEN`; copy the same token to
`.env.agent`. Do not expose camera ports or the Camera Service API to the LAN
or public internet.

Create `.env.agent` from `.env.agent.example` and set the Agent 2 UUID/token
issued by the backend, the Render `wss://.../camera-agent` URL, and the same
local token. Do not enable or run the removed legacy Agent 1 client.

Start the Camera Service and Agent 2 as separate processes from the
camera-service directory:

```text
npm start
npm run start:agent
```

Run the first command in one terminal and the Agent 2 command in another.
Confirm the Agent reports successful authentication and appears online in the
backend's Camera Agent list. Configure `BACKEND_API_URL` and
`CAMERA_SERVICE_SECRET` so completed recordings and photos can be uploaded to
the backend.

## Reel style and duration

Reels use the active default game template. The composition follows the
provided reference: a vertical photo-card intro, short gameplay cuts sampled
across the camera recordings, animated game captions, a player-focused ending,
the configured logo, and background music.

Template duration is configured in seconds:

- The default uses a 6-second photo intro, 30 seconds of gameplay, and a
  5-second ending (about 41 seconds total).
- For a 50-second laser-tag reel, use `gameplay.duration: 39` and
  `ending.duration: 5`.
- For a 2-to-3-minute bowling reel, use a gameplay duration of 109 to 169
  seconds and a 5-second ending.

The reel generator selects up to five-second clips from across the available
recordings and rotates between cameras. When the backend Gemini integration is
enabled, it ranks candidate moments first and uses deterministic sampling to
fill the remaining reel time.

## Temporary sharing

Set `REEL_RETENTION_MINUTES` in the backend environment to `30` or `60`
(defaults to `60`). Expired reel QR codes are invalidated and the generated
Cloudinary reel is deleted by the scheduled cleanup. Customers should download
the video before its expiry if they want to keep it.

Gemini AI is disabled by default. See the backend README for its free-tier
limits, consent requirements, and environment variables.
