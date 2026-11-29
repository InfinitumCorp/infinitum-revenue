# Yandex Cloud: Infinitum product servers (Russia)

Created 2026-11-11 for the Infinitum product's Russia footprint.

## Where

- Cloud: `cloud-squall-481` (`b1ge7a8mfl3d020u4gho`)
- Folder: `default` (`b1g3bonfmtl53fs762er`)
- Billing: individual account, RUB, linked 2026-11-11 (4,000 ₽ starter grant)

## Servers

| Name | Zone | Platform | vCPU | RAM | Boot disk | OS |
|---|---|---|---|---|---|---|
| infinitum-product-1 | ru-central1-a | standard-v3 (Ice Lake), 100% | 2 | 4 GB | 10 GB network-ssd | Ubuntu 24.04 LTS |
| infinitum-product-2 | ru-central1-d | standard-v3 (Ice Lake), 100% | 2 | 4 GB | 10 GB network-ssd | Ubuntu 24.04 LTS |
| infinitum-product-3 | ru-central1-e | standard-v3 (Ice Lake), 100% | 2 | 4 GB | 10 GB network-ssd | Ubuntu 24.04 LTS |

- Each has a dynamic public IPv4 (NAT) on the zone's `default-ru-central1-*` subnet.
- Label: `product=infinitum`.
- Zone ru-central1-b is skipped on purpose (Yandex status warnings at creation time).
- Public IPs are not listed here because this repo is public. Get them with:
  `yc compute instance list --folder-id b1g3bonfmtl53fs762er`

## Access

- SSH key only, user `yc-user`. The key is `yandex_infinitum` (ed25519) on William's PC. The private key is never committed.
- Host shortcuts are in `~/.ssh/config` on that PC: `ssh infinitum-product-1` (and -2, -3).

## Firewall

All three servers use security group `infinitum-product-sg` (`enpcv3ntnffkgvkgv0a5`), attached 2026-11-11:

| Direction | Port | From / to | Why |
|---|---|---|---|
| in | 22/tcp | William's admin IP only (/32) | SSH |
| in | 80, 443/tcp | anywhere | web |
| in | ICMP | anywhere | ping |
| in | any | the same group | server-to-server |
| out | any | anywhere | updates, GitHub, registries |

Everything else inbound is dropped (verified from Cloud Shell). If the admin IP changes, SSH stops working: update the port-22 rule from the console or Cloud Shell, which do not need SSH.

## Cost (console calculator, VAT incl., per server per month)

| Item | ₽ |
|---|---|
| 2 vCPU | 1,785.60 |
| 4 GB RAM | 950.40 |
| 10 GB SSD | ~143 |
| Public IP | 189.73 |
| **Per server** | **~3,069** |
| **3 servers** | **~9,207** |

## Quotas hit at creation (new-account defaults, per zone)

- network-ssd: 10 GB, network-hdd: 20 GB, vCPU: 2, RAM: 16 GB, instances: 12 per cloud.
- That is why the boot disks are 10 GB and there is one server per zone.
- To grow disks or add a second server in a zone, request an increase on the console's Quotas page first.

## scalvs-ru (moved to russia-web 2026-11-11)

- Served by `russia-web` over HTTPS (see below). It ran on infinitum-product-1/2/3 from 2026-11-11 until it moved the same day.
- Retired from product-1/2/3 on 2026-11-11: runner services removed, runners `yandex-ru-1/2/3` deregistered (only `russia-web` remains), the `runner` user, nginx and `/var/www` removed.

## Fabric Russia (`fabric-russia`, since 2026-11-11)

Dedicated server for Fabric's Russia homeserver. Fabric's existing Cloudflare setup stays as it is; this is an additional Russia deployment, not a move.

- VM `fabric-russia` (created as `infinitum-fabric-ru`, renamed 2026-11-11), zone ru-central1-d, 2 vCPU, 4 GB RAM, 20 GB SSD, Ubuntu 24.04, same `infinitum-product-sg` firewall. SSH: `ssh fabric-russia`.
- Quota raised 2026-11-11 (approved instantly): 6 vCPU and 50 GB SSD per zone in a/d/e. Zone b is closed to new VMs; zone f has a 0-disk quota (an unused `default-ru-central1-f` subnet exists).
- A first copy ran on infinitum-product-1 while the quota was blocked. Deleted 2026-11-11 (containers, network, `/opt/fabric` and the Synapse/Postgres images); product-1 went from 4.6 GB to 3.5 GB used and still serves scalvs-ru.

Setup on fabric-russia:

- `/opt/fabric`: Docker Compose with `matrixdotorg/synapse:v1.164.2` and `postgres:16`, matching InfinitumCorp/fabric `server/docker-compose.yml`.
- `server_name: ru.infinitumfabric.app` (permanent: it becomes part of every user ID).
- Closed registration (no token → 403), federation listener removed (→ 404), empty `federation_domain_whitelist` and `trusted_key_servers`.
- Synapse listens on `127.0.0.1:8008` only. It is not reachable from the internet until nginx + TLS on a real hostname are added.
- DB password lives only in `/opt/fabric/.env` on the server (mode 600).

Public access (since 2026-11-11):

- Static IP 81.26.185.34 (Yandex address `fl8u8jbn8a1vp9hpmjdt`, made static).
- Cloudflare DNS: `A ru.infinitumfabric.app → 81.26.185.34`, DNS only (not proxied), TTL 300. Record id `c455c1d5f5bf0fad34f8b222e57c9f90` in zone infinitumfabric.app.
- nginx + Let's Encrypt (certbot webroot, registered without an email; auto-renews via `certbot.timer` with an nginx reload hook). Cert valid to 2027-02-09.
- `https://ru.infinitumfabric.app`: `/.well-known/matrix/client` returns the base URL; only `/_matrix/client` and `/_synapse/client` reach Synapse. `/_synapse/admin`, federation and everything else return 404. HTTP redirects to HTTPS.
- Checked from outside: client versions 200, registration without a token 403, admin 404, federation 404.

## Conjure Russia (`conjure-russia`, since 2026-11-11)

Conjure's own server in Russia. No Claude: `ANTHROPIC_API_KEY` is never set here. With no `CONJURE_LLM_*` values it runs on the mock provider.

- VM `conjure-russia`, zone ru-central1-a, 2 vCPU, 4 GB RAM, 20 GB SSD, Ubuntu 24.04, `infinitum-product-sg` firewall, labels `product=conjure,region=russia`. SSH: `ssh conjure-russia`.
- Static IP 51.250.92.75 (Yandex address `conjure-russia-ip`).
- Code: InfinitumCorp/Conjure at `1da489e` (main, "staff sign in with Cumulus ID") in `/opt/conjure/releases/<sha>`, `current` symlink. Node v24.11.0 (checksum-verified), `npm ci --omit=dev`.
- systemd `conjure.service` as the non-root `conjure` user, `127.0.0.1:4317` (app) and `:4318` (preview), sandboxed like the AWS deploy. Data: `/var/lib/conjure`, `/var/lib/conjure-data`.
- `/etc/conjure/env` (root-only, never committed) holds a random `CONJURE_ACCESS_TOKEN`, so sign-in is required. Slots to fill on the server: `CID_OWNERS` (your Cumulus ID; until set nobody can sign in), optional `CID_ISSUER` (Russia mirror), and the `CONJURE_LLM_*` gateway values to leave mock mode. Then `sudo systemctl restart conjure`.
- Mode on start: "offline: mock provider, sign-in required".
- `CID_OWNERS` set 2026-11-11 to William's account email (Conjure matches it against the Cumulus ID profile's email, username, handle or cid). If his Cumulus ID uses a different email, replace it with his `cid_...` and restart.

Public access (since 2026-11-11):

- Cloudflare DNS-only A records (TTL 300) in zone infinitumcorporation.ai → 51.250.92.75: `conjure-ru` (record id `a527c0a9b55e74f90e009082e3aecc3c`) and `conjure-ru-preview` (`84250d9ab1c33da047266d83e050baac`).
- nginx + Let's Encrypt, one cert for both names (webroot, no email, auto-renews via `certbot.timer` with an nginx reload hook). Valid to 2027-02-09. HTTP redirects to HTTPS; HSTS on the app host.
- `https://conjure-ru.infinitumcorporation.ai` → 127.0.0.1:4317, `https://conjure-ru-preview.infinitumcorporation.ai` → 127.0.0.1:4318 (streaming: proxy buffering off).
- Checked from outside: `/healthz` 200, `/` 303 to `/login`, `/login` 200 with "Sign in with Cumulus ID" and "Create a Cumulus ID", `/api/status` 401 without a session, HTTP 301 to HTTPS. Preview `/` returns 400 "bad path" from Conjure itself (it only serves deliverable paths).
- Cumulus ID: id.cumuluscloud.app loads from this server (200, ~0.3 s), so no mirror is needed from the data centre. Consumer ISPs in Russia were not tested. Sign-in was rejected ("didn't come from an Infinitum product") because the `conjure` client accepted only loopback redirects. Fixed in InfinitumCorp/infinitum-nexus#130 (adds this origin), merged 2026-11-11 with #131 (main's typecheck fix). id.cumuluscloud.app (Worker `cumulus-id`) deployed from main `6bc07f8` on 2026-11-11, version `be96d455` (previous `61335397`, for rollback). Checked after deploy: Conjure Russia's `/auth/cid/start` → authorize 302 (accepted), a lookalike origin 400, scalvs and fabric still 302, OIDC discovery and `/api/auth/providers` 200.

## 1MIND Russia (on `conjure-russia`, since 2026-11-12)

- https://1mind-ru.infinitumcorporation.ai (app, 127.0.0.1:4400) and https://1mind-ru-preview.infinitumcorporation.ai (Conjure deliverables, :4401, GET only). Both are DNS-only (grey-cloud) A records to 51.250.92.75, so they load in Russia without a VPN.
- Deployed from InfinitumCorp/1mind `deploy/russia` (merged as InfinitumCorp/1mind#8) with `sudo bash deploy/russia/install.sh <branch>`: user `onemind`, code `/opt/1mind`, env `/etc/1mind/env` (640 root:onemind; holds the cookie secret and `CID_OWNERS`), sandboxed systemd unit `1mind`, nginx site `/etc/nginx/sites-enabled/1mind` with rate limits on `/auth/` and the API. The Let's Encrypt certificate covers both hosts until 2027-02-09 and renews with the existing reload-nginx hook. Conjure inside 1MIND runs on its mock (no Anthropic key on this server).
- Sign-in: Cumulus ID client `1mind` now allows this origin (InfinitumCorp/infinitum-nexus#135). id.cumuluscloud.app (Worker `cumulus-id`) was deployed from nexus `994826c` on 2026-11-12, version `f0b398f3` (previous `d2b8e9eb`, which already had #133, kept for rollback). Main's later #136 (lbrnth-openclaw) was not part of this deploy. Checked after deploy: 1mind-ru authorize 302, a lookalike origin 400, 1MIND loopback and conjure-ru still 302, OIDC discovery and `/api/auth/providers` 200, and 1MIND's own `/auth/cid/start` → issuer 302.
- Checked 2026-11-12: `/login` 200 from russia-web (inside Russia) and from outside; HSTS and noindex present; plain http → 301; API 401 without a session.
- To do: GitHub sign-in for the service user (`sudo -u onemind -H gh auth login`, then `systemctl restart 1mind`). The server has no Go, Rust or Java, so 1MIND builds of those repos fail there. A scanner (159.195.83.162) was probing this server for `.env` files and hammering `/login`; nginx rate-limited it, and fail2ban is not set up.

## Russia codebases (since 2026-11-11)

Each Russia deployment has its own public repo holding what differs for Russia (setup, TLS, backups, checks). The app code stays in the main repo, pinned by version or commit. No secrets in either: they are generated on the servers.

| Repo | Server | What it holds |
|---|---|---|
| [InfinitumCorp/fabric-ru](https://github.com/InfinitumCorp/fabric-ru) | fabric-russia | Synapse + Postgres compose, the closed/no-federation settings, `setup-server.sh`, `setup-tls.sh`, `setup-backups.sh`, `check.sh` |
| [InfinitumCorp/conjure-ru](https://github.com/InfinitumCorp/conjure-ru) | conjure-russia | `setup.sh` (pinned Conjure SHA, systemd, nginx, TLS; never Anthropic) and `check.sh` |
| [InfinitumCorp/scalvs-ru](https://github.com/InfinitumCorp/scalvs-ru) | scalvs-russia (moving from russia-web) | The scalvs.app Russia mirror, `setup-server.sh`, `check.sh` |

- Verified 2026-11-11: fabric-ru's setup produces the live config from scratch (Postgres, client-only listener, closed, no federation) and is safe to re-run. conjure-ru's setup re-ran end to end on conjure-russia (same release, HTTPS kept). Both `check.sh` scripts pass against the live servers.
- CI per repo: shellcheck on push/PR. The live checks run only on manual dispatch, so no scheduled minutes are used.
- Defense products (AETHER, ARGUS, ODIN, E(O)N) get no Russia version or server.

## Russia copies of all products + VEIL VPN nodes (started 2026-11-11)

Decision (William, 2026-11-11): every product gets a Russia copy on Yandex while its current hosting stays as it is; infinitum-product-1/2/3 become VEIL</> VPN nodes.

Not copied to Russia: defense products (AETHER, ARGUS, ODIN, E(O)N, infinitumdefense.com, drone/autonomy), internal tools (1MIND, THRONE//OS, personal sites), and anything that would call Claude. The Firmament / $FIRM token offering is held for a sanctions and securities check first.

**russia-web** (new web server for the Russia copies)
- VM `russia-web`, ru-central1-e, 2 vCPU, 4 GB, 20 GB SSD, Ubuntu 24.04, `infinitum-product-sg`, labels `product=web,region=russia`. IP 93.77.163.229 (dynamic until the static-IP quota rises). SSH: `ssh russia-web`.
- nginx serves, by name: `ru.scalvs.app` (InfinitumCorp/scalvs-ru), `ru.infinitumcorporation.ai` (InfinitumCorp/infinitum-corporation-site) and `ru.infinitumveilvpn.app` (VEIL VPN site, `npm run build` -> `dist/site`).
- Cloudflare DNS-only A records (TTL 300) → 93.77.163.229: `ru.infinitumcorporation.ai`, `ru.infinitumveilvpn.app`, and `ru.scalvs.app` (changed from a CNAME to GitHub Pages on 2026-11-11).
- HTTPS since 2026-11-11: one Let's Encrypt cert per name (webroot, no email, `certbot.timer` with an nginx reload hook), valid to 2027-02-09. HTTP 301 to HTTPS, HSTS. Checked from outside: all three return 200 with the right page titles.
- GitHub runner `russia-web` (labels `yandex-ru,russia-web`) for InfinitumCorp/scalvs-ru, as the non-root `runner` user. scalvs-ru #5 (merged 2026-11-11) moved the deploy job onto it.
- scalvs-ru #6 (merged 2026-11-12): the post-deploy check now requests HTTPS locally (HTTP gets the 301). The first deploy after it ran on `russia-web` and passed.

**labyrinth-russia** (Labyrinth's Russia server, created 2026-11-12 on William's OK)
- VM `labyrinth-russia`, ru-central1-e, standard-v3 2 vCPU 100%, 4 GB, 20 GB network-ssd, Ubuntu 24.04, `infinitum-product-sg`, labels `product=labyrinth,region=russia`. Nothing installed yet.
- IP 93.77.161.140 (dynamic: `labyrinth-russia-ip` could not be reserved, the static-IP quota is still 2). The first NAT IP, 93.77.163.222, never took inbound traffic from the internet (only from inside Yandex), even after a restart; on 2026-11-12 the NAT was removed and re-added, and the new IP answers from outside. Same security group throughout (`infinitum-product-sg`, 80/443 open). Internal 10.131.0.27. Boot disk `bg0ocj0s5kgur9d6uo2n`.
- SSH: `ssh labyrinth-russia`. Direct SSH to the public IP times out from William's PC (the VM is fine, cloud-init finished and the key is in place), so the ssh config jumps through `russia-web` to the internal IP. Switch it back to the public IP once a static IP is attached and reachable.
- Zone ru-central1-e is now full for the default quota (6 vCPU, 50 GB SSD: product-3, russia-web, labyrinth-russia).

**VEIL VPN nodes**
- Security group `veil-vpn-sg` (`enp25m9l167b57r2sm1q`): SSH from the admin IP; 80/443; WireGuard UDP 51820; IKEv2 UDP 500/4500; OpenVPN UDP+TCP 1194; VLESS TCP 2053; Shadowsocks TCP+UDP 16080; agent TCP 9101 (the node's own nftables limits it to the control API); ICMP; all egress. Attached to infinitum-product-1/2/3 on 2026-11-11, alongside `infinitum-product-sg` (`enpcv3ntnffkgvkgv0a5`).
- Names: `vpn-ru1/ru2/ru3.infinitumveilvpn.app` -> infinitum-product-1/2/3 (84.201.173.68, 153.51.166.190, 93.77.160.57), matching the existing `vpn-<region>` nodes. DNS for these is not created yet.
- Live since 2026-11-12: provisioned with veil-vpn `node/provision.sh` (`d80886e`) as `ru1-1`, `ru2-1`, `ru3-1` (`DOMAIN=vpn-ruN.infinitumveilvpn.app`, `CONTROL_IP` = Cloudflare's IPv4 ranges). Same protocols as the other VEIL servers: HTTPS proxy, WireGuard, IKEv2, OpenVPN. No VLESS or Shadowsocks, so their NODES entries hold no node secrets. `veil-node` active on all three; each answers on 443 with a Let's Encrypt cert valid to 2027-02-09.
- The control API's `TOKEN_SECRET` and `AGENT_SECRET` were copied from veil-euw2 (`/etc/veil-node.env`) into `/root/veil.env` (root-only) on each node, never printed or stored elsewhere. Re-run setup with `sudo bash /root/veil-node-ru.sh`; log in `/root/veil-provision.log`.
- DNS-only A records `vpn-ru1/2/3.infinitumveilvpn.app` → the three IPs.
- Server list: InfinitumCorp/veil-vpn#21 adds them to `deploy/api/nodes.json` (tests pass). They show in the apps after it is merged and the Worker is redeployed (`cd deploy/api && npx cf deploy`), both with William's OK.
- GCP firewall `veil-ssh-admin` (project veil-vpn-servers) now also allows SSH from 89.105.195.157 (this PC's new IP) beside 89.105.195.154. SSH to the GCP nodes is as `ubuntu`.

**Quotas**
- Static public IPs: limit 2, both used (fabric-russia, conjure-russia). Increase to 8 requested 2026-11-11 so russia-web, labyrinth-russia and the three nodes keep their IPs.

## Private subnets and NAT gateway (2026-11-29)

The cloud's public IPv4 quota is 8 and all 8 are in use; Yandex turned down the request for more. So new product servers get no public IP. They sit on private subnets and reach the internet (apt, GitHub, npm, Let's Encrypt) through a NAT gateway.

| Resource | ID | Detail |
|---|---|---|
| NAT gateway `russia-egress-nat` | `enpkq10q16742l0e16uu` | shared egress gateway |
| Route table `russia-egress` | `enpiih5nn4u35e270pb9` | `0.0.0.0/0` -> the gateway |
| Subnet `russia-private-a` | `e9b12otd7jmpjb65ufp6` | 10.140.0.0/24, ru-central1-a |
| Subnet `russia-private-d` | `fl8psn42cuhlu2or1vcm` | 10.141.0.0/24, ru-central1-d |
| Subnet `russia-private-e` | `ajcfq972gpmbnjilm76m` | 10.142.0.0/24, ru-central1-e |

- The route table is bound only to the `russia-private-*` subnets. It is not bound to the `default-ru-central1-*` subnets, so the servers that have public IPs are unchanged.
- Moved on 2026-11-29 (stop, change network interface, start): `scalvs-russia`, `cumulus-mail-russia`, `cumulus-vault-russia`, `cumulus-exchange-russia`. All four are running with the security group `infinitum-product-sg`; SSH through `russia-web` and egress (`https://nodejs.org/dist/` returned 200) checked from each on 2026-11-29.
- New product servers: create them with `--network-interface subnet-name=russia-private-<zone>,security-group-ids=enpcv3ntnffkgvkgv0a5` and no `nat-ip-version`.
- SSH: through `russia-web` (`ProxyJump russia-web` in `~/.ssh/config`).
- Inbound web traffic to private servers (live 2026-11-29): `russia-web` runs [edge-proxy.sh](russia/edge-proxy.sh). nginx `stream` with `ssl_preread` owns port 443 and passes a listed host, still encrypted, to its private server; TLS ends on the product server. All other hosts go to russia-web's own three sites, which moved to `127.0.0.1:8443` (all three checked 200 before and after). Port 80 for a listed host is proxied too, so Let's Encrypt HTTP checks reach the product server. Tested end to end with a temporary TLS listener on `scalvs-russia`, then removed.
  - Add a product: point its DNS `A` record at russia-web's public IP, then `ssh russia-web 'sudo bash -s -- add <host> <private-ip>' < infra/russia/edge-proxy.sh`. Remove with `remove <host>`. Each run backs up `/etc/nginx` to `/root/nginx-backup-*.tgz` and restores it if `nginx -t` fails.
  - The product servers see russia-web's IP, not the client's (no PROXY protocol yet).
  - Mail needs port 25 in, which this does not cover; Mail keeps a public IP once one is free.

## One Russia server per product (decided 2026-11-12)

Decision (William, 2026-11-12): every Infinitum product except the military ones gets its own server in Russia. Each product's Russian clients' data lives on that product's server, and Russian clients sign in to it. Only Russian clients' data goes there; nothing for other clients moves to Russia.

How Russian clients reach their server: by the residency on their Cumulus ID account, not by IP (IP is wrong behind a VPN). That needs a Russia instance of Cumulus ID holding Russian accounts, and each app's sign-in to route those accounts to its `-russia` server. This is a code change in InfinitumCorp/infinitum-nexus (the `cumulus-id` Worker) and in each app, still to do.

| Product | Server | Status |
|---|---|---|
| FabriC++ | `fabric-russia` | live |
| Conjure | `conjure-russia` | live |
| Labyrinth | `labyrinth-russia` | created, nothing installed |
| VEIL</> VPN (servers) | `infinitum-product-1/2/3` | live (in the apps after veil-vpn#21) |
| Cumulus://ID | `cumulus-id-russia` | running 2026-11-12 ([InfinitumCorp/cumulus-id-ru](https://github.com/InfinitumCorp/cumulus-id-ru)): separate issuer `https://ru-id.cumuluscloud.app/realms/cumulus`, zone a, IP 46.21.246.216 (dynamic). live over HTTPS; DNS `A ru-id` (DNS only, Cloudflare) added 2026-11-12, cert to 2027-02-10. Make the IP static before launch |
| SCALVS.ai (app and ru.scalvs.app) | `scalvs-russia` | created 2026-11-12, zone d, private subnet `russia-private-d`, internal 10.141.0.9, no public IP (egress through the NAT gateway) (8 GB if the OpenClaw model runs there) |
| Cumulus://Mail | `cumulus-mail-russia` | created 2026-11-12, zone d, private subnet `russia-private-d`, internal 10.141.0.33, no public IP (egress through the NAT gateway); repo [cumulus-mail-ru](https://github.com/InfinitumCorp/cumulus-mail-ru) ready (web `ru.mail.cumuluscloud.app`, addresses `@ru.cumuluscloud.app`, Postfix in, relay out, billing and wallet off). Needs a public IP, port 25 in, DNS and a relay account |
| Cumulus Vault | `cumulus-vault-russia` | created 2026-11-12, zone a, private subnet `russia-private-a`, internal 10.140.0.4, no public IP (egress through the NAT gateway) |
| Cumulus Data Exchange | `cumulus-exchange-russia` | created 2026-11-12, zone e, private subnet `russia-private-e`, internal 10.142.0.15, no public IP (egress through the NAT gateway) (no Firmament/CDAT ledger until that check clears) |
| [HRVST] | `hrvst-russia` | to create; repo [hrvst-ru](https://github.com/InfinitumCorp/hrvst-ru) ready, host `ru-hrvst.infinitumcorporation.ai`, signs in at Cumulus ID Russia (client `hrvst` added in infinitum-nexus#310, merged; `ru-id` redeployed on code 2d96081 on 2026-11-29, so the client is live) |
| /CNDCTR/ (Architect) | `cndctr-russia` | on hold: it calls Claude (`ANTHROPIC_API_KEY`), which the no-Claude-in-Russia rule forbids |
| ei·det·ic | `eidetic-russia` | on hold (review 2026-11-28): facial recognition needs a Russian biometric-law and US export check, and the repo holds the E(O)N package `packages/eon-rf-defense` |
| Zerkalo | `zerkalo-russia` | to create (4 vCPU / 8 GB / 30 GB); repo [zerkalo-ru](https://github.com/InfinitumCorp/zerkalo-ru) ready, host `ru-zerkalo.infinitumcorporation.ai`, client `zerkalo` added in infinitum-nexus#310 (merged; live on `ru-id` since the 2026-11-29 redeploy). William confirmed it is non-military on 2026-11-28 |
| VEIL</> VPN (site and API) | `veil-russia` | to create (moves ru.infinitumveilvpn.app off russia-web); repo [veil-ru](https://github.com/InfinitumCorp/veil-ru) ready: site `ru.infinitumveilvpn.app`, control API `ru-api.infinitumveilvpn.app` on SQLite, node list empty until the Russian nodes are moved to it |
| Infinitum Corporation site | `infinitum-site-russia` | to create (moves ru.infinitumcorporation.ai off russia-web); repo [infinitum-site-ru](https://github.com/InfinitumCorp/infinitum-site-ru) ready |
| Infinitum Academy | `academy-russia` | to create; repo [infinitum-academy-ru](https://github.com/InfinitumCorp/infinitum-academy-ru) ready, host `ru-academy.infinitumcorporation.ai` (sanctions/export check advised: irregular-warfare and counter-drone courses) |
| PRPGND | `prpgnd-russia` | to create; repo [prpgnd-ru](https://github.com/InfinitumCorp/prpgnd-ru) ready, host `ru-prpgnd.infinitumcorporation.ai` |
| VYRAL London | `vyral-russia` | to create; repo [vyral-london-ru](https://github.com/InfinitumCorp/vyral-london-ru) ready, host `ru-vyral.infinitumcorporation.ai` |
| Aleph PR | `aleph-russia` | to create; repo [aleph-pr-ru](https://github.com/InfinitumCorp/aleph-pr-ru) ready, host `ru-aleph.infinitumcorporation.ai` |
| Capital Chronicles | `capital-chronicles-russia` | to create; repo [capital-chronicles-ru](https://github.com/InfinitumCorp/capital-chronicles-ru) ready, host `ru-capital-chronicles.infinitumcorporation.ai` |

`russia-web` is retired once its three sites have moved to their own servers.

### Static-site repos (2026-11-28)

`aleph-pr-ru`, `capital-chronicles-ru`, `infinitum-site-ru` and `infinitum-academy-ru` share one layout: `site.env`
(source repo, pinned commit, host, SSH name), `scripts/deploy.sh` (fetch and build on the PC, upload only browser
files, run setup over SSH with retries; `DRY_RUN=1` packages only), `scripts/setup.sh` (nginx, one release per
commit with 3 kept, HTTP until DNS points at the server, then Let's Encrypt, HSTS and security headers) and
`scripts/check.sh`. The server needs no GitHub, npm or Node. Packaging was tested for all four (dry run); none is
deployed yet because their servers do not exist. Products without their own domain use
`ru-<product>.infinitumcorporation.ai`.

PRPGND and VYRAL London (`prpgnd-ru`, `vyral-london-ru`) are server-rendered (TanStack Start). Their deploy builds
Nitro's standalone Node server (`node_server` preset in a temporary copy; the source repos keep their Cloudflare
Worker build) and runs it as a systemd service on `127.0.0.1:3000` behind nginx. Both were packaged and run from the
package locally (200, right titles).

`hrvst-ru` runs the [HRVST] Node app (no dependencies) as `hrvst.service` on port 7340 behind nginx. Data is in one
file, `/var/lib/hrvst/hrvst.json`, copied nightly to `/var/backups/hrvst` (7 kept). Sign-in is at Cumulus ID Russia;
billing is off and no AI or search keys are allowed. The API token is made on the server and never leaves it. Until
the certificate exists HTTP answers 503, so no personal data is sent unencrypted. The package was tested locally
(`/healthz` 200, issuer set, `/v1/board` 401 without a token).

`veil-ru` puts VEIL</> VPN's site and its control API on `veil-russia`. The control API is veil-vpn's own
`control/server.js` (Node 24, `node:sqlite`), on loopback only, so Russian users' sessions, wallets and payouts stay
in `/var/lib/veil-control/veil.db`. Sign-in is at Cumulus ID Russia, Premium checks are off (the billing hub is
abroad), and `/admin/` is not reachable from outside. A nightly timer closes the reward pool and backs up the
database. Its node list starts empty. Moving `infinitum-product-1/2/3` from the global API to this one changes live
VPN servers and is a separate step. Package and API were tested locally (pool close, sign-in issuer, 401s).

`infra/russia/provision.sh` creates the servers for every ready repo (hrvst-ru, veil-ru, infinitum-site-ru,
infinitum-academy-ru, prpgnd-ru, vyral-london-ru, aleph-pr-ru, capital-chronicles-ru, zerkalo-ru) in the standard shape (zerkalo-russia is larger, for its model), adds each
boot disk to `daily-data-servers`, allows SSH from the PC's current IP, and prints the SSH entries and DNS records.
It only prints commands unless `APPLY=1`; `STATIC=1` reserves static IPs. It needs `yc init` (William's sign-in) on
the PC. Two blocks remain: the balance (new servers wait for a top-up) and the public-IP quota (8/8).

Reviews on 2026-11-28 (read-only, at main):
- **Zerkalo** (`a2464f6`; William cleared it as non-military on 2026-11-28 and it is built as `zerkalo-ru`: a web service with Cumulus ID Russia sign-in and llama.cpp + Qwen3-4B on the server, with no anthropic SDK, and it refuses to start with a Claude key). The original review: Python command-line tool, local files, no sign-in, no server. Without `ZERKALO_OPEN_WEIGHTS_URL`
  it falls back to Claude (`llm.py:328`). Its README credits "Reflexive Control, Moscow" and it rehearses persuasion
  campaigns. Held until William decides it is not military. If it goes ahead: a web server with Cumulus ID Russia
  sign-in, a local model (Ollama) with no Claude fallback, and the `anthropic` dependency removed.
- **ei·det·ic** (`51baab7`): Hono API on Postgres with biometric template files, Cumulus ID sign-in with a configurable
  issuer. Held for a biometric-law and export check, and because it carries the E(O)N package `packages/eon-rf-defense`.
  If cleared, the -ru copy also needs Amplitude made switchable (`packages/analytics/src/index.ts:13,22`), the Stripe
  billing panel turned off, the API bundled, and `DEMO_MODE=false`.
- **Cumulus://Mail** (`apps/cumulus-mail`): the Node server keeps everything in files under `MAIL_DATA_DIR` and signs in
  at `CUMULUS_ID_ISSUER` (client `cumulus-mail`). It cannot send or receive outside mail on its own: inbound is
  Cloudflare Email Routing and outbound is Cloudflare Email Sending, both Worker-only. A Russia copy needs code: an
  inbound adapter (Postfix on 25), an outbound sender (a Russian relay on 587, since Yandex blocks 25 by default),
  SPF/DKIM/DMARC, billing turned off (it calls the revenue Worker), and a Russia mail domain matching `ru-id`.
  That code is in infinitum-nexus#318 (`feat/cumulus-mail-node-russia`: Postfix in, SMTP out, billing switch), merged
  2026-11-28. Still needed: the relay account, the mail domain and its DNS records.
  `MAIL_WALLET=off` (FIRM Wallet off, since Firmament is held for Russia) is infinitum-nexus#351, CI green, not merged.
- **Cumulus Data Exchange**: `apps/data-exchange` is a 142-line file-store API with no sign-in, and it makes a new
  ledger signer on every start. The real console is InfinitumCorp/cumulus-exchange (Postgres, Keycloak, SeaweedFS).
  Pick the base first, then add Cumulus ID Russia sign-in.
- **Cumulus Vault** (InfinitumCorp/cumulus-vault): a Python command-line tool for the user's own computer, with no server
  to host. `cumulus-vault-russia` has nothing to run until a hosted Vault exists.

Billing on 2026-11-25: balance -1,097.38 ₽ against a -1,800 ₽ suspension threshold, November spend 17,212.82 ₽
(about 1,230 ₽ a day). New servers wait for a top-up. Quota on 2026-11-25: 12/30 instances, 24/72 vCPU; public IPs
8/8 and static IPs 2/2 (increase to 24 each requested that day).


Not in Russia:
- Military: AETHER, >_ARGUS, ODIN° (and ODIN DAEMON, Command Core), E(O)N, Infinitum Defense site, Flower/POLLEN fleet operations.
- Internal tools, not products sold to clients: 1MIND, THRONE//OS, personal sites.
- Firmament / $FIRM: still held for the sanctions and securities check.
- VEIL browser (veil-phase1): Tor-first, and Russia blocks Tor; its start page carries a Tor guarantee.

Each new server: standard-v3, 2 vCPU 100%, 4 GB, 20 GB network-ssd, Ubuntu 24.04, `infinitum-product-sg`, labels `product=<name>,region=russia`, a static IP, its disk added to `daily-data-servers` snapshots, and its own public `<product>-ru` repo (setup, TLS, backups, `check.sh`, no secrets) like fabric-ru and conjure-ru.

Quota request `atdoucumc9trjkpo5irg` (2026-11-12, filed from Cloud Shell with `yc quota-manager`): approved at once for 24 vCPU and 200 GB SSD per zone a/d/e, 30 instances, 200 snapshots. Still pending review: 96 GB RAM per zone, 30 public IPs (`vpc.externalAddresses.count`, was 8, now 8/8 used) and 25 static IPs (still 2; the 2026-11-11 request for 8 was not granted). RAM at 16 GB per zone is what stops more servers today; public IPs are what stops the 4 new internal-only servers from being reachable.

All five servers made on 2026-11-12: standard-v3 2 vCPU 100%, 4 GB, 20 GB network-ssd, Ubuntu 24.04, `infinitum-product-sg`, user `yc-user` with the `yandex_infinitum` key, boot disks added to `daily-data-servers`. SSH entries are in `~/.ssh/config` on William's PC (the internal-only ones jump through `russia-web`).

SSH admin IPs: `infinitum-product-sg` allows port 22 from both of William's IPs, 89.105.195.157 and 89.105.195.154 (the .154 rule `ssh-admin-alt` added 2026-11-12). SSH from the PC to Russia is flaky at times ("timed out during banner exchange" while the server is idle); retrying works.

Cost: about 3,200 ₽ per server per month with a 20 GB disk and a static IP, so about 51,000 ₽ a month for the 16 new ones, on top of the current servers.

## Connections from Russia go to the Russia servers

- Each product's main hostname has a Cloudflare Single Redirect rule: `ip.src.country eq "RU"` → 302 to the product's `ru.` name, same path and query. `infra/russia/geo-route.sh` writes them (dry run by default; `APPLY=1` asks for a token with Zone → Dynamic Redirect → Edit and keeps any other redirect rules). Today: infinitumcorporation.ai and infinitumveilvpn.app. scalvs.app is held (see open items).
- The `ru.` names are DNS-only, so after that first request everything (pages, assets, the sign-in return) comes straight from the Yandex server, not through Cloudflare.
- `/api/` and `/.well-known/` are not redirected: a redirect would break POSTs and webhooks.
- Already Russia-side, no rule needed: conjure.infinitumcorporation.ai forwards to conjure-russia, and lbrnth.cumuluscloud.app is Russia-only. Fabric is excluded: its Russia homeserver is a separate closed server with its own accounts.
- A new product joins by getting its own Russia server and a line in `ROUTES` in geo-route.sh.

Open items:

- **Sign-in from Russia.** `ru.id.cumuluscloud.app` is the Cumulus ID mirror (InfinitumCorp/infinitum-nexus `apps/spectre/mirror`, a stateless relay the Worker already trusts through `SPECTRE_EXTRA_ORIGINS`). Today it runs on Google Cloud Run in Finland. `infra/russia/cumulus-id-server.sh` runs the same relay (pinned commit, checksum-verified) on its own server `cumulus-id-russia` behind nginx + Let's Encrypt; then move the `ru.id` DNS record (DNS only) from Cloud Run to that server's IP and re-run the script for HTTPS. No Cumulus ID change is needed. Accounts and data stay where they are (the Worker); the visitor's connection ends in Russia.
- The Russia site copies sign in through `ru.id.cumuluscloud.app` (scalvs-ru rewrites `data-issuer` on deploy). The `ru.` origins are on the Cumulus ID client allow-list: ru.scalvs.app already; ru.infinitumcorporation.ai and ru.infinitumveilvpn.app on infinitum-nexus branch `cid-russia-origins` (needs a cumulus-id Worker deploy after merge).
- **ru.scalvs.app runs in demo mode** (the API is not mirrored). So scalvs.app is commented out of `ROUTES` (decided 2026-11-12) until the API runs on scalvs-russia; Russian visitors keep using scalvs.app through Cloudflare until then.
- Visitors on a VPN or proxy are routed by their exit IP, not where they are.

## Using the servers for builds

Today every InfinitumCorp repo is public, so GitHub-hosted runners are free, and the Grok Bot box already has an `infinitum-ci` runner registered per repo as the fallback. Using these paid servers for general CI would cost money for work GitHub does for free. Their value is what only a machine inside Russia can do:

1. **Deploy the Russia mirrors from inside Russia.** Build on GitHub-hosted runners as now, then a deploy job on a Yandex runner (label `yandex-ru`) pulls the artifact and serves it from these servers with nginx on 80/443. Candidates: `scalvs-ru` (today on GitHub Pages, which is unreliable in Russia) and the Cumulus ID mirror needed for "works in Russia without a VPN".
2. **Smoke-test from Russia.** A scheduled-on-deploy (not cron) job on a `yandex-ru` runner checks that id.cumuluscloud.app's mirror, scalvs-ru and other Russia-facing apps load and sign in from a Russian IP.
3. **Overflow builds.** Register them as extra `infinitum-ci` runners, used only if `CI_RUNNER=infinitum-ci` is ever set.

Rules for the runners:
- Trigger only on `push` to the default branch and `workflow_dispatch`, never `pull_request` from forks: the repos are public, so a fork PR could otherwise run code on these servers. Keep "Require approval for all outside collaborators" on in each repo's Actions settings.
- One runner per repo per server (personal account, so no org-level runners), run as a non-root `runner` user, ephemeral where possible.
- Raise the SSD quota to 30–50 GB per zone first; 7 GB free is too little for node_modules/Docker builds.
- Excluded from these runners: defense products (AETHER, infinitumdefense.com, E(O)N).

## OpenClaw capability test on russia-web (2026-11-12)

Temporary, approved by William; everything was removed afterwards (user `octest`, `/opt/openclaw-test`, ports 11434/18789). Purpose: can a Yandex server in Russia run SCALVS.ai's OpenClaw engine (InfinitumCorp/scalvs-ai#22)?

- Downloads from Russia without a VPN all worked: nodejs.org (3 s), Ollama 0.40.16 from GitHub (1.4 GB, ~10 min), the `qwen3:0.6b` model from Ollama's registry (~40 s), OpenClaw from npm (~2 min), scalvs-ai from GitHub.
- The OpenClaw gateway started and answered on 127.0.0.1:18789.
- The model did not run: OpenClaw asks for a 32k-token context, and with the gateway up the 2 vCPU / 4 GB server ran out of memory. The kernel killed only the test's `llama-server`. nginx and the three sites stayed up.
- Conclusion: a 4 GB server can host the gateway but not the model as well. For an all-Russia OpenClaw setup, run the model on a server with 8 GB or more (or a GPU), or put the gateway here and the model elsewhere.

## Follow-ups

- Reserve static IPs if DNS will point at these servers (dynamic IPs change on stop/start).
- Product servers 1-3 have no backups (they now hold only the staged VEIL node setup).
- russia-web has no backup yet (its sites are rebuilt from their repos).

## Backups (since 2026-11-11)

- Snapshot schedule `daily-data-servers` (`fd8l3q6kcg93enulpjuj`), status ACTIVE: every day at 00:00 UTC (03:00 Moscow), keeps the 7 newest snapshots per disk.
- Disks: fabric-russia boot disk `fv47vc5b05rn5m6kevcm` (ru-central1-d) conjure-russia boot disk `fhmk1prc30bfksuvj8ml` (ru-central1-a), and labyrinth-russia boot disk `bg0ocj0s5kgur9d6uo2n` (ru-central1-e, added 2026-11-12).
- Snapshots are billed per GB stored (incremental after the first). Restore: create a disk from a snapshot, then a VM from that disk.
- Fabric's Postgres is snapshotted live (crash-consistent), so a clean dump is taken first: systemd timer `fabric-pgdump.timer` on fabric-russia runs `/usr/local/sbin/fabric-pgdump` daily at 23:40 UTC (`pg_dump -Fc` of the `synapse` DB via `docker compose exec`), writes `/var/backups/fabric/synapse-YYYYMMDD.dump` (root-only, mode 600), keeps 7. The 00:00 UTC snapshot then carries it. First run 2026-11-11: 288 KB, 176 tables, `pg_restore --list` reads it.
- Restore the DB from a dump: `docker compose exec -T db pg_restore -U synapse -d synapse --clean < /var/backups/fabric/synapse-YYYYMMDD.dump` (stop the `synapse` container first).
