<div align="center">

# Waseda Moodle MCP

**English** · [日本語](README.ja.md) · [简体中文](README.zh-CN.md)

**Connect Waseda University Moodle (wsdmoodle) to Claude, ChatGPT, Cursor and other AI assistants.**<br>
Assignments & deadlines, timetable, syllabus, grades and course updates — just ask.

[Public instance](https://moodle.waseda-mcp.workers.dev) · [Self-hosting](docs/self-hosting.md) · [MIT License](LICENSE)

<img src="docs/images/en/landing.png" alt="Waseda Moodle MCP landing page" width="820">

</div>

An [MCP (Model Context Protocol)](https://modelcontextprotocol.io) server for **Waseda University's Moodle**
(`https://wsdmoodle.waseda.jp`). Ask your AI assistant what is due this week, when and where your
next class is, how a course is graded, or what teachers posted recently — across every course at once.
It is Waseda-only by design: the Moodle origin, the login flow and several features (syllabus-based
timetable, assignments & deadlines sweep) are specific to that site.

It runs either as a hosted service on Cloudflare Workers (with a web console) or as a local
stdio process. Unofficial; not affiliated with Waseda University.

**Ask things like**

- "What assignments are due this week? Which ones have I not submitted?"
- "What classes do I have tomorrow, and in which rooms?"
- "How is Introduction to Data Science graded?"
- "What did teachers add to my courses since Monday?"

## Screenshots

| Overview | Assignments & deadlines |
|---|---|
| <img src="docs/images/en/overview.png" alt="Console overview: upcoming assignments, today's classes, course updates" width="400"> | <img src="docs/images/en/deadlines.png" alt="Assignments and deadlines grouped by date, submitted items struck through" width="400"> |
| **My courses** | **Timetable** |
| <img src="docs/images/en/course.png" alt="Per-course view: tasks, class time and syllabus grading" width="400"> | <img src="docs/images/en/timetable.png" alt="Weekly timetable with real start and end times and rooms" width="400"> |

<sub>Screenshots use fictional demo data.</sub>

## Features

**Assignments & deadlines**
- Outstanding items grouped Overdue / Today / Tomorrow / Next 7 days / Later, or by course (`group_by=course`). Submitted items stay in their group struck through. From the Moodle calendar plus a background sweep that finds undated activities and deadlines written in course text (marked "verify").
- Recent teacher additions and changes in your courses.
- Calendar feed: a secret ICS subscription URL (console **Settings → Calendar feed**) for assignments & deadlines and the timetable in Google Calendar, Apple Calendar or Outlook.

**Timetable**
- Per-day classes with times, room and campus, built from the public Waseda syllabus and the academic calendar. On-demand and unknown slots listed separately.

**Courses, content and grades**
- Enrolled courses (this term by default), a confirmed course selection (**Settings → This term's courses**), course sections and activities, activity details, name search across courses, grades per course.

**Forums, messages and notifications**
- Forum threads and posts, Moodle conversations, notifications with unread counts.

**Waseda mail (optional, hosted)**
- Apply for access, and once an administrator approves, connect your Wasedaメール (Google Workspace Gmail) under **Settings → Mail** or on the Overview page, to search and read mail and attachments, and to send or reply after you confirm. Connections unused for 90 days are disconnected automatically. Google limits an unverified app to 100 users per project, so the hosted service offers a fixed number of mail slots; when they are taken, self-host with your own Google OAuth client.

**Files**
- Download any Moodle file through a short-lived signed URL (hosted) or a temp file (stdio); small files can be attached inline.

**Writes with preview, then confirm**
- Assignment submission (text and files), forum posts and replies, Moodle messages, manual completion.
- Every write is two steps: `prepare_*` returns a preview, and nothing reaches Moodle until `confirm_action` runs after you agree. Once one of several prepared actions for the same target (e.g. the same forum, post or assignment) runs, the others that were pending are marked superseded and can no longer run, so a stale preview never posts twice. Writes can also be restricted to approval in the web console, or turned off.

## How it works

The server reaches Moodle through one of two channels:

- **Web session**: your Moodle sign-in session (the `MoodleSession` cookie). The server reads Moodle's pages
  and calls its AJAX services, as your browser does.
- **Mobile app service**: the web services of the official Moodle app, with its token. Used only when Waseda
  has the service on and a token is stored; otherwise the web session is used.

Your password is never requested or seen. You connect with the browser extension or by pasting the session
cookie. Moodle ends a session after 4 hours without activity, so the server sends a light request about once
an hour to keep it alive; signing out of Moodle ends it. With the extension, signing in to Moodle again
reconnects by itself. A few details that only the app service provides may be missing on the web session.

```
AI client  <-- MCP (HTTP or stdio) -->  MCP server (Worker / Node)  <-- web session or REST -->  Waseda Moodle
                                              |
                                        D1 / KV (hosted)
```

## Quick start

**Public instance** — operated by Konata, free:

1. Open the [public instance](https://moodle.waseda-mcp.workers.dev) and connect Moodle with the browser
   extension, or by pasting the Moodle session: sign in to Moodle, open the developer tools (F12) →
   Application (Firefox and Safari: Storage) → Cookies → `https://wsdmoodle.waseda.jp`, and copy the value of
   `MoodleSession`. Your password is never asked for.
2. Optionally confirm this term's courses under **Settings → This term's courses**.
3. Copy the MCP URL from **Settings → AI clients** and add it to your AI client (see [Clients](#clients)).

**Your own instance** — see [Self-hosting](#self-hosting). Below, `https://wasemoodle.example.com` stands
for your instance URL.

## Console

The hosted console sidebar: **Overview**, **Assignments & deadlines**, **My courses**, **Timetable**, **Approvals**, **Settings**.

**My courses** is the per-course view (tasks, timetable, syllabus grading, recent updates). Confirm which courses you attend under **Settings → This term's courses**.

Settings tabs: **General**, **This term's courses**, **AI clients**, **API keys**, **Authorized apps**, **Calendar feed**, **Activity**, **Account**.

## Clients

MCP URL: `https://wasemoodle.example.com/mcp` (Streamable HTTP). OAuth is the default: the client
discovers the authorization server from the `401` response (RFC 9728), registers itself and opens
the consent page, where you grant read-only or read+write access. API keys (`wmm_…`, created on the
console **Settings → API keys**) are for clients that can send an `Authorization: Bearer <API_KEY>` header.
The console **Settings → AI clients** page shows the same steps with your instance URL filled in.

| Client | Setup |
|---|---|
| Claude (web, Desktop; usable on mobile once added) | Customize → Connectors → Add custom connector → URL → Connect. Free plan: 1 custom connector; Team/Enterprise: an Owner adds it in Organization settings → Connectors. |
| ChatGPT | Plugins → + → Add custom MCP server → URL, Authentication OAuth → Create. Available on Plus, Pro, Business, Enterprise and Edu. |
| Grok | grok.com/connectors → New Connector → Custom → URL. Business/Enterprise: admin adds it first at console.x.ai. |
| Claude Code | `claude mcp add --transport http waseda-moodle https://wasemoodle.example.com/mcp`, then `/mcp` → Authenticate |
| Cursor | `~/.cursor/mcp.json`: `{"mcpServers": {"waseda-moodle": {"url": "https://wasemoodle.example.com/mcp"}}}` |
| VS Code (Copilot) | `.vscode/mcp.json`: `{"servers": {"waseda-moodle": {"type": "http", "url": "https://wasemoodle.example.com/mcp"}}}` |
| Codex CLI | `codex mcp add waseda-moodle --url https://wasemoodle.example.com/mcp`, then `codex mcp login waseda-moodle` |
| Gemini CLI | `gemini mcp add --transport http waseda-moodle https://wasemoodle.example.com/mcp`, then `/mcp auth waseda-moodle` (free and Google One users now use Antigravity CLI) |
| Grok CLI | `grok mcp add --transport http waseda-moodle https://wasemoodle.example.com/mcp` |
| Other (LobeHub, Cherry Studio, …) | Streamable HTTP + URL; OAuth if supported, otherwise the API-key header |

**With an API key** instead of OAuth. Keep the key out of project files: CLIs store it in your
user config, and Codex and Cursor read it from `WMM_API_KEY` (set it in your shell profile, e.g.
`export WMM_API_KEY='<API_KEY>'` in `~/.zshrc`).

```sh
# Claude Code / Grok CLI (instead of the OAuth command; `claude mcp remove waseda-moodle` first if already added)
claude mcp add --transport http waseda-moodle https://wasemoodle.example.com/mcp \
  --header "Authorization: Bearer <API_KEY>"
grok mcp add --transport http waseda-moodle https://wasemoodle.example.com/mcp \
  --header "Authorization: Bearer <API_KEY>"
# Codex
codex mcp add waseda-moodle --url https://wasemoodle.example.com/mcp --bearer-token-env-var WMM_API_KEY
```

Cursor (`~/.cursor/mcp.json`): add `"headers": { "Authorization": "Bearer ${env:WMM_API_KEY}" }` to the
server entry. VS Code (`.vscode/mcp.json`): let VS Code prompt for the key and store it securely:

```json
{
  "inputs": [
    { "type": "promptString", "id": "wmm-api-key", "description": "Waseda Moodle MCP API key", "password": true }
  ],
  "servers": {
    "waseda-moodle": {
      "type": "http",
      "url": "https://wasemoodle.example.com/mcp",
      "headers": { "Authorization": "Bearer ${input:wmm-api-key}" }
    }
  }
}
```

Gemini CLI (`~/.gemini/settings.json`, use `httpUrl`): add
`"headers": { "Authorization": "Bearer <API_KEY>" }` to the server entry. ChatGPT and Claude
(web) use OAuth only.

**Local stdio** (Node 20+):

```sh
pnpm install
pnpm build:stdio                                  # produces dist/stdio.js
node dist/stdio.js connect -                      # paste the MoodleSession cookie on stdin, then Ctrl-D
```

Client configuration (JSON form used by most clients):

```json
{
  "mcpServers": {
    "waseda-moodle": {
      "command": "node",
      "args": ["/path/to/waseda-moodle-mcp/dist/stdio.js"]
    }
  }
}
```

Or with Claude Code: `claude mcp add waseda-moodle -- node /path/to/dist/stdio.js --read-only`.

| Option | Meaning |
|---|---|
| `--read-only` / `WMM_READ_ONLY=1` | Register read tools only |
| `WMM_SESSION` | `MoodleSession` cookie; when this or `WMM_TOKEN` is set, the saved file is not used |
| `WMM_TOKEN` | App token or launch link (only works while Waseda's app service is on) |
| `WMM_CONFIG_DIR` | Config directory (default `~/.config/waseda-moodle-mcp`; credential file mode 0600) |
| `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY` | Outbound proxy settings |

Copy the cookie as in [Quick start](#quick-start). While running, the local server keeps the session alive with
a light request every hour; when Moodle ends it (for example after you sign out), run `connect` again and
restart the server. Stdio stores the session cookie and any app token in plain text (file mode 0600) and does
not support console approval of writes or `create_upload_link`.

## Tools

| Tool | Purpose | Access |
|---|---|---|
| `get_due_items` | Assignments and deadlines grouped by day or by course (`group_by=course`); submitted items stay in their group struck through; includes submission state and sweep results | read |
| `mark_due_item` | Mark a due item done or not yours, or clear the mark (server-side; does not change Moodle) | read scope |
| `list_courses` | Enrolled courses (`scope`: `mine` or `all`) | read |
| `get_course` | Sections and activities of one course | read |
| `search_course_content` | Search activity, section and file names | read |
| `get_activity` | Full details of one activity; questionnaire questions and your answers, attendance summary | read |
| `get_grades` | Grades for a course | read |
| `set_my_courses` | Save the course selection (This term's courses; server-side filter; does not change Moodle) | read scope |
| `get_course_updates` | Recent teacher changes | read |
| `get_timetable` | Classes per day with room and campus | read |
| `set_course_schedule` | Set or clear a course's class time (server-side; does not change Moodle) | read scope |
| `get_syllabus` | Public syllabus: plan, grading weights, textbooks | read |
| `get_quiz_review` | Review a finished quiz attempt (questions, marks, right answers) | read |
| `get_file` | Fetch a Moodle file (signed URL, temp file, or inline up to 1 MiB) | read |
| `list_discussions` | Forum threads of your courses, with forum ids, posting permission and paging | read |
| `get_discussion` | Posts of one discussion | read |
| `list_messages` | Moodle conversations | read |
| `get_conversation` | Messages of one conversation | read |
| `list_notifications` | Notifications and unread count | read |
| `search_forums` | Full-text search over every forum post through Moodle's own search (marks nothing read; optionally messages) | read |
| `search_people` | Find teachers and classmates seen in your course forums or conversations | read |
| `download_course_files` | Every file of a course or section: signed links plus a ready curl script, folders as ZIP (local mode saves them) | read |
| `list_incomplete` | Activities not done yet per course (e.g. unwatched on-demand videos) | read |
| `list_my_posts` | Your own forum posts across courses, newest first | read |
| `search_courses` | Find courses on Waseda Moodle by keyword, with enrolment | read |
| `list_calendar_events` | Upcoming calendar events with ids (personal by default) | read |
| `search_mail` | Search the Waseda mailbox with Gmail search syntax (only after connecting mail) | read |
| `get_mail` | Read a mail or a whole thread, with attachment links | read |
| `create_upload_link` | Short-lived upload URL for large files: submissions and forum attachments (hosted only) | write |
| `prepare_submission` | Preview an assignment submission | write |
| `prepare_forum_post` | Preview a new discussion or reply, with attachments | write |
| `prepare_forum_post_change` | Preview editing or deleting your own forum post | write |
| `prepare_questionnaire` | Preview answers to a questionnaire (submit or save as draft) | write |
| `prepare_message` | Preview a Moodle message | write |
| `prepare_mail_send` | Preview a new mail from your Waseda address | write |
| `prepare_mail_reply` | Preview a reply (or reply all) to a mail | write |
| `prepare_completion` | Preview marking an activity done / not done | write |
| `prepare_forum_subscription` | Preview subscribing to / unsubscribing from a forum | write |
| `prepare_mark_read` | Preview marking notifications, a conversation or a forum discussion as read | write |
| `prepare_calendar_event` | Preview creating, editing or deleting a personal Moodle calendar event | write |
| `confirm_action` | Execute a prepared action | write |
| `cancel_action` | Discard a prepared action | write |

Prompts: `daily_briefing` (optional date), `weekly_plan`, `exam_prep` (course). Resources: `moodle://course/{course_id}`
and `moodle://syllabus/{course_id}`. Prepared actions expire after 30 minutes. Times
are shown in JST. The server never takes quizzes.

## Security and privacy

- No Moodle password is ever requested. The Moodle session cookie, its session key and the app token (if any) are encrypted at rest (AES-256-GCM with the operator's `MASTER_KEY`) and sent only to Moodle.
- A session gives the same access as being signed in to Moodle. The hosted server keeps it alive with a light request about once an hour (and renews the app token while the app service is on). Signing out of Moodle ends it.
- The browser extension reads only the `MoodleSession` cookie of `wsdmoodle.waseda.jp` and sends it only to the service you configure.
- File contents are streamed, not stored. Download and upload links are HMAC-signed and expire in 15 and 30 minutes.
- Waseda mail (optional): the server keeps the Google authorization (encrypted), your address, Google account id, granted permissions and connection times. Mail in your mailbox passes through to your AI client and is never stored; a mail you prepare (sent or not) is kept with its action for 90 days. Attachments up to 5 MB download through signed links; larger ones open in Gmail. Reading mail never marks it read.
- API keys are stored as hashes. OAuth access tokens last 12 hours, refresh tokens 90 days.
- Deleting your account under **Settings → Account** removes all of your data on the server.

Details: [docs/privacy.md](docs/privacy.md).

## Self-hosting

The hosted variant fits the Cloudflare Workers Free plan (Worker + D1 + KV + static assets).
See [docs/self-hosting.md](docs/self-hosting.md).

## Development

| Command | Purpose |
|---|---|
| `pnpm dev` | `wrangler dev` (console via `pnpm --filter waseda-moodle-mcp-web dev`) |
| `pnpm test` | Vitest (core, worker, node, extension) |
| `pnpm --filter waseda-moodle-mcp-web test` | Console tests |
| `pnpm typecheck` | TypeScript, root and `web/` |
| `pnpm lint` / `pnpm lint:fix` | Biome |
| `pnpm dup` / `pnpm dead` | jscpd duplication / knip dead code |
| `pnpm quality` | lint + dup + dead + typecheck (tests run separately) |
| `pnpm build:stdio` | Bundle the stdio server |

Layout: `src/core` (runtime-agnostic services, Moodle client, MCP tools), `src/worker`
(Cloudflare entry, OAuth, API, D1 store, cron), `src/node` (stdio CLI), `web` (React console),
`extension` (MV3 connector, no build step), `migrations` (D1 SQL), `tests`.

## License

[MIT](LICENSE).

## Disclaimer

This is an unofficial project and is not affiliated with or endorsed by Waseda University.
It acts on Moodle with your own sign-in. This server never signs you out of Moodle, and never revokes or
resets the Moodle app token (the same one the official Moodle mobile app uses). When Moodle ends the
connection, you are asked to reconnect unless the extension has already done it.
