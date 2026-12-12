import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { cn } from "@/components/lib/utils.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import {
  onZaicodeHelpTopicRequest,
  openZaicodeSettings,
  takeZaicodeHelpTopic,
} from "@/zaicode/zaicodeActions.js";

/**
 * ZAICODE Help: every control in plain words. One card per area, each line
 * is "what you see — what it does". Type to filter; "Open" jumps to the
 * place where it is set up. Nothing here is required reading: the product
 * works without it, this is where to look when something is unclear.
 */

import {
  ZAICODE_HELP_ORDERED_CHAPTERS,
  ZAICODE_HELP_ORDERED_TOPICS,
  type HelpTopic,
} from "./zaicodeHelpContent.js";
import { ZAICODE_HELP_WIKI } from "./zaicodeHelpWiki.js";
import { ZaicodeHelpArticle, zaicodeHelpArticleText } from "./ZaicodeHelpArticle.js";
import { isZaicodeHelpTopicId } from "@/zaicode/zaicodeHelpTopics.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

const BEGINNER_KEY = "zaicode-help-beginner";

function readBeginner(): boolean {
  try {
    return localStorage.getItem(BEGINNER_KEY) !== "0";
  } catch {
    return true;
  }
}

function articleOf(id: string) {
  return isZaicodeHelpTopicId(id) ? ZAICODE_HELP_WIKI[id] : undefined;
}

export { ZAICODE_HELP_TOPICS as TOPICS } from "./zaicodeHelpContent.js";

export function ZaicodeHelpSection() {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);

  const [query, setQuery] = useState("");
  const [focus, setFocus] = useState<string | null>(null);
  const refs = useRef(new Map<string, HTMLElement>());
  // SRC-060: the encyclopedia. Beginner mode (the default) shows every full
  // explanation; otherwise each card opens its own, and a jump opens its target.
  const [beginner, setBeginner] = useState(readBeginner);
  const [opened, setOpened] = useState<ReadonlySet<string>>(() => new Set());
  const toggleOpened = (id: string) =>
    setOpened((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  // One place decides how a topic is shown, so a mount-time jump and a live
  // Shift+F1 behave identically. SRC-060: the mount path used to be the only
  // one, which meant pressing Shift+F1 while Help was already open did nothing.
  const showTopic = useCallback((topic: string) => {
    setFocus(topic);
    setQuery("");
    setOpened((current) => new Set(current).add(topic));
    requestAnimationFrame(() => refs.current.get(topic)?.scrollIntoView({ block: "start" }));
  }, []);

  useEffect(() => {
    const topic = takeZaicodeHelpTopic();
    if (topic) showTopic(topic);
    return onZaicodeHelpTopicRequest(showTopic);
  }, [showTopic]);

  const shown = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return ZAICODE_HELP_ORDERED_TOPICS;
    return ZAICODE_HELP_ORDERED_TOPICS.filter((topic: HelpTopic) =>
      [topic.title, topic.what, ...topic.lines, ...zaicodeHelpArticleText(articleOf(topic.id))].some((text) =>
        text.toLowerCase().includes(needle),
      ),
    );
  }, [query]);

  // The filter keeps the chapters: a search for "sound" should still show which
  // part of the course the answer belongs to.
  const shownChapters = useMemo(() => {
    const ids = new Set(shown.map((topic: HelpTopic) => topic.id));
    return ZAICODE_HELP_ORDERED_CHAPTERS.map((chapter) => ({
      ...chapter,
      topics: chapter.topics.filter((topic: HelpTopic) => ids.has(topic.id)),
    })).filter((chapter) => chapter.topics.length > 0);
  }, [shown]);

  return (
    <div className="flex flex-col gap-3 text-ui-xs" data-zaicode-help>
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-ui-lg text-foreground">{fmt("zaicode.settings.helpSection.title")}</h2>
        <span className="text-foreground-subtle">{fmt("zaicode.settings.helpSection.intro")}</span>
        <label className="flex items-center gap-1.5 text-foreground-subtle cursor-pointer select-none" title={fmt("zaicode.settings.helpSection.beginnerTitle")}>
          <Checkbox
            checked={beginner}
            onCheckedChange={(val) => {
              const checked = Boolean(val);
              setBeginner(checked);
              try {
                localStorage.setItem(BEGINNER_KEY, checked ? "1" : "0");
              } catch {
                // a view preference only
              }
            }}
          />
          {fmt("zaicode.settings.helpSection.beginner")}
        </label>
      </div>
      <input
        className="max-w-[420px] border border-border bg-background px-2 py-1 text-foreground"
        placeholder={fmt("zaicode.settings.helpSection.searchPlaceholder")}
        value={query}
        autoFocus
        onChange={(event) => setQuery(event.target.value)}
      />
      <div className="flex flex-wrap gap-1">
        {ZAICODE_HELP_ORDERED_TOPICS.map((topic: HelpTopic) => (
          <button
            key={topic.id}
            type="button"
            className="border border-border px-1.5 text-foreground-subtle hover:bg-hover hover:text-foreground"
            onClick={() => {
              setQuery("");
              setFocus(topic.id);
              requestAnimationFrame(() =>
                refs.current.get(topic.id)?.scrollIntoView({ block: "start" }),
              );
            }}
          >
            {topic.title}
          </button>
        ))}
      </div>
      {shown.length === 0 ? (
        <p className="text-foreground-subtle">{fmt("zaicode.settings.helpSection.nothingMatches", { query })}</p>
      ) : null}
      {shownChapters.map((chapter) => (
        <div key={chapter.title} className="flex flex-col gap-3" data-zaicode-help-chapter={chapter.title}>
          <div className="flex flex-col gap-0.5 border-b border-border pb-1">
            <h3 className="text-ui-base font-semibold text-foreground">{chapter.title}</h3>
            <p className="text-foreground-subtle">{chapter.what}</p>
          </div>
          {chapter.topics.map((topic) => (
            <section
              key={topic.id}
              ref={(element) => {
                if (element) refs.current.set(topic.id, element);
                else refs.current.delete(topic.id);
              }}
              className={cn(
                "flex flex-col gap-1 border bg-card p-3",
                focus === topic.id
                  ? "border-[var(--zaicode-highlight,var(--color-border-hover))]"
                  : "border-border",
              )}
              data-zaicode-help-topic={topic.id}
            >
              <div className="flex items-start justify-between gap-2">
                <div>
                  <h3 className="text-ui-base text-foreground">{topic.title}</h3>
                  <p className="text-foreground-subtle">{topic.what}</p>
                </div>
                {topic.open ? (
                  <button
                    type="button"
                    className="shrink-0 border border-border px-1.5 text-foreground hover:bg-hover"
                    onClick={() => {
                      topic.open?.run?.();
                      if (topic.open?.section) void openZaicodeSettings(topic.open.section);
                    }}
                  >
                    {fmt("zaicode.settings.helpSection.openLabel", { label: topic.open.label })}
                  </button>
                ) : null}
              </div>
              <ul className="flex flex-col gap-0.5 pl-3">
                {topic.lines.map((line) => (
                  <li key={line} className="list-disc text-foreground">
                    {line}
                  </li>
                ))}
              </ul>
              {articleOf(topic.id) ? (
                beginner || opened.has(topic.id) || query.trim() ? (
                  <>
                    <ZaicodeHelpArticle article={articleOf(topic.id)!} />
                    {!beginner ? (
                      <button type="button" className="self-start text-foreground-subtle underline decoration-dotted" onClick={() => toggleOpened(topic.id)}>
                        {fmt("zaicode.settings.helpSection.hideFull")}
                      </button>
                    ) : null}
                  </>
                ) : (
                  <button type="button" className="self-start text-foreground-subtle underline decoration-dotted hover:text-foreground" aria-expanded={false} onClick={() => toggleOpened(topic.id)}>
                    {fmt("zaicode.settings.helpSection.readFull")}
                  </button>
                )
              ) : null}
            </section>
          ))}
        </div>
      ))}
    </div>
  );
}
