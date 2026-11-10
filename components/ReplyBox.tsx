"use client";

import { useCallback, useEffect, useRef, useState, useTransition } from "react";
import { useKeyboardInset } from "@/lib/use-visual-viewport";
import { cn } from "@/lib/cn";
import { keepTicketOpen, reassignBack, sendReply } from "@/app/actions";
import { isEmptyHtml } from "@/lib/html";
import { useHotkey } from "@/lib/shortcuts";
import RichTextEditor, {
  type RichTextEditorHandle,
} from "@/components/RichTextEditor";
import Button from "@/components/ui/Button";
import Tooltip from "@/components/ui/Tooltip";
import { useToast } from "@/components/ui/Toast";
import MacroPicker, { type Macro } from "@/components/MacroPicker";
import ReplyWindowNotice from "@/components/ReplyWindowNotice";
import type { ReplyWindow } from "@/lib/meta/window";
import { useShopify } from "@/components/ShopifyContext";
import {
  expandMacro,
  hasUnresolvedOrder,
  orderVariableValues,
} from "@/lib/shopify/macros";
import {
  AlertTriangleIcon,
  CopyIcon,
  LockIcon,
  MailIcon,
  PaperclipIcon,
  RefreshIcon,
  SendIcon,
  UserIcon,
  XIcon,
} from "@/components/ui/icons";
import { useComposerAttachments } from "@/components/useComposerAttachments";
import { ACCEPT_ATTRIBUTE } from "@/lib/uploads/limits";
import { isInlineSafe } from "@/lib/attachments";

type Mode = "reply" | "note";

/** An attachment already on the ticket, offered for re-sending. */
export interface TicketAttachmentRef {
  id: string;
  filename: string;
  mime_type: string | null;
}

export default function ReplyBox({
  ticketId,
  macros,
  customerFirstName,
  sendingAs,
  emailCapable,
  assignedToOther,
  replyWindow = null,
  ticketAttachments = [],
}: {
  ticketId: string;
  macros: Macro[];
  customerFirstName: string;
  /** Display name of the owner, when it's someone other than the reader. */
  assignedToOther: string | null;
  /** Gmail address this agent's replies leave from, if connected. */
  sendingAs: string | null;
  /** False for tickets with no customer email — replies are stored only. */
  emailCapable: boolean;
  /** Present only on Instagram/Messenger tickets. */
  replyWindow?: ReplyWindow | null;
  /** Attachments already on this ticket, offered for re-sending to the customer. */
  ticketAttachments?: TicketAttachmentRef[];
}) {
  // Holds HTML from the editor; the server sanitizes it and derives the
  // canonical plain text.
  const [body, setBody] = useState("");
  const [mode, setMode] = useState<Mode>("reply");
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const editorRef = useRef<RichTextEditorHandle>(null);
  const toast = useToast();
  const keyboardInset = useKeyboardInset();

  // Attachments: freshly-uploaded files and picks from the ticket's own
  // attachments. Only ever sent on a public reply — a note is internal.
  const uploads = useComposerAttachments();
  const [reuseIds, setReuseIds] = useState<string[]>([]);
  const [showTicketPicker, setShowTicketPicker] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const hasAttachments = uploads.items.length > 0 || reuseIds.length > 0;

  const toggleReuse = useCallback((id: string) => {
    setReuseIds((current) =>
      current.includes(id) ? current.filter((x) => x !== id) : [...current, id]
    );
  }, []);

  // True while a file is being dragged over the composer — drives the "Drop to
  // attach" overlay. Desktop only in practice; touch has no file drag.
  const [dragging, setDragging] = useState(false);

  /**
   * The ONE entry point for files, however they arrive — the Attach button, a
   * drag-and-drop, or a pasted screenshot. All three go through
   * `uploads.addFiles`, so all three get the HEIC→JPEG conversion and the size
   * checks. Notes never attach (they are internal), so files are ignored there.
   */
  const receiveFiles = useCallback(
    (files: File[]) => {
      if (mode === "note" || !files.length) return;
      uploads.addFiles(files);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [mode, uploads.addFiles]
  );

  /**
   * Drafts survive the app being backgrounded.
   *
   * On a phone this is not a nicety. Answering a ticket means switching to
   * Shopify or the camera roll and back, and iOS discards the page freely
   * under memory pressure — losing a half-written reply each time is what
   * makes people stop replying from their phone.
   *
   * Keyed per ticket AND per mode, so a note draft can't reappear as a public
   * reply, which is the one way this could do harm.
   */
  const draftKey = `blanks-draft:${ticketId}:${mode}`;

  useEffect(() => {
    try {
      const saved = window.localStorage.getItem(draftKey);
      if (saved && isEmptyHtml(body)) editorRef.current?.append(saved);
    } catch {
      // Private mode, or storage full. A composer that throws on load would
      // be worse than one that forgets.
    }
    // Only when the ticket or mode changes — not on every keystroke.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftKey]);

  useEffect(() => {
    try {
      if (isEmptyHtml(body)) window.localStorage.removeItem(draftKey);
      else window.localStorage.setItem(draftKey, body);
    } catch {
      /* see above */
    }
  }, [body, draftKey]);

  const isNote = mode === "note";
  const empty = isEmptyHtml(body);
  // A closed Meta window blocks a public reply but never an internal note —
  // the team can still talk about a ticket they cannot answer.
  const socialBlocked = Boolean(replyWindow && !replyWindow.canSend) && !isNote;
  const { primaryOrder } = useShopify();
  // A macro that couldn't find an order leaves a loud placeholder rather than
  // a blank. Sending "Your order  has shipped" is worse than a visible fault.
  const unresolvedOrder = hasUnresolvedOrder(body);

  /**
   * COLLAPSED BY DEFAULT ON A PHONE.
   *
   * The full composer measures 257px on an iPhone 13 — mode tabs, editor,
   * macro and attachment controls, the assignee line, the send row — against a
   * 664px viewport. With the header and the context bar that left the thread
   * 251px, and the thread is what people opened the ticket to read.
   *
   * So it idles as a single tap target and expands on focus, which is what
   * every messaging app does and therefore what a thumb already expects.
   * Desktop is untouched: there the 257px costs nothing.
   *
   * `expanded` is DERIVED, not just a flag. A draft or a failed send holds it
   * open on its own, so the composer can never collapse over text somebody
   * wrote or an error they have not read.
   */
  const [openedByTap, setOpenedByTap] = useState(false);
  const wantsFocus = useRef(false);
  const expanded =
    openedByTap || !isEmptyHtml(body) || Boolean(error) || hasAttachments;

  const expand = useCallback(() => {
    wantsFocus.current = true;
    setOpenedByTap(true);
  }, []);

  // Focus AFTER the commit that reveals the editor. Focusing a display:none
  // element silently does nothing, so this cannot be done in the click
  // handler — the editor is still hidden at that point.
  useEffect(() => {
    if (!expanded || !wantsFocus.current) return;
    wantsFocus.current = false;
    editorRef.current?.focus();
  }, [expanded]);

  const focusComposer = useCallback((next: Mode) => {
    setMode(next);
    wantsFocus.current = true;
    setOpenedByTap(true);
    // Defer so the editor has re-rendered into the new mode first.
    requestAnimationFrame(() => editorRef.current?.focus());
  }, []);

  useHotkey("r", useCallback(() => focusComposer("reply"), [focusComposer]));
  useHotkey("n", useCallback(() => focusComposer("note"), [focusComposer]));

  function applyMacro(macro: Macro) {
    // Order variables come from the context the sidebar already fetched, so
    // inserting a macro costs no extra Shopify call.
    const text = expandMacro(macro.body, {
      "customer.first_name": customerFirstName || "there",
      ...orderVariableValues(primaryOrder),
    });
    // Macros are stored as plain text — escape it and convert newlines
    // before it enters an HTML editor.
    const html = text
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/\n/g, "<br />");
    editorRef.current?.append(html);
  }

  function submit() {
    if (empty || pending) return;
    // Never send while an upload is in flight, failed, or over the size cap —
    // a reply that leaves without the photo the agent attached (or fails at
    // Gmail after they think it sent) is the failure this must not produce.
    if (!isNote && uploads.blockingSend) return;
    setError(null);
    const attachments =
      !isNote && (uploads.grants.length || reuseIds.length)
        ? { grants: uploads.grants, reuseIds }
        : undefined;
    startTransition(async () => {
      const res = await sendReply(ticketId, body, isNote, attachments);
      if (res?.error) {
        setError(res.error);
        return;
      }
      // Stored successfully — clear the draft even if delivery failed, since
      // resending the same text would post a duplicate to the thread.
      editorRef.current?.clear();
      uploads.reset();
      setReuseIds([]);
      setShowTicketPicker(false);
      // Back to a single line, the way a message thread behaves once the
      // message has gone.
      setOpenedByTap(false);
      try {
        window.localStorage.removeItem(draftKey);
      } catch {
        /* nothing to clean up if storage is unavailable */
      }
      /**
       * THE ESCAPE HATCH from resolve-on-reply.
       *
       * A reply that asks the customer a question is the case where resolving
       * is wrong — the ticket leaves the queue and nobody comes back to it.
       * So the confirmation names what happened ("Reply sent · resolved")
       * rather than just confirming the send, and offers the way back.
       *
       * 12 seconds, not the 8 an action normally gets: this is a decision, not
       * an undo of a mistake, and the reader has to notice the ticket changed
       * state before deciding whether they meant it.
       */
      const keepOpen = res?.resolved
        ? {
            duration: 12000,
            action: {
              label: "Keep open",
              onClick: () => {
                keepTicketOpen(ticketId).then((r) => {
                  if (r?.error) toast(r.error, { tone: "error" });
                  else toast("Kept open", { tone: "info" });
                });
              },
            },
          }
        : {};

      if (res?.warning) toast(res.warning, { tone: "error", ...keepOpen });
      else if (isNote) toast("Note added", { tone: "success" });
      else
        toast(
          res?.resolved
            ? emailCapable
              ? "Reply sent · ticket resolved"
              : "Reply saved · ticket resolved"
            : emailCapable
              ? "Reply sent"
              : "Reply saved to thread",
          { tone: "success", ...keepOpen }
        );

      // Surfaced separately so the assignment isn't a silent side effect of
      // hitting send.
      if (res?.claimed) {
        toast("This ticket is now assigned to you", { tone: "info" });
      }

      /**
       * REASSIGNED FROM SOMEONE ELSE.
       *
       * Its own toast rather than crammed into the resolve line — two short
       * facts read better than one long one, and each carries its OWN undo.
       * Undoing the reassign (this) and keeping the ticket open (above) are
       * independent: they update different columns and neither reverts the
       * other. 12 seconds, matching the resolve escape hatch, because both are
       * decisions rather than slips.
       */
      if (res?.reassignedFromId) {
        const prevId = res.reassignedFromId;
        const prevName = res.reassignedFrom ?? "the previous owner";
        toast(`Reassigned to you from ${prevName}`, {
          tone: "info",
          duration: 12000,
          action: {
            label: "Undo",
            onClick: () => {
              reassignBack(ticketId, prevId).then((r) => {
                if (r?.error) toast(r.error, { tone: "error" });
                else toast(`Reassigned back to ${prevName}`, { tone: "info" });
              });
            },
          },
        });
      }
    });
  }

  return (
    <div
      // Lifted by exactly what the keyboard covers. iOS does not shrink the
      // layout viewport for the keyboard, so without this the composer sits
      // behind it and you type into something you cannot see.
      style={keyboardInset ? { paddingBottom: keyboardInset } : undefined}
      className={cn(
        "sticky bottom-0 z-20 flex-none border-t px-3 transition-colors duration-panel ease-out sm:px-6 sm:py-3",
        // Tighter while collapsed: a one-line target does not need a full
        // composer's padding, and this is the row sitting on the conversation.
        expanded ? "pb-safe-3 pt-3" : "pb-safe-2 pt-2 sm:pb-safe-3 sm:pt-3",
        // The whole surface turns amber in note mode — the strongest
        // available signal that this will not reach the customer.
        isNote ? "border-warning-border bg-warning-bg" : "border-subtle bg-panel"
      )}
      // Focus leaving the composer entirely collapses it — but ONLY when it is
      // empty. `relatedTarget` inside the container means the tap went to the
      // macro picker, the mode tabs or Send, none of which should fold the
      // thing being used. A null relatedTarget is a real exit (iOS gives that
      // for a tap on the page background), so it collapses.
      onBlur={(event) => {
        if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
        if (isEmptyHtml(body)) setOpenedByTap(false);
      }}
    >
      {/* IDLE — phone only. Never rendered from sm up, where the full composer
          is always present and this would just be a lid on an open box. */}
      {!expanded && (
        <div className="flex w-full items-center gap-2 sm:hidden">
          <button
            type="button"
            onClick={expand}
            className={cn(
              "flex h-11 min-w-0 flex-1 items-center gap-3 rounded-md border px-3 text-left",
              isNote
                ? "border-warning-border bg-panel/60"
                : "border-subtle bg-surface"
            )}
          >
            <span className="min-w-0 flex-1 truncate text-body text-tertiary">
              {isNote ? "Internal note — only the team sees this…" : "Write a reply…"}
            </span>
            {/* Shown disabled rather than hidden. Collapsed implies empty, so it
                can never be live here — but it is the landmark that says what
                this row is for, and an empty row with only grey text reads as a
                label rather than a control. */}
            <span
              aria-hidden="true"
              className={cn(
                "flex h-8 w-8 flex-none items-center justify-center rounded-md",
                isNote ? "text-warning-text/50" : "text-tertiary/60"
              )}
            >
              <SendIcon size={16} />
            </span>
          </button>

          {/* Attach WITHOUT expanding first.
              The team answers from phones, where the paperclip only ever lived
              inside the expanded composer — so a photo meant reaching for a
              control two taps away, and `upload_grants` has zero outbound rows
              to show for it. The hidden file input lives in the collapsed
              subtree below but stays mounted, so clicking it here opens the
              picker directly; choosing a file sets `hasAttachments`, which
              derives `expanded` true and reveals the chip and progress.
              Notes are internal, so they never attach. */}
          {!isNote && (
            <button
              type="button"
              aria-label="Attach a photo or file"
              onClick={() => fileInputRef.current?.click()}
              // Labeled, not a bare icon: a teammate didn't notice the old
              // paperclip at all. 44px tall (Apple's min), 20px icon, and a
              // defined border + secondary text so it reads as a control rather
              // than disappearing into the bar. "Photo" is the short label that
              // fits beside the full-width "Write a reply…" pill at 390px.
              className="flex h-11 min-w-11 flex-none items-center justify-center gap-1.5 rounded-md border border-strong bg-surface px-3 text-label font-medium text-secondary active:bg-gray-100"
            >
              <PaperclipIcon size={20} />
              Photo
            </button>
          )}
        </div>
      )}

      <div
        className={cn(
          "relative mx-auto w-full max-w-[680px]",
          // Hidden, not unmounted: the editor holds the draft, and tearing it
          // down on every collapse would drop text mid-sentence.
          !expanded && "hidden sm:block"
        )}
        // Drag a file anywhere onto the composer (desktop). Notes never attach,
        // so the overlay only arms for a reply. preventDefault on dragover is
        // what makes the element a drop target; on drop it is what stops the
        // contenteditable from inserting the image as markup.
        onDragOver={(e) => {
          if (isNote) return;
          if (Array.from(e.dataTransfer.types).includes("Files")) {
            e.preventDefault();
            if (!dragging) setDragging(true);
          }
        }}
        onDragLeave={(e) => {
          // Only when the pointer actually leaves the composer, not when it
          // crosses between children.
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
            setDragging(false);
          }
        }}
        onDrop={(e) => {
          if (isNote) return;
          e.preventDefault();
          setDragging(false);
          receiveFiles(Array.from(e.dataTransfer.files ?? []));
        }}
      >
        {dragging && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center gap-2 rounded-md border-2 border-dashed border-brand-500 bg-brand-50/90 text-label font-medium text-brand-800"
          >
            <PaperclipIcon size={20} />
            Drop to attach
          </div>
        )}
        {/* flex-wrap + an ml-auto right cluster: at 390px the Attach/Macros
            group drops to its own line rather than forcing a horizontal
            scroll, and never crowds the Send button (which lives on its own
            row below). */}
        <div className="mb-2 flex flex-wrap items-center gap-2">
          {/* Segmented control */}
          <div
            role="tablist"
            aria-label="Reply mode"
            className={cn(
              "inline-flex rounded-sm p-0.5",
              isNote ? "bg-warning-border/50" : "bg-gray-100"
            )}
          >
            {(["reply", "note"] as Mode[]).map((m) => (
              <button
                key={m}
                role="tab"
                aria-selected={mode === m}
                onClick={() => setMode(m)}
                className={cn(
                  // 36px on a phone: this is the control that decides whether
                  // the customer sees what you are typing, so it must not be a
                  // 24px target next to a 44px one.
                  "flex h-9 items-center gap-1.5 rounded-[4px] px-3 text-label font-medium sm:h-6 sm:px-2.5 sm:text-caption",
                  "transition-colors duration-micro ease-out",
                  mode === m
                    ? "bg-panel text-primary shadow-sm"
                    : "text-secondary hover:text-primary"
                )}
              >
                {m === "note" ? <LockIcon size={12} /> : <MailIcon size={12} />}
                {m === "note" ? "Internal note" : "Reply"}
              </button>
            ))}
          </div>

          {/* ml-auto rather than a flex-1 spacer so the group can wrap as a
              unit on a narrow screen. Attaching is for customer-facing
              replies; a note is internal. */}
          <div className="ml-auto flex items-center gap-2">
            {!isNote && macros.length > 0 && (
              <MacroPicker macros={macros} onPick={applyMacro} />
            )}

            {!isNote && (
              <>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept={ACCEPT_ATTRIBUTE}
                  multiple
                  className="hidden"
                  onChange={(event) => {
                    receiveFiles(Array.from(event.target.files ?? []));
                    // Let the same file be picked again after a remove.
                    event.target.value = "";
                  }}
                />
                {ticketAttachments.length > 0 && (
                  <Tooltip content="Attach a file already on this ticket">
                    <Button
                      variant="ghost"
                      size="sm"
                      iconOnly
                      aria-label="Attach from this ticket"
                      onClick={() => setShowTicketPicker((v) => !v)}
                    >
                      <CopyIcon size={14} />
                    </Button>
                  </Tooltip>
                )}
                {/* Labeled, bordered, 44px on touch / 36px on desktop, 20px
                    icon. The old ghost icon-only paperclip was the control a
                    teammate missed; this reads as a button. Drag a file onto
                    the composer or paste a screenshot work too. */}
                <button
                  type="button"
                  aria-label="Attach a photo or file"
                  onClick={() => fileInputRef.current?.click()}
                  className="flex h-11 flex-none items-center gap-1.5 rounded-md border border-strong bg-surface px-3 text-label font-medium text-secondary transition-colors hover:bg-gray-50 hover:text-primary sm:h-9"
                >
                  <PaperclipIcon size={20} />
                  Attach
                </button>
              </>
            )}
          </div>
        </div>

        <RichTextEditor
          ref={editorRef}
          value={body}
          onChange={setBody}
          onSubmit={submit}
          onPasteFiles={receiveFiles}
          tone={isNote ? "note" : "default"}
          placeholder={
            isNote
              ? "Internal note — only the team sees this…"
              : "Write a reply…"
          }
        />

        {/* ATTACHMENTS — replies only. Picker for the ticket's own files, then
            the chips for everything queued to send, with per-file progress. */}
        {!isNote && (showTicketPicker || hasAttachments) && (
          <div className="mt-2 space-y-2">
            {showTicketPicker && ticketAttachments.length > 0 && (
              <div className="rounded-md border border-subtle bg-surface p-2">
                <p className="mb-1.5 text-caption text-tertiary">
                  Attach a file already on this ticket
                </p>
                <div className="flex flex-wrap gap-1.5">
                  {ticketAttachments.map((att) => {
                    const selected = reuseIds.includes(att.id);
                    return (
                      <button
                        key={att.id}
                        type="button"
                        onClick={() => toggleReuse(att.id)}
                        className={cn(
                          "flex max-w-[180px] items-center gap-1.5 rounded-full border px-2 py-1 text-caption",
                          selected
                            ? "border-brand-500 bg-brand-50 text-brand-800"
                            : "border-subtle text-secondary hover:border-strong"
                        )}
                      >
                        {isInlineSafe(att.mime_type) ? (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img
                            src={`/api/attachments/${att.id}?inline=1`}
                            alt=""
                            className="h-4 w-4 flex-none rounded object-cover"
                          />
                        ) : (
                          <PaperclipIcon size={12} className="flex-none" />
                        )}
                        <span className="truncate">{att.filename}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {hasAttachments && (
              <div className="flex flex-wrap gap-1.5">
                {reuseIds.map((id) => {
                  const att = ticketAttachments.find((a) => a.id === id);
                  return (
                    <span
                      key={`reuse-${id}`}
                      className="flex max-w-[200px] items-center gap-1.5 rounded-full border border-subtle bg-surface px-2 py-1 text-caption text-secondary"
                    >
                      <PaperclipIcon size={12} className="flex-none text-tertiary" />
                      <span className="truncate">{att?.filename ?? "attachment"}</span>
                      <button
                        type="button"
                        onClick={() => toggleReuse(id)}
                        aria-label="Remove attachment"
                        className="flex-none text-tertiary hover:text-primary"
                      >
                        <XIcon size={12} />
                      </button>
                    </span>
                  );
                })}
                {uploads.items.map((it) => (
                  <span
                    key={`up-${it.id}`}
                    className={cn(
                      "flex max-w-[220px] items-center gap-1.5 rounded-full border px-2 py-1 text-caption",
                      it.status === "failed"
                        ? "border-danger-border bg-danger-bg text-danger-text"
                        : "border-subtle bg-surface text-secondary"
                    )}
                  >
                    <PaperclipIcon size={12} className="flex-none text-tertiary" />
                    <span className="truncate">{it.file.name}</span>
                    {it.status === "uploading" && (
                      <span className="tnum flex-none text-tertiary">{it.progress}%</span>
                    )}
                    {it.status === "failed" && (
                      <button
                        type="button"
                        onClick={() => uploads.retry(it.id)}
                        aria-label="Retry upload"
                        className="flex-none hover:text-primary"
                      >
                        <RefreshIcon size={12} />
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => uploads.remove(it.id)}
                      aria-label="Remove attachment"
                      className="flex-none text-tertiary hover:text-primary"
                    >
                      <XIcon size={12} />
                    </button>
                  </span>
                ))}
              </div>
            )}

            {uploads.capMessage && (
              <p className="flex items-center gap-1.5 text-caption text-danger-text">
                <AlertTriangleIcon size={12} className="flex-none" />
                {uploads.capMessage}
              </p>
            )}
            {uploads.hasFailed && !uploads.capMessage && (
              <p className="flex items-center gap-1.5 text-caption text-danger-text">
                <AlertTriangleIcon size={12} className="flex-none" />
                An attachment didn&rsquo;t upload — retry or remove it before sending.
              </p>
            )}
          </div>
        )}

        {/* Context, not a warning and not a block: covering someone else's
            ticket is normal, but sending without noticing whose it is isn't.
            Auto-assign deliberately won't take it from them. */}
        {unresolvedOrder && !isNote && (
          <p className="mt-2 flex items-center gap-1.5 text-caption text-danger-text">
            <AlertTriangleIcon size={12} className="flex-none" />
            This reply still contains an unresolved order placeholder — no order
            was found to fill it in.
          </p>
        )}

        {replyWindow && !isNote && (
          <div className="mt-2">
            <ReplyWindowNotice initial={replyWindow} />
          </div>
        )}

        {assignedToOther && !isNote && (
          <p className="mt-2 flex items-center gap-1.5 text-caption text-tertiary">
            <UserIcon size={12} className="flex-none" />
            Assigned to <span className="text-secondary">{assignedToOther}</span>
          </p>
        )}

        <div className="mt-2 flex items-center gap-3">
          <div className="min-w-0 flex-1 text-caption">
            {error ? (
              <span className="text-danger-text">{error}</span>
            ) : isNote ? (
              <span className="text-warning-text">
                Visible to the team only — never sent to the customer.
              </span>
            ) : !emailCapable ? (
              <span className="text-tertiary">
                No email address on this ticket — the reply is saved to the
                thread only.
              </span>
            ) : sendingAs ? (
              <span className="truncate text-tertiary">
                Sending as <span className="text-secondary">{sendingAs}</span>
              </span>
            ) : (
              <span className="text-danger-text">
                No Gmail connected — connect it in Settings to send email.
              </span>
            )}
          </div>

          <span className="hidden flex-none text-caption text-tertiary sm:inline">
            ⌘↵
          </span>
          <Button
            variant={isNote ? "secondary" : "primary"}
            size="md"
            onClick={submit}
            loading={pending}
            disabled={empty || socialBlocked || (!isNote && uploads.blockingSend)}
            className="h-12 flex-none px-5 sm:h-9 sm:px-3.5"
          >
            {isNote ? "Add note" : "Send reply"}
          </Button>
        </div>
      </div>
    </div>
  );
}
