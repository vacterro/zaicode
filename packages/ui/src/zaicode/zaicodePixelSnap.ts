/**
 * Crisp text after any resize (SRC-038). ZAICODE draws with a pixel font and
 * no antialiasing; a centred column whose free space is an odd number of
 * pixels starts on a half pixel, and every glyph in it turns to mush. The
 * chat column and the message box are centred by the browser (mx-auto,
 * justify-center), so dragging the sidebar or the window edge flips them
 * between crisp and blurred at every other pixel.
 *
 * The fix measures where those columns really start and moves each by the
 * sub-pixel remainder using layout offsets, so text is rasterized at the
 * corrected position rather than moving a composited text bitmap.
 */

/** Elements that are centred by layout and carry text. */
export const ZAICODE_PIXEL_SNAP_SELECTOR =
  '[data-v4-timeline-content-column="true"], [data-v4-composer-dock-content="true"], [data-zaicode-pixel-snap]';

/**
 * The `translate` (CSS px) that puts an element's left edge on a whole device
 * pixel. `left` is the measured edge including the correction already applied
 * (`applied`), so repeated calls converge instead of drifting.
 */
export function zaicodeSnapOffset(left: number, applied: number, devicePixelRatio: number): number {
  const ratio = devicePixelRatio > 0 && Number.isFinite(devicePixelRatio) ? devicePixelRatio : 1;
  const natural = (left - applied) * ratio;
  const offset = (Math.round(natural) - natural) / ratio;
  // Below 1/64 px the browser already rounds it away; keep the style untouched.
  return Math.abs(offset) < 1 / 64 ? 0 : Math.round(offset * 1000) / 1000;
}

/**
 * A position (CSS px) on a whole device pixel. Pop-ups placed from a measured
 * rect (a todo cell is a fraction of the bar wide, its centre lands on x.5)
 * go through this, or their text renders soft (SRC-048: the todo tooltip).
 */
export function zaicodeDevicePx(value: number, devicePixelRatio = typeof window === "undefined" ? 1 : window.devicePixelRatio): number {
  const ratio = devicePixelRatio > 0 && Number.isFinite(devicePixelRatio) ? devicePixelRatio : 1;
  return Math.round(value * ratio) / ratio;
}

interface SnapEntry {
  x: number;
  y: number;
  position: string;
  left: string;
  top: string;
  baseLeft: string;
  baseTop: string;
  writtenLeft: string;
  writtenTop: string;
  writtenPosition: string;
  writtenStyle: string;
  relative: boolean;
}
const APPLIED = new Map<HTMLElement, SnapEntry>();

function restore(element: HTMLElement, entry: SnapEntry): void {
  element.style.position = entry.position;
  element.style.left = entry.left;
  element.style.top = entry.top;
}

function snapAll(elements: Iterable<HTMLElement>): void {
  const ratio = window.devicePixelRatio || 1;
  const writes: (() => void)[] = [];
  for (const element of elements) {
    if (!element.isConnected) continue;
    const computed = getComputedStyle(element);
    const inset = (value: string) => value === "auto" ? "0px" : value;
    const applied = APPLIED.get(element) ?? {
      x: 0, y: 0, position: element.style.position, left: element.style.left, top: element.style.top,
      baseLeft: inset(computed.left), baseTop: inset(computed.top),
      writtenLeft: element.style.left, writtenTop: element.style.top,
      writtenPosition: element.style.position, writtenStyle: element.style.cssText,
      relative: computed.position === "static",
    };
    // React/锚点重新定位后，新的内联坐标才是基准；不能把旧偏移再扣一次。
    if (element.style.left !== applied.writtenLeft) {
      applied.x = 0;
      applied.left = element.style.left;
      applied.baseLeft = inset(computed.left);
    }
    if (element.style.top !== applied.writtenTop) {
      applied.y = 0;
      applied.top = element.style.top;
      applied.baseTop = inset(computed.top);
    }
    if (element.style.position !== applied.writtenPosition) {
      applied.position = element.style.position;
      applied.relative = computed.position === "static";
    }
    const rect = element.getBoundingClientRect();
    // `data-zaicode-pixel-snap="xy"` also snaps the vertical edge (SRC-048); scrolled columns keep x only,
    // their top moves with every scroll step and a stale vertical nudge would shake them.
    const x = zaicodeSnapOffset(rect.left, applied.x, ratio);
    const y = element.dataset.zaicodePixelSnap === "xy" ? zaicodeSnapOffset(rect.top, applied.y, ratio) : 0;
    if (x === applied.x && y === applied.y) continue;
    writes.push(() => {
      // 先批量读取再写入；保留样式表的定位基值，不能把 10.5px 错写成 0.5px。
      const next = { ...applied, x, y };
      element.style.position = applied.relative && (x !== 0 || y !== 0) ? "relative" : applied.position;
      element.style.left = x === 0 ? applied.left : `calc(${applied.baseLeft} + ${x}px)`;
      element.style.top = y === 0 ? applied.top : `calc(${applied.baseTop} + ${y}px)`;
      next.writtenLeft = element.style.left;
      next.writtenTop = element.style.top;
      next.writtenPosition = element.style.position;
      next.writtenStyle = element.style.cssText;
      APPLIED.set(element, next);
    });
  }
  for (const write of writes) write();
}

let installed = false;

/** Attributes that make an element a snap target; watched across the whole document. */
const TARGET_ATTRIBUTES = ["data-zaicode-pixel-snap", "data-v4-timeline-content-column", "data-v4-composer-dock-content"];
/** Attributes that move a target; watched on the targets and their ancestors only. */
const LAYOUT_ATTRIBUTES = ["class", "style"];

/**
 * Keeps centred columns on whole pixels: after every window or panel resize,
 * after relevant layout changes and when a target mounts. Unrelated DOM
 * churn and an idle page perform no target measurement or periodic polling.
 */
export function installZaicodePixelSnap(): () => void {
  if (installed || typeof window === "undefined") return () => undefined;
  installed = true;
  let disposed = false;
  let frame: number | null = null;
  const targets = new Set<HTMLElement>();
  const dirty = new Set<HTMLElement>();
  const observed = new Set<Element>();
  const schedule = () => {
    if (disposed || frame !== null || dirty.size === 0) return;
    frame = window.requestAnimationFrame(() => {
      frame = null;
      const batch = [...dirty];
      dirty.clear();
      snapAll(batch);
    });
  };
  const markRelated = (changed: Element) => {
    for (const target of targets) {
      if (changed === target || changed.contains(target)) dirty.add(target);
    }
    schedule();
  };
  const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver((entries) => {
    for (const entry of entries) markRelated(entry.target);
  });
  // SRC-610:R003: class / style changes matter only on a target and its
  // ancestors (what positions a centred column). Watching them on the whole
  // document ran this callback for every hover class and inline style written
  // anywhere in the window, while streaming once per React commit.
  const layoutAttributes = new MutationObserver((records) => handleRecords(records));
  const syncObserved = () => {
    const next = new Set<Element>();
    for (const target of targets) {
      // 居中的列自身宽度可能不变；侧栏拖动改变的是父级可用宽度。
      for (let ancestor: Element | null = target; ancestor; ancestor = ancestor.parentElement) {
        next.add(ancestor);
        if (ancestor === document.body) break;
      }
    }
    for (const previous of observed) if (!next.has(previous)) observer?.unobserve(previous);
    for (const element of next) if (!observed.has(element)) observer?.observe(element);
    observed.clear();
    for (const element of next) observed.add(element);
    layoutAttributes.disconnect();
    for (const element of observed) layoutAttributes.observe(element, { attributes: true, attributeFilter: LAYOUT_ATTRIBUTES });
  };
  const register = (element: HTMLElement): boolean => {
    if (targets.has(element)) return false;
    targets.add(element);
    dirty.add(element);
    return true;
  };
  /** Registers targets in a new subtree; true when the target set grew. */
  const discover = (root: Element): boolean => {
    let grew = false;
    if (root instanceof HTMLElement && root.matches(ZAICODE_PIXEL_SNAP_SELECTOR)) grew = register(root) || grew;
    // 初次仅扫描一次；随后只检查新增子树，绝不因别处刷新重扫整个 document。
    if (root.childElementCount > 0) {
      for (const element of root.querySelectorAll<HTMLElement>(ZAICODE_PIXEL_SNAP_SELECTOR)) grew = register(element) || grew;
    }
    return grew;
  };
  const prune = () => {
    for (const element of targets) {
      if (element.isConnected && element.matches(ZAICODE_PIXEL_SNAP_SELECTOR)) continue;
      const applied = APPLIED.get(element);
      if (applied) restore(element, applied);
      APPLIED.delete(element);
      targets.delete(element);
      dirty.delete(element);
    }
  };
  const scheduleAll = () => {
    for (const target of targets) dirty.add(target);
    schedule();
  };
  const geometryChanged = (event: Event) => {
    if (event.target instanceof Element) markRelated(event.target);
    else scheduleAll();
  };
  // SRC-610:R003: a scrolling transcript contains the snapped column, and the
  // capture-phase listener re-measured it on every scroll frame. Vertical
  // scrolling cannot move a left edge, so x-only targets are re-measured only
  // when the scroller's scrollLeft moved; `xy` targets still follow every step.
  const scrollLeftOf = new WeakMap<Element, number>();
  const scrolled = (event: Event) => {
    const scroller = event.target;
    if (!(scroller instanceof Element)) {
      scheduleAll();
      return;
    }
    const horizontal = scrollLeftOf.get(scroller) !== scroller.scrollLeft;
    scrollLeftOf.set(scroller, scroller.scrollLeft);
    for (const target of targets) {
      if (!scroller.contains(target)) continue;
      if (horizontal || target.dataset.zaicodePixelSnap === "xy") dirty.add(target);
    }
    schedule();
  };
  const handleRecords = (records: MutationRecord[]) => {
    const previousCount = targets.size;
    let structureChanged = false;
    for (const record of records) {
      if (record.type === "childList") {
        for (const added of record.addedNodes) {
          if (!(added instanceof Element)) continue;
          if (discover(added)) structureChanged = true;
          // A known target moved under a new parent: its ancestor chain changed.
          else if (!structureChanged) for (const target of targets) if (added.contains(target)) structureChanged = true;
        }
        for (const target of targets) if (target.parentElement === record.target) dirty.add(target);
      } else if (record.target instanceof HTMLElement) {
        // 自己的校正写入不触发下一轮；外部锚点/布局的 style 更新仍须重新测量。
        if (record.attributeName === "style" && APPLIED.get(record.target)?.writtenStyle === record.target.style.cssText) continue;
        if (record.target.matches(ZAICODE_PIXEL_SNAP_SELECTOR) && register(record.target)) structureChanged = true;
        markRelated(record.target);
      }
    }
    prune();
    // SRC-610:R003: the ancestor walk ran on every childList batch (one per
    // streaming commit); it runs only when the targets or their chains changed.
    if (structureChanged || previousCount !== targets.size) syncObserved();
    schedule();
  };
  discover(document.body);
  syncObserved();
  window.addEventListener("resize", scheduleAll);
  document.addEventListener("transitionend", geometryChanged, true);
  document.addEventListener("scroll", scrolled, true);
  // Whole document: insertions (new targets) and the attributes that MAKE a
  // target. Class / style are watched on the target chains only (above).
  const mutations = new MutationObserver(handleRecords);
  mutations.observe(document.body, {
    childList: true, subtree: true, attributes: true,
    attributeFilter: TARGET_ATTRIBUTES,
  });
  void document.fonts?.ready.then(scheduleAll);
  schedule();
  return () => {
    disposed = true;
    installed = false;
    window.removeEventListener("resize", scheduleAll);
    document.removeEventListener("transitionend", geometryChanged, true);
    document.removeEventListener("scroll", scrolled, true);
    observer?.disconnect();
    mutations.disconnect();
    layoutAttributes.disconnect();
    if (frame !== null) window.cancelAnimationFrame(frame);
    for (const [element, entry] of APPLIED) restore(element, entry);
    APPLIED.clear();
    targets.clear();
    dirty.clear();
    observed.clear();
  };
}
