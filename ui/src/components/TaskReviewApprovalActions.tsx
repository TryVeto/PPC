import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { AttentionItem } from "@paperclipai/shared";
import { issuesApi } from "../api/issues";
import { describeError } from "../api/errors";
import { queryKeys } from "../lib/queryKeys";
import { DecisionCardFooter } from "./DecisionCardFooter";
import { Button } from "./ui/button";
import { Textarea } from "./ui/textarea";

export function TaskReviewApprovalActions({ item }: { item: AttentionItem }) {
  const client = useQueryClient();
  const [note, setNote] = useState("");
  const [pendingAction, setPendingAction] = useState<"approve" | "request_changes" | null>(null);
  const review = useMutation({
    mutationFn: (action: "approve" | "request_changes") => issuesApi.update(item.subject.id, {
      status: action === "approve" ? "done" : "in_progress",
      comment: note.trim() || "Approved.",
    }),
    onMutate: setPendingAction,
    onError: () => setPendingAction(null),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: queryKeys.attention(item.companyId) });
      void client.invalidateQueries({ queryKey: queryKeys.issues.detail(item.subject.id) });
      void client.invalidateQueries({ queryKey: queryKeys.issues.list(item.companyId) });
    },
  });

  if (pendingAction) {
    return <p role="status" className="text-sm text-muted-foreground">{pendingAction === "approve" ? "Approved" : "Changes requested"}</p>;
  }

  return (
    <div className="flex flex-col gap-2">
      <Textarea
        aria-label="Review note"
        placeholder="Add a note to request changes…"
        value={note}
        onChange={(event) => setNote(event.target.value)}
      />
      {review.error && <p role="alert" className="text-sm text-destructive">{describeError(review.error).body}</p>}
      <DecisionCardFooter>
        <Button size="sm" variant="outline" disabled={!note.trim()} onClick={() => review.mutate("request_changes")}>
          Request changes
        </Button>
        <Button size="sm" onClick={() => review.mutate("approve")}>
          Approve
        </Button>
      </DecisionCardFooter>
    </div>
  );
}
