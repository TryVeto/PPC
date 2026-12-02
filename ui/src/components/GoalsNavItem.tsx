import { Target } from "lucide-react";
import { useCompany } from "../context/CompanyContext";
import { useRunnerGoalsAttentionCount } from "../hooks/useRunnerGoals";
import { SidebarNavItem } from "./SidebarNavItem";

export function GoalsNavItem({ className }: { className?: string }) {
  const { selectedCompanyId } = useCompany();
  const badge = useRunnerGoalsAttentionCount(selectedCompanyId);
  return <SidebarNavItem className={className} to="/goals" label="Goals" icon={Target} badge={badge} badgeLabel="goals that need attention" />;
}
