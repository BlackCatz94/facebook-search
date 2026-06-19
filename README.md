# Facebook Search Helper

Chrome extension that adds **Show photo profiles** buttons to Facebook people search results and opens a side panel with that person's profile photo history (current and past photos).

## Install (development)

1. Open `chrome://extensions`
2. Enable **Developer mode**
3. Click **Load unpacked**
4. Select this folder: `facebook-search`
5. After code changes, click **Reload** on the extension card

## How to use

### 1. Open the side panel (optional)

On a Facebook **people search** page, click the extension icon in the toolbar. The side panel opens with instructions.

You can also open it from Chrome’s side panel button (square icon on the right of the toolbar) and pick **Facebook Search Helper**.

### 2. Use the buttons on search results

1. Log in to Facebook in Chrome
2. Go to people search, e.g. `https://www.facebook.com/search/people?q=jason`
3. Wait for results to load — each person row should get a **Show photo profiles** button (left of Add Friend)
4. Click **Show photo profiles** on someone to load their photo history in the side panel

### 3. Compare photos

- The side panel shows a grid of current and past profile photos
- Click a photo to enlarge it
- Use **↗** in the header to open the full album in a new tab

## Troubleshooting

**Extension icon does nothing**

- Reload the extension at `chrome://extensions`
- Make sure you are on a people search URL (`/search/people?...`)
- Click the extension icon again — the side panel should open with instructions

**No “Show photo profiles” buttons**

- Hard refresh the search page (Ctrl+Shift+R)
- Scroll down so more results load
- In DevTools console, check: `document.documentElement.dataset.fbSearchHelperLoaded` should be `"1"`
- If it is `"1"` but still no buttons, Facebook may have changed the page layout — report the issue

**Side panel empty or loading forever**

- Confirm you are logged into Facebook
- Expand **Debug info** at the bottom of the side panel and check:
  - `profileUrl` should be the target person (e.g. `facebook.com/jason.hill.504509`)
  - `albumsPageUrl` should be that profile's `/photos_albums` page
  - `chosenAlbumUrl` should look like `media/set/?set=a.XXXXXXXX&type=3`
- Try **Open in new tab** — it opens the resolved album URL shown in debug

## How it works

| Priority | Mode |
|---|---|
| 1 | Custom 2-column photo grid + lightbox (primary) |
| 2 | Full Facebook album page in side panel iframe |
| 3 | Open album in a new tab |

## Requirements

- Google Chrome 114+
- Logged-in Facebook account with permission to view the target profile's photos
