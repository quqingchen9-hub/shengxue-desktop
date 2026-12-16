#!/usr/bin/env bash
# Publish desktop artifacts to the update CDN. Used by the public GitHub Actions workflow.
# Requires BITIFUL_AK, BITIFUL_SK, BITIFUL_BUCKET; BITIFUL_TOKEN is optional for cache refresh.
set -euo pipefail
DIST="${1:?artifact directory}"
VERSION="${2:?version}"
BUCKET="${BITIFUL_BUCKET:?BITIFUL_BUCKET is required}"
ENDPOINT="${BITIFUL_ENDPOINT:-https://s3.bitiful.net}"
PREFIX="${BITIFUL_PREFIX:-updates}"
CDN_BASE="${BITIFUL_CDN_BASE:-https://cdn.985hub.cn/updates}"
export AWS_ACCESS_KEY_ID="${BITIFUL_AK:?BITIFUL_AK is required}"
export AWS_SECRET_ACCESS_KEY="${BITIFUL_SK:?BITIFUL_SK is required}"

aws_s3() { aws s3 "$@" --region cn-east-1 --endpoint-url "$ENDPOINT" --only-show-errors; }

mapfile -t artifacts < <(find "$DIST" -type f \( -name "*.exe" -o -name "*.dmg" -o -name "*.zip" -o -name "*.blockmap" \) | sort)
mapfile -t manifests < <(find "$DIST" -type f -name "latest-v2*.yml" | sort)
[[ ${#artifacts[@]} -gt 0 ]] || { echo "no installers found in $DIST" >&2; exit 1; }
[[ ${#manifests[@]} -gt 0 ]] || { echo "no latest-v2*.yml found in $DIST" >&2; exit 1; }

for f in "${artifacts[@]}"; do
  aws_s3 cp "$f" "s3://$BUCKET/$PREFIX/$(basename "$f")"
done
# Update manifests last: once visible, the referenced artifacts already exist.
for f in "${manifests[@]}"; do
  aws_s3 cp "$f" "s3://$BUCKET/$PREFIX/$(basename "$f")"
done

if [[ -n "${BITIFUL_TOKEN:-}" ]]; then
  urls="["
  for f in "${artifacts[@]}" "${manifests[@]}"; do
    urls+="\"$CDN_BASE/$(basename "$f")\","
  done
  urls="${urls%,}]"
  curl -sf -X POST "https://api.bitiful.com/cdn/cache/refresh" \
    -H "Authorization: $BITIFUL_TOKEN" -H "Content-Type: application/json" \
    -d "{\"type\":\"url\",\"url_list\":$urls}" || echo "CDN cache refresh failed (artifacts are uploaded)"
fi
echo "published $VERSION to $CDN_BASE"
