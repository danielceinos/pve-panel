---
title: Versions, releases and updates
sidebar_position: 3
---

The admin interface shows the running version in the top bar (a dot means a newer
release exists) and details under **About**: version, commit, build date, uptime,
update status and how to update. Signed-in customers see the version number in
the sidebar and on their Account page (nothing else, and not on the sign-in page);
`SHOW_VERSION_TO_CUSTOMERS=false` hides it from them.

## Updating the panel

Back up the database first: `npm run db:backup`, with Docker
`docker compose exec panel npm run db:backup`. Then, in the folder of the panel:

| Installation | Update |
|---|---|
| Docker Compose | `git pull && docker compose up -d --build` |
| Without Docker | `git pull && npm ci`, then restart the panel |
| [Your own image](../installation/prebuilt-image.md) | `docker compose pull && docker compose up -d`, or redeploy the stack or project |

### Coming from the original project

A folder cloned from the original project gets that project's updates, without file uploads.
To change to this version:

1. Check that every node runs Proxmox VE 9.2.33 or newer.
2. Before `git pull`, point the folder to this repository, once:
   `git remote set-url origin https://github.com/danielceinos/pve-panel.git`. If Git complains
   about changes to `package.json` or `package-lock.json`, undo them with
   `git restore package.json package-lock.json`.
3. Update as above. If the panel doesn't start, its log names the setting to change in `.env`.
4. Verify every assignment under **Servers**; until then, customers don't see their servers.
   See [Servers and customers](servers-and-customers.md).

Verified servers count as assigned by you, also those that customers created themselves:
customers can then no longer resize, reinstall or delete them. This can't be undone.

## Publishing versions

The version comes from the **Git tag** and is stamped into the image by the
workflow, so there's nothing to edit by hand:

- **Release:** from the project folder, with everything committed:
  ```powershell
  npm version patch      # 1.0.0 -> 1.0.1  (fixes)
  npm version minor      # 1.0.1 -> 1.1.0  (new features)
  npm version major      # 1.1.0 -> 2.0.0  (breaking changes)
  git push --follow-tags
  ```
  `npm version` raises the version in `package.json`, commits that and creates
  the tag `v1.0.1`. The push starts the workflow: it builds the image as `1.0.1`
  (plus `1.0`, `1` and `latest`) and creates a **GitHub Release** with release notes
  generated from the commits. The workflow refuses a tag that doesn't match
  `package.json`, so the two can't drift apart.
- **Everyday pushes** to `main` without a tag build a development version, e.g.
  `1.0.1-dev.a1b2c3d`, published as `edge` (shown as "Development build" in About).
  They never replace `latest`, which always points to the newest release.
- **First release:** `package.json` starts at `1.0.0`; publish it once with
  `git tag -a v1.0.0 -m "v1.0.0"` and `git push --follow-tags`. From then on use
  `npm version`.
- **Update check:** About asks GitHub for the latest release (cached 6 hours,
  "Check for updates now" forces it) of the repository in `package.json`. It needs outbound access to
  `api.github.com`; for a private repository it can't see releases.
  `UPDATE_CHECK=false` turns it off.
- **Which image to run:** `latest` is the newest release. `1.0` follows only `1.0.x`
  fixes, `1.0.0` is fully pinned, and `edge` is the newest development build from
  `main` (for testing). Releasing an *older* line later (e.g. `1.3.1` after `1.4.0`)
  would also move `latest`; pin a version if you maintain several lines.
