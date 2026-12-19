<div align="center">
  <img src="packages/ui/src/assets/zaicode-working.png" alt="ZAICODE emblem" width="128" height="128" />
</div>

<div align="center">
  <img src="docs/screenshots/01-workspace.png" alt="ZAICODE workspace" width="900" />
</div>

# ZAICODE 👋

**v0.0.4**

**Many projects. Many AI agents. One window. No babysitting.**

ZAICODE is a friendly Windows workbench for running AI coding agents across
all your projects at once. It is a modified build of
[ZCode](https://github.com/zai-org/ZCode), with our own layer on top: every
project is driven by the [SAIPEN](https://github.com/vacterro/saipen) protocol,
your subscription CLIs (Claude Code, Codex, Antigravity) run as docked workers
next to the built-in agents, and free keyless models work from the very first
task — no account needed.

## 🚀 Get started (2 minutes)

1. Download **[ZAICODE-Setup.exe](https://github.com/vacterro/zaicode/releases/tag/zaicode-v0.0.4)**
   (Windows 10/11, 64-bit); the release page also carries its SHA-256 and the suite ZIP.
2. Double-click it, choose an empty folder and press **INSTALL**, done.
   The offline installer ships ZAICODE + SAIPEN + SAIMAIL with the 9router (SAIFREN),
   Node.js, Python and Git in one go — nothing is built on your machine. No admin rights.
   Windows may warn about an unsigned download: **More info → Run anyway**; verify the
   SHA-256 against the release checksum.

To update an existing suite, close ZAICODE, select its folder in Setup and press **UPDATE** —
settings, projects and mail stay. Open **New task**, type what you want in plain words — a
free model answers right away. Sign in your subscriptions later, only if you want to.

Uninstall any time from *Installed apps*: remove ZAICODE alone, or the whole
suite. Your projects, files, logins and memory always stay.

## 📸 Take a look

<table>
  <tr>
    <td width="50%" valign="top">
      <strong>SAIHOME — your dashboard</strong><br />
      Quotas, health, projects and activity in one calm place.<br /><br />
      <img src="docs/screenshots/02-saihome.png" alt="SAIHOME dashboard" />
    </td>
    <td width="50%" valign="top">
      <strong>Goals &amp; handoffs</strong><br />
      Start a whole-project goal or hand work between agents in seconds.<br /><br />
      <img src="docs/screenshots/03-goal-composer.png" alt="Goal composer" />
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <strong>Focused agent</strong><br />
      One agent, full attention: transcript, tools and results.<br /><br />
      <img src="docs/screenshots/04-focused-agent.webp" alt="Focused agent" />
    </td>
    <td width="50%" valign="top">
      <strong>AI Director</strong><br />
      Set the goal, walk away, come back to finished, tested work.<br /><br />
      <img src="docs/screenshots/06-ai-director.png" alt="AI Director" />
    </td>
  </tr>
</table>

<p align="center"><em>Real captures from a development build. Click any image for full size.</em></p>

## ✨ Why people like it

- **Crash-proof.** Dead process mid-task? ZAICODE restarts, picks the work up
  and continues by itself. Nothing silently vanishes.
- **No quota stress.** Meters for every account and pool, a reset timer in
  the title bar, and a scheduler that starts work exactly when a quota
  window refills.
- **Free from minute one.** The built-in router fills a keyless free-model
  pool automatically. Subscriptions are a bonus, never a requirement.
- **Agents inside can't kill the app.** Process protection is built in.
- **Updates itself.** *Settings → ZAICODE → Updates* keeps all four parts
  (app, workspace, SAIPEN, SAIMAIL) current — your own edits in a clone are
  never overwritten. Troubles? Run `install\Doctor.cmd`.

## 🛠 Build it yourself

Needs Windows 10/11, Git, Node.js **24.14.0** and pnpm **10.33.2**
(see [mise.toml](mise.toml)).

```bash
pnpm bootstrap
pnpm bundle:zaicode   # → packages/desktop/dist/win-unpacked/ZAICODE.exe
pnpm typecheck && pnpm lint
```

Builds stage safely next to a running ZAICODE (`dist-next`) and swap in on
the next start. The app always starts in ZAICODE mode.

## 🗂 Repository map

| Branch | What lives there |
|---|---|
| `master` | Workspace: launcher, installer, docs, SAIPEN state |
| `zaicode` | App source: ZCode history + the ZAICODE product layer |

ZAICODE-owned code: `packages/ui/src/zaicode/`,
`packages/shared/src/zaicode-*.ts`, `packages/services/src/zaicode/`,
`packages/desktop/src/main/zaicode*.ts` (on the `zaicode` branch).

## 📄 License &amp; upstream

ZAICODE is derived from [ZCode](https://github.com/zai-org/ZCode) by Z.ai and
distributed under the [Apache License 2.0](LICENSE). Upstream notices:
[NOTICE.md](NOTICE.md) · [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
Original ZCode docs: [README.zcode.md](README.zcode.md) ·
[README.en.md](README.en.md). ZAICODE is an independent project, not
affiliated with or endorsed by Z.ai.

---

## 🌐 Project network

[**Author hub**](https://github.com/vacterro) · [**SAIPEN HQ**](https://github.com/saipenhq) · [**SAIPEN Core**](https://github.com/vacterro/saipen) · [**ZAICODE**](https://github.com/vacterro/zaicode) · [**FastPrompter**](https://github.com/vacterro/FastPrompter) · [**Community on Discord**](https://discord.gg/SEYaYkuVgN)

Questions or bugs? [GitHub Issues](https://github.com/vacterro/zaicode/issues)
for reproducible reports, Discord for quick chat and screenshots. Welcome! 🎉
