# Deployment guide

Midnight Board Ultimate 2.1.2 is a static site: `index.html`, `assets/`, `data/`,
`tests/` and `licenses/`. There is no build step, no bundler, no server-side
code and no environment variables. Upload the folder as it is.

Requirements for every host:

- Serve over HTTP or HTTPS, never `file://` (ES modules and `application/wasm`).
- Serve `.wasm` as `application/wasm`, `.js` as `text/javascript` (Apache and
  nginx defaults are fine; the XAMPP note below covers older setups).
- Keep the directory layout: all paths are relative, so the app also works from
  a subdirectory.

The engine runs inside the visitor's browser. Nothing is sent to a server unless
the optional remote tablebase is enabled in Settings; no API key is needed.

## XAMPP / Apache on Windows 7

1. Copy the whole folder to `C:\xampp\htdocs\midnight-board\`.
2. Start Apache and open `http://localhost/midnight-board/`.
3. If the engine fails to start with a MIME error, add to `httpd.conf` (or a
   `.htaccess` in the app folder):

   ```apache
   AddType application/wasm .wasm
   AddType text/javascript .js
   ```

4. Windows 7 browsers: use a current Firefox ESR or Chrome build. The app needs
   WebAssembly, Web Workers and ES modules. Chrome 109 (the last build for
   Windows 7) is supported: no stylesheet uses `color-mix()`, `:has()` or CSS
   nesting, and the two colour blends fall back to fixed token values there
   (`--chrome-bg`, `--gold-wash`) while newer browsers use the mixed colour.
   Internet Explorer and old Chromium versions are not supported.

## GitHub Pages

1. Push the folder contents to the repository (or to `docs/`).
2. Settings → Pages → deploy from branch, root (or `/docs`).
3. Open `https://USERNAME.github.io/REPO/`. Relative paths work from a project
   subpath, so no base-path configuration is required.
4. No `.nojekyll` is needed: the project has no underscore-prefixed folders.

## Netlify / Cloudflare Pages / any static host

- Netlify: drag the folder onto the dashboard, or publish directory `.` with an
  empty build command.
- Cloudflare Pages: upload directly, framework preset "None", build command
  empty, output directory `/`.
- No SPA rewrite rules are needed: navigation is in-page, not by URL path.

## Blogger embedding

Blogger strips `<script>` from posts, so embed the app in an iframe that points
at the deployed copy of the site:

```html
<iframe
  src="https://YOUR-HOST.example/midnight-board/"
  title="Midnight Board"
  style="width:100%;height:80vh;border:0"
  loading="lazy"></iframe>
```

Notes:

- Host the app on HTTPS (GitHub Pages, Netlify, Cloudflare) so the iframe is not
  blocked as mixed content on an HTTPS blog.
- Do not add `sandbox` restrictions unless you include both `allow-scripts` and
  `allow-same-origin`; the engine needs workers and WebAssembly, and storage
  needs the origin.
- The iframe keeps the app's own origin, so local storage (settings, saved
  positions, puzzle stats) belongs to the app host, not to the blog.

## Offline use and caching

The app is installable only as a plain page: there is no service worker and no
manifest in 2.1.1, so it needs a network request on first load. All analysis after
that runs locally. To use it offline, serve it from a local static server or add
your own service worker; nothing in the app depends on a remote call.

## Checks after deploying

1. Open the site, wait for the engine badge to read "ready".
2. Play a move and press analyse: lines should appear.
3. Open `tests/index.html` on the deployed host: the suite should end with
   `RESULT: PASS`. If it fails only for datasets, check that `data/` was uploaded
   and that the server answers `200` for `data/puzzles/puzzles.json`.
4. Run `node tools/verify-licenses.mjs` from the project root before packaging:
   it fails when a declared license file is missing, empty, or referenced by
   nothing. The suite checks the same files over HTTP, so a host that blocks
   `licenses/` will also fail the license test.
