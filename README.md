# BUDOSTACK website

GitHub Pages serves this static site at [www.budostack.com](https://www.budostack.com/). `index.html` is the About homepage. `applications.html` is the Applications tab. `games/index.html` is the Games tab. `news.html` is the News tab and renders `news.md`.

Preview from the website repository with `python3 -m http.server 8000`, then open <http://localhost:8000/>.

## Page guidelines

- **Applications.** Publish one Commands bundle with one download button and click counter. Present the suite as a magazine-style feature built around a practical project, with a few captioned screenshots that illustrate the workflow. Avoid modem and smart-meter examples.
- **Games.** Give each title a short description above the download button and include representative screenshots. Keep the button, version, size, upload date, and click count together. Put controls and setup instructions in the game package.
- **News.** Add a dated, newest-first entry to `news.md` for every published application or game release, including updates to existing titles. Include the title, version, a brief summary of what changed, and a link to the relevant download entry. Commit the News entry with the release.
- **About.** Keep **BUDOSTACK** and **Ville Suoranta** bold in the opening paragraph. Italicize the closing paragraph and follow it with “Best Regards” and “Ville” on two lines.

## Release the COMMANDS bundle

1. Update the app versions in `COMMANDS/BUILD/BIN/VERSIONS.TXT` as needed, then test and merge the DOS build into COMMANDS `main`. Package from that exact commit.
2. Run the bundle packager from a branch of this website repository.

   ```sh
   python3 tools/release.py ../COMMANDS --ref origin/main
   ```

   It packages `INSTALL.BAT`, `START.BAT`, and the complete `BIN/` tree to `releases/commands.zip`, updates the size on the Applications page, and records the COMMANDS commit in the ZIP comment.
3. Extract and test the bundle in an MS-DOS emulator, including the installer. Refresh any affected screenshots. Keep the bundle’s `data-release="commands"` ID stable.
4. Add a News entry linking to `applications.html#commands`. Merge the website changes to `main`, then verify the live download and click counter. The upload workflow archives the bundle with its content hash.

## Release a GAMES title

1. Build and test from the intended GAMES release commit, then run its packager with `python3 tools/package_game.py DUNGEON --output /tmp/games-release`.
2. Copy the versioned ZIP to `releases/`. Keep earlier versions available. Update the game’s download link, version, and size in `games/index.html`. Set `data-asset` to the ZIP stem, a hyphen, the ZIP’s full SHA-256 (from `sha256sum`), and `.zip`. Keep the title’s `data-release` ID stable across versions. For a new title, add its ID to the counter service before publishing the game. Upload screenshots that represent the release and announce it in `news.md`.
3. Preview the Games page and test the download from a clean MS-DOS emulator setup. Merge the website changes to `main` and verify the live page and ZIP. The upload workflow adds the immutable ZIP to `budostack-packages` and the page shows its upload date once the asset is available.

## Download dates and click counts

The Games catalog shows the linked GitHub release asset’s upload date in Helsinki time.
Release ZIPs keep content-based filenames; older assets remain available.

The displayed counter measures trusted download-button activations (mouse, touch,
keyboard, and middle click), including repeated clicks. It does not measure unique
people or completed downloads. Page views and direct ZIP requests do not increment
it. JavaScript must be enabled; network failures or blocking can prevent recording.
Downloads proceed even when the counter service is unavailable.

`click-counters.mjs` posts one random event ID per activation to the BUDOSTACK
counter service. Retrying an event cannot double count. Counts use stable bundle and game
IDs (`data-release`), so replacing a ZIP does not reset them. New click counters
start at zero; historical GitHub download counts are not imported.

The counter service is maintained in the Sites source repository for project
`appgprj_6afc8ee34b8c81919e9693cb5e021091`, at
https://budostack-download-clicks.firmcheetah8.chatgpt.site.
Its D1 database stores only random click event IDs and catalog IDs. It has no
public reset endpoint. Do not change catalog IDs or replace the database when
publishing new packages. `GET /v1/clicks` is read-only; `POST /v1/clicks/{id}`
records an event from an allowed website origin.
