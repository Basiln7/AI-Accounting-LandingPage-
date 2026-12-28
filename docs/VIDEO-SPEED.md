# Fast videos on slow phones

A phone on a 1 Mbps line can only play a video that needs **less than 1 Mbps**. A normal export needs 5 to 20 Mbps, so it stops again and again. The website therefore makes small versions of every uploaded video by itself.

| Version | Size of a 2-minute video | Needs | Who gets it |
|---|---|---|---|
| Original (your upload) | 267 MB | 16.5 Mbps | Nobody, once the small versions are ready |
| **high**, 720p | about 17 MB | at most 1.1 Mbps | Computers and tablets on fast internet |
| **low**, 480p | about 5 MB | about 0.3 Mbps | **Every phone**, and slow computers |
| **poster**, a picture | about 20 KB | | Shown at once on prompt pages while the video starts |

If the 720p version stops to load, the page changes to the 480p version at the same second.

## Using it

1. Upload the video in **Admin → Prompts**, as before (MP4, up to 300 MB).
2. The card shows **⏳ Making fast versions…**. This takes a few minutes. Until then visitors get the original.
3. When it shows **✓ Fast on slow phones**, it is ready. Nothing else to do.

Videos uploaded earlier are converted by themselves the next time the website starts.

## Setting it up on the server (once)

The work is done by a free program called **ffmpeg**:

```bash
sudo apt update && sudo apt install -y ffmpeg
```

Then restart the website. The log says `Video versions for slow phones: on (ffmpeg).` Without ffmpeg the website still works, but visitors get the original.

`FFMPEG_PATH` in the settings file is only needed when ffmpeg is installed in an unusual place.

## How it works

- `api/_lib/video-web.js` makes the versions: one video at a time, at low CPU priority on Linux, so the website stays fast. It is tried at most 3 times, and continues after a restart.
- They are stored next to the original (Cloudflare R2), and deleted with it.
- `js/video-net.js` picks the version in the visitor's browser. Phones always start with 480p: the browser's own speed estimate is often far too high on the first page.
- Tests: `npm run test:prompts` with `TEST_VIDEO=<a short mp4>`.
