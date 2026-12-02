import { useChannelsFirstLayout } from "@/lib/channels-first-preference";
import { Navigate, useLocation } from "@/lib/router";
import { QueryErrorState } from "@/components/QueryView";
import { useCompanyHomePath } from "@/hooks/useCompanyHomePath";

/**
 * Redirects to the company home (Home, or Responsibilities when that
 * experiment is on). Renders nothing until the flag is known, so the user is
 * never sent to one home and then bounced to the other.
 *
 * `to` is company-relative; the router's `Navigate` applies the prefix.
 */
export function CompanyHomeRedirect() {
  const channelsFirst = useChannelsFirstLayout();
  const { search, hash } = useLocation();
  const { path, loaded, error, retry } = useCompanyHomePath();
  if (channelsFirst) return <Navigate to={{ pathname: "/channels", search, hash }} replace />;
  if (error) return <QueryErrorState error={error} size="page" action="load your settings" onRetry={retry} />;
  if (!loaded) return null;
  return <Navigate to={{ pathname: path, search, hash }} replace />;
}
