# GitHub review for Build 220 (2026-12-11)

Read-only review. Nothing was closed, commented on or merged.

## Issue #54: Build 215 Linux desktop `.deb` fails to start

**Recommendation: close as fixed in Build 216.** Closing it is the owner's step.

| Acceptance criterion in the issue | Evidence |
| --- | --- |
| Package the desktop's AnxNet code on Linux without relying on the Agent's tree | `5f89754c` and `301d9969` give `src/anxnet` and `agent/src` their own package entries |
| Check the package after Linux packaging and before upload | `run-electron-builder.js` runs `verify-packaged-app.js` on the finished package and publishes nothing when a module is missing |
| Check the final `.deb` and launch it from a clean profile | Build 216's final RC: `.deb` and AppImage opened from a clean profile in WSL (`HANDOFF_BUILD216.md`). Build 219's published `.deb` (SHA-256 `20bdea46...5e734`) resolves every module (`HANDOFF_BUILD219.md`) |
| Check the AppImage on its own | Same runs; it had the same defect and has the same fix |

The cause: electron-builder turns each `extraResources` pattern into an
exclusion for the app's own files. On Windows the paths never match, so only
Linux lost files. `packaged-app-contents:smoke` checks that rule on every run.

Limits: Build 219's `.deb` was checked for missing modules, not launched again.
The published Build 215 package stays broken; its users have to install a newer one.

Suggested closing comment:

> Fixed in Build 216 and every release since. The desktop package now contains
> the AnxNet and Agent modules it needs, and each Linux package is checked for
> missing modules before it is published. The Build 216 `.deb` and AppImage were
> opened from a clean profile. Build 215 itself can't be repaired; please install
> the latest release.

## Draft PR #48: updater channel safety

Head `4cead51b`, opened against `dev` in Build 209's time, 4 commits, conflicts
with `dev`.

**Recommendation: close without merging, and build one small part again.**
Merged as it is, it would stop updates for every current user.

### Why it can't be merged

Its channel selection was run on today's real release list (57 releases):

| Question | PR #48 | Build 219 and 220 |
| --- | --- | --- |
| Newest build for a "Private Alpha" install | **Build 209** | Build 219 |
| Website download | Build 219 | Build 219 |
| A `v2.1-build220-rc1` tag wrongly marked as a normal release | not offered | **offered** |

It reads a release that GitHub doesn't mark as a prerelease, and whose tag has no
channel word, as "stable", and hides it from Private Alpha installs. Since Build
211 every release looks like that: the product's channel is Private Alpha, and
GitHub's "Latest" only says which build is distributed now. These are two
different things, and the PR treats them as one.

### Part by part

| Part | State today |
| --- | --- |
| Release channel decides eligibility | Done differently in Build 218: `resolveChannelMatch` compares the channel a release declares with the installed one. Users are never moved between channels |
| Every download needs a checksum | Done: a download without a SHA-256 is refused (`UPDATE_CHECKSUM_REQUIRED`), and the signature is checked as well |
| Repository names and fallback | Newer than the PR (Build 219, `releaseRepository.js`); the PR's fixed addresses would undo it |
| Agent packages carry a channel; the Agent check reads the release list | Not needed: the check only informs, never installs and never suggests an older build. With the PR's rule it would show Build 209 |
| Reading up to 500 releases instead of 20 | Not needed now. Release candidates aren't published as releases any more, so the newest build is always on the first page |
| Interface labels | Obsolete: Build 216 replaced those screens |
| **A tag that says "rc" is never offered by default** | **Still worth having.** Only GitHub's prerelease mark protects this today |
| Regression test for a wrongly marked release candidate | Missing today |

### What to build again

In the desktop's `pickLatestPublishedRelease` and the website's download
functions: skip a tag that ends in `-rc<number>` unless prereleases were asked
for, with one test that marks a release candidate wrongly. It must not look at
the words "Private Alpha". The risk is small, because release candidates are
built without publishing them, so this can wait for the owner's decision. The
website part needs a deployment approval.
