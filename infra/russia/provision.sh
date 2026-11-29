#!/bin/bash
# Create the Yandex Cloud servers for the Russia copies of Infinitum products, in the standard shape
# (infra/yandex-cloud.md): standard-v3, 2 vCPU 100%, 4 GB, 20 GB network-ssd, Ubuntu 24.04,
# infinitum-product-sg, labels product=<name>,region=russia, boot disk in the daily-data-servers schedule.
# Safe to re-run: existing servers are skipped. Prints the commands unless APPLY=1.
#
#   bash infra/russia/provision.sh                  # show what would happen
#   APPLY=1 bash infra/russia/provision.sh          # create everything listed below
#   APPLY=1 bash infra/russia/provision.sh hrvst    # only these products
#   APPLY=1 ADMIN_SSH=1 bash infra/russia/provision.sh --ssh-only   # just allow SSH from this PC's IP
#
# Needs: the yc CLI signed in (`yc init`, done by William), ~/.ssh/yandex_infinitum.pub.
# Static IPs: set STATIC=1 once the static-IP quota allows it; otherwise each server gets a dynamic NAT IP.
# Products held for a sanctions/export or "no Claude in Russia" check are not in the list.
set -euo pipefail
FOLDER=b1g3bonfmtl53fs762er
SG=enpcv3ntnffkgvkgv0a5
SCHEDULE=daily-data-servers
KEY=${SSH_PUBKEY:-$HOME/.ssh/yandex_infinitum.pub}
APPLY=${APPLY:-0}
STATIC=${STATIC:-0}

# product label | server name | zone | DNS names (comma-separated) | repo | optional vCPU/GB RAM/GB disk
SERVERS=(
  "hrvst|hrvst-russia|ru-central1-a|ru-hrvst.infinitumcorporation.ai|hrvst-ru"
  "veil-vpn|veil-russia|ru-central1-d|ru.infinitumveilvpn.app,ru-api.infinitumveilvpn.app|veil-ru"
  "infinitum-site|infinitum-site-russia|ru-central1-a|ru.infinitumcorporation.ai|infinitum-site-ru"
  "academy|academy-russia|ru-central1-d|ru-academy.infinitumcorporation.ai|infinitum-academy-ru"
  "prpgnd|prpgnd-russia|ru-central1-e|ru-prpgnd.infinitumcorporation.ai|prpgnd-ru"
  "vyral|vyral-russia|ru-central1-a|ru-vyral.infinitumcorporation.ai|vyral-london-ru"
  "aleph|aleph-russia|ru-central1-d|ru-aleph.infinitumcorporation.ai|aleph-pr-ru"
  "capital-chronicles|capital-chronicles-russia|ru-central1-e|ru-capital-chronicles.infinitumcorporation.ai|capital-chronicles-ru"
  # Runs a local model (llama.cpp, Qwen3-4B), so it needs more than the standard shape.
  "zerkalo|zerkalo-russia|ru-central1-d|ru-zerkalo.infinitumcorporation.ai|zerkalo-ru|4/8/30"
)

run() { if [ "$APPLY" = 1 ]; then "$@"; else printf '+'; printf ' %q' "$@"; echo; fi; }
yc() { command yc --folder-id "$FOLDER" "$@"; }

allow_ssh_here() {
  local ip; ip=$(curl -4 -fsS -m 10 https://api.ipify.org)
  if command yc vpc security-group get "$SG" --folder-id "$FOLDER" --format json 2>/dev/null | grep -q "\"$ip/32\""; then
    echo "SSH already allowed from $ip"; return
  fi
  run command yc vpc security-group update-rules "$SG" --folder-id "$FOLDER" \
    --add-rule "description=ssh-admin-$(date -u +%Y%m%d),direction=ingress,port=22,protocol=tcp,v4-cidrs=[$ip/32]"
}

[ "${1:-}" = --ssh-only ] && { allow_ssh_here; exit 0; }
test -f "$KEY" || { echo "missing SSH public key $KEY" >&2; exit 1; }
[ "${ADMIN_SSH:-1}" = 1 ] && allow_ssh_here

want=("$@")
for row in "${SERVERS[@]}"; do
  IFS='|' read -r product name zone hosts repo shape <<<"$row"
  IFS='/' read -r cores mem disk <<<"${shape:-2/4/20}"
  if [ ${#want[@]} -gt 0 ] && [[ ! " ${want[*]} " == *" $product "* ]]; then continue; fi
  if command yc compute instance get --name "$name" --folder-id "$FOLDER" >/dev/null 2>&1; then
    echo "== $name exists, skipped"; continue
  fi
  echo "== $name ($product, $zone, $cores vCPU, $mem GB, $disk GB disk)"
  nat="nat-ip-version=ipv4"
  if [ "$STATIC" = 1 ]; then
    run yc vpc address create --name "$name-ip" --external-ipv4 "zone=$zone" \
      --labels "product=$product,region=russia"
    if [ "$APPLY" = 1 ]; then
      addr=$(yc vpc address get --name "$name-ip" --format json | sed -n 's/.*"address": "\([0-9.]*\)".*/\1/p')
      nat="nat-ip-version=ipv4,nat-address=$addr"
    fi
  fi
  run yc compute instance create --name "$name" --zone "$zone" \
    --platform standard-v3 --cores "$cores" --core-fraction 100 --memory "$mem" \
    --create-boot-disk "image-folder-id=standard-images,image-family=ubuntu-2404-lts,size=$disk,type=network-ssd" \
    --network-interface "subnet-name=default-$zone,$nat,security-group-ids=$SG" \
    --ssh-key "$KEY" --labels "product=$product,region=russia"
  if [ "$APPLY" = 1 ]; then
    disk=$(yc compute instance get --name "$name" --format json | sed -n 's/.*"disk_id": "\([a-z0-9]*\)".*/\1/p' | head -1)
    ip=$(yc compute instance get --name "$name" --format json | sed -n 's/.*"address": "\([0-9.]*\)".*/\1/p' | tail -1)
  else disk='<boot-disk-id>'; ip='<public-ip>'; fi
  run yc compute snapshot-schedule add-disks "$SCHEDULE" --disk-id "$disk"
  echo "   ~/.ssh/config:  Host $name / HostName $ip / User yc-user / IdentityFile ~/.ssh/yandex_infinitum"
  echo "   DNS-only A records -> $ip: ${hosts//,/ }"
  echo "   then: bash scripts/deploy.sh in InfinitumCorp/$repo (twice: once for HTTP, again after DNS for HTTPS)"
done
