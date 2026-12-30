---
title: Prebuilt image and Portainer
sidebar_position: 3
---

This repository publishes no image, and the image of the original project belongs to
another version, without file uploads and the security fixes made here. Building the panel
on the server is the simplest way: see [Docker Compose](docker.md).

If you don't want to build on the server or NAS, let GitHub build the image in your own
repository and download it from the GitHub Container Registry (`ghcr.io`). The
workflow `.github/workflows/docker-publish.yml` builds for amd64 and arm64 on
every push to `main` and every release tag, and publishes the image with an SBOM
and signed build provenance. Pull requests only build (as a test).

1. **Fork the repository** on GitHub, then allow its workflows in the **Actions** tab:
   GitHub keeps them off in a new fork. `.gitignore` keeps `.env`, the database and
   `node_modules` out of the repository; no secrets go to GitHub, and none are in the image.
2. **Watch it build** in the **Actions** tab after your next push to `main`, or start the
   workflow *Docker image* there by hand (the first run takes a few minutes; the arm64 part
   is emulated). The image then appears under **Packages** as
   `ghcr.io/<your GitHub name>/pve-panel:edge`.
3. **Releases:** only a release creates the tag `latest`; see
   [Versions, releases and updates](../administration/updates.md) (`npm version`, then
   `git push --follow-tags`).
4. **Who may download it:**
   - *Public package:* anyone can pull it, no login needed on the NAS. Set it under
     the package's **Package settings, Change visibility**. The image contains
     code only, no configuration.
   - *Private package* (default for a private repository): log the NAS in once with
     a GitHub personal access token (classic) that only has `read:packages`:
     `sudo docker login ghcr.io -u <your GitHub name>` over SSH, token as password.
5. **On the server or NAS** you only need two files in one folder: 
   `deploy/docker-compose.yml` (saved there as `docker-compose.yml`) and your
   `.env` with, besides the usual settings, your image in `PANEL_IMAGE`, for example
   `ghcr.io/<your GitHub name>/pve-panel:latest`, or `:1.0.0` to pin a release. Then create
   the Docker Project there, or run `docker compose up -d`.
6. **Updating:** push changes (or a new tag), wait for the Actions run, then
   redeploy the project; `pull_policy: always` fetches the new image. With a
   pinned release, change the version at the end of `PANEL_IMAGE` first.

   The deployment Compose files publish the customer panel on `127.0.0.1:3000`
   only. For direct LAN access set `PANEL_BIND` to the host's LAN address (or
   `0.0.0.0` behind a firewall), or keep it loopback and use a private reverse
   proxy whose connecting address seen inside the container is listed in `TRUSTED_PROXIES` (see
   [HTTPS and reverse proxy](reverse-proxy.md)).

**With Portainer:** use `deploy/docker-compose.portainer.yml` instead (Stacks, Add
stack, Web editor) and enter your settings under **Environment variables**, or
load your `.env` there. Portainer uses those variables only to fill in `${...}`
in the compose file and saves them to `stack.env`; the Portainer version passes
that file into the container (`env_file: stack.env`). With `env_file: .env` the
container starts without your settings and stops with
"Missing required environment variable JWT_SECRET".

Optional: verify an image came from your workflow with
`gh attestation verify oci://ghcr.io/<your GitHub name>/pve-panel:latest --owner <your GitHub name>`.
Dependabot (`.github/dependabot.yml`) proposes weekly updates for npm packages,
the Node base image and the workflow's actions.
