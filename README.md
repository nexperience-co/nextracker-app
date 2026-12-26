# Nextracker — web app

The Chrome extension, as a plain website. Same Supabase project, same accounts,
same rules. Nothing to install: open the link, sign in with the NEX email and the
password the leader set, and the break board is there.

## What is in this folder

| File | What it is |
| --- | --- |
| `index.html` | The whole screen: sign in, timer ring, book, breaks, alerts, board, report, schedule, team. |
| `app.js` | The extension's `popup.js`, adapted for a page. |
| `tick.js` | The extension's `background.js`: the one-minute reminders and the absence check, now a timer inside the page. |
| `sb.js` | The small Supabase client (sign-in, token refresh, REST). Session kept in `localStorage`. |
| `rules.js` | Every break rule, unchanged from the extension. |
| `config.js` | The project URL and the public anon key. |
| `theme.css`, `popup.css` | The extension's colours and components, reused as they are. |
| `web.css` | Only the page framing: full height on a phone, a centred card on a desktop. |
| `manifest.webmanifest`, `icon128.png` | Lets a phone add it to the home screen and open it without browser chrome. |

No build step, no server, no framework. It is nine static files.

## Publishing it for free

Any static host works; the site never needs a server of its own because it talks
to Supabase directly.

- **GitHub Pages** — push this folder to a repository, Settings → Pages → deploy
  from the branch root. Free, and the link looks like
  `https://<account>.github.io/nextracker/`. Pages on a free account needs a
  public repository: the code is visible, the data is not, because every rule
  lives in the database policies and the anon key only carries what those
  policies allow.
- **Cloudflare Pages** or **Netlify Drop** — drag the folder in, get a link. Both
  have a free tier and need no repository.

Two things to keep in mind:

- It has to be opened over `http://` or `https://`, not by double-clicking
  `index.html`. Browsers refuse to load ES modules from a `file://` page. Every
  host above serves it correctly.
- The reminders only run while the page is open in a tab. The extension could
  notify with the tab closed; a website cannot. The bell still works in the page,
  and the phone's own notification appears if the tab is open.

## Signing in

Everyone uses the NEX email from the team sheet and the password the leader gave
out. Roles come from the Team tab: `agent`, `wizard` (with a morning, afternoon
or night slot) and `leader`.

## Verified against the live project

Driven in headless Chrome against the real Supabase project: sign-in, the timer
ring, booking three breaks, the board, the report, the schedule, the team tab, at
390×844 (phone) and 1280×900 (desktop). Screenshots are in the delivery message.
