# Janghun Kim’s CV

The English CV is at `/` and the Korean CV is at `/ko/`. The site uses paper-kit from web-style-studio. GitHub Pages serves the checked-in root output, including `_astro/` via `.nojekyll`.

## Build

Use Linux, Node.js 22.19 or newer, npm, Git and `flock`. Installing the pinned dependencies from a clean clone requires access to the npm registry.

```sh
npm ci --prefix kit --include=dev
node kit/site/build.mjs
```

Edit the paired CV and UI files in `kit/paper-kit/content/`, then rebuild and include the changes to `index.html`, `ko/index.html`, `_astro/` and `fonts/` together. The optional localized CV `headline` appears below the name and above the affiliation. The build validates a temporary export before updating the published files. On each run it moves the stale assets that the last commit holds out of the published folders. Before building, it clears only files that match the kit's font staging output or the previous build's staging manifest. If cleanup refuses an unexpected file, move it out of the staging directory or remove it by hand. If cleanup was interrupted, restore or remove the reported `.astro/clear-*` directory by hand.

The build replaces or removes a published file only when the file and its index entry match the last commit. If a file it would replace or remove has uncommitted changes, the build refuses and names the file. Output from an earlier build that you have not committed counts as such a change when the new build produces different bytes for that file. Commit that output, or restore those files from the last commit, before you rebuild. Restoring discards every uncommitted change to those files. Files that the earlier build added stay in place as untracked files until you delete them. The build leaves untracked regular files under `_astro/`, `ko/` and `fonts/` in place, and the build check reports them as `Extra:`. If the published folders hold a symlink, another entry that is neither a file nor a folder, or a `.git` entry, the build refuses before it changes anything and names the entry. The build also refuses and names the folder when it cannot list a folder that holds a file it would publish or a file that the last commit holds, because that folder could hide such an entry. It skips any other folder that it cannot list. If the build can list but not enter a folder that holds a file it would publish or remove, it stops with a permission error that names one of those files. The build never deletes a published file. Instead, it moves each file that it replaces or removes into a new `kit/paper-kit/.astro/replaced-*` directory that only your user account can open, and prints that directory. A program that still has an old file open writes to the moved file. These directories hold recovery data, and `git clean -X` deletes them. Delete them by hand when you no longer need them. If a file changes after the build checked it, the build stops and names the file and the path where it kept the file. It also puts the file back at its original path when that path is free. After every publish, the build reads the published files once more and stops if one of them differs from the new output. It does not report a save made after that read. If a stopped publish leaves a `kit/paper-kit/.astro/publish-*` directory, the next build refuses until you restore or remove that directory by hand, and the `replaced-*` directory with the same suffix holds the files it moved.

## Checks

```sh
node --test kit/site/tests/*.test.mjs
python3 -B -m unittest discover -s kit/site/tests -p 'test_*.py'
python3 -B kit/site/checks/content_diff.py
node kit/site/vendor.mjs check
node kit/site/vendor.mjs check --studio /path/to/web-style-studio
node kit/site/build.mjs --check
```

The content check uses the published page at `9b8d1a8` as its reference. The build check rebuilds and compares the generated file inventory and bytes. A clean clone can run the build check after installing dependencies. The vendor check always verifies local hashes and also checks the recorded commit against the studio repository when given `--studio`.

The browser and Lighthouse checks use loopback and need Chrome or Chromium. Set `CHROME` to override the executable found on `PATH`. Pass a new directory to each output flag.

```sh
node kit/site/tools/browser_check.mjs --shots /path/to/new-screenshots
node kit/site/tools/lighthouse.mjs --out /path/to/new-lighthouse-results
```

The browser run samples text contrast only at rest and with the skip link focused. It saves eight full-page screenshots and writes `shots.json` after checking them. Lighthouse measures each route three times per preset and records the raw scores and medians in `lighthouse.json`.

## Update paper-kit

Use a studio commit that includes the CV template changes and then rebuild the site.

```sh
node kit/site/vendor.mjs update --studio /path/to/web-style-studio --commit <sha>
node kit/site/vendor.mjs check --studio /path/to/web-style-studio
npm ci --prefix kit --include=dev
node kit/site/build.mjs
```

`kit/VENDOR.json` records the studio commit and SHA-256 of each vendored file. The update reads the files from that commit. Repeat the update with the same SHA after an interruption. The site owns the CV and UI content, the two route wrappers, the language entry script and `kit/site/` tools.

## Language and theme

A visit to `/?lang=ko` or to `/` with a saved Korean preference takes the visitor to `/ko/`. After an automatic redirect based on the saved preference, `/ko/` checks again for a newer saved choice. The Korean route takes precedence over the saved preference on a direct visit. An unmodified primary click on the language link saves the choice in `ws-lang` and navigates through `/` in the same tab, carrying the current theme query and fragment. The homepage applies the latest saved choice when it loads. New-tab opens follow the link's URL. The English link includes `?lang=en`, which keeps that tab in English even when another tab changes the saved choice. An English brand click carries the active language and theme query flags to the homepage. Automatic language redirects preserve the query and fragment. With JavaScript disabled, each route displays its own language.

The site migrates a saved light or dark choice from `ws-theme` when `paper-kit-theme` is unset. The template applies an explicit `?theme=` first and follows system theme changes when the visitor has no explicit or saved theme. Theme changes apply in the current tab.

Printing uses the light palette. When printing ends, the tab restores its own screen theme, including theme changes the tab applied during print preview. With JavaScript disabled, print uses the current page palette.

## Template differences

- The header brand links to the home route for its language. The header has a text-labelled theme button, a language link, and wrapping section links on small screens.
- The masthead separates the name and affiliation. Timeline entries place the title first and join the date and first detail line. The existing section IDs, `#main` skip target and `#section-nav` remain.
- Each route carries its localized title and description in the HTML and uses the published favicon.
- The footer keeps the copyright and shows the S-Core Dream notice in both languages. It links to the two local font licences. The web-style-classic attribution and Lato licence line have been removed.

The fonts are served locally from `fonts/`. Geist and Geist Mono are covered by the [SIL Open Font License](fonts/OFL-Geist.txt). The [S-Core Dream licence](fonts/LICENSE-S-Core-Dream.txt) and its [original notice](fonts/LICENSE-S-Core-Dream.png) are included with the Korean fonts.
