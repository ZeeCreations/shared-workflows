#!/usr/bin/env bash
# App key check + repair (Dec 17 2026). RELEASE_APP_PRIVATE_KEY failed in create-github-app-token with
# "Invalid keyData ... asn1 wrong tag" twice (Dec 14, Dec 17), which says nothing about WHAT was pasted.
# This step reads the secret from $RAW_KEY, repairs the usual paste damage (Windows CR, the whole key on one line
# with literal \n, surrounding quotes or spaces, the .pem file base64-encoded once more), checks it parses as a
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
  dec=$(printf "%s" "$fixed" | tr -d " \n" | base64 -d 2>/dev/null | tr -d "\000" || true)
  if printf '%s' "$dec" | grep -q -- '-----BEGIN'; then fixed=$(printf '%s' "$dec" | tr -d '\r'); fi
fi
# The .pem body pasted without its -----BEGIN/END----- lines (Dec 17: 26 lines of base64, no header):
# put the lines back, PKCS#8 ("PRIVATE KEY") is tried first because it is strict, then PKCS#1 ("RSA PRIVATE KEY", what GitHub hands out).
if ! try "$fixed" && ! printf '%s' "$fixed" | grep -q -- '-----BEGIN' && printf '%s' "$fixed" | tr -d '\n' | grep -Eq '^[A-Za-z0-9+/]+={0,2}$'; then
  body=$(printf '%s' "$fixed" | tr -d ' \n' | fold -w 64)
  # The DER says which: PKCS#8 = SEQUENCE { INTEGER 0, SEQUENCE { algorithm } ... }, PKCS#1 = SEQUENCE { INTEGER 0, INTEGER n ... }.
  third=$(printf '%s' "$body" | base64 -d 2>/dev/null | openssl asn1parse -inform DER 2>/dev/null | sed -n 3p)
  case "$third" in *SEQUENCE*) types="PRIVATE KEY";; *INTEGER*) types="RSA PRIVATE KEY";; *) types="RSA PRIVATE KEY|PRIVATE KEY";; esac
  IFS='|' read -r -a tlist <<< "$types"
  for t in "${tlist[@]}"; do
    cand=$(printf -- '-----BEGIN %s-----\n%s\n-----END %s-----' "$t" "$body" "$t")
    if try "$cand"; then fixed="$cand"; echo "::warning::RELEASE_APP_PRIVATE_KEY was missing its -----BEGIN/END $t----- lines; added them. Re-paste the whole .pem file to stop this warning."; break; fi
  done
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
