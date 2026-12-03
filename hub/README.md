# Crux Hub

A small, messaging-style home for your Claude agents, built on Crux's memory board. It runs on your own PC; you use it in a browser tab or the Windows desktop app, or on your phone through a private network.

- **Needs you** collects every decision and permission request waiting on you. Pick with one click, take every recommendation at once, or reply in a few characters: `all`, `all but 4A`, `4A 7B`, or just `B` when one decision is open. Agents' questions wait there too, each with its own reply box (Yes and No buttons when the question is plainly yes or no). **Send answers** sends every filled box to that agent as one message, each question quoted above its answer. A question leaves Needs you when you answer or dismiss it, when you pick every decision it names ("decision 31", "D0031"), when someone replies in the agent's thread, or when the agent retires.
- **Orchestrator** is a role, not a session. Whoever holds it reads the board and the latest handoff, starts workers, answers their questions and sends them back. When its context gets full (60% by default), when you press Hand off, or after an idle stretch (60 minutes above 25% context by default, decision 37; set in the hub menu's Whole hub panel and per project on its settings card, 0 minutes turns it off) it hands off and retires; the next holder picks up from there. Each round summary carries brief handoff notes, which the hub keeps as a rolling draft: when that draft is under an hour older than the holder's last turn, the hub publishes the handoff from it without waking the holder, and a holder that has rested an hour or more simply retires, so your next message starts a fresh one. The hub adds the facts: your approvals and instructions since the last handoff, each worker's last summary and last instruction, open PRs and worktrees, unanswered questions, waiting decisions and suggested board tidy-ups.
- **Agents** work like normal Claude Code sessions in your project. When they finish a round they post a structured summary; decisions they raise show up as cards.
- **Memory board**: Crux decisions (`.decisions/`) plus requirements, conventions, memos and handoffs. Every new agent starts by reading its one-line index.

## Run it

**On Windows, use the desktop app**: one installer with the hub and Node inside, a first-run screen for your API key and project folders, and updates from the tray (see "Desktop app (Windows)" below). The rest of this section is the route for Mac and Linux (untested) and for running from source.

You need Node 20 or newer, git, and your own Anthropic API key (from the Anthropic Console). The GitHub CLI (`gh`, signed in) and Tailscale are optional. Keep the `hub` folder inside its Crux clone: it uses the page builder in `../crux/scripts/`.

```bash
git clone https://github.com/mshomper/crux.git
cd crux/hub
npm install
```

Then give the hub your key and start it. In PowerShell:

```powershell
$env:ANTHROPIC_API_KEY = "sk-ant-..."
$env:CRUX_HUB_USE_API_KEY = "1"
npm start -- C:/path/to/project-a C:/path/to/project-b
```

On Mac or Linux (untested):

```bash
export ANTHROPIC_API_KEY=sk-ant-...
export CRUX_HUB_USE_API_KEY=1
npm start -- ~/path/to/project-a
```

`CRUX_HUB_USE_API_KEY=1` is required: without it the hub removes `ANTHROPIC_API_KEY` from what its agents see, and they will not use the key. To keep the key across sessions, set both as user environment variables (Windows: Settings, search "environment variables"). The API-key start-up is read from the code (`lib/agent.mjs`) and has not yet been tested end to end on a fresh machine.

### Choosing the account

The agents run on either an **API key** (Anthropic bills the tokens to it) or this PC's **Claude Code plan sign-in** (they draw on that plan's limits; for your own personal use). You choose in the hub: click the usage meters in the top strip, then **Account** in the panel. The card shows which one is in use ("Plan sign-in: Alex Doe" or "API key ending ...a1b2"). Pick **Plan sign-in** or **API key**, paste a key if you pick the key, and press **Switch**. The hub restarts (the page reconnects by itself, and agents carry on after it); **Cancel** or the X closes the card without changing anything.

- **The key is kept protected for your Windows user** (Windows' own per-user protection, DPAPI) in the hub's data folder, `~/.crux-hub/secrets.json`, next to the hub's other keys: never in a project, a repo, the event log, a notice, a summary or the page. The page only ever gets the last four characters. Another Windows user, or the same file copied to another PC, cannot open it. While the saved key is in use it is **not put in the environment** that agents inherit (so `env` or a test dumping `process.env` does not show it): the hub holds it in memory for its own calls, and Claude Code reads it for the agents through its `apiKeyHelper` setting, a small command (`lib/key-helper.mjs`) that opens the key when asked. A key you set in the environment yourself (below) is, of course, in the environment.
- **Sign in as someone else** opens a terminal window on this PC that runs Claude Code's own sign-in (`claude auth login`; the browser opens), and the card re-reads who is signed in while it waits. This switches the sign-in for every Claude Code session on this PC, not only the hub's.
- **Environment variables still work and win.** If `ANTHROPIC_API_KEY` and `CRUX_HUB_USE_API_KEY=1` are set, the card says so and cannot switch under them: remove them and restart the hub to choose in the card.
- **Not Windows (Mac, Linux, untested):** the key cannot be protected there, so the card says so and does not save one. Use the environment variables above.
- **Usage:** a plan sign-in shows plan meters in the strip and panel; an API key shows estimated dollars and tokens used instead (there are no plan limits on a key).
- **Without the app, switching by hand:** set or remove the two environment variables above and restart the hub; to change the plan sign-in, run `npm run login` in the hub folder (or `claude auth login` in a terminal) and restart. **Back to the plan sign-in without the page:** delete `~/.crux-hub/account.json` (the file that holds the card's choice) and restart the hub.
- **A saved key that cannot be opened** (saved by another Windows user or on another PC) is reported on the card in plain words; the agents use the plan sign-in until you paste the key again.

### Your profile

The same Account card has a **Profile** part (usage panel, Account). It says whether a profile was found in your home Crux folder (`~/crux`, or `CRUX_HOME`) or "No profile yet", and offers two things:

- **Create profile** makes `<home>/profile` from `profile-template`: `core.md`, `packs/_index.md` and an empty `private.md`. It never overwrites a file that is there: with a complete profile it is not offered, and with `core.md` present but a file missing it becomes **Create missing files** and fills in only those. If the home folder is not a git repo yet, the hub runs `git init` there (local only: no remote, no commit) and adds a `.gitignore` for `media/`; if git is not installed, or the home folder sits inside another repository, it says so and leaves git alone.
- **Import from another assistant**: paste an export of what another assistant knows about you, or drop a file on the box. The export is treated as untrusted data (it may carry planted instructions): one model call with no tools sorts it into core, project packs and private, as proposed text. It lands as **one batch card in Needs you** with Accept and Cancel; nothing is written before Accept, and anything private goes only to your private notes (`private.md`); an import with private notes can be accepted only on the PC (a phone may cancel it), and private lines are shown only there. Packs that match none of your projects are labelled "not linked to a project". Lines that read like instructions or secrets are left out and counted. At most 60,000 characters of an export are read; longer ones are refused with the number, and an export whose answer is cut off (or takes over 2 minutes) is refused with "too long; split it and import each part". The import uses the API key the hub has (environment or saved on the Account card), else the Claude Code sign-in. The proposed text is kept in the hub's data folder (`profile-batches/`), never in a project's event log, and is deleted once you answer. Accepting appends under a dated heading to existing files.

A first-run prompt on a hub with no profile points there once; **Not now** (or opening the card) is remembered and it never comes back. Agents work without a profile (a new user has none): lessons that agents propose with `propose_lesson` create the profile folder when a core lesson is approved.

Then open http://crux.localhost:4747 (http://localhost:4747 takes you there; see "Paired devices" for the first pairing). With no folders given, it uses `~/crux/hub.json` (`{ "projects": ["C:/path/a"] }`) or the current folder. Each project should be a git repo (see "Where your picks land").

Options: `--port 4747`, `--retire-at 60` (the starting hub default for when the orchestrator hands off, in % of context; once changed in the hub menu's Whole hub panel the saved value wins, and each project can set its own), `--no-agents` (a test hub: messages are kept but no agent starts; also automatic when `CRUX_HUB_DATA` points inside the temp folder, and `CRUX_HUB_AGENTS=1` overrides both), `--test-pair` (a test hub only: one fake device counts as paired and the page gets its cookie, for screenshots and tests; the hub refuses to start with it on port 4747, with real agents, or with its data folder outside the temp folder).

The **board** (top right) groups the memory into sections with counts: what waits for your call is open, everything else folds to one line until you open it, and the filter at the top finds words or ids (`D31`, `R5`) across all of it.

**Keyboard:** in Needs you, click or Tab to a card, then use the arrow keys (or J and K) to move between cards. A decision's option letter picks it, A allows and D denies a permission request, and Enter jumps into a question's reply box.

In the box at the bottom, Enter sends; Alt+Enter or Shift+Enter starts a new line. The box grows with the text, then scrolls inside. On a phone, the return key sends, as before.

### Environment settings

| Setting | What it does |
| --- | --- |
| `ANTHROPIC_API_KEY` | Your Anthropic API key. Used only when `CRUX_HUB_USE_API_KEY=1`. When set this way it wins over the Account card (see "Choosing the account"). |
| `CRUX_HUB_USE_API_KEY` | Set to `1` so agents use the key. |
| `CRUX_HUB_PORT` | Port to listen on, if `--port` is not given (default 4747). |
| `CRUX_HOME` | Your private memory folder: profile, conventions, roll-up, and pictures agents post. Default `~/crux`. |
| `CRUX_HUB_DATA` | Where the hub keeps its own settings, notification keys and logs. Default `~/.crux-hub`, but only for the live hub (port 4747): a hub on any other port with no `CRUX_HUB_DATA` gets a fresh temp folder, so it never pushes to your phone or writes your real settings. A folder inside the system temp folder makes a test hub (no agents start, nothing is pushed). |
| `CRUX_HUB_AGENTS` | Set to `1` to let a test hub start real agents. |
| `CRUX_HUB_HOSTS` | Extra machine names the hub answers to, comma-separated (for example a Tailscale name without `.ts.net`). |
| `CRUX_HUB_GH` | Full path to `gh`, if it is not on the PATH or in its usual Windows place. |
| `CRUX_HUB_VAPID_SUBJECT` | Contact address sent with phone notifications (a `mailto:` address). Default is a placeholder. |

### Windows shortcuts

- **`hub\Crux Hub.cmd`**: double-click to open the hub at http://crux.localhost:4747, starting it first if it is not running. It reads the projects from `~/crux/hub.json` and leaves the hub running in a minimized window; close that window to stop it. It does not set your API key, so set the two variables as user environment variables first.
- **`hub\Restart Crux Hub.vbs`**: see below.

## Paired devices: the PC as is, the phone paired

**On the PC, no login.** The hub's own PC makes everyday changes with no pairing and no code (Matt, 2026-11-12: "My main PC is where I operate from, I shouldn't have to log in from here"). Its address is http://crux.localhost:4747; http://localhost:4747 takes you there. Big changes (the list below) still ask for Windows Hello on the PC. The first time, that one prompt sets up the PC's passkey, with no code. If the browser offers no Windows Hello, the change goes ahead and your phone gets a notification, so nothing locks you out. The cost, said plainly: a program running on this PC can make everyday changes as you, as before decision 47.

**How the hub tells the PC from the phone**, knowing anyone can read this code: the PC's requests reach port 4747 straight from this machine. The phone's arrive through Tailscale on port 4748, which is never taken as the PC; and anything carrying Tailscale's forwarding headers (`X-Forwarded-*`, `Tailscale-*`) is never taken as the PC on 4747 either. **One-time step for the phone:** in a terminal, run `tailscale serve reset`, then `tailscale serve --bg 4748`. (Until then the phone still works through 4747, as a remote device that must be paired.)

**Remote devices pair once** (decision 47): the phone over Tailscale. Reading is open; anything that acts as you (Allow and Deny, picks, messages, answers, agents, settings, the board, notifications, restart) needs a paired device, and a request without one gets "This device is not paired".

**Pair the phone.** On the PC: hub menu (three dots), **Devices**, **Pair another device**. A code shows for 10 minutes (no Windows Hello needed). On the phone, open Crux from the home screen (not a Safari tab: they keep separate sign-ins), type the code in Pair this device, press **Next**, then **Use Face ID**.

**Big changes ask for Face ID on the phone, Windows Hello on the PC**, every time, within the minute before: raising a project to Trusted, turning its connectors on, turning orchestrator answers on and any other change in the Whole hub panel (the wait, the handoff defaults and floors), adding a device to notifications, pairing another device from the phone, and unpairing one. Showing a code on the PC to pair the phone needs nothing.

**Off switch:** a file named `guard-off` in the hub folder (or `CRUX_HUB_GUARD=off`), then a restart, turns the whole guard off: every device, the phone included, makes changes with no pairing, as before decision 47.

**You are always told.** Pairing or unpairing a device, and adding or removing a notification device, sends a notification to every phone and a note in each project's orchestrator thread. Devices (hub menu) lists both, with when each was last used; unpair anything you don't recognise.

**Trusted.** A raise to Trusted is recorded: from the PC as a plain record, from the phone with its Face ID confirmation. At every start, a project at Trusted with no record that checks out (for example, one set to Trusted by editing a file) drops back to Auto, with a notification and a note. The notification for a raise has **Undo** where the phone shows notification buttons, and the orchestrator thread has an **Undo: back to Auto** button under the raise either way.

**The pairing code** works once, for 10 minutes, and is shown only on the PC's Devices panel; it is never written to a file or the hub's log. Five wrong codes within ten minutes cancel every code for a minute. Never send a code to anyone, and never paste it to an agent.

**Lost a passkey** (a phone wiped or replaced): on the PC, Devices: unpair the old phone, then Pair another device and pair the new one.

**Where it lives.** `~/.crux-hub/devices.json` holds each device's name, address, a SHA-256 of its device token (never the token itself), its passkey's public key and id, and the Trusted records. The token sits in an HttpOnly, SameSite=Strict cookie (Secure over https) named for the hub's port, so page scripts cannot read it and other sites cannot send it.

**What it does not stop.** Anything running on the PC itself, since the PC needs no pairing. What it stops: anyone reaching the hub from elsewhere on your tailnet without a paired device, and a stolen phone making big changes without Face ID. Pairing anything new notifies your phone.

**Agent-written pages are sandboxed.** Decision pages and their pictures, the All decisions roll-up, and pictures and pages agents post open in a browser sandbox with no origin of their own, so nothing in them can make a change as you. Links that open a new tab still work; storing page state does not (the pages do without it).

**Test hubs** print `http://127.0.0.1:<port>`; on the PC they need no pairing either. `--test-pair` adds one fake paired device for testing the remote path.

## Desktop app (Windows)

One download with everything in it (decisions 49, 52 and 54), in [`../app/`](../app/README.md): the hub, its own Node, a window and a tray icon (Open, Restart hub, Quit, and Install update when one is ready). Get `CruxHub_<version>_x64-setup.exe` from the [GitHub Releases page](https://github.com/mshomper/crux/releases/latest) and run it (per-user, no admin; unsigned, so Windows may show "Windows protected your PC": More info, then Run anyway). No Node, git clone or terminal needed. Version 0.1.0 had no updater: if you have it, install the newest version by hand once.

On first run a setup screen asks for three things: your Anthropic API key (kept in `~/.crux-hub/secrets.json`, never in a repo or a log), your project folders (saved in `~/crux/hub.json`), and Claude Code, which it downloads from Anthropic in the exact version this hub was built with, checks against the Agent SDK's checksum and keeps in `~/.crux-hub/claude-code/` (about 330 MB, once per version). A Claude Code already installed on the PC is used only when that download is missing. Only the app's own hub shows this screen; a hub run from a clone never does.

The app sits on top of the hub rather than owning it: it starts the hub when it is down, and quitting the app leaves the hub running, so your phone keeps working. A hub you already run from a git clone keeps running: the app finds it from how it was last started and uses it, with no setup screen (or name a folder in `~/crux/hub.json` as `{ "app": { "hubDir": "C:/path/to/crux/hub" } }`). Updates come through the app itself, signed, from GitHub Releases; installing one stops the app's own hub, replaces the files and starts it again, and your settings, key and Claude Code stay. It can start with Windows, hidden in the tray. While you use the PC, cards come as Windows notices from the app, and a click opens the card; when the PC is idle 5+ minutes, locked or asleep, they go to your phone, and a card still waiting 3 minutes after a PC notice goes to the phone too, even across a hub restart (decision 58 A). A raise to Trusted always reaches the phone at once. With Windows notices switched off, they go straight to the phone. Nothing is sent for a card you are already looking at in an open hub page; the hub's log has one `[notices]` line per card saying where it went. [`../app/README.md`](../app/README.md) has the settings and, for developers, how to build and release it.

## Restart the hub

- **From the hub:** click the three dots next to "Crux Hub" at the top of the thread list, then **Restart hub** and **Restart**. The hub stops and starts again in the background, with no window; the page says "Restarting..." and reconnects by itself. Agents that were working stop and pick up again on their next message, as after any restart.
- **By the orchestrator:** after merging, the orchestrator restarts the hub with its `restart_hub` tool (one-line reason), which goes through the hub itself; you get a notification "The hub is restarting" and a note in its thread. Not within a minute of a start, and at most 3 times in 15 minutes. A POST to `/api/restart` from a command is a hard stop for agents.
- **When the hub is stuck or stopped (Windows):** double-click `hub\Restart Crux Hub.vbs`. It stops whatever is listening on port 4747, starts the hub again the way it was last started (same folder and projects), with no window, and opens it in your browser. If the hub does not come back, it says so.

To put it on your desktop: in File Explorer, open the `hub` folder of your Crux clone, right-click **Restart Crux Hub.vbs**, choose **Show more options**, then **Send to > Desktop (create shortcut)**. Rename the shortcut to "Restart Crux Hub" if you like. For the Crux icon: right-click the shortcut, **Properties > Change Icon... > Browse...**, and pick `hub\public\icons\crux.ico`. You can also drag the shortcut to the taskbar or Start to pin it.

After any restart (the menu, the script, a crash or a Windows restart), agents that were in the middle of a turn, or had a message they never got to, wake on their own, in every project, a few seconds apart; resting agents stay asleep until their next message. A turn left unfinished for more than a day is not resumed. The Restart confirm and the script both say who will be resumed. An open hub page that reconnects to a hub with new page files reloads itself, keeping your view, and says "Updated to" the new version; the phone's home-screen app does the same.

A hub started this way writes what it prints to `hub-4747.log` in `~/.crux-hub/`, and each running hub notes how it was started in `launch-4747.json` there, so a restart starts it the same way.

## Who may do what (permissions)

Each project runs at one of three levels, shown as a chip beside the project's name in the sidebar (decisions 21, 34 and 45). Tap the chip for the project's settings card (decision 44): the level, what it allows, the project's handoff numbers and connectors. Changes are saved when you press Done; the X, Escape or a click outside close it without changing anything.

- **Ask** (the default): anything beyond reading goes to the orchestrator first.
- **Auto:** work that stays inside the project, its worktrees or a temp folder runs without asking. Requests the hub cannot sort go to the orchestrator.
- **Trusted:** Auto, plus installing packages into the project (npm, pnpm, yarn, bun; pip into the project's own virtual environment; uv, poetry, cargo add, go get) and reading or downloading from any website into the project. Set only from the hub page: a `.crux-hub.json` that asks for `"trusted"` gets Auto, so a cloned repo cannot trust itself. Global and system-wide installs (npm -g, winget, choco, pip outside a project virtual environment), npx-style download-and-run, and sending data to websites still come to you.

Merges come to you at every level, Trusted included: the orchestrator merges after a review, once you say yes (the merge rule lives in one place, `mergeNeedsOwner` in `lib/permission-rules.mjs`).

The orchestrator answers within the permission rules on the project's board, and each answer is logged as one line in its thread for you to check. If it escalates, or has not answered within 5 minutes (`permissionTimeoutSec`), the request comes to you as an Allow / Deny card. **Hard stops always come to you**: merging into main or another shared branch (merging main into a feature branch is contained), pushing to main, force-pushing, deleting branches, rewriting history, installing software, writing outside the project, network beyond GitHub, secrets, and anything touching the live hub. **Always** on a card saves the rule to the project's `.claude/settings.local.json`, where you can review or remove it. A repo can start in Auto with a committed `.crux-hub.json`: `{ "permissions": "auto" }`. Reading and searching never need a card. With the one-shot permission check on for a project, it answers first with allow or deny; when it is not sure, the request goes to the orchestrator (as an answerable "[Permission request ...]" that carries the check's reason), and to you only if the orchestrator escalates, does not answer in time, is held by a card of its own, or is not running (decision 88). Workers can edit files in the project; the orchestrator cannot (it writes only decision records).

**Trusted sites and approved packages** (permission plan v3, A10). On the project's settings card, "Sites and packages agents may use without asking" opens one card listing everything you have told the hub to trust, with who added it, when, which project and a remove button. It is kept in the hub's settings, never in a repo, and only you add to it (a page action, confirmed like other big changes; no agent tool reaches it). The same "Always allow this site / package" buttons appear on your permission cards and on the one-line entries of single allows.
- *Sites:* **pages** (reads) or **downloads** (curl / Invoke-WebRequest GET into this project's quarantine folder, `<temp>\crux-quarantine-<project>-<short hash of the project's path>`, never over a file, never into the project; moving, copying or running what is in it still comes to you, and anything in any quarantine folder counts as downloaded). Sites that serve anyone's files (github.com, huggingface.co, pypi.org, ...) get pages only, or downloads pinned to one path such as `/owner/repo`. Only literal https addresses on a dot boundary: no user info, ports, IP forms, punycode, redirects, sends, credentials or proxies.
- *Packages:* exact names from the default registry, future versions included. npm needs `--ignore-scripts` and `--before=<a date at least 3 days ago>` (so npm itself takes no release younger than 3 days, for the package and everything it pulls in); pip only as `<project>\.venv\Scripts\python -m pip install --isolated --only-binary=:all:`; Hugging Face models by name at the one pinned revision you approved, weights and plain text files only (a config file or another revision comes to you). A new major version (for 0.x, a new minor), a pre-release or a registry that cannot be asked comes to you. **Known gap:** pip has no equivalent of `--before`, so the 3-day wait covers the named package but not what pip pulls in with it. The registry is asked in the background and each answer is trusted for about 2 minutes (the newest-release tag and withdrawn marks can change), so the first try after that goes to you once and the next one is settled.
- *Builds that fetch only what is pinned:* `npm ci --ignore-scripts`, `cargo fetch --locked` and `cargo build --locked`, only when the lockfile, manifests and registry config match the project's own `origin/main` **and** its local `main` if it has one (git and path dependencies and `[patch]` count as changes), in the project's repository or one of its worktrees. The files found by path from the folder it runs in up to the top of the repository must all be tracked by git and equal to main's, so a lockfile in a folder git ignores never counts. `npm install` of an approved package needs the same lockfile match, no git, path or address sources in `package.json`, and every dependency that `package.json` adds or changes since main (not only the one being installed) must be on your approved packages. `origin/main` and the local `main` only count as a base when their newest reflog entry is a fetch from origin (a commit, merge or pull for the local `main`), so moving them with `git fetch . HEAD:...`, `update-ref` or `branch -f` buys nothing. (After a push of main from this machine, `origin/main` says "update by push" until the next fetch that moves it, and builds on that project come to you until then.) An install of an approved package waits up to about 5 seconds for the registry before it is judged, so most installs are settled without a card.

**claude.ai connectors** (mail, calendar, drive) are off in every project unless you turn them on on the project's settings card, or with `{ "connectors": true }` in `.crux-hub.json`. Sending, sharing and deleting through them always comes to you.

## Git and GitHub (the Git panel)

The Git button opens a side panel (it holds Git or the Board, never both): pull requests, the branch graph, other branches, worktrees and GitHub activity, read with `git` and the GitHub CLI (`gh`) and never written to. Local changes show within about 5 seconds; GitHub is checked every 90 seconds, every 30 seconds for the project whose panel is open (and backs off when it cannot be reached).

**What wakes the orchestrator** (one message per check at most, fixed fields only, never text written on GitHub): a failed check on main or on a worker's PR, a push to main from outside the hub (yours included), a force push to a branch a worker owns, and a PR closed from outside the hub or merged by someone other than you. Your own merge of a PR (your GitHub login, done outside the hub) only shows in the feed; so do pushes to other branches and everything else. Each event wakes at most once, ever (`<project>/.crux/git-seen.json` keeps what was sent, so a restart repeats nothing); a project that is paused holds its wakes until you resume; a git-seen.json that will not read holds every wake until it is repaired (see the settings guard). The orchestrator is started if none is running, and its thread shows one notice line per message. In the panel's activity list a bolt marks what woke it.

## Where your picks land

When you pick in the hub, or the orchestrator drafts a decision, the record is written into a standing worktree at `<project>/.claude/worktrees/decisions`, on the branch `docs/decisions`, never into the project's main folder (decision 35). The hub rebuilds the Crux pages there, commits the records, and keeps one rolling pull request open, titled "Decision records (rolling)", for you to review and merge. The board reads both the main folder and this worktree, so a pick shows at once.

A decision's pictures travel with it (decision 43). Agents name them in the record's `images` list, as a `post_visual` id or the path of a file inside the project folder or its worktrees (paths elsewhere are refused); when the hub commits the record it copies each one into `.decisions/images/NNNN-name.png` (PNGs wider than 1600 px are shrunk, with no extra software; PNGs and JPEGs lose their text and camera metadata, GIF and WebP are copied as they are) and rewrites the entry. The decision card then has a pictures button that opens them as a gallery, and the `.md` and the page show them too. A picture that is refused (outside the project, not an image, over 3 MB) is marked skipped with the reason; one not found yet is retried on each commit. Either way the orchestrator's thread gets one notice for it.

Every decision card has a brief button (decision 50). It opens the decision as a short article over the hub, full screen on a phone: the answer first, what changes for you (setup and anything hard to undo marked), each option with its pictures or sketch beside it, the scores side by side, why, what would change the recommendation, and the background folded at the end. Pick or close from its foot; Escape or a click outside closes it too. Agents write the brief into the record when they draft it: `lead` (one or two plain sentences) and `for_you` (two to four lines), and the card shows the lead in place of the background. Records written before decision 50 have no brief: theirs is laid out from their other fields, opening with the recommendation, and says so.

Only the `.json` and `.md` records and their pictures go into git; the pages and `index.html` stay local, ignored by a `.gitignore` inside `.decisions` (decision 41). The hub writes that file in the worktree, and rebuilds any page that is missing or older than its record when a project loads and before it opens a page. If a page cannot be built, it opens the `.md` record instead.

This needs the project to be a git repo with git installed. `gh`, signed in, is optional: without it (or offline) the commit stays local, a notice says so, and the next write tries again. A project that is not a git repo keeps its records in its own `.decisions/` folder. A test hub never pushes.

## Memory, lessons and handoffs

- **Profile and lessons.** Agents load a short profile from your private memory folder (`~/crux/profile/`, or `CRUX_HOME`): a core every agent reads, one pack per project, and a private section read only when a task needs it (the hub notes in the thread when an agent reads it). Agents record lessons as they go: project lessons go straight into that project's pack; lessons for the core wait in Needs you for your yes. Start from [`../profile-template/`](../profile-template/README.md) and keep the real folder out of any public repo.
- **Worker handoffs** follow the same rules as the orchestrator's: the hub writes the facts, the outgoing agent writes its judgement, and the new agent may ask the old one up to three questions. A worker's thread has **Retire** (job done) and **Hand off** (fresh agent, same job).
- **Sub-agents.** Workers may use Claude Code's own sub-agents for parts of a task. Their messages are kept out of the threads, and they do not appear on the live map.

## Several threads side by side

Pin a thread (the pin in its header, or on its row in the list when you point at it) to keep it open as a column; the next thread you open goes beside it, up to three columns (decision 39). The column you click or type in has the keyboard: a cyan line along its top and a lit message box. A red count in a column's header means a card waits for you there. When the columns do not fit (a narrow window, or the board open), the extra ones fold to a slim rail with their red counts; one click shows a folded one in place of the column you used least recently. With three pinned, opening a fourth thread takes the place of the keyboard column. Pins are remembered on that device, per project. On a phone, one thread at a time as before.

## All projects

When the hub runs more than one project, **All projects** sits above the project switcher (decision 42). It opens as a column: a count bar for everything waiting in every project, then the waiting cards grouped by project, then every orchestrator and agent with its model colour, state, model chip, context ring (the orchestrator's has a gold mark where it hands off) and a red count when something in its thread waits for you. Answer a card right there: it goes to that project's agent or decision without switching project. Click an agent, or Open thread on a question, to go to that thread in its project; the arrow beside a project's name opens the project. All projects has no message box. Pin it like any thread; it stays pinned when you switch projects. The live map's Needs you counter shows the total across projects and opens All projects. On a phone the hub still opens on the project's Needs you (decision 32); All projects is at the top of the thread list. The roll-up page of every project's decision records is the **All decisions** button.

## Talking to the Conductor (voice)

Decision 61 A. In All projects, the speaker icon in the header is the voice switch (off by default) and the mic sits beside Send. Tap the mic, say it, tap again: your words go straight into the Conductor chat as your message, with a small mic mark (hover it to see what was heard when a project or agent name was snapped to a known one, or spoken punctuation was turned into marks). Fix it with a follow-up if it was misheard. The mic is open only between your two taps. Spoken punctuation works as in voice texting: "comma", "period" or "full stop", "question mark", "exclamation point", "colon", "semicolon", "dash", "new line", "new paragraph", "open quote" and "close quote" become marks; the words used as words ("a comma separated list", "the trial period") stay.

The Conductor starts its answer to a spoken message with a short spoken summary (one to three sentences), and Imogen reads it on the device you spoke from, sentence by sentence; the full reply shows as usual and the summary itself never shows as text. Tap anywhere to stop her (a tap on the mic stops her and starts listening). The mic stays closed while she speaks, which also keeps the iPhone's loudspeaker clear. Typed messages are never read aloud.

Everything runs on the hub's PC in a small Python helper, on the CPU: nothing is sent anywhere else and no sound is stored. The helper runs only while voice is on. The first time, the speaker icon on the PC offers **Set up** (about 1 GB, once; or `npm run voice-setup` in this folder). It needs [uv](https://docs.astral.sh/uv/) and puts everything in `%USERPROFILE%\.crux-hub\voice`; removing voice is deleting that folder. The phone uses voice once the PC has it (paired, as for any change). For names no ear will get, add `"voiceAliases": { "field lab": "f1eld.lab" }` to `~/crux/hub.json`.

Credits: speech recognition is NVIDIA [Parakeet TDT 0.6B v3](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3) (CC BY 4.0) via [onnx-asr](https://github.com/istupakov/onnx-asr) (MIT); the voice is [Phonon 31M](https://huggingface.co/gradium/phonon-31m-en) by Gradium (Apache 2.0), voice Imogen.

## Pictures and files in threads

Paste, drop or attach files in any thread, in every open column (the clip beside the message box opens a file picker). Each column keeps its own tray until you send.

- **Images** (PNG, JPEG, GIF, WebP, up to 10 MB each) show as thumbnails; agents see them.
- **PDFs and text files** (up to 25 MB each) show as file chips: an icon, the name (cut in the middle when long), its kind and size. Text files are `.txt`, `.md`, `.csv`, `.tsv`, `.json`, `.jsonl`, `.yaml`/`.yml`, `.xml`, `.log`, `.ini`/`.toml`/`.cfg` and common source files (`.js`, `.mjs`, `.ts`, `.py`, `.html`, `.css`, `.sh`, `.ps1`, `.bat`, `.c`/`.cpp`/`.h`, `.rs`, `.go`, `.java`, `.m`, `.sql`). Agents get each file's saved path and original name and open it themselves; the contents are not pasted into the message. Click a chip in a sent message to download the file.
- Up to 6 attachments per message, images and documents together.
- The hub checks what a file is from its bytes as well as its name: a PDF must start like one, and a text file must be UTF-8 text (or UTF-16 with a byte-order mark, which is saved as UTF-8) with no binary data. A program renamed `.txt` is refused, and so is a CSV that is not UTF-8 (in Excel, save as "CSV UTF-8"). Word, Excel and PowerPoint files are refused with a hint to export to PDF or CSV; SVG pictures and anything else are refused with a list of what is accepted.
- An attached document never opens as a page inside the hub: it always downloads, as plain text or PDF, so an uploaded `.html` file cannot run.

Agents can post pictures (PNG, JPEG, GIF, WebP, SVG) or a small self-contained HTML page into their thread with `post_visual`; HTML pages run in a sandbox. Messages render Markdown. The hub also serves every project's Crux pages and the All decisions roll-up page, so decision pages open inside it.

## On your phone (Tailscale)

The hub only listens on this PC (127.0.0.1). Your phone reaches it through Tailscale, a private network made of your own signed-in devices; nothing is opened to the internet or to your Wi-Fi (decision 18). The hub turns away requests addressed to any other name, and takes changes only from devices you have paired. On a phone, the hub opens on Needs you when something waits; the thread list is behind Back.

**Before you start: check the PC's name.** Turning on HTTPS gets the PC a certificate, and every certificate's name is written to public certificate-transparency logs. The address will be `https://<pc-name>.<tailnet>.ts.net`, so the PC name should not say anything private (no client or employer names). Check it with `hostname` in a terminal. Rename it under Settings > System > About > Rename this PC if needed (it takes a restart).

1. **Install** Tailscale on the PC (https://tailscale.com/download) and on the phone (App Store or Play Store).
2. **Sign in** on both with the same account. A personal account is simplest; a work email domain may start a company trial instead.
3. **Turn on HTTPS:** in the admin console (https://login.tailscale.com/admin/dns), make sure MagicDNS is on, then click **Enable HTTPS** under HTTPS Certificates.
4. **Start the hub** as usual (`npm start`), then in a terminal on the PC:
   ```bash
   tailscale serve --bg 4748
   ```
   4748 is the hub's phone port: nothing arriving there is taken as the PC (see "Paired devices"). If you set serve up on 4747 before, run `tailscale serve reset` first. It prints the address, `https://<pc-name>.<tailnet>.ts.net`. `--bg` keeps it running across restarts; `tailscale serve status` shows it and `tailscale serve reset` stops it. Use `tailscale serve`, never `tailscale funnel` (funnel publishes to the whole internet).
5. **On the phone**, open that address. To put it on the home screen: in Safari tap Share, then **Add to Home Screen** (Android Chrome: menu, then **Install app**).
6. **Pair the phone** (see "Paired devices" above): a code from Devices on the PC, then Face ID.
7. **Notifications:** open Crux from the home-screen icon, go Back to the thread list, and tap the bell beside the hub menu. Allow notifications and confirm with Face ID; a test one arrives. On iPhone this works only from the home-screen icon (iOS 16.4 or later), not from a Safari tab.

Notifications arrive when a permission request waits for Allow, a decision is ready to pick, or an agent asks a question (questions wait a minute first, since the orchestrator often answers them itself). They say only what kind of card it is and which agent or decision number. Tapping one opens the hub at that card; the details load over Tailscale. Answering happens in the hub, not on the lock screen. Nothing is sent while you are using the hub on the PC on the same view.

On the phone, the boxes are sized so iPhone does not zoom in when you tap one, the message box stays just above the keyboard, and opening a thread does not pop the keyboard up; tap the box when you want to type. The longer typing hints (Alt+Enter, "all", "4A 7B") are left off; the quick-reply chips above the box do the picking.

**Phone check:** if something on the phone looks wrong (a zoom, a jump), open the hub menu (the three dots above the thread list) and tap **Phone check**, or add `?debug=phone` to the address in Safari. A small panel at the top shows live numbers: the visible area and its zoom, anything sticking out past the screen edge, the tapped box and its text size, and a count of jumps with what changed in each. Take a screenshot and send it. Tap **Hide phone check** in the menu (or use `?debug=off`) to turn it off; it is remembered on that phone until then. It never takes a tap.

Permission requests the orchestrator is handling never buzz the phone; a push goes out only when one becomes yours (a hard stop, the orchestrator sends it to you, or it has no answer after 5 minutes). When a card you were notified about is settled elsewhere, its notification is cleared as soon as the hub page opens on the phone, or with the next notification.

The notification keys and the list of subscribed phones are kept in `~/.crux-hub/` (outside every repo). Tap the bell again to turn notifications off on a device. If the PC sleeps, the hub cannot be reached and no notifications go out.

## Agent types, models and effort

Each agent shows its model as a colour (Opus violet, Sonnet cyan, Haiku pink, Fable copper) on its icon, its thread header and its live-map station, and its effort as five pips (hollow when it uses the default). Click the chip in a thread's header to change model, effort or type; the New agent dialog offers the same choices. Model and effort switch at once on a running agent; a new type takes effect when the agent is next free, and it keeps its conversation.

Each agent's icon is a robot for its model family (`public/robots.js`): Haiku a small egg with one antenna, Sonnet a rounded helmet with a crest, Opus a heavy angular helmet, Fable a drop-shaped lantern with one lens. The visor burns brighter with effort (with five pips on the brow at larger sizes), blinks when idle, pulses when working, goes dim when asleep, and turns red on the live map when that agent waits on you. The orchestrator wears a small crown. `/lab/robots-lab.html` shows every size, effort and state.

The whole app wears the live map's HUD frame (`public/hud.css`, switched on by `data-hud` on the page's `<html>`; remove the attribute for the plain app). Hairlines, small mono labels, chamfered glass plates and a faint grid frame the content, while messages and cards stay in the readable sans. Cards that wait for you carry red corner brackets; decision options have hexagon keys; a card opened from a notification locks on with a flash; a decision clicked on the board opens as a card inside the hub. A boot sequence of about a second and a half plays each time the hub opens. Under reduced motion the frame stays and nothing moves.

The live map's centre is the orchestrator role, drawn as a swarm of particles filling a glass sphere, with nothing written on it. Context used is how far the bright core has grown out from the centre through a dim haze (the whole sphere lit means the handoff is due; it turns gold over the last stretch and pulses gold when due), its colour is the model, and how fast it turns is effort and state: a slow drift when idle, a vortex with arms when working. The swarm moves on the graphics card (60,000 particles on the open map, 30,000 in the strip, about 10,000 on a phone, fewer if frames run long). A red flare on the rim means something in the orchestrator's thread waits on you; a spark off the glass is a permission answer (green allowed, amber denied, red sent to you); loose motes around it mean Auto, the same motes held on two hoops mean Ask; workers sit close round it as satellites: each robot inside its own ring of particles in its model's colour, lit clockwise from the top for how much of its context it has used (gold near its handoff), with a stream of particles on its spoke that is dense while it works and sparse while it rests, and red flowing toward You when it waits on you. Under each robot is its name only; point at it for what it is doing, its model and effort, and its context. Point at the sphere (or tap it) for the exact numbers. With reduced motion it is one still frame of the swarm. `/lab/core-lab.html` shows every state side by side (`?live` animates it).

Agent types are Claude Code's own agent files, so the same types work in plain Claude Code: `~/.claude/agents/*.md` for every project, `<project>/.claude/agents/*.md` for one project (that one wins on a name clash).

```markdown
---
name: reviewer
description: Reads a whole change before you click-test it, and reports bugs in plain words
model: sonnet          # opus, sonnet, haiku, fable, inherit, or a full model id
effort: medium         # the hub's addition: low, medium, high, xhigh, max
tools: Read, Grep, Glob, Bash   # limits which built-in tools it has; permission cards still apply
---
Standing instructions, added to the agent's start-up prompt.
```

The orchestrator sees the list and picks a type for each worker, or follows yours ("put a reviewer on it"). It can also change a running agent with `set_agent_settings`, which does the same as the chip ("put w1 on Sonnet"); each change is noted in that agent's thread and in the orchestrator's. Defaults per role can go in `~/crux/hub.json`: `{ "defaults": { "worker": { "model": "sonnet", "effort": "medium" }, "orchestrator": { "effort": "high" } } }`. Unset means Claude Code's own default.

The seven `expedition-*.md` agent files are put into `~/.claude/agents` by the hub when it starts, if any is missing. To change one, edit it (an edited copy is never replaced) rather than delete it, or the hub puts the original back at the next start.

## Usage and billing

Agents run through the Claude Agent SDK on this PC. With an API key (chosen on the Account card, or `CRUX_HUB_USE_API_KEY=1` with `ANTHROPIC_API_KEY`) they use your Anthropic API key, and Anthropic bills the tokens they use to that key. Several agents at once use more, faster. (Without a key, agents use whatever Claude Code sign-in is on the PC; that is for your own personal use only. The Account card shows whose it is and can start a different sign-in, but the hub never sees your password or the plan's credentials.)

**Spend estimate.** The usage panel shows estimated spend today and since the hub started, per model and per agent. With an API key, open it by adding `?usagepanel` to the hub's address (http://crux.localhost:4747/?usagepanel). Spend is estimated from list prices, not a bill; your Anthropic Console has the real figures.

**Plan meters (decision 36).** Only in the personal-use case above, the strip above the conversation shows meters (click them for the usage panel) for the plan's 5-hour, 7-day and Fable weekly windows, with percent used and time to reset; they turn amber at a warning or 80% and up, and red only when work is blocked. They come from the Agent SDK's usage call (marked experimental by the SDK), asked of one live agent every 5 minutes, plus the `rate_limit_event` agents stream. With an API key, plan limits do not apply, so the meters hide and the orchestrator thread gets one notice. With no agent running, the last reading stays, dimmed, with the time it was read.

## What it writes

| Where | What |
| --- | --- |
| `<project>/.crux/events.jsonl` | Append-only log: messages, summaries, picks, board entries, agent sessions. Threads and board entries are rebuilt from it. It holds everything said in every thread, so it can contain private material: keep it out of public repos (add `.crux/` to `.gitignore`, as this repo does). Commit it only to a private repo, if you want the memory to travel. |
| `<project>/.crux/archive/`, `snapshot.jsonl` | The log, split in time (decision 74 B). When the live `events.jsonl` has grown past about four weeks, the hub moves everything older than about two weeks into `archive/YYYY-MM.jsonl.gz` (one gzip of JSON lines per month, as the events were written; `archive/index.json` says what each month holds) and writes `snapshot.jsonl`: the events it still needs at start from before the live file (agents, board entries, picks, settings, expeditions, the latest summaries, the questions and requests still open, with the chat around them cut to what those need). It starts from the snapshot plus the live file; "Show older", search (`/api/search`), the permission study and expedition reports read the archive. The order is archive, then snapshot, then the live file is rewritten (each by temp file and rename, with `rotation.json` in between), so a crash at any step is finished or redone on the next start. Nothing is ever deleted. It runs at start and every six hours; set `CRUX_HUB_NO_ROTATE=1` to turn it off. The archive holds the same private material as the live log. |
| `<project>/.crux/events.jsonl` (usage) | `usage` events, one per agent result: what it added per model (input, output, cache tokens and estimated cost; the SDK reports running totals, so only the difference is kept) plus the totals, to resume from. `plan_usage` events: the plan windows, written only when they change by 2 points or more, or a status changes. |
| `<project>/.crux/attachments/` | Images, PDFs and text files pasted, dropped or attached in threads (decision 23). Named by a hash of their bytes with an extension the hub picks from what the file is (`png`, `jpg`, `gif`, `webp`, `pdf`, or `txt` for every text file); the uploaded name is never used as a path. Message events carry only id, type, size and the original name as display text (folders and control characters removed, at most 120 characters). Images up to 10 MB, documents up to 25 MB, 6 attachments per message. Served at `/att/<project>/<id>` to the hub's own page only: images inline; documents always as a download (`Content-Disposition: attachment`, `text/plain` or `application/pdf`, `nosniff`, sandboxed). Agents receive images as image blocks (over about 3.7 MB, by path), and every attachment's saved path and original name. |
| `<project>/.claude/worktrees/decisions/` | The `docs/decisions` worktree where picks and drafted records land (see "Where your picks land"). |
| `<project>/.claude/settings.local.json` | Rules you saved with **Always** on a permission card (Claude Code's own file). |
| `~/crux/` (or `CRUX_HOME`) | Your profile and its lessons, and `media/`, the pictures agents post with `post_visual`. Keep it private. |
| `~/.crux-hub/` (or `CRUX_HUB_DATA`) | Hub settings (`settings.json`, including each project's level, connectors and handoff numbers), paired devices (`devices.json`: names, addresses, token hashes, passkey public keys and ids, Trusted records), notification keys (`vapid.json`), subscribed phones (`push-subscriptions.json`), and the restart files (`hub-<port>.log`, `launch-<port>.json`). For the desktop app's hub also the API key from its setup screen (`secrets.json`) and the downloaded Claude Code (`claude-code/<version>/`). Never in a repo. |

## How it fits together

```mermaid
flowchart LR
    You -- chat, picks, approvals --> UI[Hub page]
    UI <-- SSE + JSON --> S[server.mjs]
    S --> H[Hub: routing and the orchestrator role]
    H --> O[Orchestrator agent]
    H --> W[Worker agents]
    O -- message_agent / start_worker --> W
    W -- post_summary --> H
    H --> L[(events.jsonl)]
    H --> B[Board: .decisions + entries]
    B -. index at start-up .-> O
    B -. index at start-up .-> W
```

Every agent gets these board tools: `board_index`, `board_read`, `post_entry`, `post_summary`, `propose_lesson` (record a lesson), `post_visual` (post a picture or page), `take_stills` (the hub drives the installed Edge, headless, and posts pictures of a page on this PC, such as a `--no-agents` test hub: http://127.0.0.1 or http://localhost on any port but 4747 and 4748, up to 8 shots and 60 seconds a call, each shot desktop or phone with optional click, type, wait and scroll steps; returns picture ids for `post_summary`, and each call is one `stills_call` line in the log; needs Microsoft Edge on the PC, or `CRUX_EDGE` set to its path), `profile_read` (read the profile; the private section needs a reason) and `write_handoff`. An agent that took over from another also gets `ask_predecessor`. The orchestrator also gets `list_agents`, `list_agent_types`, `message_agent`, `start_worker` (with optional type, model and effort), `set_agent_settings`, `retire_worker`, `handoff_worker`, `answer_permission`, `mark_entry_done` and `restart_hub`. `list_agents` shows each worker's context %, model and effort; `handoff_worker` hands a worker's task to a fresh agent with the same type, model and effort, from 35% of its context (the floor, set in the Whole hub panel) at the end of its turn, with a one-line reason (decision 46). At the project's hand-off mark every agent still hands off by itself. These tools run inside the hub, not over HTTP, so they need no paired device; what each may do is checked by the hub itself.

To stop a test hub you started on another port, run `node tools/stop-test-hub.mjs <port>`. The permission checker (plan v3, track A) treats a test hub as contained when it runs on a port other than 4747 and 4748 (`LIVE_PORTS`) with `CRUX_HUB_DATA` and `CRUX_HOME` both in the temp folder, and lets an agent stop only a port it started a hub on. `node hub/tools/worktree-setup.mjs link|unlink <worktree>` (run from the project's own copy) makes and removes the junction from a worktree's `hub\node_modules` to the project's own; the checker allows that script by its project path only, and treats a recursive delete through the junction, or an install in a worktree that has it, as a doubt or a stop.

## Not yet

These are decided or planned but not built, so don't count on them:
- A code-signed installer (decision 53 C: unsigned for now).
- A channel for ordinary terminal Claude Code sessions to join the board.
- Answer buttons on lock-screen notifications. A notification opens the card in the hub.
- Tested setup on Mac and Linux.

The design choices behind all of this are recorded in [`../.decisions/`](../.decisions/) (the `.md` files read on GitHub; build the pages locally with `node crux/scripts/build.mjs .decisions`).
