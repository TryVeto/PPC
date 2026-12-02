import { useQuery } from "@tanstack/react-query";
import type { CompanyArtifact } from "@paperclipai/shared";
import { issuesApi } from "@/api/issues";
import { FileViewer } from "@/components/files/FileViewer";
import { ChannelLoadError, ChannelSkeleton } from "./ChannelStates";
import { artifactPage } from "./ChannelWorkPanel";
import type { ChannelPane } from "./channel-pane-route";

async function taskFile(companyId: string, ref: string, signal: AbortSignal): Promise<CompanyArtifact | null> {
  const [kind, taskRef, fileRef] = ref.split(":");
  if (!taskRef || !fileRef) return null;
  const task = await issuesApi.getCore(encodeURIComponent(taskRef), { signal });
  if (task.companyId !== companyId) return null;
  const issue = { id: task.id, identifier: task.identifier ?? task.id, title: task.title };
  const href = `/issues/${encodeURIComponent(issue.identifier)}`;
  if (kind === "task-document") {
    const doc = (await issuesApi.listDocuments(task.id)).find((item) => item.key === fileRef);
    if (!doc) return null;
    return {
      id: `document:${doc.id}`, source: "document", mediaKind: "document", title: doc.title ?? doc.key,
      previewText: null, contentType: "text/markdown", contentPath: null, openPath: null, downloadPath: null,
      issue, project: null, createdByAgent: null, updatedAt: new Date(doc.updatedAt).toISOString(),
      href: `${href}#document-${encodeURIComponent(doc.key)}`,
    };
  }
  const attachment = (await issuesApi.listAttachments(task.id)).find((item) => item.id === fileRef && item.companyId === companyId);
  if (!attachment) return null;
  const mediaKind = attachment.contentType.startsWith("image/") ? "image" : attachment.contentType.startsWith("video/") ? "video"
    : attachment.contentType.startsWith("text/") ? "text" : "file";
  return {
    id: `attachment:${attachment.id}`, source: "attachment", mediaKind, title: attachment.originalFilename ?? "Attachment",
    contentType: attachment.contentType, contentPath: attachment.contentPath, downloadPath: attachment.downloadPath ?? attachment.contentPath,
    openPath: attachment.openPath ?? attachment.contentPath, previewText: null, issue, project: null, createdByAgent: null,
    updatedAt: new Date(attachment.updatedAt).toISOString(), href,
  };
}

export function ChannelFilePane({ companyId, pane, active, close }: {
  companyId: string; pane: ChannelPane; active: boolean; close: () => void;
}) {
  const taskLink = pane.ref.startsWith("task-document:") || pane.ref.startsWith("task-attachment:");
  const issueId = taskLink ? undefined : pane.detail;
  const query = useQuery({
    queryKey: ["channel-work", companyId, "file-detail", issueId, pane.ref],
    queryFn: async ({ signal }) => {
      if (taskLink) return taskFile(companyId, pane.ref, signal);
      let cursor: string | undefined;
      do {
        if (signal.aborted) return null;
        const response = await artifactPage(companyId, issueId, cursor);
        const file = response.artifacts.find((row) => row.id === pane.ref && (!issueId || row.issue.id === issueId));
        if (file) return file;
        cursor = response.nextCursor ?? undefined;
      } while (cursor);
      return null;
    },
  });
  if (query.isPending) return <ChannelSkeleton label="Loading file" />;
  if (query.isError) return <ChannelLoadError label="this file" error={query.error} retry={() => void query.refetch()} />;
  if (!query.data) return <p role="status" className="channel-notice">File unavailable</p>;
  return <FileViewer file={query.data} embedded active={active} onClose={close} documentHash={taskLink ? pane.detail : undefined} />;
}
