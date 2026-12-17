import { useLayoutEffect, useRef } from "react";
import {
  composerRowOverflowPx,
  quantizeFitPx,
  resolveComposerCompactCount,
  resolveModelButtonCapPx,
} from "./composerFitDecision.js";

interface ComposerFitPlan {
  compact: boolean[];
  providerCompact: boolean;
  modelIcon: boolean;
  modelMaxWidth: string | null;
  /** T28: the cap on ZAICODE's model buttons; null keeps their own width. */
  modelButtonMaxWidth: string | null;
  /** Everything fits on one line, so the row may not wrap inside its clusters. */
  oneLine: boolean;
  /** Width the fully collapsed row needs on one line; the bands row places the toolbar by it. */
  rowBasisPx: number;
}

/** The model name a collapsed row still shows before the row asks for a line of its own. */
const COLLAPSED_MODEL_PX = 120;

/** T28: the narrowest a ZAICODE model button gets before the row wraps instead ("DeepS…"). */
const MIN_MODEL_BUTTON_PX = 64;
const MODEL_BUTTON_MAX_WIDTH = "--composer-model-button-max-width";

/** 仅拥有 DOM 布局投影；权限、Plan 和 CUA 业务状态仍由原有 hooks 管理。 */
function fitComposerToolbar(root: HTMLElement, liveCount: number): ComposerFitPlan | null {
  const content = root.querySelector<HTMLElement>("[data-composer-leading-content]");
  const trailing = root.querySelector<HTMLElement>("[data-composer-trailing-actions]");
  if (!content || !trailing) return null;
  const controls = Array.from(
    root.querySelectorAll<HTMLElement>("[data-composer-collapse-priority]"),
  ).sort(
    (a, b) =>
      Number(a.dataset.composerCollapsePriority) - Number(b.dataset.composerCollapsePriority),
  );
  // 每次从完整布局测量，避免各按钮独立 observer 互相抢空间，也覆盖语言与异步入口变化。
  // T-826: measured on one forced line. A row that had already wrapped inside its clusters reported
  // the width of its longest line, so labels stayed and every second line was half empty.
  root.dataset.composerMeasure = "true";
  delete root.dataset.composerOneLine;
  delete root.dataset.composerModelIcon;
  root.style.removeProperty("--composer-model-max-width");
  root.style.removeProperty(MODEL_BUTTON_MAX_WIDTH);
  delete root.dataset.composerProviderCompact;
  for (const control of controls) delete control.dataset.composerCompact;
  const prefixLine = root.querySelector<HTMLElement>(".composer-provider-prefix")?.parentElement;
  let providerCompact =
    Boolean(prefixLine) && prefixLine!.scrollWidth > prefixLine!.clientWidth;
  if (providerCompact) {
    root.dataset.composerProviderCompact = "true";
  }
  // 整行才是可用宽度：只比较左侧内容与左侧容器，会在右侧簇本身过宽时永远认为
  // 左侧「放得下」，阶梯走到头仍然溢出——正是 SRC-151:R002 报的按钮装不下。
  const gap = Number.parseFloat(getComputedStyle(root).columnGap) || 12;
  // SRC-151:R009 (media/010, 301px row): a wrapped child keeps its own
  // min-content width past its cluster's box (83px box, 187px Switch mode),
  // so the box-width sum reads "fits" while the child draws 92px over the
  // trailing buttons. Measure each cluster to its furthest child edge.
  const extent = (element: HTMLElement) => {
    const box = element.getBoundingClientRect();
    let furthest = box.width;
    for (const child of element.querySelectorAll("*")) {
      const edge = child.getBoundingClientRect().right - box.left;
      if (edge > furthest) furthest = edge;
    }
    return Math.max(0, furthest);
  };
  // T-224 / SRC-154:R002: every measurement is quantized before it decides.
  // Fractional ResizeObserver frames must never flip a rung: the ladder below
  // is whole pixels, and the release side additionally holds inside the
  // hysteresis band (composerFitDecision.ts), so a stable row converges to one
  // plan and stops touching the layout.
  // SRC-161:REQ-008 (T-240): a row that has ALREADY wrapped (the attachment `+`
  // left alone on a blank full-width strip, trailing cluster pushed to the next
  // line) must not be measured as if the two clusters shared a line — that sum
  // reads "fits" on a visibly broken row, which is how the packaged composer kept
  // it. Two clusters are on one row when their boxes still overlap vertically.
  const sameRow = () => {
    const leading = content.getBoundingClientRect();
    const trail = trailing.getBoundingClientRect();
    if (leading.height <= 0 || trail.height <= 0 || leading.width <= 0) return true;
    return trail.top < leading.bottom - 1 && leading.top < trail.bottom - 1;
  };
  // SRC-162: the trailing cluster now wraps its own buttons instead of dropping to a new line
  // whole, so its box always "fits". A cluster whose buttons sit on more than one line has
  // still run out of room, and the ladder keeps compacting before it accepts the wrap.
  const trailingWraps = () => {
    const tops = Array.from(trailing.children)
      .map((child) => child.getBoundingClientRect())
      .filter((box) => box.width > 0 && box.height > 0)
      .map((box) => box.top + box.height / 2);
    if (tops.length < 2) return false;
    const first = trailing.children[0]?.getBoundingClientRect();
    const tolerance = Math.max(4, (first?.height ?? 0) / 2);
    return Math.max(...tops) - Math.min(...tops) > tolerance;
  };
  const overflowPx = () =>
    composerRowOverflowPx({
      leadingExtent: extent(content),
      trailingExtent: extent(trailing),
      width: root.getBoundingClientRect().width,
      gap,
      sameRow: sameRow() && !trailingWraps(),
    });
  const rungOverflowsPx: number[] = [overflowPx()];
  for (const control of controls) {
    control.dataset.composerCompact = "true";
    rungOverflowsPx.push(overflowPx());
  }
  const compactCount = resolveComposerCompactCount({ rungOverflowsPx, liveCount });
  for (const [index, control] of controls.entries()) {
    if (index < compactCount) control.dataset.composerCompact = "true";
    else delete control.dataset.composerCompact;
  }
  // 全部 rung 用尽仍放不下：先去掉供应商前缀，再压模型名。发送键与取消键永不收起，再窄时整行由
  // CSS 换行，不静默裁掉按钮（UI.md Predictability #1/#2）。
  if (overflowPx() > 0 && prefixLine && !providerCompact) {
    root.dataset.composerProviderCompact = "true";
    providerCompact = true;
  }
  const model = root.querySelector<HTMLElement>(".composer-model-trigger");
  let modelIcon = false;
  let modelMaxWidth: string | null = null;
  if (overflowPx() > 0 && model) {
    const modelWidth = Math.max(28, quantizeFitPx(model.getBoundingClientRect().width) - overflowPx());
    if (modelWidth < 80) {
      root.dataset.composerModelIcon = "true";
      modelIcon = true;
    } else {
      modelMaxWidth = `${modelWidth}px`;
      root.style.setProperty("--composer-model-max-width", modelMaxWidth);
    }
  }
  // T28: with the picker an icon, the model buttons are the names that give. Without this rung the
  // ladder ran out while three 12rem buttons stayed whole, and the row wrapped: Stop alone on a
  // second line, the `+` floating between the two (operator screenshot 2026-12-17 13:41).
  let modelButtonMaxWidth: string | null = null;
  const modelButtons = Array.from(root.querySelectorAll<HTMLElement>("[data-zaicode-model-button]"));
  if (overflowPx() > 0 && modelButtons.length > 0) {
    const cap = resolveModelButtonCapPx({
      widestPx: Math.max(...modelButtons.map((button) => quantizeFitPx(button.getBoundingClientRect().width))),
      floorPx: MIN_MODEL_BUTTON_PX,
      fitsAt: (px) => {
        root.style.setProperty(MODEL_BUTTON_MAX_WIDTH, `${px}px`);
        return overflowPx() <= 0;
      },
    });
    if (cap === null) root.style.removeProperty(MODEL_BUTTON_MAX_WIDTH);
    else {
      modelButtonMaxWidth = `${cap}px`;
      root.style.setProperty(MODEL_BUTTON_MAX_WIDTH, modelButtonMaxWidth);
    }
  }
  const oneLine = overflowPx() <= 0;
  // The model buttons keep their own width in the basis, as before T28: the toolbar's place in the
  // bands row is decided by the same widths it was.
  root.style.removeProperty(MODEL_BUTTON_MAX_WIDTH);
  // The collapsed width is the same at every row width, so placing the toolbar by it cannot feed back
  // into the decision above.
  for (const control of controls) control.dataset.composerCompact = "true";
  root.dataset.composerProviderCompact = "true";
  delete root.dataset.composerModelIcon;
  root.style.setProperty("--composer-model-max-width", `${COLLAPSED_MODEL_PX}px`);
  return {
    compact: controls.map((_, index) => index < compactCount),
    providerCompact,
    modelIcon,
    modelMaxWidth,
    modelButtonMaxWidth,
    oneLine,
    rowBasisPx: Math.ceil(extent(content) + extent(trailing) + gap),
  };
}

export function useComposerToolbarFit() {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const root = ref.current;
    if (!root) return;
    let frame = 0;
    // The live row right after the last decision (see toolbarGeometry).
    let decidedGeometry = "";
    const applyPlan = (plan: ComposerFitPlan) => {
      // A converged row stops touching the layout: writing the same datasets
      // back would resize nothing, but it would keep the observer busy and the
      // row repainting — the blur in the report.
      let changed = false;
      if (plan.providerCompact) {
        if (root.dataset.composerProviderCompact !== "true") {
          root.dataset.composerProviderCompact = "true";
          changed = true;
        }
      } else if (root.dataset.composerProviderCompact !== undefined) {
        delete root.dataset.composerProviderCompact;
        changed = true;
      }
      if (plan.modelIcon) {
        if (root.dataset.composerModelIcon !== "true") {
          root.dataset.composerModelIcon = "true";
          changed = true;
        }
      } else if (root.dataset.composerModelIcon !== undefined) {
        delete root.dataset.composerModelIcon;
        changed = true;
      }
      if ((root.dataset.composerOneLine === "true") !== plan.oneLine) {
        if (plan.oneLine) root.dataset.composerOneLine = "true";
        else delete root.dataset.composerOneLine;
        changed = true;
      }
      const rowBasis = `${plan.rowBasisPx}px`;
      if (root.style.getPropertyValue("--composer-row-basis") !== rowBasis) {
        root.style.setProperty("--composer-row-basis", rowBasis);
        changed = true;
      }
      const liveMaxWidth = root.style.getPropertyValue("--composer-model-max-width");
      if ((plan.modelMaxWidth ?? "") !== liveMaxWidth) {
        if (plan.modelMaxWidth) root.style.setProperty("--composer-model-max-width", plan.modelMaxWidth);
        else root.style.removeProperty("--composer-model-max-width");
        changed = true;
      }
      if ((plan.modelButtonMaxWidth ?? "") !== root.style.getPropertyValue(MODEL_BUTTON_MAX_WIDTH)) {
        if (plan.modelButtonMaxWidth) root.style.setProperty(MODEL_BUTTON_MAX_WIDTH, plan.modelButtonMaxWidth);
        else root.style.removeProperty(MODEL_BUTTON_MAX_WIDTH);
        changed = true;
      }
      // The live row is matched in the same priority order the probe decided in:
      // document order and collapse order are not the same thing.
      const live = Array.from(
        root.querySelectorAll<HTMLElement>("[data-composer-collapse-priority]"),
      ).sort(
        (a, b) =>
          Number(a.dataset.composerCollapsePriority) - Number(b.dataset.composerCollapsePriority),
      );
      live.forEach((control, index) => {
        const want = plan.compact[index] ?? false;
        const has = control.dataset.composerCompact === "true";
        if (want === has) return;
        if (want) control.dataset.composerCompact = "true";
        else delete control.dataset.composerCompact;
        changed = true;
      });
      return changed;
    };
    const update = () => {
      if (!root.parentElement || root.getBoundingClientRect().width <= 0) return;
      if (toolbarGeometry(root) === decidedGeometry) return;
      // The live collapsed depth is the hysteresis memory: releasing a rung
      // needs real slack, so the boundary cannot alternate compact/full.
      const liveCount = root.querySelectorAll<HTMLElement>(
        "[data-composer-collapse-priority][data-composer-compact]",
      ).length;
      // 在不可见副本上尝试展开，避免真实按钮测量时来回移动、丢失 hover 或关闭 Tooltip。
      const probe = root.cloneNode(true) as HTMLElement;
      // The density hook ignores mutations that only add or remove this probe.
      probe.setAttribute("data-composer-fit-probe", "");
      probe.setAttribute("aria-hidden", "true");
      probe.inert = true;
      Object.assign(probe.style, {
        position: "absolute",
        visibility: "hidden",
        pointerEvents: "none",
        width: `${quantizeFitPx(root.getBoundingClientRect().width)}px`,
        left: "0",
        top: "0",
      });
      root.parentElement.append(probe);
      let decided = false;
      try {
        const plan = fitComposerToolbar(probe, liveCount);
        if (plan) {
          applyPlan(plan);
          decided = true;
        }
      } finally {
        probe.remove();
      }
      decidedGeometry = decided ? toolbarGeometry(root) : "";
    };
    // ResizeObserver can fire several fractional frames per settle; coalesce
    // them into one decision per frame instead of deciding mid-wobble.
    const schedule = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        update();
      });
    };
    const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(schedule);
    // T-810: observe each cluster once. Re-observing all of them on every
    // mutation made the ResizeObserver deliver a fresh initial notification
    // after the decision frame, so every mutation ran the ladder twice.
    const observed = new Set<Element>([root]);
    resize?.observe(root);
    const observe = () => {
      for (const element of root.querySelectorAll<HTMLElement>(CLUSTER_SELECTOR)) {
        if (observed.has(element)) continue;
        observed.add(element);
        resize?.observe(element);
      }
      for (const element of observed) {
        if (element !== root && !root.contains(element)) {
          observed.delete(element);
          resize?.unobserve(element);
        }
      }
      schedule();
    };
    // 不观察布局属性自身，防止写 data-composer-compact 引起递归测量。
    const mutations = new MutationObserver(observe);
    mutations.observe(root, { childList: true, subtree: true, characterData: true });
    // The first decision belongs to the first paint: until the basis is published the toolbar asks for
    // a whole line, and the row would visibly jump up one frame later.
    update();
    observe();
    return () => {
      if (frame) cancelAnimationFrame(frame);
      resize?.disconnect();
      mutations.disconnect();
    };
  }, []);
  return ref;
}

const CLUSTER_SELECTOR =
  "[data-composer-leading-actions], [data-composer-leading-content], [data-composer-trailing-actions]";

/**
 * T-810: everything the probe ladder reads from the live row, read once. Equal
 * to the signature taken right after the last plan was applied means the probe
 * would decide the same plan: its expanded widths come from the same content
 * (row text and control markup included, they decide a compacted control's
 * full width) at the same row width, density and compact depth, so the ladder
 * (a clone plus a layout per rung) is skipped. A volatile attribute in the
 * markup only costs an extra, identical decision.
 */
function toolbarGeometry(root: HTMLElement): string {
  const parts: Array<string | number> = [
    root.getBoundingClientRect().width,
    root.closest<HTMLElement>("[data-composer-density]")?.dataset.composerDensity ?? "",
    // The live compact depth is the ladder's hysteresis input.
    root.querySelectorAll("[data-composer-collapse-priority][data-composer-compact]").length,
    // All text of the row, the provider prefix included: a shorter text inside
    // a clipped box changes no box, yet it can free a rung.
    root.textContent ?? "",
  ];
  for (const cluster of root.querySelectorAll<HTMLElement>(CLUSTER_SELECTOR)) {
    parts.push(cluster.offsetWidth, cluster.offsetHeight, cluster.scrollWidth, cluster.childElementCount);
    for (const child of Array.from(cluster.children)) {
      parts.push((child as HTMLElement).offsetWidth, (child as HTMLElement).offsetHeight);
    }
  }
  const prefixLine = root.querySelector<HTMLElement>(".composer-provider-prefix")?.parentElement;
  if (prefixLine) parts.push(prefixLine.scrollWidth, prefixLine.clientWidth);
  for (const control of root.querySelectorAll<HTMLElement>(
    "[data-composer-collapse-priority], .composer-model-trigger",
  )) {
    // The markup, not only the text: a compacted control's hidden icon or badge
    // decides its expanded width in the probe.
    parts.push(control.offsetWidth, control.innerHTML);
  }
  return parts.join("\u0000");
}

