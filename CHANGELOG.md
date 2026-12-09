# Changelog

All notable changes to `agent-user-profile` (package name `dsh-user-profile`).
The portrait schema version is tracked separately and lives in `config.json`.

## 0.5.7 — 2026-12-10

### Fixed
- 锁文件从「一个时间戳」改成 `<毫秒>|<token>|<pid>`：写入者活过 60 秒不再被别人当成陈旧锁抢走（一个 100 秒的大批量导入曾被第二个进程接手，两个写者同时改 `declarations.jsonl`）。接手前用 `process.kill(pid, 0)` 确认对方真的不在了，EPERM 视为「还活着」。
- 释放锁只删自己那把（比对 token）：锁已被接手时不再无条件 `unlink` 别人的锁。
- Windows 上 `openSync(lock, 'wx')` 撞到 `EPERM`/`EBUSY`（对方正持有、文件共享模式不允许）按可重试处理；之前会直接抛错崩掉，全量测试第一次跑就撞到过。
- `DSH_PROFILE_LOCK_TRIES` 可覆盖重试次数，测试用 2 次快速失败。

### Tests
- `tests/audit-15.mjs` T21a「活着的持有者 + 超 60 秒也不抢锁」、T21b「持有者进程消失才接手」（66 项）。
- 全量 `node scripts/test-all.mjs` 29 步连跑两次全绿。

## 0.5.6 — 2026-12-10

### Fixed — 外部强模型审查后逐条复核成立的问题（v40.1）

- **批量导入会篡改正文**：剥列表符的正则把「24-hour time format」削成「hour」（数字和点都在字符类里）。现在只认真正的列表标记（`- ` / `* ` / `• ` / `1. ` / `1、`，且标记后必须有空白）。
- **批量报的行号是错的**：原来报的是过滤空行后的下标。现在报源文件真实行号。
- **超长行被静默截断入库**：文档承诺跳过，实现却截成 400 字照存。现在跳过并写明「超过 400 字，请拆成几条」。
- **整批共用的坏参数伪装成成功**：`--dim does_not_exist` 会让每行都「跳过」、退出码 0、一条不写。现在整批失败并报「未知维度」。
- **`--pending` 的新增计数是错的**：计数只看 declarations.jsonl，写进待审的候选全被算成「合并/更新」。现在按两次读盘的差值算新增（declarations + pending）。
- **`--batch -` 在锁内等 EOF**：读 stdin 时已经持有写锁，别的写入只能陪着等。现在先读完 stdin 再进锁。
- **`--days 3650.9` 被 parseInt 截成 3650 后照做**：现在严格整数校验；面板传来非法 days 也直接报错，而不是静默回落成默认 30 天。
- **给「先放下」的条目续期会报成功**：条目仍不进画像，用户以为救回来了。现在明确拒绝并提示先 restore。
- **面板「已过期」组可能与条目页重复**：画像还没重建时同一条既在 items 又在 expiredItems。现在过期组只列「已经不在画像里」的，并在 stats.expired 给出真实总数（不受 30 条展示上限影响）。
- **「清掉全部」删的比看到的多**：原来发 `forget --expired`，删库里所有到期记录（含未显示的、含已放下的）。条目页现在只发看得见的 id，并且要点第二下确认；数据页的「清理到期记录」同样改为两段确认，说明里写清范围。
- **面板一次点击解析三遍 declarations.jsonl**：健康度、过期组、统计各读一次。现在只读一次给三处用。
- **snooze 回执把整份画像灌进提示条**：宿主动作统一用 receiptOf() 只回结论那句。

### Tests

- `tests/audit-15.mjs` 增加 T19a–T19m（13 项）覆盖上述修复，T20 走真 `index.js` 的 HTTP 动作层验证面板三个按钮的实际 payload（脏 days 被拒、回执单句、按 id 删除、整库清理不误删），共 63 项。
- `tests/render.mjs` 增加 5 项点击断言：条目页「清掉这些」与备份页「清理到期记录」都必须第一下只换文案、第二下才发请求，且删除范围是看得见的 id。

## 0.5.5 — 2026-12-10

### Added — 过期条目看得见、救得回；一次能记一批（v40）

- **条目页的「已过期」组**：带保质期的条目到期后已经不进画像，但记录一直在磁盘上。此前它们在条目表、待审表里都不出现，等于凭空消失。现在条目页底部单列一组，写明每条「几天前到期」，并给「延长 30 天」和「删除」两个动作。
- **`snooze` / 面板「延长 30 天」**：把过期条目续期（默认 30 天）后重新回到画像。只能对已过期的条目续期，正常条目会被拒绝——手动给一条长期偏好改到期日，是把「故意不设期限」改成「三十天后自己消失」，不该是一个顺手操作。
- **`declare --batch <文件|-> `**：一行一条批量记。逐行复用单条的全部校验：超长跳过、命中隐私闸门拦下、与已有条目相似则合并；最后汇总「新增 / 合并 / 跳过」。从 0 读 stdin 用 `-`。

### Changed

- 批量导入时单行失败不再终止整批（`die` 在批量模式下抛给调用方计数），退出码仍为 0，汇总里说清跳过几行。
- 跳过说明只报行号与原因，**不回显被拦正文**：被拦的那行往往正是含证件号/密码的原文，打印出来等于拦截本身又泄漏一次。

### Fixed

- 面板「新增」成功后的提示条只显示「已记录 / 已更新 / 已合并」那句结论，不再把整份画像 markdown 灌进提示条（v39 遗留的手感问题）。

### Tests

- `tests/audit-15.mjs` 增加 T17（过期条目不进画像、面板可见、续期后回归、非法天数报错、对未过期条目续期被拒）与 T18（`--batch` 逐行入库、隐私行被拦、汇总报数、空批次报错、跳过说明不含原文）。
- `tests/render.mjs` 增加过期组渲染与「延长 30 天」请求断言。

## 0.5.4 — 2026-12-09

### v39 — what the panel promised versus what the host did

Codex wrote the three items I specified (a settings field that did nothing, a panel form that did
not exist, an explainer that used a different judge than the injector). I reviewed every diff,
then built my own probes instead of trusting the green suite — and the probes found three defects
Codex had not caught, all of the same shape: two places that should agree, silently disagreeing.

**A — the panel lost a setting that never mattered.** `relevance.threshold` was still listed in the
settings section and settable through `set`, but `relevantOnly()` never read it. It is now gone
from the panel, and `set` rejects it with a message that names the two keys that actually work.

**B — the panel could not record anything.** The empty state told the user to use a form that did
not exist (`client.js:683`). There is now a `declare` action and an inline row at the top of the
items tab: 内容 / 大类 / 权重 / 有效期, with the shortcut and privacy boundaries shown underneath.
成功时提示条只显示 CLI 的结论行（「已记录」「已更新」「已合并」），失败时原样显示 CLI 的原文。

**C — explain used a different judge than the host.** `cmdExplain` re-filtered items with its own
copy of the scope rules, and `buildBlock` cut the budget *before* dropping foreign-project items,
so the block could say 「本次带入 12 条」 while three of them were cut. Both now go through
`selectInjection()` in `lib/relevance.mjs`, which takes budget last. `filterForeignScope` moved
there too, so the host and the CLI cannot drift apart again.

**The three the probes found**

1. **Different projects merged into one.** `declare --scope project --scope-id proj-A` and
   `… proj-B` with similar text produced a single record, filed under proj-A, carrying proj-B's
   wording. The twin lookup compared `dim + key` only. It now compares scope as well, and refuses
   to merge across two different projects; global↔project needs 0.8 instead of the normal 0.35.
2. **`--scope-id` without `--scope` was silently ignored** (`bin/profile.mjs:932`), so a project
   declaration landed as global. Supplying only `--scope-id` now implies `--scope project`.
3. **`explain` reported 「0 条」 on a young profile** while the host was injecting those very
   entries: it blanked the artifact whenever `status !== 'ready'`. It now reads the artifact as-is.

**Regression** — `tests/audit-15.mjs` gained T16a–T16d (own `HOME` each, so they do not inherit
earlier declarations): two projects stay separate, each keeps its own `scopeId`, a bare
`--scope-id` is treated as a project, and a global fact is not swallowed by a similar project one.
`node tests/audit-15.mjs` → 35 项通过.

## 0.5.3 — 2026-12-05

### v38 — ten defects an adversarial audit found (and the two it got wrong)

A stronger outside model read the repository cold and reported twelve findings. I re-read every
code path myself, confirmed ten, and fixed them. All of them shared the old pattern: the command
exits 0, nothing looks broken, yet the data is wrong or gone.

Fixed:
- **A project's entries reached the prompt without a project id.** `renderInject()` printed `·project`
  with no id, so the host's `filterForeignScope()` could not recognise "this belongs to another
  project" and let it through. It now prints `·project:<id>`, and `buildDimensions()` groups by
  dim + scope + scopeId + key, so two projects' identical keys never collapse into one.
- **Reading the store could rewrite it.** `readJsonl()` "repaired" malformed lines while merely
  reading — a panel refresh could overwrite a declaration another process had just appended. Reads
  are now side-effect free; repair only happens inside `withLock()` (see `repairStore()`).
- **`wise` compared against the wrong record.** It compared the newest record with the immediately
  preceding one, so after two low-confidence guesses the fact the user had stated explicitly was
  dropped. It now compares against the strongest record in that key's history.
- **`dedupe --apply-pairs` lost evidence and state when pairs shared a survivor.** Pairs are merged
  into disjoint groups first; each group keeps the union of confidence, pinned state, expiry and
  evidence.
- **`ingest` echoed the text it had just rejected.** The "疑似隐私" bucket printed the original
  sentence's first 28 characters. That bucket now reports a count only; the other buckets keep
  their (already redacted) snippets, so you can still see the number turn into `⟨手机号⟩`.
- **`import` copied `provenance` verbatim.** An imported excerpt carrying a phone number landed on
  disk and shipped through export and backup. Provenance is now rebuilt from typed fields and its
  excerpt goes through the redaction gate. A backup envelope (`declarations` / `pending`) can be
  imported directly now too.
- **Re-declaring a retired sentence reported success and left it retired.** The exact-match branch
  now skips retired rows, so saying it again brings it back.
- **The host truncated pinned entries and red lines the CLI deliberately preserved.**
  `buildBlock()` re-sliced `inject.md` by `maxChars`; that fallback now applies to `profile.md`
  only, and cuts on a line boundary.
- **The panel route failed open when the host exposed no `requestRejection`.** "Method missing" and
  "method said OK" were both `undefined`. The route now requires the method to exist, and only opens
  when `DSH_PROFILE_PANEL_OPEN=1` is set explicitly.
- **MCP and panel argument values could be read as CLI options.** A value beginning with `--`
  changes validation or widens a mutation. Both adapters reject such values now, and the host's
  `runCli()` asserts its argv.

Reported but not confirmed: extraction must sanitise the dialogue before the model call (the model
has already seen this turn's text), and a native backup could not be imported (that one was real,
fixed above).

Tests: `tests/audit-15.mjs` — 21 checks, one per fix plus the two behaviour changes.

## Unreleased

### chore — one test entry, support docs, CI parity

Nothing here changes behaviour; it changes how easy this repo is to pick up, run and trust.

- **One command runs everything.** `npm test` → `node scripts/test-all.mjs`: syntax on 9 files, then all 14 audits, `selftest`, `render`, `compat`, `e2e --cli-only`, `verify-install`. It discovers `tests/audit-N.mjs` by pattern instead of a hardcoded list, so audit 15 will not be silently skipped. `npm run test:quick` is the 15-second subset, `npm run test:list` prints the steps without running them.
- **CI and `npm test` now cover the same files.** `scripts/test-all.mjs` was missing from the CI syntax step, and three `node --check tests/audit-1x.mjs` lines were misindented — cosmetic today, a silent gap tomorrow.
- **`SUPPORT.md`.** Four failure modes that account for nearly every "it does nothing" report: not restarted, fewer than 3 entries, `explain` for "why wasn't it carried", `snapshots`/`restore` for "I broke it".
- **`CODE_OF_CONDUCT.md`, `.editorconfig`, `.nvmrc`, PR template, issue-template `config.yml`, `dependabot.yml`, `release.yml`.** The boring files that make a repository legible: issue links point at SUPPORT/COMPATIBILITY/SECURITY before an empty issue is opened, dependabot watches Actions (the only ecosystem here — there are no npm dependencies), and release notes group by label.
- **Badges and entry points in both READMEs** — CI, version, license, Node floor, zero dependencies, "data stays on your machine".

## 0.5.2 — 2026-11-19

### v37 — data survives dedupe/import/merge, docs match reality

Three sub-agents reviewed this plugin cold, without any of the authoring context: one followed the README as a first-time user, one audited data consistency and field propagation, one audited the privacy contract. Their reports overlapped on nothing, which is how the list below got this long. Every item was reproduced by hand before being fixed — a report is a claim, not a fact.

#### Fixed

- **`dedupe --apply` deleted retired records** — the merge path filtered to "live" rows and then wrote that filtered array back as the whole file, so every "先放下" record vanished from disk. It now merges into a copy of the full table.
- **Import dropped state** — `profile import` rebuilt each record from a short field list, losing `pinnedAt`, `expiresAt`, `scope`, `scopeId`, `retiredAt` and the session. Round-tripping a backup silently downgraded every project entry to global and cancelled every expiry date.
- **Synonym merge swallowed scope** — when a global declaration merged into a project twin, the result inherited the narrower scope, so the fact disappeared from every other project.
- **`merge` threw away the better confidence and the later expiry**, and wrote no snapshot first.
- **Panel bulk actions always failed and always reported success** — the panel sent `ids`, the host actions only handled single `id`, and the panel printed "已完成" whatever came back. Host now forwards `ids`, and the panel shows the real error.
- **`--excerpt` bypassed the privacy gate** — `provenance.excerpt` was `slice(0, 80)` of the raw sentence, so a password or ID number typed in passing landed on disk verbatim. Excerpts now go through the same `blockedPrivacy` + redaction path as the fact itself.
- **`redact` never scanned `excerpt`** — it reported "0 处" while an ID number sat in `provenance.excerpt`, and its write-back copied the plaintext into a new `redactedFrom` field. It now scrubs excerpts too and no longer echoes the original.
- **`sk-` keys with hyphens escaped redaction** — `sk-[A-Za-z0-9]{16,}` could not match `sk-test-1234567890abcdefgh`; the pattern now allows `-`.
- **Injection leaked other projects' entries** — `inject.md` is built with `--all-scopes` (the panel needs the whole picture), which meant proj-A's project notes rode into proj-B's prompt every turn. The host now drops entries tagged `project:<other>` before the relevance gate.
- **MCP `profile_search` returned retired and expired entries.**
- **`rebuildQuietly` swallowed build failures** — stdout still said "画像已刷新" while the snapshot stayed stale; failures now set exit code 3.

#### Changed

- `profile help` lists all 30 commands with a one-line summary, and `<command> --help` prints usage.
- `profile show --with-keys` prints `key=` and `id=` for live entries, which is what you need before `pin --key` / `retire --id`.
- `--confidence` out of range is now an error instead of a silent clamp.
- README command lines use `node bin/profile.mjs <cmd>` (the `profile` shim is not on PATH), the quickstart says three entries are the minimum before anything is injected, the tab is called what the UI calls it, and there is a "update to a new version" section (`robocopy /MIR`, never `cp -r`, which nests the folder).
- `SECURITY.md` command examples use the same absolute form.

#### Tests

- `tests/audit-14.mjs` — 21 assertions covering all of the above, including a stdio MCP call and a direct import of the host's scope filter.

### v36 — state survives merging, decay and revoke

Six defects found by re-reading v35 with two independent passes (diff review, then CLI and MCP probes). Every one of them exited 0 and looked fine on the panel; what they broke was the state you had already set.

#### Fixed

- **Pinned and core items were decayed anyway** — `decayOf()` only exempted them from `stale`, so a 400-day-old core item still slid from 1.0 to the floor and could be outranked by a fresh 0.6 guess in `wise` arbitration. Pinned and core items now skip decay completely, weight included.
- **`forget` combined selectors were a union, not an intersection** — `forget --session X --dim taste` deleted every taste entry from every session (4 rows down to 1 in the probe). Selectors now intersect: a row goes only if it matches all of them.
- **Re-declaring the same fact dropped its deadline** — `--ttl` never reached an existing row, and an older `expiresAt` was wiped by the update. The date is carried over unless you pass a new one.
- **Synonym merges dropped the deadline** — the same bug on the write-path merge branch; the merged row now keeps the incoming `expiresAt`.
- **MCP `profile_declare` could not set a deadline** — `ttl` / `expires` were missing from the schema and the handler, so any other host was locked out of the lifecycle feature entirely.
- **MCP `profile_forget` could not revoke by evidence** — the handler used an `else if` chain over id/key/dim, so `session` / `turn` / `expired` / `ids` were unreachable and conditions could not be combined. All conditions are now independent flags.

#### Added

- `tests/audit-13.mjs` — 11 checks (decay exemption for pinned and core, selector intersection, expiry surviving re-declare and merge, MCP `declare --ttl`, MCP `forget --session`), wired into CI.
### v35 — a memory that ages: expiry, confidence-first conflicts, decay, revoke by evidence

Four lifecycle rules that every "memory system" paper describes and a flat JSON store usually forgets. All four are switches: turn them off and the old behaviour comes back unchanged.

#### Added

- **Expiry for temporary state** — `profile declare ... --ttl 7d` or `--expires 2026-12-31`. An expired record leaves the portrait but stays in `declarations.jsonl` (you can inspect it, change the date, or archive it). `stats.expired` counts them, `profile forget --expired` archives the lot, and the panel's data tab grew a "已到期" card.
- **`conflicts.strategy = 'wise'`** (now the default) — when two records share a key, the newer one only wins if it is not clearly less confident. A 0.6 model guess no longer overwrites a 1.0 explicit instruction; instead the pair is recorded as `needs_review` and the old value stays in force. `newest` and `freeze` remain available, and `set conflicts.strategy newest` restores the old behaviour.
- **Time decay** — `decay.enabled` (default on), `decay.afterDays` 90, `decay.step` 0.2, `decay.floor` 0.35. Items nobody has mentioned for months lose weight; below the floor they stop being injected automatically (`已淡化` in the panel, one line in the inject block explains the count). Pinned and core items never fade.
- **Revoke by evidence** — `profile forget --session <id>` / `--turn <n>` removes every conclusion that came from that conversation, in one snapshot. This is the other half of provenance: before, you could see where a fact came from but had to delete it one by one.
- `tests/audit-12.mjs` — 14 checks over the four rules, wired into CI.

#### Changed

- `config.json` schema 6 → 7. Existing configs are backed up (`config.json.bak-v6-*`) and their `conflicts.strategy` is upgraded from `newest` to `wise`; nothing else is touched.

### v34 — budget cuts now leave a trace, one ring of restore points

Two behaviours promised by the UI finally match the code, plus a documentation claim that was never true.

#### Fixed

- **A whole section cut by the budget used to vanish silently.** With `inject.maxChars` smaller than the red-line section, `inject.md` ended up shorter with no explanation — you could not tell "portrait is small" from "portrait was truncated". `renderInject()` now counts every item that was dropped and appends `（另有 N 条未带入：调大 inject.maxChars，或把 inject.maxChars 设为 0）`.
- **Restore points were a ring per command, not one ring of 20.** `snapshotDeclarations()` kept 20 files *per tag*, so a bulk retire + edit + dedupe could leave 60+ files while the panel says "快照上限 20 份". The cap is now global across all `declarations-*.jsonl`, ordered by mtime — 20 files means 20 restore points.

#### Changed

- `docs/COMPATIBILITY.md` no longer claims `dsh.compat.hosts` is declared in `package.json`. It never was; no host reads that key. The file now states the real contract: no version gate, capability probing, measured against DSH 0.2.2-rc.3, `engines.node >= 20`.
- `tests/audit-2.mjs` measures budget truncation on a non-mandatory dimension (`taste`). Red lines have been mandatory since v31, so the old fixture asserted a cut that can no longer happen.
- `tests/audit-4.mjs` expects 14 MCP tools (was 12 before `profile_pin` / `profile_retire`).

### v33 — shorter narration, 54 s film

Every narrated scene was rewritten to say the same thing in fewer words: 398 characters → **253** (‑37%), one idea per sentence, no clause stacking. The film goes 95.1 s → **53.9 s** without dropping a single scene or touching the visuals.

#### Changed
- Narration, all ten spoken scenes. Examples: 「你说过，你喜欢简单一点。第二天，它又开始绕圈子。你说那个文件夹别动，它还是动了。每换一个新对话，你就得从头再讲一遍。」(60) → 「你说过喜欢简单点。第二天，它又开始绕。每换个对话，你都得重新交代一遍。」(30); 「那它和别的记忆插件差在哪。别的大多只存聊天记录，用的时候再翻。它把记忆整理成一张清单…」(70) → 「别人存聊天记录，用的时候再翻。它直接给你一张清单，开口前先读。」(28).
- Subtitles shortened to match (still a separate line from the narration, no duplication).
- Shorter sentences also fixed the ChatTTS pacing: all ten scenes landed at **4.7–5.3 字/秒 on the first take**, so the take-selection loop from v32 no longer rejects anything.
- `README.md` / `README.en.md`: 95 秒 → **54 秒** / `54-second`.

### v32 — the film shows pin and retire (95.1 s)

#### Changed
- New scene **`05c-keep` 「留下你真正在意的」**, between 「你说了算」 and 「它会自己整理」: the left card shows a pinned entry (`置顶` badge, 「不管这轮问什么，都先看到这一条」) with the one distinction people get wrong — **核心 = 更重要 · 置顶 = 每轮必带**; the right card shows `先放下` (soft retire) with 「不删，只是这轮不带上；随时拿回来」 and 「和删除的区别：记录一直留着」. Ten → **eleven** scenes, 85.3 s → **95.1 s**.
- **ChatTTS take selection.** The same script and the same seed can come out as 9 seconds or 18 seconds: pause length varies per generation (the 66-character first draft landed at 3.0 字/秒, the same text elsewhere measured 5.8). The build now synthesizes up to three takes and keeps the one whose pace is closest to **5.2 字/秒**, accepting anything in 4.6–5.9, then logs it as `[take N] Xs · Y 字/秒`. The scene's narration was also tightened from 66 to 55 characters.
- `README.md` / `README.en.md` durations follow the film (95 秒 / 95-second).

### v31 — state fields survive merging, batches take one snapshot

Every bug fixed here has the same shape: the command exits 0, the panel shows no error, and the only way to notice is to compare **what you just did** with **what the profile now contains**. `tests/audit-11.mjs` reproduces all eight as regression checks.

#### Fixed
- **Pin could disappear after an unrelated update.** `buildDimensions()` read `pinned` / `core` from the newest record of a key group only. Pin an entry, then let the model (or a second `declare`) write a fresher record under the same key, and the pin was gone. Both flags are now taken as the **union over the group**: you pin "this fact", not "this version of the string".
- **A new declaration could be merged into a retired record.** The write-path similarity merge did not skip `retiredAt` rows, so a fresh statement joined an entry that is not in the profile at all — the result was "I recorded it and the profile does not contain it", which is far harder to diagnose than a duplicate. Retired rows are no longer merge targets.
- **`merge` dropped the状态 of the record being merged in.** `merged = { ...keep }` inherited only the kept side: merging a pinned entry into an unpinned one silently unpinned it, and merging a live entry into a retired one made the live entry vanish. Both flags are now unioned, and the result stays live unless **both** sides were retired.
- **`dedupe --apply` did the same, and also scanned retired rows.** Group merging kept only the winner's `pinnedAt`, and retired records participated in clustering (so they could swallow live entries). The group's pin is now preserved, and retired records are excluded from the scan.
- **Injection budget could cut the two sections that must never be cut.** `pushSection()` applied the character budget to every section, so with a small `inject.maxChars` the pinned and red-line sections lost their entries while their headers stayed — a block that reads as "your profile is broken". Those two sections are now `mandatory`, and a section with no surviving entry emits no header at all.
- **`edit` had no snapshot.** A wrong edit could only be undone by hand from `changelog.jsonl`. It now stages a `declarations-edit-*` snapshot before writing.
- **Bulk panel actions cost one CLI call, one snapshot and one rebuild per row.** Twenty-five rows produced twenty-five snapshots, which rotated older restore points out of the 20-slot ring — the same mechanism that wiped profiles three times earlier in this project. Bulk `先放下` / `批量置顶` / `批量删除` / `设为核心` now send `--ids a,b,c` and do a single snapshot, single write, single rebuild.
- **An explicit `--key` was not an identity.** `declare --key taste.live` followed by `declare --key taste.old` with similar wording still merged across two deliberately distinct keys, keeping the first key and overwriting its text. Explicit, differing keys now block the similarity merge.

#### Changed
- `retire` / `unretire` / `pin` / `unpin` / `forget` accept `--ids a,b,c`; `edit --ids …` accepts state flags only (`--core`, `--weight`) and refuses `--fact`.
- `index.js` action handlers accept `ids` and pass `--dim` through for `unretire` / `unpin` (the CLI already supported it).
- Removed two dead duplicate implementations (`findMergeGroups`, `mergeGroupRecords`) left over from before the dedupe rewrite — they were never called, and a second copy of the merge rules is exactly how `explain` and injection drifted apart in v26.

### v30 — pinned entries, soft retire, before/after on edit

#### Added
- **`profile pin` / `unpin`**: a pinned entry gets its own injected section (`## 零、钉住（每轮必带）`) and is exempt from the relevance gate (`PINNED_SECTION` in `lib/relevance.mjs`), so it reaches the model every turn even when the current request has nothing to do with it. Distinction that matters: **core** is about priority within a turn, **pinned** is about presence in every turn.
- **`profile retire` / `unretire`**: soft invalidation. The entry leaves the profile but the record stays in `declarations.jsonl` with `retiredAt` / `retireReason`, so restoring it is one command instead of a snapshot rollback. `forget` is still the hard delete for "this never happened"; `retire` is "stop using this for now".
- Panel: `置顶` badge on the row, per-row `置顶` / `先放下` buttons, `批量置顶` / `先放下` in the selection bar, and a `失效条目 · N 条` section under 数据 with `全部恢复`. Breadcrumb counts (`stats.pinned` / `stats.retired`) are in the profile payload.
- MCP: `profile_retire` and `profile_pin` (14 tools now), so other hosts can pin and retire without the CLI.

#### Changed
- `profile edit` now prints a **before → after** line per changed field (内容 / 大类 / 键 / 权重 / 核心) instead of only the new value — otherwise there is no way to tell whether the edit landed the way you meant it.

#### Fixed
- `relevantOnly()` emitted **every section header twice**: once lazily when the first matching entry was kept, and once again on flush. Injected blocks therefore carried an empty duplicate such as a second `## 一、红线与硬要求`. The header is now written once per section, and only when that section actually has a surviving entry.

### v29 — a cover card opens the film (85.3s)

#### Added
- **`00-cover` scene**: 3.0 s title card —「DSH 新插件」chip,「人物画像」at 120 px, a short accent rule, then「让 AI 更懂你是谁」. No narration and no subtitle band, so it reads as a poster; because it is the first frame, the video's thumbnail is now the title instead of a mid-sentence still.
- `scripts/build-trailer.ps1` learned three small things to support it: a scene can be `Silent = $true` with a fixed `Hold` (a matching-length silent WAV is generated so every segment keeps the same stream layout), `HideBand = $true` skips the subtitle strip, and subtitle cues are numbered by their own counter so the cover does not leave an empty entry in the `.srt`.

#### Changed
- Nine scenes → **ten**; total **85.3 s**. README / README.en durations updated.

### v28 — sharper hook, a comparison scene, natural pace (82.2s)

#### Changed
- **Opening rewritten to hold attention**:「它读过整个互联网，却记不住你昨天说的一句话」at 70 px, with「换个对话，你又成了陌生人」as the third beat. The old opening described the problem; this one states the paradox, which is what makes someone keep watching.
- **New scene「和别的记忆插件，差在哪」** (nine scenes now): a two-column comparison — 别的记忆插件 `存聊天记录，用的时候翻出来 / 记你说过什么 / 删了就没了` versus 这个 `整理成一张清单，开口前先读 / 还记你是什么样的人 / 能改能删，删错能还原`. One claim per row, no feature lists.
- **Pace now sits at natural speech**: `-Tempo 1.0`, i.e. **5.1 字/秒** measured over the whole script (the 0.9 build ran 4.05–4.81 字/秒 and felt slow; 1.15 reached 5.9 字/秒 and read as rushed). Nine scenes, **82.2 s**.
- `01-hook` subtitle no longer repeats the headline（它记得全世界…）— it now closes the thought: 「不是它笨，是它不认识你」.

#### Fixed
- `scripts/build-trailer.ps1` silently reused stale artifacts: the scene PNG was only drawn `if (-not (Test-Path $png))`, and the per-scene MP4 was only encoded `if (-not (Test-Path $mp4))`. A copy change therefore left the old picture in the video while `tests/qa-frames.mjs` happily passed — it was measuring yesterday's frames.
  - PNGs are now redrawn on every run.
  - Narration files are cached under a SHA-256 fingerprint of `文案|引擎|音色|seed|tempo`, so editing a line forces a re-synthesis and an untouched scene stays cached.
  - Per-scene MP4s are always re-encoded.

### v27 — the voice finally sounds spoken (74.4s)

#### Changed
- Narration voice switched from Kokoro-82M to **ChatTTS**: a conversational model, so pitch, breath and pauses move the way a person talks instead of reading a script.
- Narration rewritten for the ear — shorter clauses, fewer parallel structures, spoken connectives（「你说过，你喜欢简单一点。第二天，它又开始绕圈子。」）. Same content, ~same length on screen.
- `scripts/tts_chattts.py` (new): ChatTTS engine; a seed *is* the voice (`torch.manual_seed` → `sample_random_speaker()`), so no embedding file has to be shipped and the same seed always renders the same voice. Seed **3** is the female narrator; 2 and 9 are the other female candidates.
- `scripts/tts.py` gains the `chattts` engine; `scripts/build-trailer.ps1` gains `-Engine chattts -Seed 3 -Tempo 0.9`（`atempo` slows ChatTTS down 10 % without changing pitch).
- Trailer: 8 scenes, **74.4 s**（was 88.9 s — ChatTTS speaks faster); `agent-user-profile.srt` and `-narration.txt` regenerated; README duration 89 → 74 s.
- `scripts/trailer-build/voice-audition.mp3`（gitignored）holds the same line read by five voices for A/B listening: chattts seed3 / seed2 / edge Xiaoxiao / edge Xiaoyi / kokoro.

#### Notes
- ChatTTS is not a dependency of the plugin: it only matters when regenerating the trailer（`pip install ChatTTS vocos vector_quantize_pytorch`）, and `HF_ENDPOINT=https://hf-mirror.com` helps when huggingface.co is unreachable.

### v26.1 — intro video refreshed (88.9s, one new scene)

#### Changed
- Trailer gains a scene「它会自己整理」: duplicates that mean the same thing merge into one entry, and a portrait can be imported wholesale from another AI tool (`ingest`). Eight scenes, 88.9 s, same Kokoro voice; `agent-user-profile.srt` and `-narration.txt` regenerated, README duration updated 77 → 89 s.
- `scripts/build-trailer.ps1`: the new scene's inline subtitle no longer repeats the caption band verbatim (it now reads「记得越多，越要会整理」).

### v19 — host compatibility layer (capability probe + degradation + doctor)

Plugin version bumped to **0.3.0**. package.json gains dsh.compat = { hosts: ">=0.2.0", strategy: "capability-probe" }.

#### Added
- **Capability probe**: index.js inspects every host API it uses (session/event, agent/pre-step, webServer, connection, llm, loader) and writes the result to $DSH_USER_PROFILE_HOME/.host.json (no credentials, rewritten only on change).
- **profile doctor / doctor --json**: turns that file into "available / missing → what it costs you", and prints the next step when the host has never written it.
- **Event name aliases**: tool_call / tool-call / tool/call (and friends) are normalised before dispatch, so an older host's event names are not dropped as junk.
- **Single startup line when degraded**: only the capabilities actually missing are listed.

#### Fixed
- **Paths frozen at module load**: cached(p('inject.md'), ...) captured DSH_USER_PROFILE_HOME at import time, so changing the data directory (tests, profile switching, MCP process reuse) still injected the previous user's portrait. All four readers (inject.md, profile.md, config.json, profile.json) now resolve the path per call and cache per final path.
- **export const inject = ['loader'] was a hard dependency**: hosts without loader refused to load the plugin at all. Now [], with runtime detection.
- **Client apply threw without slots**: hosts lacking settings.section lost the whole settings page instead of one tab. Now guarded; inject no longer declares slots.
- tests/render.mjs assertion that froze the old inject = ['slots'] contract.

#### Tests
- New tests/compat.mjs (11 checks) and tests/audit-4.mjs (22 checks); both wired into scripts/register.mjs and CI.
- Full suite: selftest, audit 33, audit2 34, audit3 51, audit4 22, compat 11, render, e2e --cli-only 26, verify-install 13, node --check 13 files.



### v17 — reorganised around a six-step memory pipeline

### Added
- **Trigger gate**: one-off work (translation, homework, "what does this error mean") is no longer mined for preferences; a turn is only distilled when the user talks about themselves. `extract.skipEphemeralTurns` (default on).
- **Hard privacy blocks**: national ID, bank card, password and precise address are rejected outright instead of being masked — "he has an ID number" is risk without portrait value. `--force` overrides; masking still applies afterwards.
- **Three partitions**: every dimension maps to `user_profile` / `user_preference` / `user_social_network`; `panel` reports `partitions` and each item carries `partition`.
- **Relevance gate**: before injection, non-redline items are filtered by character-bigram overlap with the current turn; redlines always come through, and the count of dropped items is stated in the block. `inject.relevantOnly` (default on, editable in Settings and via `set`).
- **Encrypted backups**: AES-256-GCM (scrypt-derived key) for `backup --encrypt` and by default for WebDAV uploads; new `unseal` command turns a sealed package back into importable JSON.

### Fixed
- `inject.maxChars = 0` (the "no cap" convention) was treated as a zero-length budget, truncating the whole portrait to a single ellipsis line.
- The relevance gate dropped the `# 用户画像 vN` title and its `> 生成于 …` line, leaving the injected block unattributable.
- `inject.relevantOnly` was missing from `SET_SPEC` and the panel settings payload, so it could not be changed.

### v15 — quality gates instead of size caps

### Added
- **MCP server** (`mcp/server.mjs`): stdio JSON-RPC 2.0, zero dependencies, 10 tools (`profile_get/status/search/declare/forget/set_weight/review/validate/backup/set`) and 2 resources (`user-profile://portrait`, `user-profile://declarations`). Thin wrappers over the CLI, so MCP and CLI can never diverge. stdout carries protocol only; logs go to stderr.
- **Redaction presets** applied *before* writing: phone, email, national ID, secrets (`sk-`/`ghp_`/`github_pat_`/`AKIA`/`xox?-`). Hits are reported in the receipt; stored text never contains the raw value.
- **`profile redact`**: scan-only by default (`N entries, M hits`), `--apply` rewrites after taking a snapshot.
- **Provenance** on every declared entry: `{kind, at, session, turn, excerpt}`; surfaced in `profile show`, `panel` (`items[].provenance`, `pending[].provenance`) and the panel's item subline.
- **`profile validate`**: reports entries that fail the validity gate; `--quarantine` moves them to `invalid-<ts>.jsonl` (snapshot first).
- **WebDAV backup**: `backup` uploads, `--list`, `--pull <name>`, `--dry-run`, `--out <dir|file>` (local, no network). Password read from `DSH_PROFILE_WEBDAV_PASSWORD` or `secrets.json` — never written to config or into the backup bundle.
- Panel: “体检 · 脱敏 · 云端备份” section, a yellow data-warning banner, and a “云端备份（WebDAV）” settings group.

### Changed
- **No size caps by default**: `inject.maxChars=0` and `inject.topK=0` (0 = unlimited). Volume is controlled by the gate, not by truncation.
- **Injection budget is a single absolute pool, first-write-first-served** (constraints → personalisation → background). The old per-section percentage caps are gone — they let hard constraints be cut before background notes.
- **Default entry key** is `${dim}.${factKey(fact)}` (djb2 fingerprint) instead of the dimension name, so a second entry in the same dimension no longer overwrites the first.

### Fixed
- **Silent data loss in `readJsonl`.** Malformed lines were skipped without a word. They are now quarantined to `<file>.bad-<date>`, the good lines are rewritten atomically, and the incident is reported via `warnings` (panel banner + `status`).
- **Busy-wait lock.** `withLock` spun on `Date.now()` (up to 10 s of full CPU). It now sleeps via `Atomics.wait`.
- **Lock could be stolen from a live holder.** The timestamp was written in a second step (`openSync` → `writeFileSync`), so a concurrent process could read an empty file, treat it as a 60 s-old stale lock and delete it — two writers, one lock, lost entries. The stamp is now written through the same descriptor that creates the file, and an unreadable stamp is treated as “just created”, never as stale.
- **Project-scoped entries were rejected by the global gate.** The “this looks like a one-off task detail” rule now only applies to `scope=global`.

### Fixed
- **Config corruption was silent.** A malformed `config.json` used to be swallowed and replaced by defaults in memory, then overwritten on the next write — the user's settings disappeared without a word. Now the file is backed up to `config.json.corrupt-<ts>`, rebuilt from defaults, and the fact is reported by `profile status` and in the panel's `warnings`.
- **Portrait text could forge structure.** An entry containing `## heading`, a newline, or `<!--dsh-user-profile-->` could invent a new injection section or trip the "already injected" fingerprint. Rendering now sanitises every entry (`safeText`) while the stored text stays untouched.
- **Over-long facts were stored verbatim.** `declare` now clamps to 400 characters and says so in the receipt.
- **Default entry key was the dimension name**, so a second fact in the same dimension silently replaced the first. The default key is now a content fingerprint: the same sentence updates its entry, a different sentence creates its own.

## v13 — adversarial hardening

### Fixed
- Deleting a built-in dimension is refused (it used to succeed and then drop every entry in it from the portrait).
- Deleting a custom dimension that still owns entries is refused, with `dims move` as the way out; `dims move <from> <to>` is new.
- `set` validates 38 known keys (type, range, enum, dimension lists) and rejects unknown keys; `set list` prints the table.
- The host passed every setting through `JSON.stringify`, so numbers arrived as `"1600"` and would fail validation. Only arrays and objects are stringified now.
- Dimension lists accept both `a,b` and `["a","b"]`.

### Changed
- `set` no longer rebuilds by default (it used to create `profile.json` in a freshly initialised directory); pass `--rebuild` to apply immediately.

## v12 — admission gate and weights

### Added
- Three-question gate for extracted facts: does it survive a different task, does it change what I'd do next time, is it about the person rather than the task.
- `scope` on every entry (`global` / `project`); project-scoped facts never reach the portrait by default.
- Manual weight editing: `edit --weight`, plus `−` / `+` steppers and a number field in the panel.

## v11 — end-to-end verification

### Added
- `tests/e2e.mjs`: 35 checks across every CLI command and every HTTP action, including three error branches.
- Panel screenshots for all seven tabs.

## v10 — visual layer

### Changed
- Typography and spacing scale, cards with a 2px brand accent, sticky tabs with count pills, dismissible notices, skeleton loading, error cards.
- Batch delete now requires a second click; the receipt points at *Restore points*.
- Restore points collapse to five with an "expand all" toggle.

## v9 — restore points

### Added
- `snapshots` / `restore` commands, `snapshots/` retention (20), and the *Restore points* section in the panel.

### Fixed
- A leaked `.lock` file could block every later command; locks are released on `exit`.
- Forgetting an entry left the rendered portrait untouched (looked like a failed delete). Every mutating command now rebuilds.

## v8 — policy separated from data

### Changed
- Usage rules (priority order, personalization, opt-out) moved out of `inject.md` and the entries into the plugin's own `PLUGIN_POLICY`. The policy is injected even when the portrait is empty.

## v7 — personalization

### Added
- Three-section injection: red lines (40% budget) → personalization preferences (75%) → background.
- `priorityOnPersonalize`: when a turn looks like a style/taste/defaults request, the portrait becomes primary evidence rather than background.

## v6 — ten dimensions

### Changed
- Six flat dimensions replaced by ten top-level categories (identity, work, skills, habits, interests, taste, goals, social, constraints, communication) with `category.subkey` naming. Existing entries are reclassified and the original file is backed up.

## v5 — the panel only talks about the user

### Removed
- Storage paths, activity charts, tool mix, per-field config paths, and the generated "tool usage" entries.

## v4 — seven-tab panel

### Added
- Overview / entries / pending / conflicts & history / dimensions / settings / backup, plus twelve HTTP actions.

## v3 — CRUD

### Added
- `edit`, `merge`, `import`, `dims`, `review`, `forget --key/--dim/--all`, and the matching panel controls.

## v2 — weighted portrait

### Added
- Two-stage injection (core first, then top-K by weight), scopes, frozen conflicts, pending candidates.

## v1 — first working version

Hooks capture turn signals, the CLI aggregates them deterministically, and the plugin injects the portrait at the start of every turn with a per-turn opt-out.
