import { mkdir, writeFile, copyFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { pages, repo, workflowYaml } from './content.mjs';

const root = dirname(fileURLToPath(import.meta.url));
const output = join(root, 'dist');
// Set SITE_URL to the verified GitHub Pages URL or custom domain before launch.
const site = new URL(process.env.SITE_URL || 'https://oridag.com/');
if (site.protocol !== 'https:' || site.search || site.hash) throw new Error('SITE_URL must be canonical HTTPS without query or fragment.');
if (!site.pathname.endsWith('/')) site.pathname += '/';
const canonical = path => new URL(path, site).href;
const escape = value => value.replaceAll('&','&amp;').replaceAll('"','&quot;').replaceAll('<','&lt;').replaceAll('>','&gt;');
const nav = [['Software factories','software-factories/'],['Docs','docs/'],['Release notes','release-notes/'],['Changelog','changelog/'],['Blog','blog/']];

function pageHtml(page) {
  const prefix = '../'.repeat(page.path.split('/').filter(Boolean).length) || './';
  const url = path => prefix + path;
  const links = nav.map(([name,path]) => '<a href="' + url(path) + '"' + (page.path === path ? ' aria-current="page"' : '') + '>' + name + '</a>').join('');
  const brand = '<a class="brand" href="' + url('') + '"><img src="' + url('assets/oridag.svg') + '" alt="">Oridag</a>';
  const jsonLd = page.home ? '<script type="application/ld+json">' + JSON.stringify({'@context':'https://schema.org','@graph':[{'@type':'WebSite',name:'Oridag',url:site.href},{'@type':'SoftwareApplication',name:'Oridag',url:site.href,applicationCategory:'DeveloperApplication',operatingSystem:'macOS, Linux',description:page.description,license:repo+'/blob/main/LICENSE'}]}) + '</script>' : '';
  const body = page.body.replaceAll('@/',prefix);
  return [
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">',
    '<title>' + escape(page.title) + '</title><meta name="description" content="' + escape(page.description) + '">',
    '<link rel="canonical" href="' + escape(canonical(page.path)) + '"><meta property="og:type" content="website"><meta property="og:title" content="' + escape(page.title) + '"><meta property="og:description" content="' + escape(page.description) + '"><meta property="og:url" content="' + escape(canonical(page.path)) + '"><meta property="og:image" content="' + escape(canonical('assets/social-preview.png')) + '">',
    '<link rel="icon" href="' + url('favicon.png') + '" type="image/png" sizes="96x96"><link rel="stylesheet" href="' + url('assets/theme.css') + '">' + jsonLd + '</head><body>',
    '<header><div class="shell topbar">' + brand + '<nav aria-label="Main navigation">' + links + '<a class="nav-github" href="' + repo + '">GitHub ↗</a></nav><div class="theme-toggle" role="group" aria-label="Color theme"><button type="button" data-site-theme="light" aria-label="Light theme" title="Light theme" aria-pressed="false"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8ZM12 3v2m0 14v2m-9-9h2m14 0h2M5.6 5.6 7 7m10 10 1.4 1.4m0-12.8L17 7M7 17l-1.4 1.4"/></svg></button><button type="button" data-site-theme="dark" aria-label="Dark theme" title="Dark theme" aria-pressed="false"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 14.6A8.2 8.2 0 0 1 9.4 4a8.3 8.3 0 1 0 10.6 10.6Z"/></svg></button></div></div></header>',
    '<main class="shell">' + (page.home ? body : '<article class="article"><h1>' + escape(page.heading) + '</h1>' + body + '</article>') + '</main>',
    '<footer><div class="shell footer-inner"><span>Oridag · Apache 2.0 · Open source</span><div class="footer-links">' + links + '<a href="' + repo + '">GitHub</a><a href="' + repo + '/issues">Feedback</a></div></div></footer>',
    '<script src="' + url('assets/demo.js') + '" defer></script></body></html>'
  ].join('\n');
}
await mkdir(join(output,'assets'),{recursive:true});
for (const [from,to] of [['theme.css','theme.css'],['demo.js','demo.js'],['../docs/assets/brand/oridag-color.svg','oridag.svg'],['../docs/assets/brand/social-preview.png','social-preview.png']]) await copyFile(join(root,from),join(output,'assets',to));
await copyFile(join(root,'../docs/assets/brand/favicon.png'),join(output,'favicon.png'));
await writeFile(join(output,'assets','checklist-review.yaml'),workflowYaml);
for (const page of pages) {
  const directory = join(output,page.path);
  await mkdir(directory,{recursive:true});
  await writeFile(join(directory,'index.html'),pageHtml(page));
}
await writeFile(join(output,'sitemap.xml'),'<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'+pages.map(page => '  <url><loc>'+escape(canonical(page.path))+'</loc></url>').join('\n')+'\n</urlset>\n');
// robots.txt applies at the host root. A GitHub project URL has its own sitemap.
await writeFile(join(output,'robots.txt'),'User-agent: *\nAllow: /\nSitemap: '+canonical('sitemap.xml')+'\n');
await writeFile(join(output,'.nojekyll'),'');
console.log('Built '+pages.length+' static pages in '+output);
