# Oridag website

A static website and illustrative browser demo. It is independent of the Electron app and has no build dependencies beyond Node. The demo mirrors the desktop UI at main f64fdf2 using sample workflows and never calls an agent or the daemon. It previews run and workflow inspectors, Inbox approval, and appearance settings.

## Build and preview

From the repository root:

    node website/build.mjs
    python3 -m http.server 8765 --bind 127.0.0.1 --directory website/dist

Open http://127.0.0.1:8765/. The default canonical URL is https://oridag.com/. The production site uses GitHub Pages with the registered custom domain oridag.com. To override the canonical URL, rebuild:

    SITE_URL=https://your-domain.example/ node website/build.mjs

Use the same canonical HTTPS URL for the sitemap and public links. CSS tokens in theme.css can be changed independently. content.mjs contains the page content. demo.js contains the demo states and theme switch. No dependency or code change to the desktop app.

## Publish

The Oridag repository uses GitHub Actions to publish the static site to GitHub Pages. Run the **Publish website** workflow from the main branch (Actions → Publish website → Run workflow). The workflow is manual, so ordinary application commits do not deploy the website.

Before each deployment:

- Check current setup commands, supported harness capabilities, and actual releases against the repository.
- Validate the example workflow. The browser demo uses illustrative data, not a live agent run.
- Build and verify the website as described below.
- Confirm the deployed canonical URLs, sitemap, and deep links at https://oridag.com/.
- Keep release notes synchronized with official releases. The changelog references public commits, not release versions.

The custom domain is set in the Oridag repository’s Pages settings, not a CNAME file. Do not change unrelated Pages sites or DNS records.

## Verify

After building, run the browser test with the repository's Playwright dependency and an installed Chromium browser:

    CHROME_PATH='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' node website/verify.mjs

It checks all pages and internal links on a GitHub project-style subpath, responsive layout, theme persistence, run and workflow inspector navigation, Inbox approve/request changes, success and missing-output flows, and reset. Use your installed Chromium path on Linux, or omit CHROME_PATH if Playwright's Chromium is installed.
