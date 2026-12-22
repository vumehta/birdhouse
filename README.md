# Birdhouse

An extension for Helium, Brave and other Chromium browsers that turns x.com into a multi-column deck, styled after TweetDeck as it was before 2022.

By default, each column runs X’s own page frame under your login (with off-screen resting, paused occluded frames, downscaled media, and automatic Compose cleanup). You can also switch to a lightweight native GraphQL mode in **Settings** for much lower memory use. Birdhouse doesn't need X Premium and doesn't send anything anywhere. Your columns and settings are stored in your browser.

## Install

It works in Chrome, Helium, Brave, Edge and other Chromium browsers, version 120 or later.

1. Download [birdhouse.zip](https://github.com/vumehta/birdhouse/releases/latest/download/birdhouse.zip) and unzip it somewhere it can stay. The browser runs the extension from that folder.
2. Go to `chrome://extensions`.
3. Turn on **Developer mode** (top right). Leave it on afterwards, because recent Chromium versions disable extensions installed this way when it is off.
4. Click **Load unpacked** and choose the unzipped `birdhouse` folder, the one with `manifest.json` in it.
5. Sign in to x.com as usual, then open x.com. The deck appears in place of Home.

## Update

Birdhouse doesn't update itself. New versions are on the [releases page](https://github.com/vumehta/birdhouse/releases).

1. Download the new `birdhouse.zip` and unzip it over your existing `birdhouse` folder, replacing the files. Keep the same folder: loading it from a new place starts you off with the default columns.
2. Click the reload arrow on the Birdhouse card in `chrome://extensions`, then reload x.com.

## Use

- **Columns:** Home, User, Notifications, Search, List, Mentions, Messages, Trending, Likes and Bookmarks. Add one with **Add column** in the sidebar.
- **Move a column:** drag it by the handle at the left of its header, or use the arrows in its options.
- **Column options:** the sliders icon in the header. You can hide Retweets, show only Tweets with photos or video, hide Tweets containing certain words, change the media size, refresh, or remove the column.
- **Refresh or go to the top:** click the column's title.
- **Open a Tweet, profile or link to X:** it opens inside the same column, with a Back button.
- **Regular X:** the last item in the sidebar opens the normal site in a new tab.

### Keyboard shortcuts

| Key | Action |
| --- | --- |
| `N` | New Tweet |
| `S` | Search |
| `A` | Add column |
| `1`–`9`, `0` | Go to that column, or the last one |
| `←` `→` | Previous or next column |
| `J` `K` | Next or previous Tweet |
| `Enter` | Open the selected Tweet |
| `L` `T` `R` | Like, Retweet or reply to the selected Tweet |
| `Esc` | Close a Tweet or the composer |
| `?` | Show the list |

## Settings

Theme, column width, font size, streaming of new Tweets, and video autoplay are in **Settings**. So are these, which are on by default:

- Hide ads
- Hide view counts
- Hide paid blue ticks (business and government marks stay)
- Say Tweet and Retweet
- Use X’s own frames (higher RAM, no direct API calls)
- Open the deck whenever I go to x.com

If you turn the last one off, open the deck with the toolbar icon.

## Good to know

- **Memory:** by default Birdhouse runs X’s own frames (using ~60–90 MB per visible column, with off-screen columns rested automatically, occluded frames paused, media downscaled, and closed empty Compose frames freed). Turning off **Use X’s own frames** in Settings switches timelines to native rendering (~15–25 MB JS heap total).
- **One account:** the deck uses whichever account is signed in to x.com.
- **Following order:** Home defaults to Following sorted newest first, and can be switched to Popular or For you in the Home column's options.
- **Updates:** each column looks for new Tweets about every 30 seconds (with slight jitter), and searches about every 36, because X allows fewer requests for those. With several columns of the same kind, each one looks less often. Trending, Likes and Bookmarks look every two minutes. A column waits while you are scrolled down, moving the mouse over it, selecting text or playing a video with sound. Nothing updates while the tab is in the background; it catches up when you return.
- **When X changes its site:** in native mode Birdhouse automatically discovers updated query definitions from X's own web bundle and falls back to restyled X frames if a feed ever fails. Most of the code that depends on X's page or data structure is in `content/api.js`, `content/frame.js` and `content/frame.css`.

## Turn it off

Use the switch on the Birdhouse card in `chrome://extensions`, or click **Remove** there. X goes back to normal immediately.
