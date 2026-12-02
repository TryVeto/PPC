import "./excalidraw-assets";
import "@excalidraw/excalidraw/index.css";
import { useCallback, useRef, useState } from "react";
import { CaptureUpdateAction, Excalidraw, MainMenu, convertToExcalidrawElements, hashElementsVersion } from "@excalidraw/excalidraw";
import type { AppState, BinaryFiles, ExcalidrawImperativeAPI, ExcalidrawInitialDataState } from "@excalidraw/excalidraw/types";
import type { ExcalidrawEmbeddableElement, OrderedExcalidrawElement } from "@excalidraw/excalidraw/element/types";
import { MessageCircle, Plus, RefreshCw } from "lucide-react";
import { canvasCardLink, canvasCardSchema, canvasText, isCanvasHttpsUrl, type Canvas, type CanvasElement } from "@paperclipai/shared";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useChatRailSelection } from "@/components/chat-rail/selectionContext";
import { useCurrentAccountGuard } from "@/hooks/useAccountBoundMutation";
import { useNavigate } from "@/lib/router";
import { useResolvedTheme } from "@/context/ThemeContext";
import { CanvasInsert, type CanvasInsertValue } from "./CanvasInsert";
import { loadCanvasCard } from "./canvas-cards";
import { CanvasPpcCard } from "./CanvasPpcCard";
import { useCanvasSave } from "./useCanvasSave";

function sceneState(state: AppState) {
  return {
    viewBackgroundColor: /^#[a-f\d]{3,8}$/i.test(state.viewBackgroundColor) ? state.viewBackgroundColor : undefined,
    gridSize: state.gridSize,
    gridStep: state.gridStep,
    gridModeEnabled: state.gridModeEnabled,
  };
}

export function CanvasEditor({ canvas, userId, conflict, onReload }: {
  canvas: Canvas; userId: string | null; conflict: boolean; onReload: (canvas: Canvas, conflict: boolean) => void;
}) {
  const theme = useResolvedTheme();
  const navigate = useNavigate();
  const isCurrentAccount = useCurrentAccountGuard();
  const openSelection = useChatRailSelection();
  const api = useRef<ExcalidrawImperativeAPI | null>(null);
  const [ready, setReady] = useState(false);
  const [inserting, setInserting] = useState(false);
  const [linkError, setLinkError] = useState(false);
  const [hasSelection, setHasSelection] = useState(false);
  const [title, setTitle] = useState(canvas.title);
  const [checkedTitle, setCheckedTitle] = useState(canvas.title);
  const latestTitle = useRef(canvas.title);
  const [showConflict, setShowConflict] = useState(conflict);
  const initial = useRef({
    elements: canvas.scene.elements as unknown as ExcalidrawInitialDataState["elements"],
    files: canvas.scene.files as BinaryFiles,
    appState: canvas.scene.appState,
    scrollToContent: true,
  } satisfies ExcalidrawInitialDataState);
  const version = useRef<string | null>(null);
  const save = useCanvasSave(canvas, onReload);
  const receiveApi = useCallback((editor: ExcalidrawImperativeAPI) => {
    api.current = editor;
    setReady(true);
  }, []);

  function change(elements: readonly OrderedExcalidrawElement[], state: AppState, files: BinaryFiles) {
    setHasSelection(Object.keys(state.selectedElementIds).length > 0);
    if (state.isLoading) return;
    const appState = sceneState(state);
    const signature = `${hashElementsVersion(elements)}|${JSON.stringify(appState)}|${Object.keys(files).sort().join(",")}`;
    if (signature === version.current) return;
    const first = version.current === null;
    version.current = signature;
    if (!first) save.schedule({ scene: { elements: [...elements] as unknown as CanvasElement[], files, appState }, title: latestTitle.current });
  }

  function rename() {
    const editor = api.current;
    const next = title.trim() || checkedTitle;
    setTitle(next);
    if (!editor || next === checkedTitle) return;
    latestTitle.current = next;
    setCheckedTitle(next);
    save.schedule({
      scene: {
        elements: [...editor.getSceneElementsIncludingDeleted()] as unknown as CanvasElement[],
        files: editor.getFiles(),
        appState: sceneState(editor.getAppState()),
      },
      title: next,
    });
  }

  function insert(value: CanvasInsertValue) {
    const editor = api.current;
    if (!editor) return;
    const { scrollX, scrollY, width, height, zoom } = editor.getAppState();
    const isCard = "card" in value;
    const w = isCard ? 300 : 480;
    const h = isCard ? 120 : 300;
    let x = -scrollX + width / zoom.value / 2 - w / 2;
    let y = -scrollY + height / zoom.value / 2 - h / 2;
    const existing = editor.getSceneElements();
    // Leave room for whatever is already visible at the insertion point.
    const overlaps = existing.filter(item => item.x < x + w + 24 && item.x + item.width + 24 > x)
      .sort((a, b) => a.y - b.y);
    for (const item of overlaps) {
      if (item.y >= y + h + 24) break;
      y = Math.max(y, item.y + item.height + 24);
    }
    // The public converter constructs shape fields, but expects embeddables
    // to arrive fully formed. Start from a shape and let the scene order it.
    const [shape] = convertToExcalidrawElements([{ type: "rectangle", x, y, width: w, height: h }]);
    if (!shape) return;
    const added: ExcalidrawEmbeddableElement = {
      ...shape,
      type: "embeddable",
      roughness: 0,
      index: null,
      link: isCard ? canvasCardLink : value.url,
      customData: isCard ? { canvasCard: value.card } : undefined,
    };
    editor.updateScene({
      elements: [...editor.getSceneElementsIncludingDeleted(), added],
      appState: { selectedElementIds: { [added.id]: true } },
      captureUpdate: CaptureUpdateAction.IMMEDIATELY,
    });
    editor.scrollToContent([added], { animate: true });
    setInserting(false);
  }

  const showEmbed = useCallback((element: { link: string | null; customData?: Record<string, unknown> }) => {
    if (!element.link || !isCanvasHttpsUrl(element.link)) {
      return <div className="grid size-full place-items-center bg-card text-sm text-muted-foreground">HTTPS links only</div>;
    }
    if (element.link === canvasCardLink) {
      const result = canvasCardSchema.safeParse(element.customData?.canvasCard);
      const agentName = typeof element.customData?.agentName === "string" ? element.customData.agentName : undefined;
      return result.success
        ? <CanvasPpcCard companyId={canvas.companyId} userId={userId} card={result.data} agentName={agentName} />
        : <div className="grid size-full place-items-center bg-card text-sm text-muted-foreground">PPC item unavailable</div>;
    }
    return <iframe title={element.link} src={element.link} loading="lazy" className="size-full bg-card"
      sandbox="allow-scripts allow-forms allow-presentation" referrerPolicy="no-referrer" />;
  }, [canvas.companyId, userId]);

  const busy = save.state === "reloading" || save.state === "conflict";
  return <section aria-label="Canvas editor" className="flex h-[calc(100dvh_-_var(--sz-calc-14)_-_var(--sz-80px))] min-h-0 min-w-0 flex-col gap-3 md:h-full">
    <header className="flex shrink-0 flex-wrap items-center gap-2">
      <Input aria-label="Canvas title" value={title} maxLength={200} className="w-auto grow text-lg font-semibold md:grow-0"
        onChange={event => setTitle(event.target.value)} onBlur={rename} onKeyDown={event => {
          if (event.key === "Enter") event.currentTarget.blur();
        }} disabled={busy} />
      <div className="ml-auto flex flex-wrap items-center gap-2">
        <span className="text-xs text-muted-foreground" role="status">
          {save.state === "saved" ? "Saved" : save.state === "pending" || save.state === "saving" ? "Saving…" : save.state === "reloading" ? "Reloading…" : ""}
        </span>
        <Button type="button" variant="ghost" size="icon-sm" title="Refresh canvas" aria-label="Refresh canvas"
          disabled={save.state !== "saved"} onClick={() => void save.reload()}><RefreshCw aria-hidden /></Button>
        {openSelection && <Button type="button" variant="outline" size="sm" disabled={!hasSelection || busy}
          onClick={event => {
            const editor = api.current;
            if (!editor) return;
            const selected = new Set(Object.keys(editor.getAppState().selectedElementIds));
            const text = canvasText(editor.getSceneElements() as unknown as CanvasElement[], selected);
            if (text) openSelection({ canvasId: canvas.id, title: checkedTitle, text }, event.currentTarget);
          }}><MessageCircle aria-hidden /> Ask about selection</Button>}
        <Button type="button" size="sm" disabled={!ready || busy} onClick={() => setInserting(true)}><Plus aria-hidden /> Add from PPC</Button>
      </div>
    </header>
    {showConflict && <div role="status" className="flex shrink-0 items-center justify-between gap-2 rounded-md border border-border bg-muted px-3 py-2 text-sm">
      <span>Someone saved a newer revision. This canvas reloaded their changes.</span>
      <Button size="sm" variant="ghost" onClick={() => setShowConflict(false)}>Dismiss</Button>
    </div>}
    {linkError && <div role="alert" className="flex shrink-0 items-center gap-2 text-sm text-destructive">
      This PPC item is unavailable.
      <Button size="sm" variant="ghost" onClick={() => setLinkError(false)}>Dismiss</Button>
    </div>}
    {save.error && <div role="alert" className="flex shrink-0 items-center gap-2 text-sm text-destructive">
      {save.error}
      {save.state === "error" && <Button size="sm" variant="outline" onClick={() => void save.retry()}>Retry save</Button>}
      {save.state === "conflict" && <Button size="sm" variant="outline" onClick={() => void save.reload(true)}>Reload canvas</Button>}
    </div>}
    <div className="relative min-h-0 flex-1 overflow-hidden rounded-lg border border-border">
      <div className="absolute inset-0">
        <Excalidraw name={checkedTitle} theme={theme} initialData={initial.current} excalidrawAPI={receiveApi}
          onChange={change} aiEnabled={false} validateEmbeddable={isCanvasHttpsUrl} renderEmbeddable={showEmbed} viewModeEnabled={busy}
          onLinkOpen={(element, event) => {
            if (element.type !== "embeddable") return;
            if (element.link === canvasCardLink) {
              event.preventDefault();
              const card = canvasCardSchema.safeParse(element.customData?.canvasCard);
              if (!card.success) return;
              void loadCanvasCard(canvas.companyId, card.data).then(item => {
                if (!isCurrentAccount()) return;
                if (item) navigate(item.href);
                else setLinkError(true);
              }).catch(() => {
                if (isCurrentAccount()) setLinkError(true);
              });
            } else if (!element.link || !isCanvasHttpsUrl(element.link)) {
              event.preventDefault();
            }
          }}>
          <MainMenu>
            <MainMenu.DefaultItems.LoadScene />
            <MainMenu.DefaultItems.Export />
            <MainMenu.DefaultItems.SaveAsImage />
            <MainMenu.DefaultItems.ClearCanvas />
            <MainMenu.DefaultItems.ChangeCanvasBackground />
          </MainMenu>
        </Excalidraw>
      </div>
    </div>
    {inserting && <CanvasInsert companyId={canvas.companyId} userId={userId} onClose={() => setInserting(false)} onInsert={insert} />}
  </section>;
}
