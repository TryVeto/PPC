import { useQueryClient } from "@tanstack/react-query";
import { CheckCheck } from "lucide-react";
import { issuesApi } from "@/api/issues";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useOptionalToastActions } from "@/context/ToastContext";
import { useAccountBoundMutation } from "@/hooks/useAccountBoundMutation";
import { SESSIONS_LIMIT } from "@/hooks/useSessions";
import { invalidateInboxIssueQueries } from "@/lib/inboxArchiveCache";
import { queryKeys } from "@/lib/queryKeys";
import { isSessionIssue } from "@/lib/sessions";

const READ_BATCH_SIZE = 8;

export function MarkSessionsReadButton({ companyId, userId }: { companyId: string; userId: string }) {
  const queryClient = useQueryClient();
  const toasts = useOptionalToastActions();
  const mark = useAccountBoundMutation({
    mutationFn: async (_, { assertCurrentAccount }) => {
      const ids: string[] = [];
      let afterId: string | undefined;
      for (;;) {
        assertCurrentAccount();
        const page = await issuesApi.list(companyId, {
          unreadForUserId: "me",
          inboxArchive: "include",
          limit: SESSIONS_LIMIT,
          sortField: "id",
          sortDir: "asc",
          afterId,
        }, { cache: "no-store" });
        ids.push(...page.filter(isSessionIssue).map(({ id }) => id));
        if (page.length < SESSIONS_LIMIT) break;
        afterId = page.at(-1)!.id;
      }

      let failures = 0;
      for (let start = 0; start < ids.length; start += READ_BATCH_SIZE) {
        assertCurrentAccount();
        const results = await Promise.allSettled(
          ids.slice(start, start + READ_BATCH_SIZE).map((id) => issuesApi.markRead(id)),
        );
        failures += results.filter((result) => result.status === "rejected").length;
      }
      if (failures > 0) throw new Error("Some sessions could not be marked as read. Try again.");
      return ids.length;
    },
    onSuccess: (count) => toasts?.pushToast({
      title: count === 0 ? "No unread sessions" : "Sessions marked as read",
      tone: "success",
    }),
    onError: (error) => toasts?.pushToast({
      title: "Could not mark all sessions as read",
      body: error.message,
      tone: "error",
    }),
    onSettled: async () => {
      await Promise.all([
        invalidateInboxIssueQueries(queryClient, companyId),
        queryClient.invalidateQueries({ queryKey: queryKeys.agentChats.list(companyId, userId) }),
      ]);
    },
  });

  return (
    <AlertDialog>
      <Tooltip>
        <TooltipTrigger asChild>
          <AlertDialogTrigger asChild>
            <Button type="button" variant="ghost" size="icon-sm"
              className="size-8 pointer-coarse:size-(--control-size-10)"
              aria-label={mark.isPending ? "Marking sessions as read" : "Mark all as read"}
              disabled={mark.isPending}>
              <CheckCheck aria-hidden />
            </Button>
          </AlertDialogTrigger>
        </TooltipTrigger>
        <TooltipContent>Mark all as read</TooltipContent>
      </Tooltip>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Mark all sessions as read?</AlertDialogTitle>
          <AlertDialogDescription>
            This marks your unread sessions in this organization as read, including archived sessions and those outside the current filter.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter className="sm:justify-between">
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction onClick={() => mark.mutate()}>Mark all as read</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
