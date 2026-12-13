import { useEffect, useState } from "react";

/**
 * ZAICODE "where am I" chip (SRC-049): with the sidebar collapsed — a narrow
 * window auto-collapses it — nothing on screen says which project and session
 * this chat belongs to, so landing on "Done" felt like falling into the void.
 * One thin line of its own, only while the window is too narrow for the title bar to
 * spell both names out; floating, it lay over the SAIPEN strip (T-826).
 */

const NARROW_PX = 600;

function useWindowNarrow(): boolean {
  const [narrow, setNarrow] = useState(() =>
    typeof window === "undefined" ? false : window.innerWidth < NARROW_PX,
  );
  useEffect(() => {
    const onResize = () => setNarrow(window.innerWidth < NARROW_PX);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  return narrow;
}

export function ZaicodeWhereAmI({
  workspacePath,
  sessionTitle,
}: {
  workspacePath: string;
  sessionTitle: string | null;
}) {
  const narrow = useWindowNarrow();
  if (!narrow) return null;
  const project = workspacePath.split(/[\\/]/).filter(Boolean).at(-1) ?? workspacePath;
  return (
    <div
      data-zaicode-where-am-i
      title={workspacePath}
      className="flex min-w-0 shrink-0 items-center gap-1 px-3 text-[10px] leading-4 text-foreground-subtle"
    >
      <span className="shrink-0 truncate font-medium text-foreground">{project}</span>
      {sessionTitle ? <span className="min-w-0 truncate">· {sessionTitle}</span> : null}
    </div>
  );
}
