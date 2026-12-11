# Calm interface authority: status decoration never animates through it by default

T-584 / SRC-424 ("Sidebar дёргается каждую секунду"). T-546 / T-547 / T-577 already
retired the structural movement: a row that remounted while open replayed its reveal
keyframe, an in-flow loading hint added height on every refresh, and the ZAICODE
scroller opted out of scroll anchoring. Those fixes are in the running build.

The remaining once-per-second motion in a calm interface is a *decoration* rule:

- every highlight rule and the working icon shipped `keepMoving: true`;
- `zaicodeMotionCss` keeps `[data-zh-keep]` / `[data-zw-keep]` animating under
  `html.zaicode-no-motion`, and `[data-zh]:not([data-zh-keep])` is the only thing the
  OS `prefers-reduced-motion` rule stops;
- the stored `projectWorking` rule (strobe 0.2 s + flicker 1.1 s over
  `underline box fill bar`) therefore strobos the whole project row about once per
  second although the operator has the calm interface on.

Defect class: **a default-on per-rule exception silently defeats a global
accessibility/comfort switch**. The calm switch says "nothing moves"; a stored default
cannot overrule it without the operator asking for that rule.

## Rule

1. The calm interface (`noMotion`) and the OS `prefers-reduced-motion` are the default
   authority: nothing animates there unless the operator opted in **per rule**.
2. `keepMoving` is that explicit opt-in. Its default is `false` for every highlight rule
   and for the working icon. A rule with `keepMoving: true` still animates under calm —
   the feature is preserved, not removed.
3. Stored preferences that predate this rule carried the old implicit `true`, which is
   indistinguishable from a deliberate choice. A one-time marker
   (`zaicode-lights-keep-moving-v2`) turns every stored `keepMoving` off and rewrites
   the store once; afterwards an operator's own tick is kept.
4. No other owner may re-implement the migration or force `keepMoving` in a component:
   the lights store (`zaicodeHighlights.ts`) owns the rule and the migration.

## Acceptance

- Default rules and the working icon report `keepMoving: false`.
- `zaicodeHighlightAttrs` emits no `data-zh-keep` for a default rule, and emits it for
  an explicit `keepMoving: true`.
- A legacy stored configuration is migrated once (all rules and the working icon to
  `false`, the store rewritten, the marker written); a deliberate `true` after the
  marker survives reloads.
- The motion CSS still contains both opt-out selectors, so the documented feature is
  intact.

## Non-goals

Shape-level animation (background, box-shadow, outline, colour) is unchanged; these
shapes never affected layout. Structural sidebar behaviour is owned by T-546 / T-547 /
T-577 and is not re-decided here.
