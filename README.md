# Facebook Search Helper

Chrome extension that adds **Show photo profiles** buttons to Facebook people search results and opens a side panel with that person's profile photo history (current and past photos).

Useful when you try to find a friend by profile photos, check their past profile photos without opening multiple pages — open several profiles in extension side-panel tabs and browse their photo grids without leaving the search page.

## Features

- **One-click from search** — injects a button on each people-search result row
- **Multi-tab side panel** — each profile opens in its own tab; switch or close tabs independently
- **Auto-pagination** — fetches multiple album pages automatically (no manual "load more")
- **Incremental loading** — photos appear as they are resolved, with staged progress
- **Debug panel** — optional collapsible log for troubleshooting (off by default)

## Requirements

- Google Chrome 114+ (Manifest V3, Side Panel API)
- Logged-in Facebook account with permission to view the target profile's photos

## Install

### From source (development)

1. Clone this repository
2. Open `chrome://extensions`
3. Enable **Developer mode**
4. Click **Load unpacked** and select this folder
5. After code changes, click **Reload** on the extension card

### Production build

```bash
npm install
npm run build
```

This writes an obfuscated extension to `dist/` and a zip to `release/facebook-search-helper-v<version>.zip`. Load `dist/` unpacked or distribute the zip.

## How to use

1. Log in to Facebook in Chrome
2. Go to people search, e.g. `https://www.facebook.com/search/people?q=jason`
3. Click **Show photo profiles** next to a result (or open the side panel from the toolbar first)
4. Browse the photo grid; click a photo to enlarge; use **↗** to open the album in a new tab
5. Open more profiles — each gets a new side-panel tab

## How it works (technical overview)

Facebook does not expose a public API for "all profile pictures" on arbitrary accounts. This extension works **inside your logged-in browser session** and use the same HTML and GraphQL requests the website uses.

```
People search page                Side panel
      │                                │
      ▼                                ▼
 search-inject.js  ──message──►  service-worker.js
 (content script)                    │
                                    ├── fetch /photos_albums HTML
                                    ├── parse album + pagination hints
                                    ├── GraphQL pagination (album-pagination.js)
                                    ├── hidden-tab fallback (tab-album-pagination.js)
                                    └── stream photos ──► sidepanel.js (grid UI)
```

### Resolution pipeline

1. **Album discovery** — Fetches the profile's `/photos_albums` (and `/photos`) page HTML and extracts the profile-pictures album URL (`media/set/?set=a.…&type=3`).
2. **Embedded photos** — Parses the first batch of photos already embedded in the HTML.
3. **GraphQL pagination** — Uses doc IDs and cursors found in page HTML to call Facebook's internal GraphQL endpoints and walk pages until exhausted (up to configured limits).
4. **Hidden-tab pagination** — When server-side fetch lacks page context, opens a background tab, injects a pagination script, and replays/captures GraphQL from the live page.
5. **Grid display** — Parsed photo URLs are shown in a custom 2-column grid; iframe fallback is used only when parsing fails.

### Architecture

| Part | Role |
|------|------|
| `content/search-inject.js` | Adds buttons to search result cards |
| `background/service-worker.js` | Orchestrates concurrent profile jobs, session restore |
| `lib/profile-resolver.js` | Album URL resolution and pagination strategy |
| `lib/album-pagination.js` | GraphQL pagination from fetched HTML |
| `lib/tab-album-pagination.js` | Background-tab pagination |
| `sidepanel/` | Multi-tab UI, photo grid, lightbox |

Session state (open tabs, photos loaded so far) is kept in `chrome.storage.session` so the panel can restore after reload.

## Development

```bash
npm test          # run unit tests
npm run build     # obfuscate + zip for release
```

## Troubleshooting

**No buttons on search results**

- Hard-refresh the search page (Ctrl+Shift+R)
- Confirm the URL is a people search (`/search/people?…`)
- Scroll to load more results

**Side panel loading forever**

- Expand **Debug info** at the bottom of the panel
- Confirm you are logged into Facebook and can view the profile's photos manually
- Try **Open in new tab** (↗) once an album URL appears in debug output

## Contributing

Contributions are welcome — bug reports, fixes, and improvements.

1. Fork the repository
2. Create a branch for your change
3. Run `npm test` before opening a pull request
4. Describe what you changed and how you tested it

If you are adding behavior that touches Facebook's private HTML/GraphQL surface, note that selectors and doc IDs can break when Facebook updates their frontend. Prefer resilient parsing and include debug steps that help future maintainers.

## License

[MIT](LICENSE) — see [LICENSE](LICENSE) for details.

## Author

[BlackCatz94](https://github.com/BlackCatz94) · [Repository](https://github.com/BlackCatz94/facebook-search)

## Disclaimer

This project is not affiliated with, endorsed by, or sponsored by Meta/Facebook. Use it only on profiles you are permitted to view, and respect Facebook's Terms of Service and applicable privacy laws. The authors are not responsible for misuse.
