import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { AgentRoom, Channel } from "@paperclipai/shared";
import { channelsApi } from "@/api/channels";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Textarea } from "@/components/ui/textarea";
import { useChannelLoops } from "./ChannelWorkPanel";
import { ChannelLoadError, ChannelSkeleton } from "./ChannelStates";
import { Link } from "@/lib/router";

export function ChannelSettings({ channel, room, companyId, taskIds, open, onOpenChange }: {
  channel?: Channel; room?: AgentRoom; companyId: string; taskIds: readonly string[];
  open: boolean; onOpenChange: (value: boolean) => void;
}) {
  const title = channel ? `#${channel.name}` : room?.name ?? "Conference room";
  return <Sheet open={open} onOpenChange={onOpenChange}>
    <SheetContent data-channels-first="true" className="channel-settings overflow-y-auto">
      <SheetHeader>
        <SheetTitle>{title}</SheetTitle>
        <SheetDescription>Channel settings</SheetDescription>
      </SheetHeader>
      {open && <ChannelSettingsForm key={channel?.id ?? room?.id ?? "conference"} channel={channel}
        room={room} companyId={companyId} taskIds={taskIds} close={() => onOpenChange(false)} />}
    </SheetContent>
  </Sheet>;
}

function ChannelSettingsForm({ channel, room, companyId, taskIds, close }: {
  channel?: Channel; room?: AgentRoom; companyId: string; taskIds: readonly string[]; close: () => void;
}) {
  const client = useQueryClient();
  const [description, setDescription] = useState(channel?.description ?? "");
  const agents = useQuery({
    queryKey: ["channels", "agents", channel?.id ?? ""],
    queryFn: () => channelsApi.agents(channel!.id),
    enabled: Boolean(channel?.joined && channel.agentsCanReply),
  });
  const members = room?.members ?? agents.data ?? [];
  const loops = useChannelLoops(companyId, taskIds, true);
  const save = useMutation({
    mutationFn: () => channelsApi.update(channel!.id, { description: description.trim() || null }),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ["channels"] });
      close();
    },
  });
  return <form className="flex min-h-0 flex-1 flex-col" onSubmit={(event) => { event.preventDefault(); save.mutate(); }}>
    <div className="flex flex-1 flex-col gap-5 overflow-y-auto px-4">
      <section className="space-y-2">
        <h3 className="channel-section-title">Instructions</h3>
        {channel?.joined ? <>
          <label htmlFor="channel-instructions" className="sr-only">Channel description</label>
          <Textarea id="channel-instructions" value={description} maxLength={500} rows={3}
            placeholder="Describe what belongs in this channel." onChange={(event) => setDescription(event.target.value)} />
        </> : <p className="text-muted-foreground">{channel?.description || room?.topic || "No instructions"}</p>}
      </section>
      <section className="space-y-2">
        <h3 className="channel-section-title">Agents</h3>
        {agents.isError ? <ChannelLoadError label="channel agents" error={agents.error} retry={() => void agents.refetch()} />
          : agents.isFetching ? <ChannelSkeleton label="Loading agents" />
          : members.length ? <>
            {channel && <p className="text-muted-foreground">Agents you can mention</p>}
            <ul className="space-y-1">{members.map((member) => <li key={"agentId" in member ? member.agentId : member.id}>{member.name}</li>)}</ul>
          </> : <p className="text-muted-foreground">No channel agents listed</p>}
      </section>
      <section className="space-y-2">
        <h3 className="channel-section-title">Loops</h3>
        {loops.isError ? <ChannelLoadError label="channel loops" error={loops.error} retry={loops.retry} />
          : loops.isPending ? <ChannelSkeleton label="Loading loops" />
          : loops.linked.length ? <ul className="space-y-1">{loops.linked.map((loop) =>
            <li key={loop.id}><Link className="underline underline-offset-4" to={`/routines/${loop.id}`}>{loop.title}</Link></li>)}</ul>
          : <p className="text-muted-foreground">No linked loops</p>}
      </section>
      {save.error && <p role="alert" className="text-(--channels-first-failed)">{save.error.message}</p>}
    </div>
    <SheetFooter className="flex-row items-center justify-between">
      <Button type="button" variant="outline" onClick={close}>{channel?.joined ? "Cancel" : "Close"}</Button>
      {channel?.joined && <Button type="submit" disabled={save.isPending || description.trim() === (channel.description ?? "")}>
        {save.isPending ? "Saving…" : "Save"}
      </Button>}
    </SheetFooter>
  </form>;
}
