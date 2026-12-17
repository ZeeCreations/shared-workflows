#!/usr/bin/env bash
# App key check + repair (Dec 17 2026). RELEASE_APP_PRIVATE_KEY failed in create-github-app-token with
# "Invalid keyData ... asn1 wrong tag" twice (Dec 14, Dec 17), which says nothing about WHAT was pasted.
# This step reads the secret from $RAW_KEY, repairs the usual paste damage (Windows CR, the whole key on one line
# with literal \n, surrounding quotes or spaces, the .pem file base64-encoded once more, only the base64 body with
# the BEGIN/END lines left out), checks it parses as a
# private key with openssl, and hands the repaired key to the token steps as output "pem" (masked line by line).
# When it still doesn't parse it prints only the SHAPE (header line, line count, length, CR / literal-\n counts)
# and never a character of the key body. Env: RAW_KEY. Writes "pem" and "ok" to $GITHUB_OUTPUT.
set -euo pipefail
out="${GITHUB_OUTPUT:-/dev/stdout}"
k="${RAW_KEY:-}"
if [ -z "$k" ]; then echo "::error::RELEASE_APP_PRIVATE_KEY is empty or not shared with this repo."; echo "ok=false" >> "$out"; exit 1; fi
shape() {
  local s="$1"
  local first; first=$(printf '%s' "$s" | head -n1)
  case "$first" in -----*) ;; *) first="(not a ----- header line; ${#first} characters)";; esac
  echo "  length ${#s} characters, $(printf '%s\n' "$s" | wc -l) lines, first line: $first"
  echo "  BEGIN header: $(printf '%s' "$s" | grep -c -- '-----BEGIN' || true), END footer: $(printf '%s' "$s" | grep -c -- '-----END' || true), carriage returns: $(printf '%s' "$s" | tr -cd '\r' | wc -c), literal \\n: $(printf '%s' "$s" | grep -o '\\n' | wc -l)"
}
tmp=$(mktemp); trap 'rm -f "$tmp"' EXIT
try() { printf '%s\n' "$1" > "$tmp"; openssl pkey -in "$tmp" -noout 2>/dev/null; }
fixed="$k"
fixed=$(printf '%s' "$fixed" | tr -d '\r')
fixed=$(printf '%s' "$fixed" | sed -e 's/^[[:space:]"'"'"']*//' -e 's/[[:space:]"'"'"']*$//')
case "$fixed" in *'\n'*) fixed=$(printf '%b' "$(printf '%s' "$fixed" | sed 's/%/%%/g')");; esac
if ! try "$fixed" && ! printf '%s' "$fixed" | grep -q -- '-----BEGIN'; then
  body=$(printf '%s' "$fixed" | tr -d ' \t\n')
  # The .pem file base64-encoded once more: decodes to text with a BEGIN line. (grep -a: no binary into a variable.)
  if printf '%s' "$body" | base64 -d 2>/dev/null | grep -a -q -- '-----BEGIN'; then
    fixed=$(printf '%s' "$body" | base64 -d 2>/dev/null | tr -d '\r')
  # Only the base64 body, BEGIN/END lines left out (Dec 17 run 50005707959: 26 lines of 64, no header).
  # It decodes to the key itself (DER): put the header back, PKCS#1 first (what GitHub gives), then PKCS#8.
  elif printf '%s' "$body" | grep -q -E '^[A-Za-z0-9+/]+={0,2}$'; then
    for kind in "RSA PRIVATE KEY" "PRIVATE KEY"; do
      cand=$(printf -- '-----BEGIN %s-----\n%s\n-----END %s-----' "$kind" "$(printf '%s' "$body" | fold -w 64)" "$kind")
      if try "$cand"; then fixed="$cand"; echo "::warning::RELEASE_APP_PRIVATE_KEY has no -----BEGIN/-----END lines (only the base64 body was pasted); added them back as $kind."; break; fi
    done
  fi
fi
if try "$fixed"; then
  [ "$fixed" != "$k" ] && echo "::warning::RELEASE_APP_PRIVATE_KEY needed repair (line breaks / quotes / spaces / base64) before it parsed; consider re-pasting the .pem as is."
  echo "App private key parses: $(openssl pkey -in "$tmp" -noout -text 2>/dev/null | head -n1 | sed -E 's/.*\(([0-9]+) bit.*/\1-bit key/')."
  while IFS= read -r line; do [ -n "$line" ] && echo "::add-mask::$line"; done <<< "$fixed"
  { echo "ok=true"; echo "pem<<APPKEY_EOF"; printf '%s\n' "$fixed"; echo "APPKEY_EOF"; } >> "$out"
  exit 0
fi
echo "::error::RELEASE_APP_PRIVATE_KEY is not a private key openssl can read, even after repair. Shape (no key text):"
shape "$k"
echo "Expected: a GitHub App private key .pem: first line -----BEGIN RSA PRIVATE KEY-----, then ~25 lines of base64, last line -----END RSA PRIVATE KEY----- (about 1,670 characters). Not the Client secret, not the App ID, not the SHA256 fingerprint."
echo "ok=false" >> "$out"
exit 1
