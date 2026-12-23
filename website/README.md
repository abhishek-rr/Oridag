# Oridag website

A static website and illustrative browser demo. It is independent of the Electron app and has no build dependencies beyond Node. The demo mirrors the desktop UI at main f64fdf2 using sample workflows and never calls an agent or the daemon. It previews run and workflow inspectors, Inbox approval, and appearance settings.

## Build and preview

From the repository root:

    node website/build.mjs
    python3 -m http.server 8765 --bind 127.0.0.1 --directory website/dist

Open http://127.0.0.1:8765/. The default canonical URL is https://oridag.com/. The domain is registered but this site remains unpublished pending review. To override the canonical URL, rebuild:

    SITE_URL=https://your-domain.example/ node website/build.mjs

Use the same canonical HTTPS URL for the sitemap and public links. CSS tokens in theme.css can be changed independently. content.mjs contains the page content. demo.js contains the demo states and theme switch. No dependency or code change to the desktop app.

## Publish when ready

Review the site first. Enable Pages in the Oridag repository only, using GitHub Actions as the source. The pages-workflow.yml.example file is a draft workflow: review it, set the canonical SITE_URL, then copy it to .github/workflows/website.yml only after approval. It has a manual trigger, so there is no deployment on ordinary commits. Do not change the separate personal site or DNS until the hostname is chosen.

Before launching:
- Confirm current setup commands and available releases on GitHub.
- Run the example YAML in an isolated disposable workspace with a signed-in harness. The preview is illustrative, not a recorded run.
- Review descriptions, content and logo before making public claims.
- Verify canonical URLs, sitemap and deep links at the actual public URL; submit sitemap to Search Console.
- Keep release notes synchronized with actual GitHub releases. The changelog references public commits, not release versions.

## Verify

After building, run the browser test with the repository's Playwright dependency and an installed Chromium browser:

    CHROME_PATH='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' node website/verify.mjs

It checks all pages and internal links on a GitHub project-style subpath, responsive layout, theme persistence, run and workflow inspector navigation, Inbox approve/request changes, success and missing-output flows, and reset. Use your installed Chromium path on Linux, or omit CHROME_PATH if Playwright's Chromium is installed.
