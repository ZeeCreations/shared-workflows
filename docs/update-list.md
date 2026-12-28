# One update list for every program (proposal, Dec 27 2026)

Status: proposed. Nothing reads this yet. For the projects that own the programs, and for Software Manager.

## The format

Five of the seven programs (Web AI Hub, Master Board, Business Manager, Credential Broker, Grabber) already publish this list, and
`scripts/feed-sign.js` already checks and signs it. So this is the standard, with no change for them:

```json
{ "app": "master-board", "version": "0.4.2", "platform": "win", "arch": "x64",
  "base": "https://github.com/ZeeCreations/Master-Board-Releases/releases/download/v0.4.2/",
  "files": [
    { "path": "Master Board.exe", "sha256": "…", "size": 4194304 },
    { "path": "Master Board.exe", "sha256": "…", "size": 4194304, "url": "https://github.com/…/v0.4.1/f-…" },
    { "path": "Contents/Frameworks/X.framework/X", "link": "Versions/Current/X" } ],
  "keep": ["Uninstall Master Board.exe", "uninstallerIcon.ico"] }
```

- **Signature:** `<list>.sig`, Ed25519 over the exact bytes, base64, central key. Check it before reading anything else.
- **Parts:** entries in a row with the same `path` are one file, in order. `sha256` and `size` are the part's.
- **Where a part is:** at `url`, or else at `base` + `f-<sha256>`. An empty file has no download; create it.
- **`keep`:** files the installer made. Leave them alone.

Two programs differ. Avatar OS (`kid17`) wraps the list in its own signature, made with its own key, and names no `app` or
`base`. Its installed copies need that, so the reader takes it as it is. Software Manager's own `sm-feed/1` is for itself.

## The reader

`scripts/update-list.js` reads both shapes: `read()` checks the signature, program, version, system, paths and addresses,
and `missing()` says what an installed copy has to download. No packages. Tests: `node --test tests/update-list.test.js`.
On Dec 27 it read the real public lists of all six programs in the table: six for Windows, five for Mac.

`version` is required: the version of the release that was asked for. An old list carries a good signature too, so
without it an old list could pass for the new one.

| Program | Windows list | Mac list | Key |
| --- | --- | --- | --- |
| kid17 | `update-manifest-win32-x64.json` | `update-manifest-darwin-arm64.json` | its own (below) |
| web-ai-hub | `update-manifest-win32-x64.json` | `update-manifest-darwin-arm64.json` | central |
| master-board | `update-win.json` | `update-mac-arm64.json` | central |
| business-manager | `business-manager-feed-win-x64.json` | `business-manager-feed-mac-arm64.json` | central |
| ai-credential-broker | `ai-credential-broker-feed-windows.json` | none | central |
| grabber | `update-manifest-win32-x64.json` | `update-manifest-darwin-arm64.json` | central |

**Avatar OS's key** is `updatePublicKeys` in the `host.config.json` of the KiD17 repository. Software Manager pins it in its
own code. A key must never come from the release, the list or a manifest that it is used to check.

The names can't change, because installed copies ask for them. Proposed: each `app-manifest.json` says its own under
`release.update_list: { "windows": "…", "macos": "…" }`, so Software Manager needs no table.

## What Software Manager has to do

1. **Take a list only when it knows the format.** Today its Mac pattern matches `update-manifest-darwin-arm64.json`. For
   Web AI Hub 0.9.3 (and Grabber 0.1.2) its own code then plans 302 files named `0`, `1`, `2`, … and asks this release for parts that are in
   older ones (404). `feedOf` should refuse a feed whose `format` is not `sm-feed/1`, and use the installer.
   The check has to cover a feed it saved earlier too, because `feedOf` returns that one before any check. This was run with
   Software Manager's code against the public lists, not on a Mac.
2. **Use a list for updates, the installer for a first install.** The installer makes the shortcuts and the uninstall
   entry. Parts are not compressed, so a whole program by list is about 250 to 380 MB against an installer of 83 to 127 MB. For an
   update, take whichever is smaller: `missing().bytes` or the installer. On a Mac, `read()` answers `fresh: false` for Avatar OS, Web AI Hub and Grabber: their lists leave out the links inside
   the program, so they can only update a copy that is there.
3. **After an update on Windows:** write the new `DisplayVersion` in the uninstall entry. For `kid17` and `web-ai-hub` also
   write the list itself (for `kid17` the inner one) to `resources/update-manifest.json`. It is not in the list, and they
   read it to know what they have.
4. **Read the installed version from the program:** `resources/app/package.json` first, then `DisplayVersion`. Web AI Hub
   doesn't write `DisplayVersion` when it updates itself (Avatar OS does since 0.9.4, and the Credential Broker does), so
   it can name an older version than the one that runs. And with `0.0.0.0` in the exe, a copy without an uninstall entry
   would otherwise show as "version could not be read".
5. **Anything off** (signature, a part, a checksum, a folder that can't be written): the full installer, as now.

## Keep the .exe the same between versions

Parts are not what makes Windows updates small. From one version to the next, the 189 to 251 MB `.exe` of Avatar OS, Web AI
Hub and the Credential Broker differs in 4 to 8 bytes: the version number in its Windows properties. Without that number
the file is identical, and the updaters already installed skip it.

- Write `0.0.0.0` as the exe's FileVersion and ProductVersion. Software Manager's `readableVersion` reads that as "no
  version". The real one is in the app's `package.json`, in the uninstall entry and on the setup .exe, which keeps it.
- Give the copyright line a fixed year. The default is the current year, which would change the file every January.
- With `asar: true`, electron-builder also writes a checksum of `app.asar` into the exe, so it changes anyway. The three
  programs above use `asar: false`.

The file still changes when Electron, the icon or the name does.
