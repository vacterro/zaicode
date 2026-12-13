import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, CheckCircle2, FolderOpen, Mail, XCircle } from "lucide-react";
import type { ZaicodeSaimailCheck, ZaicodeSaimailPostAction, ZaicodeSaimailPostStatus } from "@zcode/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useZaicodeSaimailConfig, useZaicodeSaimailDesk } from "@/zaicode/zaicodeSaimail.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

const CHECK_ICON = { ok: CheckCircle2, warn: AlertTriangle, fail: XCircle } as const;
const CHECK_TONE = { ok: "text-foreground-subtle", warn: "text-[var(--color-warning)]", fail: "text-destructive" } as const;

/** Whether a check's repair is the pairing button (it carries the whole repair for every pairing fix). */
const isPairFix = (check: ZaicodeSaimailCheck) => check.fix === "pair" || check.fix === "reset-desk";

/**
 * Settings -> ZAICODE -> SAIMAIL: the local mailbox folder of this machine's
 * operator seat. ZAICODE only reads headers from it; agents get it as
 * SAIMAIL_WORKSPACE on the next ZAICODE start (SAIPEN then counts unread
 * telegrams at turn entry). "Create mailbox" runs `saimail-local init` for the
 * operator seat, and only on that explicit click.
 *
 * "Delivery" is what makes a letter able to arrive at all. A sender must be
 * registered in BOTH mailboxes, or the letter never leaves (RECIPIENT_UNKNOWN)
 * or is refused on arrival (UNKNOWN_SENDER_KEY) into a folder nothing watched.
 * The agents' own desk is paired with the operator mailbox by one click, and a
 * test letter proves the whole chain.
 */
export function ZaicodeSaimailSettings() {
  const { intl } = useZCodeIntl();
  const t = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const platform = usePlatform();
  const { mailbox, desk } = useZaicodeSaimailDesk(null);
  const save = useZaicodeSaimailConfig((state) => state.set);
  const create = useZaicodeSaimailConfig((state) => state.create);
  const [draft, setDraft] = useState(mailbox ?? "");
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [post, setPost] = useState<ZaicodeSaimailPostStatus | null>(null);
  useEffect(() => setDraft(mailbox ?? ""), [mailbox]);
  const refreshPost = useCallback(() => {
    void platform
      .getZaicodeSaimailPost?.()
      .then(setPost)
      .catch(() => setPost(null));
  }, [platform]);
  useEffect(() => refreshPost(), [refreshPost, mailbox]);
  const supported = Boolean(platform.setZaicodeSaimailWorkspace);
  const canCreate = Boolean(platform.initZaicodeSaimailWorkspace);
  const trimmed = draft.trim();
  const dirty = trimmed !== (mailbox ?? "");

  const run = (action: () => Promise<string | null>) => {
    setError(null);
    setNotice(null);
    setBusy(true);
    void action()
      .then((message) => setNotice(message))
      .catch((caught: unknown) =>
        setError(caught instanceof Error ? caught.message : String(caught)),
      )
      .finally(() => setBusy(false));
  };

  const apply = (value: string | null) =>
    run(async () => {
      await save(platform, value);
      return value ? t("zaicode.saimail.settings.saved") : t("zaicode.saimail.settings.offNotice");
    });

  const createHere = (folder: string) =>
    run(async () => {
      const result = await create(platform, folder);
      refreshPost();
      if (!result.ok) {
        throw new Error(result.messageId ? t(result.messageId) : (result.message ?? ""));
      }
      return `${result.message ?? ""} ${t("zaicode.saimail.settings.createRestart")}`;
    });

  const runPost = (action: ZaicodeSaimailPostAction) =>
    run(async () => {
      const result = await platform.runZaicodeSaimailPost!(action);
      setPost(result.status);
      if (!result.ok) throw new Error(result.message);
      return result.message;
    });
  const canPost = Boolean(platform.runZaicodeSaimailPost);

  const browse = () => {
    void platform
      .selectDirectory()
      .then((folder) => {
        if (!folder) return;
        setDraft(folder);
        setNotice(null);
      })
      .catch((caught: unknown) =>
        setError(caught instanceof Error ? caught.message : String(caught)),
      );
  };

  const status = !mailbox
    ? t("zaicode.saimail.settings.statusOff")
    : desk
      ? t("zaicode.saimail.settings.statusConnected", { seat: desk.seat, count: desk.unread.length })
      : t("zaicode.saimail.settings.statusNotMailbox");

  return (
    <section className="rounded-xl border border-border bg-card p-4">
      <h2 className="flex items-center gap-2 text-ui-lg text-foreground">
        <Mail className="size-4" />
        SAIMAIL
      </h2>
      <p className="mt-1 text-ui-base text-foreground">{t("zaicode.saimail.what")}</p>
      <p className="mt-1 text-ui-xs text-foreground-subtle">
        {t("zaicode.saimail.settings.headersOnly")}
      </p>
      <div className="mt-3 flex items-center gap-2">
        <Input
          value={draft}
          disabled={!supported || busy}
          placeholder="C:\mail\operator"
          spellCheck={false}
          onChange={(event) => {
            setDraft(event.target.value);
            setNotice(null);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter" && dirty) apply(trimmed || null);
          }}
        />
        <Button
          size="sm"
          variant="ghost"
          disabled={!supported || busy}
          onClick={browse}
          title={t("zaicode.saimail.settings.browseTitle")}
        >
          <FolderOpen className="size-3.5" />
          {t("zaicode.saimail.settings.browse")}
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={!supported || busy || !dirty}
          onClick={() => apply(trimmed || null)}
        >
          {t("zaicode.action.save")}
        </Button>
        {mailbox ? (
          <Button
            size="sm"
            variant="ghost"
            disabled={!supported || busy}
            onClick={() => apply(null)}
          >
            {t("zaicode.saimail.settings.off")}
          </Button>
        ) : null}
      </div>
      <p className="mt-2 text-ui-xs text-foreground">{status}</p>
      {canCreate && !mailbox && !trimmed ? (
        <div className="mt-2 flex items-center gap-2">
          <Button
            size="sm"
            variant="secondary"
            disabled={busy}
            data-zaicode-saimail-enable
            onClick={() => createHere("")}
          >
            <Mail className="size-3.5" />
            {busy ? t("zaicode.saimail.settings.working") : t("zaicode.action.enable")}
          </Button>
        </div>
      ) : null}
      {canCreate && trimmed && (dirty || !desk) ? (
        <div className="mt-2 flex items-center gap-2">
          <Button
            size="sm"
            variant="secondary"
            disabled={busy}
            onClick={() => createHere(trimmed)}
            title={`saimail-local init --workspace "${trimmed}" --seat operator`}
          >
            <Mail className="size-3.5" />
            {busy ? t("zaicode.saimail.settings.working") : t("zaicode.saimail.settings.createHere")}
          </Button>
          <span className="min-w-0 truncate text-ui-xs text-foreground-subtle">
            {t("zaicode.saimail.settings.createHereHint")}
          </span>
        </div>
      ) : null}
      {!supported ? (
        <p className="mt-1 text-ui-xs text-destructive">
          {t("zaicode.saimail.settings.unsupported")}
        </p>
      ) : null}
      {post && post.overall !== "off" ? (
        <div className="mt-3 border-t border-border pt-3" data-zaicode-saimail-delivery={post.overall}>
          <h3 className="text-ui-base text-foreground">{t("zaicode.saimail.settings.deliveryTitle")}</h3>
          <p className="mt-1 text-ui-xs text-foreground-subtle">
            {t("zaicode.saimail.settings.deliveryHint")}
          </p>
          <ul className="mt-2 flex flex-col gap-1" role="list">
            {post.checks.map((check) => {
              const Icon = CHECK_ICON[check.level];
              return (
                <li key={check.id} className="flex items-start gap-2 text-ui-xs" data-zaicode-saimail-check={check.id} data-level={check.level}>
                  <Icon className={`mt-0.5 size-3.5 shrink-0 ${CHECK_TONE[check.level]}`} aria-hidden />
                  <span className="min-w-0">
                    <span className="text-foreground">{check.title}</span>
                    <span className="text-foreground-subtle"> — {check.detail}</span>
                  </span>
                </li>
              );
            })}
          </ul>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="secondary"
              disabled={!canPost || busy || !post.cli.found || !post.operatorSeat}
              onClick={() => runPost("pair")}
              title={t("zaicode.saimail.settings.pairTitle")}
            >
              {busy
                ? t("zaicode.saimail.settings.working")
                : post.deskReady
                  ? t("zaicode.saimail.settings.pairRepair")
                  : t("zaicode.saimail.settings.pairSetup")}
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={!canPost || busy || !post.deskReady}
              onClick={() => runPost("test-letter")}
              title={t("zaicode.saimail.settings.testLetterTitle")}
            >
              {t("zaicode.saimail.settings.testLetter")}
            </Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={refreshPost}>
              {t("zaicode.saimail.settings.checkAgain")}
            </Button>
            {post.checks.some(isPairFix) && !post.deskReady ? (
              <span className="text-ui-xs text-foreground-subtle">{t("zaicode.saimail.settings.nothingSent")}</span>
            ) : null}
          </div>
          <p className="mt-1 text-ui-xs text-foreground-subtle" title={post.deskPath}>
            {t("zaicode.saimail.settings.agentDesk", { path: post.deskPath })}
          </p>
        </div>
      ) : null}
      {notice ? <p className="mt-1 text-ui-xs text-foreground-subtle">{notice}</p> : null}
      {error ? <p className="mt-1 text-ui-xs text-destructive">{error}</p> : null}
    </section>
  );
}
