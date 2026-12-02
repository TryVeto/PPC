import { useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import { useSearchParams } from "react-router-dom";
import { goalsApi } from "../api/goals";
import { useCompany } from "../context/CompanyContext";
import { useDialogActions } from "../context/DialogContext";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { queryKeys } from "../lib/queryKeys";
import { GoalTree } from "../components/GoalTree";
import { EmptyState } from "../components/EmptyState";
import { PageSkeleton } from "../components/PageSkeleton";
import { QueryErrorState, useQueryView } from "../components/QueryView";
import { Button } from "@/components/ui/button";
import { Target, Plus } from "lucide-react";
import { TabBar } from "../components/TabBar";
import { Tabs, TabsContent } from "../components/ui/tabs";
import { RunnerGoalsList } from "../components/RunnerGoalsList";
import { useRunnerGoals } from "../hooks/useRunnerGoals";

export function Goals() {
  const { setBreadcrumbs } = useBreadcrumbs();
  const [params, setParams] = useSearchParams();

  useEffect(() => {
    setBreadcrumbs([{ label: "Goals" }]);
  }, [setBreadcrumbs]);

  return (
    <div className="flex flex-col gap-4">
      <h1 className="text-xl font-semibold">Goals</h1>
      <Tabs
        value={params.get("tab") === "company" ? "company" : "runner"}
        onValueChange={(tab) => setParams((previous) => {
          const next = new URLSearchParams(previous);
          if (tab === "company") next.set("tab", tab);
          else next.delete("tab");
          return next;
        })}
      >
        <TabBar label="Goal type" items={[{ value: "runner", label: "Runner goals" }, { value: "company", label: "Company goals" }]} />
        <TabsContent value="runner"><RunnerGoals /></TabsContent>
        <TabsContent value="company"><CompanyGoals /></TabsContent>
      </Tabs>
    </div>
  );
}

function RunnerGoals() {
  const { selectedCompanyId } = useCompany();
  const query = useRunnerGoals(selectedCompanyId);
  const view = useQueryView(query);

  if (!selectedCompanyId) {
    return <EmptyState placement="upper" icon={Target} message="Select an organization to view goals." />;
  }
  if (query.isLoading || view.kind === "reconnecting") {
    return <PageSkeleton variant="list" />;
  }
  if (view.kind === "error") {
    return <QueryErrorState size="page" error={view.error} action="load goals" onRetry={view.retry} retrying={view.isFetching} />;
  }
  return <RunnerGoalsList goals={query.data ?? []} />;
}

function CompanyGoals() {
  const { selectedCompanyId } = useCompany();
  const { openNewGoal } = useDialogActions();

  const goalsQuery = useQuery({
    queryKey: queryKeys.goals.list(selectedCompanyId!),
    queryFn: () => goalsApi.list(selectedCompanyId!),
    enabled: !!selectedCompanyId,
  });
  const { data: goals, isLoading } = goalsQuery;
  const goalsView = useQueryView(goalsQuery);

  if (!selectedCompanyId) {
    return <EmptyState placement="upper" icon={Target} message="Select an organization to view goals." />;
  }

  // Keep a loaded list on screen through a failed refetch; only a real
  // failure, or an outage before the first load, replaces the page.
  if (isLoading || goalsView.kind === "reconnecting") {
    return <PageSkeleton variant="list" />;
  }
  if (goalsView.kind === "error") {
    return (
      <QueryErrorState
        size="page"
        error={goalsView.error}
        action="load goals"
        onRetry={goalsView.retry}
        retrying={goalsView.isFetching}
      />
    );
  }

  return (
    <div className="space-y-4">
      {goals && goals.length === 0 && (
        <EmptyState placement="upper"
          icon={Target}
          message="No goals yet."
          action="Add Goal"
          onAction={() => openNewGoal()}
        />
      )}

      {goals && goals.length > 0 && (
        <>
          <div className="flex items-center justify-start">
            <Button size="sm" variant="outline" onClick={() => openNewGoal()}>
              <Plus className="h-3.5 w-3.5 mr-1.5" />
              New Goal
            </Button>
          </div>
          <GoalTree goals={goals} goalLink={(goal) => `/goals/${goal.id}`} />
        </>
      )}
    </div>
  );
}
