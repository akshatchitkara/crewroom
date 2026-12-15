# Phase 2 plan: office rooms, CC0 sprites, first public release

Status: **approved** by the user on 15 Dec 2026. Size: 2 to 3 days.

## Goal

The office view shows every active project as its own room, drawn with a real CC0 pixel pack. Anyone can then install crewroom with one command (`npx crewroom`) and add the hooks as a Claude Code plugin instead of having crewroom edit `settings.json`.

## Scope

### 1. Rooms per project
- Each project with an active session gets a room, laid out in a grid that fits the window. A room shows the project's folder name and its spend today.
- Inside a room:
  - The lead sits at the head desk.
  - Each sub-agent gets a desk labelled with its role (for example "Explore" or "engineer").
  - A desk is added when an agent starts and freed when it stops.
- What a character shows:
  - **Working:** typing at the desk.
  - **Needs you:** a "!" bubble, matching the Inbox.
  - **Idle:** leaning back.
  - **Finished:** walks to the door and leaves.
- Clicking a character, or pressing Enter on it, opens that agent's timeline, the same panel the Board uses.
- When more than 6 rooms are active, the 6 busiest are shown, followed by a "+N more projects" tile.
- **Accessibility:** the canvas has a matching text list (room, then agents and their status), so it works by keyboard and passes axe. Animation stops when the system asks for reduced motion.

### 2. CC0 sprite pack
- The pack is Kenney's **Roguelike Indoor** (furniture) plus **Roguelike Characters** (people). Both are CC0, with 16×16 tiles drawn at 3× scale.
- Only the sprites in use are copied into `web/sprites/`, as one sheet with a small JSON map, kept under 300 KB. Each pack's licence file is copied in, and the README credits "Kenney.nl" (not required by CC0, but polite).
- Each agent's look is picked from its role, so the same role always looks the same.
- If the sheet fails to load, the office falls back to the code-drawn sprites from phase 1.

### 3. npm package `crewroom` (the name is free)
- Version `0.1.0`. `npx crewroom` starts the console; `crewroom import` and `crewroom hooks …` work as now.
- The package ships `dist/`, `web/`, README and LICENSE, with no runtime dependencies. It needs Node 22.18 or later, because of `node:sqlite`.
- **GitHub Actions:**
  - **CI** runs typecheck, unit tests and e2e on macOS and Linux, and unit tests on Windows. It is the CI the phase 1 plan postponed.
  - **Release** runs when a `v*` tag is pushed. It publishes to npm with provenance through npm trusted publishing, so no npm token is ever stored in the repository.
- The README covers what crewroom reads, what it never reads (`.env`, secrets), that everything stays on 127.0.0.1, how to remove it, and screenshots made from demo data only.

### 4. Claude Code plugin for the hooks
- The repository also becomes a plugin marketplace: `.claude-plugin/marketplace.json` plus a `crewroom-hooks` plugin, whose `hooks/hooks.json` holds the same curl command on the same 6 events.
- Install in Claude Code:
  1. `/plugin marketplace add akshatchitkara/crewroom`
  2. `/plugin install crewroom-hooks@crewroom`

  This way crewroom never needs to edit `settings.json`, and removing the plugin removes the hooks.
- `crewroom hooks install` stays as the alternative. Both commands check for the other method first, so the hooks never run twice. Events also keep their de-duplication by id.
- The Inbox notice "hooks are missing" shows both ways to add them.

## Order of work
1. Sprite sheet, licence files and loader with the fallback.
2. Rooms, desks, the four states, click-through and the text list.
3. Plugin marketplace, the double-install check and the Inbox notice.
4. Package metadata, README and screenshots from demo data.
5. CI and release workflows, then tag `v0.1.0`. You publish only after you approve it.

## Acceptance criteria
1. With 3 projects active, the office shows 3 labelled rooms, and each agent sits in the right room within 2 seconds of starting.
2. A finished agent leaves its desk within 5 seconds, and its desk is freed.
3. A needs-you item shows the "!" bubble in the office and in the Inbox together.
4. The office text list passes axe, and every agent can be reached and opened by keyboard.
5. `npm pack` gives a package under 1 MB with no `.ts` imports, and `npx ./crewroom-0.1.0.tgz` starts on a clean folder.
6. With the plugin installed and `crewroom hooks install` run as well, each hook event arrives once.
7. CI is green on macOS, Linux and Windows.

## What you need to do (only you can)
- Create or sign in to your **npm account**, then add `akshatchitkara/crewroom` as a trusted publisher for the `crewroom` package on npmjs.com. I'll give the exact steps when we get there.
- Approve the `v0.1.0` tag and release before anything is published.

## Not in phase 2
- Other agent tools (adapters for Codex or Cursor): phase 3.
- Team builder with drag and drop: phase 4.
- Starting or stopping agents: a later opt-in phase.

## Acceptance status (15 Dec 2026)

| # | Criterion | Status | Evidence |
|---|---|---|---|
| 1 | Rooms per project, agents in the right room within 2 s | Met | e2e "a room per project"; synthetic 8-project scene checked by eye |
| 2 | Finished agent leaves within 5 s, desk freed | Met | Meta `finished` watch (about 0.1 s, phase 1); walk-out checked mid-walk |
| 3 | Needs-you bubble in the office and the Inbox together | Met | e2e "needs-you shows in the office and the inbox together" |
| 4 | Office list passes axe; every agent reachable by keyboard | Met | e2e axe on Office; keyboard and click-through tests |
| 5 | Package under 1 MB, no `.ts` imports, runs from a clean folder | Met | 84 KB tgz, 0 `.ts` imports, started from an empty folder |
| 6 | Plugin plus `hooks install`: each event once | Met | e2e "same hook sent twice counts once"; `hooks install` stops when the plugin is enabled |
| 7 | CI green on macOS, Linux and Windows | Met | Run 49475879793: 27 unit tests on all three, 15 e2e on macOS and Linux |

Still to do, by you: publish 0.1.0 to npm (the first publish is manual), then add the trusted publisher and tag `v0.1.0`.
