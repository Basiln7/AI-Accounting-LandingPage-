# Prompt pages: test report and your checklist

## QA report (2026-12-21)

The prompt pages were tested on a throwaway database (`aiaccounting_test`), on both the dev server and the production server (`npm start`, with the strict security headers).

### What was tested

| Area | Checks | Result |
|---|---|---|
| Automated suite `npm run test:prompts` | 57 | ✅ all pass |
| Edge cases (uploads, video seeking, addresses, skip rules, hacking attempts) | 49 | ✅ all pass |
| Existing suites: API + integrations | 49 + 87 | ✅ all pass |
| Browser, phone size (375 px) | vertical 9:16 reel, long prompt, Malayalam title, very long line, HTML in the title | ✅ |
| Browser, desktop | full flow, keyboard only (Tab, Enter, Escape) | ✅ |
| Production server | page, video, skip and copy work with the security headers, with no console errors | ✅ |
| Admin panel | create, edit, upload, refused file types, upload-size limit | ✅ |

### Bugs found and fixed

| # | Bug | Severity | Fix |
|---|---|---|---|
| 1 | A page with a video but **skip time 0** never showed the video; the prompt appeared at once. | High | The video now plays with **Skip ✕** ready straight away. |
| 2 | Clearing the **Skip after** field in the admin saved **0**, so visitors never saw the ad. | High | An empty field now saves the default of **5 s**. Invalid values get a clear message. |
| 3 | If a page was hidden or deleted while a visitor was watching, they were stuck in the pop-up with an endless **Try again** button. | Medium | The pop-up closes and shows "This prompt is no longer available" with the course link. |
| 4 | When the video was **shorter than the skip time**, it froze on its last frame until the countdown ended. | Low | The video replays until Skip is allowed. |
| 5 | The admin **page address** field had an invalid pattern, which caused a console error in Chrome. | Low | Fixed. |
| 6 | Uploading an iPhone **.mov** showed only "Choose an MP4 or WebM video". | Low | The message now says to convert it to MP4. |
| 7 | A too-large video was uploaded in full before it was refused. | Low | The admin checks the size **before** uploading. The limit comes from `MAX_VIDEO_MB`. |
| 8 | Small videos showed as "0.0 MB". | Cosmetic | They now show in KB. |

### Known limits (by design, not bugs)

- **Views count every visit**, including refreshes. *Watched* and *Copies* are better measures of real interest.
- **A hidden page can't be previewed.** Turn it on, check it, then turn it off again.
- **Phones start the video muted**, because browsers block autoplay with sound. Visitors tap **Tap for sound**.
- **Videos are cached by browsers for 7 days.** To change a page's video, upload a new one and select it; don't replace the file on the server.
- **The prompt page is in English only.**

## Your checklist (about 15 minutes)

Do this on your computer first (`npm run dev`), then once more on the live site after deployment.

### A. Admin

1. Open the admin panel, then go to **Prompts → ⬆ Upload video**. Upload your company video (MP4).
   ☐ A progress bar shows, then the video card appears.
2. Try uploading an iPhone `.mov`.
   ☐ You're told to convert it to MP4.
3. **+ New prompt page**: set the address to `prompt1`, add a title and a prompt, pick your video, set Skip after to 5 and the position to Top. Press **Save**.
   ☐ It appears in the table.
4. Try the address `admin` or `api`.
   ☐ It's refused.
5. Press **Copy link**.
   ☐ It copies `https://yourdomain/prompt1`.

### B. Visitor, on your phone

Open the link in Instagram's own browser: send it to yourself in a DM and tap it there.

6. ☐ The video starts playing, muted. **Tap for sound** works.
7. ☐ The button counts down **Skip in 5 … 1**, then shows **Skip ✕**.
8. ☐ Tap Skip. The yellow prompt box appears.
9. ☐ **Copy prompt** shows "Copied ✓". Paste into ChatGPT or Notes: the whole prompt is there.
10. ☐ **See the course** opens the main page.

### C. Settings take effect

11. Change Skip after to 10 and the position to Bottom, then save. Reload the phone page.
    ☐ It shows a 10-second countdown and the box at the bottom.
12. Set the video to **No video**.
    ☐ The prompt shows immediately.
13. Untick **Live**.
    ☐ The page says "not found". Tick it again.

### D. Statistics

14. ☐ Back in the admin, **Views**, **Watched** and **Copies** have gone up.

If anything doesn't match, note the step number, the phone or browser, and take a screenshot.
