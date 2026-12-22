# GameZone camera service

The camera service starts and stops all cameras assigned to a game session,
uploads completed recordings to the backend, and captures pre-game session
photos.

## Camera and FFmpeg setup

Install FFmpeg on the camera-service host and make `ffmpeg` available on
`PATH`, or set `FFMPEG_PATH` to the full executable path.

Copy `.env.example` to `.env` on the camera-service host and set the service
secret and camera credentials there. The example includes the temporary
192.168.1.101-108 test addresses and the RTSP path supplied for testing; confirm
each IP/channel mapping with the camera installer. These private addresses are
reachable only from the camera LAN (or an authorized VPN), not from an ordinary
home internet connection.

Use a restricted RTSP account rather than an administrator account. URL-encode
reserved characters in its password. Never commit `.env` or send camera
credentials in chat. The service redacts RTSP URL credentials from its logs.

The exact CP Plus RTSP path can vary by firmware. Test each URL with `ffprobe`
or FFmpeg from a computer connected to the camera LAN before starting the
application. Do not expose camera ports or the camera-service API directly to
the public internet.

Start the service from the camera-service directory with:

```text
npm start
```

Configure `BACKEND_API_URL` and `CAMERA_SERVICE_SECRET` as before so completed
recordings and photos can be uploaded to the backend.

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
